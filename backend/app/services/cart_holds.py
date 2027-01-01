"""Time-limited cart hold service, session cookie helpers, and expiry sweeper."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import re
import secrets
import uuid

from fastapi import Request, Response
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import CartHold, InventoryBalance, StockReservation, SupplierVariant
from app.models.store_settings import StoreSettings
from app.models.suppliers import Supplier
from app.queries.reservations import InsufficientStockError
from app.queries.stock_rules import holding_predicate
from app.services.stock_safety import has_open_shortage

MAX_QTY_PER_VARIANT = 5
MAX_TOTAL_CART_UNITS = 15
DEFAULT_CART_HOLD_TTL_MINUTES = 15
CHECKOUT_GRACE_MINUTES = 5
_CART_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}")
_CART_COOKIE_MAX_AGE = 7 * 24 * 60 * 60


class CartHoldLimitError(ValueError):
    """Raised when a cart hold request exceeds per-variant or per-session caps."""


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def cart_cookie_name() -> str:
    if settings.checkout_lab:
        return "alphazee_lab_cart_session"
    return "__Host-alphazee_cart_session" if settings.is_production else "alphazee_cart_session"


def cart_session_hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def get_cart_session_hash(request: Request) -> str | None:
    token = request.cookies.get(cart_cookie_name(), "")
    if not _CART_TOKEN_RE.fullmatch(token):
        return None
    return cart_session_hash(token)


def get_or_mint_cart_session(request: Request, response: Response) -> str:
    token = request.cookies.get(cart_cookie_name(), "")
    if not _CART_TOKEN_RE.fullmatch(token):
        token = secrets.token_urlsafe(32)
        response.set_cookie(
            key=cart_cookie_name(),
            value=token,
            max_age=_CART_COOKIE_MAX_AGE,
            httponly=True,
            secure=settings.is_production,
            samesite="lax",
            path="/",
        )
    return cart_session_hash(token)


def _get_cart_hold_ttl_minutes(db: Session) -> int:
    ttl = db.scalar(
        select(StoreSettings.cart_hold_ttl_minutes)
        .order_by(StoreSettings.version.desc())
        .limit(1)
    )
    if ttl is None:
        return DEFAULT_CART_HOLD_TTL_MINUTES
    return max(5, min(30, int(ttl)))


def _serialize_hold(hold: CartHold, *, backed: bool = True) -> dict:
    return {
        "id": str(hold.id),
        "variant_id": hold.variant_id,
        "supplier_variant_id": str(hold.supplier_variant_id),
        "quantity": hold.quantity,
        "expires_at": hold.expires_at,
        "extended_once": hold.extended_once,
        "backed": backed,
    }


def get_session_cart_holds(db: Session, session_hash: str) -> list[dict]:
    """Return active non-expired cart holds for the given session_hash, annotated with physical backing."""
    now = _utcnow()
    rows = db.scalars(
        select(CartHold)
        .where(
            CartHold.session_hash == session_hash,
            CartHold.expires_at > now,
        )
        .order_by(CartHold.created_at.asc(), CartHold.variant_id.asc())
    ).all()
    if not rows:
        return []
    sv_ids = list({r.supplier_variant_id for r in rows})
    balances = {
        b.supplier_variant_id: b
        for b in db.scalars(
            select(InventoryBalance).where(InventoryBalance.supplier_variant_id.in_(sv_ids))
        ).all()
    }
    order_held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(StockReservation.supplier_variant_id, func.coalesce(func.sum(StockReservation.quantity), 0))
            .where(StockReservation.supplier_variant_id.in_(sv_ids), holding_predicate())
            .group_by(StockReservation.supplier_variant_id)
        ).all()
    }
    cart_held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(CartHold.supplier_variant_id, func.coalesce(func.sum(CartHold.quantity), 0))
            .where(CartHold.supplier_variant_id.in_(sv_ids), CartHold.expires_at > now)
            .group_by(CartHold.supplier_variant_id)
        ).all()
    }
    out = []
    for row in rows:
        bal = balances.get(row.supplier_variant_id)
        physical = bal.on_hand if bal is not None else 0
        total_held = order_held_map.get(row.supplier_variant_id, 0) + cart_held_map.get(row.supplier_variant_id, 0)
        backed = bool(
            bal is not None
            and not bal.ownership_review_required
            and not has_open_shortage(db, row.supplier_variant_id)
            and physical >= total_held
        )
        out.append(_serialize_hold(row, backed=backed))
    return out


def upsert_cart_hold(
    db: Session,
    session_hash: str,
    variant_id: int,
    desired_qty: int,
    customer_id: uuid.UUID | None = None,
) -> dict:
    """
    Create, update, or release a time-limited cart hold for (session_hash, variant_id).

    Acquires an exclusive FOR UPDATE lock on InventoryBalance so concurrent shoppers
    cannot oversell or double-reserve the same unit.
    """
    if desired_qty < 0:
        raise ValueError("Quantity must be non-negative.")

    if desired_qty == 0:
        release_cart_hold(db, session_hash, variant_id)
        return {
            "variant_id": variant_id,
            "quantity": 0,
            "expires_at": None,
            "extended_once": False,
            "released": True,
        }

    if desired_qty > MAX_QTY_PER_VARIANT:
        raise CartHoldLimitError(
            f"You can hold at most {MAX_QTY_PER_VARIANT} units of a single item in your bag."
        )

    variant = db.get(Variant, variant_id)
    if variant is None or not variant.is_active or variant.price_minor is None:
        raise InsufficientStockError("This item is currently unavailable.")

    product = db.get(Product, variant.product_id)
    collection = db.get(Collection, product.collection_id) if product and product.collection_id else None
    if (
        product is None
        or product.status != "published"
        or not product.is_active
        or (product.collection_id is not None and (collection is None or not collection.is_active))
        or variant.availability != AvailabilityStatus.AVAILABLE
    ):
        raise InsufficientStockError("This item is currently unavailable.")

    sv = db.scalar(
        select(SupplierVariant)
        .join(Supplier, Supplier.id == SupplierVariant.supplier_id)
        .where(
            SupplierVariant.variant_id == variant_id,
            SupplierVariant.active.is_(True),
            Supplier.status == "active",
            SupplierVariant.supplier_cost_minor.is_not(None),
            SupplierVariant.supplier_cost_minor >= 0,
        )
    )
    if sv is None:
        raise InsufficientStockError("This item is currently unavailable.")

    # Serialize concurrent cart holds and checkouts on this supplier variant's balance.
    balance = db.scalar(
        select(InventoryBalance)
        .where(InventoryBalance.supplier_variant_id == sv.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if balance is None or balance.on_hand <= 0:
        raise InsufficientStockError("This item is currently out of stock.")

    if has_open_shortage(db, sv.id) or balance.ownership_review_required:
        raise InsufficientStockError("This item is temporarily unavailable.")

    now = _utcnow()

    # Purge expired holds for this supplier_variant_id under the balance lock.
    db.execute(
        delete(CartHold).where(
            CartHold.supplier_variant_id == sv.id,
            CartHold.expires_at <= now,
        )
    )

    other_session_qty = int(
        db.scalar(
            select(func.coalesce(func.sum(CartHold.quantity), 0)).where(
                CartHold.session_hash == session_hash,
                CartHold.supplier_variant_id != sv.id,
                CartHold.expires_at > now,
            )
        )
        or 0
    )
    if other_session_qty + desired_qty > MAX_TOTAL_CART_UNITS:
        raise CartHoldLimitError(
            f"You can hold at most {MAX_TOTAL_CART_UNITS} total items in your bag."
        )

    order_held = int(
        db.scalar(
            select(func.coalesce(func.sum(StockReservation.quantity), 0)).where(
                StockReservation.supplier_variant_id == sv.id,
                holding_predicate(),
            )
        )
        or 0
    )
    other_cart_held = int(
        db.scalar(
            select(func.coalesce(func.sum(CartHold.quantity), 0)).where(
                CartHold.supplier_variant_id == sv.id,
                CartHold.session_hash != session_hash,
                CartHold.expires_at > now,
            )
        )
        or 0
    )
    available_for_session = max(0, balance.on_hand - order_held - other_cart_held)
    if desired_qty > available_for_session:
        if available_for_session == 0 and other_cart_held > 0:
            raise InsufficientStockError(
                "Sorry, the last piece was just reserved by another shopper."
            )
        raise InsufficientStockError(
            f"Only {available_for_session} unit(s) currently available."
        )

    ttl_minutes = _get_cart_hold_ttl_minutes(db)
    expires_at = now + timedelta(minutes=ttl_minutes)

    existing = db.scalar(
        select(CartHold).where(
            CartHold.session_hash == session_hash,
            CartHold.supplier_variant_id == sv.id,
        )
    )
    if existing is not None:
        existing.quantity = desired_qty
        existing.expires_at = expires_at
        existing.extended_once = False
        if customer_id is not None:
            existing.customer_id = customer_id
        hold = existing
    else:
        hold = CartHold(
            session_hash=session_hash,
            customer_id=customer_id,
            supplier_variant_id=sv.id,
            variant_id=variant_id,
            quantity=desired_qty,
            expires_at=expires_at,
            extended_once=False,
        )
        db.add(hold)

    db.flush()
    return {
        **_serialize_hold(hold),
        "released": False,
    }


def release_cart_hold(db: Session, session_hash: str, variant_id: int) -> bool:
    """Release a cart hold for (session_hash, variant_id). Returns True if a row was deleted."""
    result = db.execute(
        delete(CartHold).where(
            CartHold.session_hash == session_hash,
            CartHold.variant_id == variant_id,
        )
    )
    db.flush()
    return (result.rowcount or 0) > 0


def clear_session_cart_holds(db: Session, session_hash: str) -> list[int]:
    """Delete all cart holds for a session and return affected variant_ids."""
    rows = db.execute(
        delete(CartHold)
        .where(CartHold.session_hash == session_hash)
        .returning(CartHold.variant_id)
    ).all()
    db.flush()
    return sorted({int(r[0]) for r in rows})


def extend_session_holds_for_checkout(db: Session, session_hash: str) -> list[dict]:
    """
    Grant a one-time +5 minute checkout grace extension for any active hold
    with less than 5 minutes remaining.
    """
    now = _utcnow()
    grace_threshold = now + timedelta(minutes=CHECKOUT_GRACE_MINUTES)
    holds = db.scalars(
        select(CartHold)
        .where(
            CartHold.session_hash == session_hash,
            CartHold.expires_at > now,
        )
        .with_for_update()
    ).all()

    for hold in holds:
        if not hold.extended_once and hold.expires_at < grace_threshold:
            hold.expires_at = hold.expires_at + timedelta(minutes=CHECKOUT_GRACE_MINUTES)
            hold.extended_once = True

    db.flush()
    return [_serialize_hold(h) for h in holds]


def sweep_expired_cart_holds(db: Session, batch_size: int = 200) -> list[int]:
    """
    Delete expired cart_holds rows and return deduplicated affected variant_ids.
    """
    now = _utcnow()
    expired_ids = db.scalars(
        select(CartHold.id)
        .where(CartHold.expires_at <= now)
        .order_by(CartHold.expires_at.asc(), CartHold.id.asc())
        .limit(batch_size)
        .with_for_update(skip_locked=True)
    ).all()
    if not expired_ids:
        return []
    rows = db.execute(
        delete(CartHold)
        .where(CartHold.id.in_(expired_ids))
        .returning(CartHold.variant_id)
    ).all()
    db.flush()
    return sorted({int(r[0]) for r in rows})
