"""PostgreSQL-backed customer storefront sessions, throttling, and token hashing."""
from __future__ import annotations

import hashlib
import hmac
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import Response
from sqlalchemy import case, delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.config import settings
from app.models.customers import CustomerLoginBucket, CustomerSession
from app.services import cache

CUSTOMER_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60  # 30 days


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def customer_csrf_token(token: str) -> str:
    return hmac.new(token.encode("ascii"), b"alphazee-customer-csrf-v1", hashlib.sha256).hexdigest()


def customer_cookie_name() -> str:
    if settings.checkout_lab:
        return "alphazee_lab_customer_session"
    return "__Host-alphazee_customer" if settings.is_production else "alphazee_customer_session"


def set_customer_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=customer_cookie_name(),
        value=token,
        max_age=CUSTOMER_SESSION_MAX_AGE_SECONDS,
        httponly=True,
        secure=settings.is_production,
        samesite="lax",
        path="/",
    )


def clear_customer_cookie(response: Response) -> None:
    response.delete_cookie(
        key=customer_cookie_name(),
        httponly=True,
        secure=settings.is_production,
        samesite="lax",
        path="/",
    )


def consume_customer_login_attempt(db: Session, email: str, client_address: str) -> bool:
    """Multi-process rate-limiting for customer login attempts (25/15m IP, 6/15m email)."""
    clean_email = normalize_email(email)
    buckets = [(f"cust_ip:{client_address}", 25), (f"cust_email:{clean_email}", 6)]
    if cache.cache_enabled():
        scope_prefix = cache.db_scope(db)
        redis_ok = True
        for bucket_scope, limit in buckets:
            count = cache.incr_with_ttl(f"az:rl:{scope_prefix}:cust:{token_hash(bucket_scope)}", 900)
            if count is None:
                redis_ok = False
                break
            if count > limit:
                return True
        if redis_ok:
            return False

    now = utcnow()
    cutoff = now - timedelta(minutes=15)
    db.execute(delete(CustomerLoginBucket).where(CustomerLoginBucket.window_started_at < now - timedelta(days=1)))
    limited = False
    for scope, limit in buckets:
        expired = CustomerLoginBucket.window_started_at <= cutoff
        stmt = (
            insert(CustomerLoginBucket)
            .values(key_hash=token_hash(scope), window_started_at=now, attempts=1)
            .on_conflict_do_update(
                index_elements=["key_hash"],
                set_={
                    "attempts": case((expired, 1), else_=CustomerLoginBucket.attempts + 1),
                    "window_started_at": case((expired, now), else_=CustomerLoginBucket.window_started_at),
                },
            )
            .returning(CustomerLoginBucket.attempts)
        )
        count = int(db.scalar(stmt) or 1)
        if count > limit:
            limited = True
            break
    db.commit()
    return limited


def issue_customer_session(
    db: Session,
    customer_id: uuid.UUID,
    *,
    user_agent: str | None = None,
    previous_token: str | None = None,
) -> tuple[str, CustomerSession]:
    """Issue a new customer session token and optionally revoke the previous token."""
    now = utcnow()
    db.execute(delete(CustomerSession).where(CustomerSession.expires_at < now - timedelta(days=1)))
    if previous_token:
        db.execute(
            update(CustomerSession)
            .where(CustomerSession.token_hash == token_hash(previous_token))
            .values(revoked_at=now)
        )
    token = secrets.token_urlsafe(32)
    session = CustomerSession(
        token_hash=token_hash(token),
        customer_id=customer_id,
        user_agent=(user_agent or "")[:255] or None,
        created_at=now,
        expires_at=now + timedelta(seconds=CUSTOMER_SESSION_MAX_AGE_SECONDS),
        last_seen_at=now,
    )
    db.add(session)
    db.flush()
    return token, session


def revoke_customer_sessions(
    db: Session,
    customer_id: uuid.UUID,
    *,
    keep_token: str | None = None,
) -> int:
    """Revoke active sessions for a customer, optionally preserving the current token."""
    now = utcnow()
    stmt = (
        update(CustomerSession)
        .where(CustomerSession.customer_id == customer_id, CustomerSession.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    if keep_token:
        stmt = stmt.where(CustomerSession.token_hash != token_hash(keep_token))
    res = db.execute(stmt)
    db.flush()
    return int(res.rowcount or 0)
