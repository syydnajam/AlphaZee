"""Order-scoped credentials and HttpOnly sessions; phone numbers confer no access."""
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import re
import secrets
import uuid

from fastapi import HTTPException, Request, Response
from sqlalchemy import case, delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.config import settings
from app.models.order_access import OrderAccessAttempt, OrderAccessGrant, OrderAccessSession
from app.models.orders import Order
from app.services.checkout_attempts import COOKIE_MAX_AGE
from app.services.client_address import client_address


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _hash(raw: str) -> str:
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def cookie_name() -> str:
    if settings.checkout_lab:
        return 'alphazee_lab_order_session'
    return '__Host-alphazee_order' if settings.is_production else 'alphazee_order_session'


def _cookie(response: Response, token: str) -> None:
    response.set_cookie(cookie_name(), token, max_age=30 * 86400, httponly=True,
                        secure=settings.is_production, samesite='strict', path='/')
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Referrer-Policy'] = 'no-referrer'


def issue_access(db: Session, order: Order, *, issued_by_user_id: uuid.UUID | None = None,
                 note: str | None = None, credentials: tuple[str, str] | None = None) -> tuple[str, str]:
    """Persist order access hashes and return the corresponding credentials."""
    now = _now()
    code, token = credentials or (secrets.token_urlsafe(32), secrets.token_urlsafe(32))
    grant = OrderAccessGrant(order_id=order.id, code_hash=_hash(code), created_at=now,
        expires_at=now + timedelta(days=180), issued_by_user_id=issued_by_user_id,
        issue_note=note)
    db.add(grant)
    db.flush()
    db.add(OrderAccessSession(token_hash=_hash(token), grant_id=grant.id,
                              created_at=now, expires_at=now + timedelta(days=30)))
    db.flush()
    return code, token


def issue_checkout_access(db: Session, order: Order, checkout_token: str) -> tuple[str, str]:
    db.scalar(select(Order.id).where(Order.id == order.id).with_for_update())
    revoked = db.scalar(select(OrderAccessGrant.id).where(
        OrderAccessGrant.order_id == order.id, OrderAccessGrant.revoked_at.is_not(None)).limit(1))
    if revoked or order.placed_at + timedelta(seconds=COOKIE_MAX_AGE) <= _now():
        raise HTTPException(403, 'Checkout recovery is unavailable for this order. Contact AlphaZee for order access.')
    # Use the opaque server-minted cookie as key. The database only stores its
    # hash, so neither the access code nor the session can be derived from it.
    code, token = (
        urlsafe_b64encode(hmac.digest(checkout_token.encode('ascii'),
                                    f'alphazee:checkout:{purpose}:v1:{order.id}'.encode('ascii'),
                                    'sha256')).rstrip(b'=').decode('ascii')
        for purpose in ('code', 'session')
    )
    grant = db.scalar(select(OrderAccessGrant.id).where(OrderAccessGrant.code_hash == _hash(code),
                                                       OrderAccessGrant.order_id == order.id))
    if grant is None:
        return issue_access(db, order, credentials=(code, token))
    return code, token


def set_order_session_cookie(response: Response, token: str) -> None:
    _cookie(response, token)


def prune_order_access(db: Session, now: datetime, batch_size: int = 250) -> None:
    for model, key, expiry, cutoff in (
        (OrderAccessSession, OrderAccessSession.token_hash, OrderAccessSession.expires_at, now),
        (OrderAccessAttempt, OrderAccessAttempt.key_hash, OrderAccessAttempt.window_started_at,
         now - timedelta(days=1)),
    ):
        expired = (select(key).where(expiry <= cutoff).order_by(expiry, key)
                   .limit(batch_size).with_for_update(skip_locked=True))
        db.execute(delete(model).where(key.in_(expired)).execution_options(synchronize_session=False))


def consume_access_attempt(db: Session, request: Request, order_number: str) -> None:
    """Persist failures independently of authentication, including unknown orders."""
    _consume_attempts(db, ((f'ip:{client_address(request)}', 30),
                           (f'order:{order_number.strip().upper()}', 10)))


def consume_checkout_abandonment(db: Session, request: Request) -> None:
    _consume_attempts(db, ((f'checkout-abandon:{client_address(request)}', 12),))


def consume_coupon_validate_attempt(db: Session, request: Request) -> None:
    _consume_attempts(db, ((f'coupon-validate:{client_address(request)}', 30),))


def _consume_attempts(db: Session, scopes: tuple[tuple[str, int], ...]) -> None:
    now = _now()
    cutoff = now - timedelta(minutes=15)
    for scope, limit in scopes:
        expired = OrderAccessAttempt.window_started_at <= cutoff
        stmt = insert(OrderAccessAttempt).values(key_hash=_hash(scope), window_started_at=now, attempts=1)
        count = db.scalar(stmt.on_conflict_do_update(index_elements=['key_hash'], set_={
            'attempts': case((expired, 1), else_=OrderAccessAttempt.attempts + 1),
            'window_started_at': case((expired, now), else_=OrderAccessAttempt.window_started_at),
        }).returning(OrderAccessAttempt.attempts))
        if int(count) > limit:
            db.commit()
            raise HTTPException(429, 'Too many access attempts. Try again later.', headers={'Retry-After': '900'})
    db.commit()


def exchange_access_code(db: Session, *, order_number: str, code: str,
                         request: Request, response: Response) -> Order:
    normalized_number = order_number.strip().upper()
    clean_code = code.strip()
    consume_access_attempt(db, request, normalized_number)
    if not re.fullmatch(r'[A-Za-z0-9_-]{43}', clean_code):
        raise HTTPException(404, 'Order access unavailable')
    row = db.execute(select(Order, OrderAccessGrant).join(
        OrderAccessGrant, OrderAccessGrant.order_id == Order.id).where(
        func.upper(Order.order_number) == normalized_number, OrderAccessGrant.code_hash == _hash(clean_code),
        OrderAccessGrant.revoked_at.is_(None), OrderAccessGrant.expires_at > _now())).first()
    if row is None:
        raise HTTPException(404, 'Order access unavailable')
    order, grant = row
    token = secrets.token_urlsafe(32)
    now = _now()
    db.add(OrderAccessSession(token_hash=_hash(token), grant_id=grant.id,
        created_at=now, expires_at=min(grant.expires_at, now + timedelta(days=30))))
    db.commit()
    _cookie(response, token)
    return order


def require_order_access(db: Session, request: Request, order_id: uuid.UUID | None = None,
                         order_number: str | None = None) -> Order:
    token = request.cookies.get(cookie_name(), '')
    if not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
        raise HTTPException(404, 'Order access unavailable')
    stmt = select(Order).join(OrderAccessGrant, OrderAccessGrant.order_id == Order.id).join(
        OrderAccessSession, OrderAccessSession.grant_id == OrderAccessGrant.id).where(
        OrderAccessSession.token_hash == _hash(token), OrderAccessSession.revoked_at.is_(None),
        OrderAccessSession.expires_at > _now(), OrderAccessGrant.revoked_at.is_(None),
        OrderAccessGrant.expires_at > _now())
    if order_id is not None:
        stmt = stmt.where(Order.id == order_id)
    if order_number is not None:
        stmt = stmt.where(func.upper(Order.order_number) == order_number.strip().upper())
    order = db.scalar(stmt)
    if order is None:
        raise HTTPException(404, 'Order access unavailable')
    return order


def revoke_order_access(db: Session, order_id: uuid.UUID) -> int:
    db.scalar(select(Order.id).where(Order.id == order_id).with_for_update())
    now = _now()
    grants = db.scalars(select(OrderAccessGrant.id).where(
        OrderAccessGrant.order_id == order_id, OrderAccessGrant.revoked_at.is_(None))).all()
    if grants:
        db.execute(update(OrderAccessGrant).where(OrderAccessGrant.id.in_(grants)).values(revoked_at=now))
        db.execute(update(OrderAccessSession).where(OrderAccessSession.grant_id.in_(grants)).values(revoked_at=now))
    return len(grants)
