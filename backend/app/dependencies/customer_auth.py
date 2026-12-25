"""Cookie-only customer authorization with strict CSRF and Origin isolation."""
from __future__ import annotations

import re
import secrets
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import get_db
from app.dependencies.auth import require_trusted_origin
from app.models.customers import Customer, CustomerCredential, CustomerSession
from app.services.customer_session_store import (
    customer_cookie_name,
    customer_csrf_token,
    token_hash,
    utcnow,
)

_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")


@dataclass
class CustomerPrincipal:
    session: CustomerSession
    credential: CustomerCredential
    customer: Customer
    token: str


def _resolve_customer_principal(
    request: Request,
    db: Session,
    *,
    enforce_csrf: bool,
) -> CustomerPrincipal | None:
    token = request.cookies.get(customer_cookie_name(), "")
    if not _TOKEN_PATTERN.fullmatch(token):
        return None
    t_hash = token_hash(token)
    is_read_only = request.method in {"GET", "HEAD", "OPTIONS"}
    if enforce_csrf and not is_read_only:
        require_trusted_origin(request)
        supplied = request.headers.get("x-customer-csrf-token", "")
        if not secrets.compare_digest(supplied, customer_csrf_token(token)):
            raise HTTPException(status_code=403, detail="Invalid or missing customer CSRF token")

    stmt = (
        select(CustomerSession, CustomerCredential, Customer)
        .join(CustomerCredential, CustomerCredential.customer_id == CustomerSession.customer_id)
        .join(Customer, Customer.id == CustomerSession.customer_id)
        .where(
            CustomerSession.token_hash == t_hash,
            CustomerSession.revoked_at.is_(None),
            CustomerSession.expires_at > utcnow(),
            CustomerCredential.is_active.is_(True),
        )
    )
    if enforce_csrf and not is_read_only:
        stmt = stmt.with_for_update(read=True, of=CustomerSession)

    row = db.execute(stmt).first()
    if row is None:
        return None
    return CustomerPrincipal(session=row[0], credential=row[1], customer=row[2], token=token)


def require_customer_session(
    request: Request,
    db: Session = Depends(get_db),
) -> CustomerPrincipal:
    principal = _resolve_customer_principal(request, db, enforce_csrf=True)
    if principal is None:
        raise HTTPException(status_code=401, detail="Sign in to your AlphaZee account to continue.")
    return principal


def optional_customer_session(
    request: Request,
    db: Session = Depends(get_db),
) -> CustomerPrincipal | None:
    """Resolve an authenticated customer if present (never enforces CSRF on anonymous callers)."""
    return _resolve_customer_principal(request, db, enforce_csrf=False)
