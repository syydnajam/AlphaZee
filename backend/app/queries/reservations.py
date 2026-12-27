"""
reservations.py — Query and management engine for stock reservations and inventory reporting.

Provides:
- InsufficientStockError: raised when attempting to hold more stock than available.
- InvalidReservationTransitionError: raised on invalid lifecycle stage transitions.
- get_inventory_summary: returns owner display triple (Physical, Held, Available) and active order refs.
- create_stock_reservation: atomically creates a stock reservation guarding against over-allocation.
- transition_reservation_stage: advances reservation stage and synchronizes physical on_hand upon fulfillment.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Sequence

from sqlalchemy import func, literal, select
from sqlalchemy.orm import Session

from app.models.inventory import (
    ALLOWED_RESERVATION_STAGES,
    OPEN_RESERVATION_STAGES,
    TERMINAL_RESERVATION_STAGES,
    CartHold,
    InventoryBalance,
    StockReservation,
    SupplierVariant,
)
from app.queries.inventory import adjust_inventory
from app.queries.stock_rules import holding_predicate


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class InsufficientStockError(Exception):
    """Raised when available stock is insufficient to satisfy a reservation request."""


class InvalidReservationTransitionError(Exception):
    """Raised when attempting an invalid reservation lifecycle stage transition."""


@dataclass(frozen=True)
class InventorySummary:
    """Owner inventory status triple with order and cart hold breakdown."""

    supplier_variant_id: uuid.UUID
    physical: int
    held: int
    available: int
    open_reservations: list[dict]
    order_held: int = 0
    cart_held: int = 0

    @property
    def display_line(self) -> str:
        return f"Physical {self.physical} | Held {self.held} | Available {self.available}"


@dataclass(frozen=True)
class InventoryMetricSnapshot:
    """Compact inventory counters without per-row reservation list expansion."""

    physical: int
    held: int
    available: int
    version: int
    order_held: int = 0
    cart_held: int = 0


def get_inventory_metrics_bulk(
    db: Session, mappings: Sequence[SupplierVariant]
) -> dict[uuid.UUID, InventoryMetricSnapshot]:
    """Batch-compute physical/held/available/version for many supplier mappings in 3 queries."""
    if not mappings:
        return {}
    sv_ids = [sv.id for sv in mappings]
    variant_ids = list({sv.variant_id for sv in mappings})
    balances = {
        bal.supplier_variant_id: bal
        for bal in db.scalars(
            select(InventoryBalance).where(InventoryBalance.supplier_variant_id.in_(sv_ids))
        )
    }
    now = _utcnow()
    res_q = (
        select(
            StockReservation.supplier_variant_id.label("sv_id"),
            func.coalesce(func.sum(StockReservation.quantity), 0).label("order_qty"),
            literal(0).label("cart_qty"),
        )
        .where(
            StockReservation.supplier_variant_id.in_(sv_ids),
            holding_predicate(),
        )
        .group_by(StockReservation.supplier_variant_id)
    )
    cart_q = (
        select(
            CartHold.supplier_variant_id.label("sv_id"),
            literal(0).label("order_qty"),
            func.coalesce(func.sum(CartHold.quantity), 0).label("cart_qty"),
        )
        .where(
            CartHold.supplier_variant_id.in_(sv_ids),
            CartHold.expires_at > now,
        )
        .group_by(CartHold.supplier_variant_id)
    )
    held_map: dict[uuid.UUID, int] = {}
    cart_held_map: dict[uuid.UUID, int] = {}
    for sv_id, o_qty, c_qty in db.execute(res_q.union_all(cart_q)).all():
        if o_qty:
            held_map[sv_id] = held_map.get(sv_id, 0) + int(o_qty)
        if c_qty:
            cart_held_map[sv_id] = cart_held_map.get(sv_id, 0) + int(c_qty)
    from app.models.vendor_portal import VendorStockShortage

    open_shortages = set(
        db.execute(
            select(VendorStockShortage.vendor_id, VendorStockShortage.variant_id).where(
                VendorStockShortage.status == "open",
                VendorStockShortage.variant_id.in_(variant_ids),
            )
        ).all()
    )

    metrics: dict[uuid.UUID, InventoryMetricSnapshot] = {}
    for sv in mappings:
        balance = balances.get(sv.id)
        physical = balance.on_hand if balance is not None else 0
        order_held = held_map.get(sv.id, 0)
        cart_held = cart_held_map.get(sv.id, 0)
        held = order_held + cart_held
        shortage = (sv.supplier_id, sv.variant_id) in open_shortages
        available = (
            0
            if shortage or (balance and balance.ownership_review_required)
            else max(0, physical - order_held - cart_held)
        )
        metrics[sv.id] = InventoryMetricSnapshot(
            physical=physical,
            held=held,
            available=available,
            version=balance.version if balance is not None else 1,
            order_held=order_held,
            cart_held=cart_held,
        )
    return metrics


def get_inventory_summary(
    db: Session, supplier_variant_id: uuid.UUID
) -> InventorySummary:
    """
    Compute real-time inventory triple:
    - Physical = inventory_balances.on_hand
    - Held = sum(quantity) across held/confirmed reservations and unreconciled legacy dispatches
    - Available = max(0, Physical - Held)
    """
    balance = db.get(InventoryBalance, supplier_variant_id)
    physical = balance.on_hand if balance is not None else 0

    stmt = (
        select(StockReservation)
        .where(
            StockReservation.supplier_variant_id == supplier_variant_id,
            holding_predicate(),
        )
        .order_by(StockReservation.created_at.asc())
    )
    open_res = db.scalars(stmt).all()

    order_held = sum(r.quantity for r in open_res)
    now = _utcnow()
    cart_held = int(
        db.scalar(
            select(func.coalesce(func.sum(CartHold.quantity), 0)).where(
                CartHold.supplier_variant_id == supplier_variant_id,
                CartHold.expires_at > now,
            )
        )
        or 0
    )
    held = order_held + cart_held
    from app.services.stock_safety import has_open_shortage
    available = 0 if has_open_shortage(db, supplier_variant_id) or (balance and balance.ownership_review_required) else max(0, physical - order_held - cart_held)

    open_breakdown = [
        {
            "reservation_id": r.id,
            "order_line_id": r.order_line_id,
            "quantity": r.quantity,
            "stage": r.stage,
            "created_at": r.created_at,
        }
        for r in open_res
    ]

    return InventorySummary(
        supplier_variant_id=supplier_variant_id,
        physical=physical,
        held=held,
        available=available,
        open_reservations=open_breakdown,
        order_held=order_held,
        cart_held=cart_held,
    )


def create_stock_reservation(
    db: Session,
    *,
    supplier_variant_id: uuid.UUID,
    order_line_id: uuid.UUID,
    quantity: int,
    idempotency_key: str | None = None,
) -> StockReservation:
    """
    Atomically hold stock for an order line item.

    Concurrency & Idempotency Invariants:
    1. If idempotency_key is provided and an open reservation with that key exists, returns it.
    2. Acquires exclusive row-level lock (SELECT ... FOR UPDATE) on inventory_balances to serialize
       concurrent reservations for the same supplier variant and prevent overselling.
    3. Re-checks available stock under lock and raises InsufficientStockError if requested > available.
    """
    if quantity <= 0:
        raise ValueError(f"Reservation quantity must be strictly positive, got {quantity}")

    clean_idemp = idempotency_key.strip() if idempotency_key and idempotency_key.strip() else None

    # 1. Idempotency check: if open reservation already exists for this key, return it immediately
    if clean_idemp:
        existing = db.scalars(
            select(StockReservation)
            .where(
                StockReservation.idempotency_key == clean_idemp,
                StockReservation.stage.in_(OPEN_RESERVATION_STAGES),
            )
        ).first()
        if existing is not None:
            return existing

    # 2. Acquire exclusive row lock on the inventory balance row
    stmt = (
        select(InventoryBalance)
        .where(InventoryBalance.supplier_variant_id == supplier_variant_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    balance = db.scalars(stmt).one_or_none()
    from app.services.stock_safety import has_open_shortage

    held_stmt = (
        select(func.coalesce(func.sum(StockReservation.quantity), 0))
        .where(
            StockReservation.supplier_variant_id == supplier_variant_id,
            holding_predicate(),
        )
    )
    order_held = int(db.scalar(held_stmt) or 0)
    now = _utcnow()
    cart_held = int(
        db.scalar(
            select(func.coalesce(func.sum(CartHold.quantity), 0)).where(
                CartHold.supplier_variant_id == supplier_variant_id,
                CartHold.expires_at > now,
            )
        )
        or 0
    )
    held = order_held + cart_held
    _check_balance_available(
        supplier_variant_id=supplier_variant_id,
        balance=balance,
        has_shortage=has_open_shortage(db, supplier_variant_id),
        held=held,
        quantity=quantity,
    )

    reservation = StockReservation(
        supplier_variant_id=supplier_variant_id,
        order_line_id=order_line_id,
        quantity=quantity,
        stage="held",
        idempotency_key=clean_idemp,
    )
    db.add(reservation)
    db.flush()
    from app.services.stock_ownership import allocate_acquisition
    mapping = db.get(SupplierVariant, supplier_variant_id)
    if mapping.supplier_cost_minor is not None:
        allocate_acquisition(db, reservation)

    return reservation


def _check_balance_available(
    *,
    supplier_variant_id: uuid.UUID,
    balance: InventoryBalance | None,
    has_shortage: bool,
    held: int,
    quantity: int,
) -> None:
    physical = balance.on_hand if balance is not None else 0
    if has_shortage:
        raise InsufficientStockError(
            "This stock source has an unresolved physical shortage. Owner review is required."
        )
    if balance and balance.ownership_review_required:
        raise InsufficientStockError(
            "Review historical returned-stock ownership before accepting new orders."
        )
    available = max(0, physical - held)
    if available < quantity:
        raise InsufficientStockError(
            f"Insufficient stock for supplier variant {supplier_variant_id}. "
            f"Requested: {quantity}, Available: {available} "
            f"(Physical: {physical}, Held: {held})"
        )


def validate_and_lock_batch_stock(
    db: Session,
    mappings: Sequence[SupplierVariant],
    quantities_by_sv: dict[uuid.UUID, int],
    *,
    exclude_cart_session_hash: str | None = None,
) -> dict[uuid.UUID, InventoryBalance]:
    """Acquire sorted FOR UPDATE balance locks and verify batch stock availability once."""
    if not mappings:
        return {}
    sorted_sv_ids = sorted({sv.id for sv in mappings})
    balances = {
        bal.supplier_variant_id: bal
        for bal in db.scalars(
            select(InventoryBalance)
            .where(InventoryBalance.supplier_variant_id.in_(sorted_sv_ids))
            .order_by(InventoryBalance.supplier_variant_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    }
    for sv_id in sorted_sv_ids:
        if sv_id not in balances:
            raise InsufficientStockError(f"No physical stock for supplier variant {sv_id}.")

    from app.models.vendor_portal import VendorStockShortage

    variant_ids = list({sv.variant_id for sv in mappings})
    open_shortages = set(
        db.execute(
            select(VendorStockShortage.vendor_id, VendorStockShortage.variant_id).where(
                VendorStockShortage.status == "open",
                VendorStockShortage.variant_id.in_(variant_ids),
            )
        ).all()
    )
    held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(
                StockReservation.supplier_variant_id,
                func.coalesce(func.sum(StockReservation.quantity), 0),
            )
            .where(
                StockReservation.supplier_variant_id.in_(sorted_sv_ids),
                holding_predicate(),
            )
            .group_by(StockReservation.supplier_variant_id)
        ).all()
    }
    now = _utcnow()
    cart_hold_filters = [
        CartHold.supplier_variant_id.in_(sorted_sv_ids),
        CartHold.expires_at > now,
    ]
    if exclude_cart_session_hash:
        cart_hold_filters.append(CartHold.session_hash != exclude_cart_session_hash)
    cart_held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(
                CartHold.supplier_variant_id,
                func.coalesce(func.sum(CartHold.quantity), 0),
            )
            .where(*cart_hold_filters)
            .group_by(CartHold.supplier_variant_id)
        ).all()
    }
    for sv in mappings:
        _check_balance_available(
            supplier_variant_id=sv.id,
            balance=balances.get(sv.id),
            has_shortage=(sv.supplier_id, sv.variant_id) in open_shortages,
            held=held_map.get(sv.id, 0) + cart_held_map.get(sv.id, 0),
            quantity=quantities_by_sv[sv.id],
        )
    return balances


def create_stock_reservations_batch(
    db: Session,
    requests: Sequence[tuple[SupplierVariant, object, int, str | None]],
) -> list[StockReservation]:
    """Hold reservations and allocate acquisitions in batched SQL round-trips."""
    if not requests:
        return []
    cleaned_requests = [
        (sv, line, qty, key.strip() if key and key.strip() else None)
        for sv, line, qty, key in requests
    ]
    idemp_keys = [key for _sv, _line, _qty, key in cleaned_requests if key]
    existing_by_key = (
        {
            r.idempotency_key: r
            for r in db.scalars(
                select(StockReservation).where(
                    StockReservation.idempotency_key.in_(idemp_keys),
                    StockReservation.stage.in_(OPEN_RESERVATION_STAGES),
                )
            )
        }
        if idemp_keys
        else {}
    )

    reservations: list[StockReservation] = []
    pending: list[tuple[StockReservation, SupplierVariant, object]] = []
    for sv, line, qty, clean_idemp in cleaned_requests:
        if qty <= 0:
            raise ValueError(f"Reservation quantity must be strictly positive, got {qty}")
        if clean_idemp and clean_idemp in existing_by_key:
            reservations.append(existing_by_key[clean_idemp])
            continue
        res = StockReservation(
            supplier_variant_id=sv.id,
            order_line_id=line.id,
            quantity=qty,
            stage="held",
            idempotency_key=clean_idemp,
        )
        reservations.append(res)
        pending.append((res, sv, line))

    if not pending:
        return reservations

    db.add_all([res for res, _sv, _line in pending])
    db.flush()

    allocatable = [(res, sv, line) for res, sv, line in pending if sv.supplier_cost_minor is not None]
    if allocatable:
        from app.models.owned_stock import OwnedStockLot
        from app.models.supplier_finance import SupplierAgreement
        from app.services.stock_ownership import allocate_acquisition

        supplier_ids = list({sv.supplier_id for _res, sv, _line in allocatable})
        agreements_by_supplier: dict[uuid.UUID, SupplierAgreement] = {}
        for agr in db.scalars(
            select(SupplierAgreement)
            .where(
                SupplierAgreement.supplier_id.in_(supplier_ids),
                SupplierAgreement.is_active.is_(True),
            )
            .order_by(SupplierAgreement.created_at.desc())
        ):
            agreements_by_supplier.setdefault(agr.supplier_id, agr)

        alloc_sv_ids = list({sv.id for _res, sv, _line in allocatable})
        lots_by_sv: dict[uuid.UUID, list[OwnedStockLot]] = {}
        for lot in db.scalars(
            select(OwnedStockLot)
            .where(
                OwnedStockLot.supplier_variant_id.in_(alloc_sv_ids),
                OwnedStockLot.remaining_quantity > 0,
            )
            .order_by(OwnedStockLot.created_at, OwnedStockLot.id)
            .with_for_update()
        ):
            lots_by_sv.setdefault(lot.supplier_variant_id, []).append(lot)

        for res, sv, line in allocatable:
            allocate_acquisition(
                db,
                res,
                line=line,
                mapping=sv,
                agreement=agreements_by_supplier.get(sv.supplier_id),
                agreement_loaded=True,
                lots=lots_by_sv.get(sv.id, []),
                flush=False,
            )
        db.flush()

    return reservations


def transition_reservation_stage(
    db: Session,
    *,
    reservation_id: uuid.UUID,
    new_stage: str,
    actor_user_id: uuid.UUID | None = None,
    notes: str | None = None,
) -> StockReservation:
    """
    Advance a reservation through its lifecycle stages.

    When transitioning to 'dispatched':
    - Physical on_hand is decremented atomically via adjust_inventory.
    - A StockEvent is appended in the same transaction.
    - The sellable hold is consumed in that transaction.
    Delivery marks the reservation fulfilled without another physical movement.
    """
    if new_stage not in ALLOWED_RESERVATION_STAGES:
        raise ValueError(f"Invalid stage {new_stage!r}")

    reservation = db.scalar(select(StockReservation).where(StockReservation.id == reservation_id)
                            .with_for_update().execution_options(populate_existing=True))
    if reservation is None:
        raise ValueError(f"StockReservation not found for id {reservation_id}")

    if reservation.stage in TERMINAL_RESERVATION_STAGES:
        if new_stage != reservation.stage:
            raise InvalidReservationTransitionError(
                f"Cannot transition reservation {reservation_id} from terminal stage "
                f"{reservation.stage!r} to {new_stage!r}."
            )
        return reservation

    if new_stage == reservation.stage:
        return reservation
    permitted = {
        'held': {'confirmed', 'cancelled'},
        'confirmed': {'dispatched', 'cancelled'},
        'dispatched': {'fulfilled', 'returned'},
    }
    if new_stage not in permitted.get(reservation.stage, set()):
        raise InvalidReservationTransitionError(
            f"Cannot transition reservation {reservation_id} from {reservation.stage!r} to {new_stage!r}.")
    if reservation.legacy_stock_hold and new_stage in {'fulfilled', 'returned'}:
        raise InvalidReservationTransitionError('Legacy dispatched stock requires reconciliation first.')

    now = _utcnow()

    if new_stage == "confirmed":
        reservation.supplier_accepted_at = now
    elif new_stage == "dispatched":
        balance = db.get(InventoryBalance, reservation.supplier_variant_id)
        if balance is None or balance.on_hand < reservation.quantity:
            raise InsufficientStockError('Physical stock is insufficient for dispatch.')
        adjust_inventory(
            db, supplier_variant_id=reservation.supplier_variant_id,
            actor_user_id=actor_user_id, new_on_hand=balance.on_hand - reservation.quantity,
            reason='dispatch', expected_version=balance.version,
            notes=notes or f'Dispatch of reservation {reservation.id}',
            releasing_reservation_id=reservation.id,
            source_ref=f'dispatch:{reservation.id}',
        )
    elif new_stage == "fulfilled":
        reservation.closed_at = now
    elif new_stage in ("cancelled", "returned"):
        reservation.closed_at = now
        if new_stage == 'cancelled':
            # Restore owned-lot availability under the same lock used by checkout.
            db.scalar(select(InventoryBalance).where(
                InventoryBalance.supplier_variant_id == reservation.supplier_variant_id).with_for_update())
            from app.services.stock_ownership import release_owned_allocation
            release_owned_allocation(db, reservation)

    reservation.stage = new_stage
    db.flush()

    return reservation
