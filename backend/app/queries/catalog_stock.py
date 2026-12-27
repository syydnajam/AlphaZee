"""Public eligibility exposes no supplier information; owner holds are explicit."""
from datetime import datetime, timezone

from sqlalchemy import func, select
from app.models.catalog import AvailabilityStatus, Variant
from app.models.inventory import CartHold, InventoryBalance, StockReservation, SupplierVariant
from app.models.orders import Order, OrderLine
from app.models.suppliers import Supplier
from app.queries.stock_rules import holding_predicate
from app.services.stock_safety import shortage_predicate, has_open_shortage


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def compute_stock_status(available: int, cart_held: int, *, eligible: bool) -> tuple[str, int | None, bool]:
    """Compute public-safe stock_status, low_stock_count (<=5 only), and cart_held_any."""
    if not eligible:
        return "out_of_stock", None, False
    cart_held_any = cart_held > 0
    if available >= 6:
        return "in_stock", None, cart_held_any
    if 2 <= available <= 5:
        return "low_stock", available, cart_held_any
    if available == 1:
        return "last_piece", 1, cart_held_any
    if cart_held > 0:
        return "held_in_carts", None, True
    return "out_of_stock", None, False


def public_variant_stock_details(db, variants) -> dict[int, dict]:
    """Return public-safe availability and stock status details per variant_id."""
    ids = [v.id for v in variants]
    if not ids:
        return {}
    now = _utcnow()
    active_sv_ids = select(SupplierVariant.id).where(
        SupplierVariant.variant_id.in_(ids),
        SupplierVariant.active.is_(True),
    )
    held = (
        select(
            StockReservation.supplier_variant_id.label('sv_id'),
            func.sum(StockReservation.quantity).label('quantity'),
        )
        .where(
            StockReservation.supplier_variant_id.in_(active_sv_ids),
            holding_predicate(),
        )
        .group_by(StockReservation.supplier_variant_id)
        .subquery()
    )
    cart_held = (
        select(
            CartHold.supplier_variant_id.label('sv_id'),
            func.sum(CartHold.quantity).label('quantity'),
        )
        .where(
            CartHold.supplier_variant_id.in_(active_sv_ids),
            CartHold.expires_at > now,
        )
        .group_by(CartHold.supplier_variant_id)
        .subquery()
    )
    rows = db.execute(
        select(
            SupplierVariant.variant_id,
            InventoryBalance.on_hand,
            func.coalesce(held.c.quantity, 0).label('order_held'),
            func.coalesce(cart_held.c.quantity, 0).label('cart_held'),
        )
        .join(Supplier, Supplier.id == SupplierVariant.supplier_id)
        .join(InventoryBalance, InventoryBalance.supplier_variant_id == SupplierVariant.id)
        .outerjoin(held, held.c.sv_id == SupplierVariant.id)
        .outerjoin(cart_held, cart_held.c.sv_id == SupplierVariant.id)
        .where(
            SupplierVariant.variant_id.in_(ids),
            SupplierVariant.active.is_(True),
            Supplier.status == 'active',
            SupplierVariant.supplier_cost_minor.is_not(None),
            SupplierVariant.supplier_cost_minor >= 0,
            ~shortage_predicate(SupplierVariant.id),
            InventoryBalance.ownership_review_required.is_(False),
        )
    ).all()
    by_variant: dict[int, tuple[int, int, int]] = {
        vid: (int(on_hand or 0), int(oh or 0), int(ch or 0))
        for vid, on_hand, oh, ch in rows
    }
    details: dict[int, dict] = {}
    for v in variants:
        if v.availability != AvailabilityStatus.AVAILABLE:
            details[v.id] = {
                'availability': v.availability.value,
                'stock_status': 'out_of_stock',
                'low_stock_count': None,
                'cart_held_any': False,
            }
            continue
        is_sellable_meta = bool(v.is_active and v.price_minor is not None)
        stock_row = by_variant.get(v.id)
        if not is_sellable_meta or stock_row is None:
            details[v.id] = {
                'availability': 'unavailable',
                'stock_status': 'out_of_stock',
                'low_stock_count': None,
                'cart_held_any': False,
            }
            continue
        on_hand, oh, ch = stock_row
        avail_qty = max(0, on_hand - oh - ch)
        stock_status, low_stock_count, cart_held_any = compute_stock_status(
            avail_qty, ch, eligible=True
        )
        details[v.id] = {
            'availability': 'available' if avail_qty > 0 else 'unavailable',
            'stock_status': stock_status,
            'low_stock_count': low_stock_count,
            'cart_held_any': cart_held_any,
        }
    return details


def public_availability(db, variants):
    details = public_variant_stock_details(db, variants)
    return {vid: info['availability'] for vid, info in details.items()}


def hold_details(db, supplier_variant_id, page=1, page_size=20):
    if db.get(SupplierVariant, supplier_variant_id) is None: return None
    # Every stock writer takes this balance lock exclusively. A share lock keeps
    # the aggregate and paginated breakdown consistent throughout this response.
    balance = db.scalar(select(InventoryBalance).where(InventoryBalance.supplier_variant_id == supplier_variant_id)
                        .with_for_update(read=True).execution_options(populate_existing=True))
    predicate = [StockReservation.supplier_variant_id == supplier_variant_id, holding_predicate()]
    held, count = db.execute(select(func.coalesce(func.sum(StockReservation.quantity), 0), func.count()).where(*predicate)).one()
    rows = db.execute(select(StockReservation, Order.id, Order.order_number, Order.order_status)
        .outerjoin(OrderLine, OrderLine.id == StockReservation.order_line_id).outerjoin(Order, Order.id == OrderLine.order_id)
        .where(*predicate).order_by(StockReservation.created_at, StockReservation.id).offset((page-1)*page_size).limit(page_size)).all()
    physical = balance.on_hand if balance else 0
    return {'supplier_variant_id': supplier_variant_id, 'physical_on_hand': physical, 'held_reservations': held,
            'ownership_review_required': bool(balance and balance.ownership_review_required),
            'available_to_sell': 0 if has_open_shortage(db, supplier_variant_id) or (balance and balance.ownership_review_required) else max(0, physical-held), 'version': balance.version if balance else None,
            'total': count, 'page': page, 'page_size': page_size,
            'holds': [{'reservation_id': r.id, 'order_line_id': r.order_line_id, 'quantity': r.quantity,
                       'stage': r.stage, 'legacy_stock_hold': r.legacy_stock_hold, 'created_at': r.created_at,
                       'order_id': order_id, 'order_number': number, 'order_status': state,
                       'order_link': f'/admin/orders?order_id={order_id}' if order_id else None}
                      for r, order_id, number, state in rows]}


def variant_stock(db, identifier):
    variant = db.get(Variant, identifier)
    if variant is None: return None
    mappings = list(db.scalars(select(SupplierVariant).where(SupplierVariant.variant_id == identifier).order_by(SupplierVariant.id)))
    details = [{ 'supplier_id': link.supplier_id, 'supplier_name': link.supplier.name,
                 'supplier_status': link.supplier.status, 'supplier_cost_minor': link.supplier_cost_minor,
                 'active': link.active, **hold_details(db, link.id)} for link in mappings]
    sv = next((link for link in mappings if link.active), None)
    result = {'variant_id': identifier, 'owner_availability': variant.availability.value,
              'public_availability': public_availability(db, [variant])[identifier], 'mapping': None,
              'historical_mappings': [item for item in details if not item['active']]}
    reasons = []
    if not variant.is_active: reasons.append('Activate the variant')
    if variant.price_minor is None: reasons.append('Set a retail price')
    if variant.availability != AvailabilityStatus.AVAILABLE: reasons.append('Set owner availability to Available')
    if not sv: reasons.append('Choose an active supplier and wholesale cost')
    else:
        result['mapping'] = next(item for item in details if item['active'])
        if sv.supplier.status != 'active': reasons.append('Choose an active supplier')
        if sv.supplier_cost_minor is None: reasons.append('Set a wholesale cost')
        if result['mapping']['ownership_review_required']: reasons.append('Review the ownership of legacy returned inventory')
        if result['mapping']['available_to_sell'] <= 0: reasons.append('Receive stock or review current holds')
    product = variant.product
    if product.status != 'published' or (product.collection_id is not None and (not product.collection or not product.collection.is_active)):
        reasons.append('Publish in an active collection before selling')
    result['readiness_reasons'] = reasons
    return result
