"""
orders.py — Service layer for order placement, snapshotting, stock reservation coordination, and payment verification.

Coordinates:
- Authoritative backend pricing & snapshotting (title, SKU, options, retail price, wholesale cost).
- Atomic stock reservation holds on order placement (rolling back on insufficient stock).
- Bank transfer receipt verification.
- Order cancellation (immediate release of held stock).
- Order delivery / fulfillment after the dispatch stock movement.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Sequence

from sqlalchemy import delete, select
from sqlalchemy.orm import Session, joinedload

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import CartHold, StockReservation, SupplierVariant
from app.models.orders import (
    ALLOWED_PAYMENT_METHODS,
    Order,
    OrderLine,
    PaymentReceipt,
    normalize_pakistan_phone,
)
from app.models.promotions import Coupon
from app.services.checkout_attempts import fingerprint_order, lock_checkout_attempt, require_open_checkout_attempt
from app.config import settings
from app.queries.reservations import (
    InsufficientStockError,
    create_stock_reservations_batch,
    transition_reservation_stage,
    validate_and_lock_batch_stock,
)


from app.services.promotions import record_coupon_usage, release_coupon_usage, validate_coupon


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _locked_order(db: Session, order_id: uuid.UUID) -> Order:
    order = db.scalar(select(Order).where(Order.id == order_id).with_for_update()
                      .execution_options(populate_existing=True))
    if order is None:
        raise ValueError(f'Order {order_id} not found.')
    return order


@dataclass(frozen=True)
class OrderItemDTO:
    variant_id: int
    quantity: int


@dataclass(frozen=True)
class CreateOrderDTO:
    customer_name: str
    customer_phone: str
    shipping_address_line1: str
    shipping_city: str
    shipping_province: str
    payment_method: str
    items: list[OrderItemDTO]
    customer_email: str | None = None
    shipping_address_line2: str | None = None
    shipping_postal_code: str | None = None
    shipping_fee_minor: int = 0
    coupon_code: str | None = None
    utm_source: str | None = None
    utm_medium: str | None = None
    utm_campaign: str | None = None
    customer_notes: str | None = None
    idempotency_key: str | None = None
    checkout_session_hash: str | None = None
    expected_total_minor: int | None = None
    account_password: str | None = None
    authenticated_customer_id: uuid.UUID | None = None
    cart_session_hash: str | None = None


class CheckoutAttemptConflict(ValueError):
    """A key belongs to another checkout session or another request body."""


def generate_order_number() -> str:
    """Generate a clean human-readable order number with date prefix (e.g. AZ-20261011-A1B2C3)."""
    date_str = _utcnow().strftime("%Y%m%d")
    unique_suffix = uuid.uuid4().hex[:6].upper()
    return f"AZ-{date_str}-{unique_suffix}"


def place_order(db: Session, order_data: CreateOrderDTO) -> Order:
    """
    Atomically place an order:
    1. Checks idempotency_key to prevent duplicate order submissions.
    2. Validates and normalizes customer data.
    3. Recalculates authoritative prices from the catalog database in batch.
    4. Validates coupons, shipping, and locks/validates inventory balances in sorted order.
    5. Creates immutable Order and OrderLine snapshots plus batched stock reservations.
    """
    clean_idemp = (
        order_data.idempotency_key.strip()
        if order_data.idempotency_key and order_data.idempotency_key.strip()
        else None
    )

    fingerprint = fingerprint_order(order_data) if clean_idemp else None
    if clean_idemp:
        # Transaction-scoped across every API worker. The second request waits
        # until the first commits, then reads the authoritative order row.
        lock_checkout_attempt(db, clean_idemp)
        existing_order = db.scalars(
            select(Order).where(Order.idempotency_key == clean_idemp)
        ).first()
        if existing_order is not None:
            if (not order_data.checkout_session_hash or
                    existing_order.checkout_session_hash != order_data.checkout_session_hash or
                    existing_order.request_fingerprint != fingerprint):
                raise CheckoutAttemptConflict('Checkout attempt conflicts with an existing submission.')
            return existing_order
        require_open_checkout_attempt(db, clean_idemp, order_data.checkout_session_hash)
    if not order_data.items:
        raise ValueError("Order must contain at least one item.")

    if order_data.payment_method == 'easypaisa':
        from app.services.store_settings import get_or_create_store_settings, is_easypaisa_configured
        ep_settings = get_or_create_store_settings(db)
        if not is_easypaisa_configured(ep_settings):
            raise ValueError('EasyPaisa payment is currently unavailable. Choose another payment method.')
        ep_account_title = ep_settings.easypaisa_account_title.strip()
        ep_account_number = normalize_pakistan_phone(ep_settings.easypaisa_account_number)
    else:
        ep_account_title = None
        ep_account_number = None
        if order_data.payment_method not in settings.permitted_payment_methods:
            raise ValueError(
                'Bank transfer is unavailable until valid bank account details are configured.'
                if order_data.payment_method == 'bank_transfer' else
                f"Invalid payment method {order_data.payment_method!r}."
            )

    clean_phone = normalize_pakistan_phone(order_data.customer_phone)

    # 1. Pre-validate all items and resolve catalog & supplier linkages in batch
    line_preparations = []
    subtotal_minor = 0

    quantities = {}
    for item in order_data.items:
        quantities[item.variant_id] = quantities.get(item.variant_id, 0) + item.quantity

    sorted_variant_ids = sorted(quantities.keys())
    for variant_id in sorted_variant_ids:
        quantity = quantities[variant_id]
        if quantity <= 0:
            raise ValueError(f"Item quantity must be strictly positive, got {quantity}")

    # Lock catalog rows in deterministic sorted order with FOR SHARE to avoid deadlocks
    # while still blocking concurrent owner lifecycle/price mutations.
    variants_by_id = {
        v.id: v
        for v in db.scalars(
            select(Variant)
            .where(Variant.id.in_(sorted_variant_ids))
            .order_by(Variant.id)
            .with_for_update(read=True)
            .execution_options(populate_existing=True)
        )
    }
    product_ids = sorted({v.product_id for v in variants_by_id.values()})
    products_by_id = (
        {
            p.id: p
            for p in db.scalars(
                select(Product)
                .where(Product.id.in_(product_ids))
                .order_by(Product.id)
                .with_for_update(read=True)
                .execution_options(populate_existing=True)
            )
        }
        if product_ids
        else {}
    )
    collection_ids = sorted({p.collection_id for p in products_by_id.values() if p.collection_id is not None})
    collections_by_id = (
        {
            c.id: c
            for c in db.scalars(
                select(Collection)
                .where(Collection.id.in_(collection_ids))
                .order_by(Collection.id)
                .with_for_update(read=True)
                .execution_options(populate_existing=True)
            )
        }
        if collection_ids
        else {}
    )
    active_sv_by_variant = {
        sv.variant_id: sv
        for sv in db.scalars(
            select(SupplierVariant)
            .options(joinedload(SupplierVariant.supplier))
            .where(
                SupplierVariant.variant_id.in_(sorted_variant_ids),
                SupplierVariant.active.is_(True),
            )
        )
    }

    for variant_id in sorted_variant_ids:
        quantity = quantities[variant_id]
        variant = variants_by_id.get(variant_id)
        if variant is None:
            raise ValueError(f"Variant id {variant_id} not found in catalog.")

        product = products_by_id.get(variant.product_id)
        collection = collections_by_id.get(product.collection_id) if product and product.collection_id else None
        if (
            product is None
            or product.status != 'published'
            or not product.is_active
            or (product.collection_id is not None and (collection is None or not collection.is_active))
            or variant.price_minor is None
        ):
            raise ValueError('This product is no longer available for new orders.')

        if not variant.is_active or variant.availability != AvailabilityStatus.AVAILABLE:
            raise ValueError(
                f"Variant SKU {variant.sku!r} is not currently available for purchase."
            )

        active_sv = active_sv_by_variant.get(variant.id)
        if active_sv is None:
            raise ValueError(
                f"No active supplier configured for variant SKU {variant.sku!r}."
            )

        if active_sv.supplier.status != 'active' or active_sv.supplier_cost_minor is None:
            raise ValueError('This variant requires an active supplier and wholesale cost before purchase.')
        unit_price_minor = variant.price_minor
        unit_cost_minor = active_sv.supplier_cost_minor
        line_total_minor = unit_price_minor * quantity
        subtotal_minor += line_total_minor

        line_preparations.append(
            {
                "variant": variant,
                "product": product,
                "active_sv": active_sv,
                "quantity": quantity,
                "unit_price_minor": unit_price_minor,
                "unit_cost_minor": unit_cost_minor,
                "line_total_minor": line_total_minor,
            }
        )

    # 2. Validate Coupon and Calculate Discount
    from app.services.shipping import quote_shipping
    shipping_fee_minor, shipping_rule_snapshot = quote_shipping(
        db, subtotal_minor, order_data.shipping_city.strip(), order_data.shipping_province.strip())
    discount_amount_minor = 0
    applied_coupon_code = None

    if order_data.coupon_code:
        db.scalars(select(Coupon).where(Coupon.code == order_data.coupon_code.strip().upper()).with_for_update()).first()
        coupon_res = validate_coupon(
            db,
            code=order_data.coupon_code,
            subtotal_minor=subtotal_minor,
            shipping_fee_minor=shipping_fee_minor,
        )
        discount_amount_minor = coupon_res.discount_amount_minor
        applied_coupon_code = coupon_res.code
        shipping_rule_snapshot = {**shipping_rule_snapshot,
                                  'shipping_discount_minor': discount_amount_minor if coupon_res.is_free_shipping else 0}
        record_coupon_usage(db, coupon_res.code)

    # Lock every shared balance in a stable sorted order and verify availability once before creating order lines.
    quantities_by_sv: dict[uuid.UUID, int] = {}
    for prep in line_preparations:
        sv_id = prep["active_sv"].id
        quantities_by_sv[sv_id] = quantities_by_sv.get(sv_id, 0) + prep["quantity"]
    validate_and_lock_batch_stock(
        db,
        [prep["active_sv"] for prep in line_preparations],
        quantities_by_sv,
        exclude_cart_session_hash=order_data.cart_session_hash,
    )

    total_minor = max(0, subtotal_minor - discount_amount_minor + shipping_fee_minor)
    if order_data.expected_total_minor is not None and total_minor != order_data.expected_total_minor:
        raise ValueError('Order total changed. Review a fresh delivery quote before confirming.')

    # 3. Create / Update Customer Profile & Create Order Header
    placed_at = _utcnow()
    if order_data.authenticated_customer_id is not None or order_data.account_password is not None:
        from app.services.customer_portal import register_or_verify_checkout_customer
        customer_id = register_or_verify_checkout_customer(
            db,
            authenticated_customer_id=order_data.authenticated_customer_id,
            phone=clean_phone,
            full_name=order_data.customer_name,
            email=order_data.customer_email,
            password=order_data.account_password,
            address_line1=order_data.shipping_address_line1,
            address_line2=order_data.shipping_address_line2,
            city=order_data.shipping_city,
            province=order_data.shipping_province,
            postal_code=order_data.shipping_postal_code,
            delivery_instructions=order_data.customer_notes,
            placed_at=placed_at,
            utm_source=order_data.utm_source,
        )
    else:
        from app.services.customers import upsert_customer_from_order
        customer_id = upsert_customer_from_order(
            db,
            phone=clean_phone,
            full_name=order_data.customer_name,
            email=order_data.customer_email,
            address_line1=order_data.shipping_address_line1,
            address_line2=order_data.shipping_address_line2,
            city=order_data.shipping_city,
            province=order_data.shipping_province,
            postal_code=order_data.shipping_postal_code,
            placed_at=placed_at,
            utm_source=order_data.utm_source,
        )
    order = Order(
        order_number=generate_order_number(),
        customer_id=customer_id,
        customer_name=order_data.customer_name.strip(),
        customer_phone=clean_phone,
        customer_email=order_data.customer_email.strip() if order_data.customer_email else None,
        shipping_address_line1=order_data.shipping_address_line1.strip(),
        shipping_address_line2=order_data.shipping_address_line2.strip() if order_data.shipping_address_line2 else None,
        shipping_city=order_data.shipping_city.strip(),
        shipping_province=order_data.shipping_province.strip(),
        shipping_postal_code=order_data.shipping_postal_code.strip() if order_data.shipping_postal_code else None,
        payment_method=order_data.payment_method,
        payment_status="pending",
        order_status="placed",
        placed_at=placed_at,
        unconfirmed_hold_expires_at=(placed_at + timedelta(hours=settings.order_hold_review_hours)
                                    if order_data.payment_method in ('bank_transfer', 'easypaisa') else None),
        payment_bank_name_snapshot='EasyPaisa' if order_data.payment_method == 'easypaisa' else None,
        payment_account_title_snapshot=ep_account_title,
        payment_account_number_snapshot=ep_account_number,
        subtotal_minor=subtotal_minor,
        discount_amount_minor=discount_amount_minor,
        coupon_code_snapshot=applied_coupon_code,
        shipping_fee_minor=shipping_fee_minor,
        shipping_rule_snapshot=shipping_rule_snapshot,
        total_minor=total_minor,
        utm_source=order_data.utm_source.strip() if order_data.utm_source else None,
        utm_medium=order_data.utm_medium.strip() if order_data.utm_medium else None,
        utm_campaign=order_data.utm_campaign.strip() if order_data.utm_campaign else None,
        customer_notes=order_data.customer_notes.strip() if order_data.customer_notes else None,
        payment_deadline_at=None,
        idempotency_key=clean_idemp,
        checkout_session_hash=order_data.checkout_session_hash,
        request_fingerprint=fingerprint,
    )
    db.add(order)
    db.flush()

    # 4. Batch-create Order Lines & Hold Stock Reservations
    order_lines: list[OrderLine] = []
    for prep in line_preparations:
        variant = prep["variant"]
        product = prep["product"]
        order_lines.append(
            OrderLine(
                order_id=order.id,
                variant_id=variant.id,
                product_title_snapshot=product.title,
                variant_sku_snapshot=variant.sku,
                variant_size_snapshot=variant.size,
                variant_color_snapshot=variant.color,
                unit_price_minor=prep["unit_price_minor"],
                unit_cost_minor=prep["unit_cost_minor"],
                quantity=prep["quantity"],
                line_total_minor=prep["line_total_minor"],
            )
        )
    db.add_all(order_lines)
    db.flush()

    reservation_requests = [
        (
            prep["active_sv"],
            line,
            prep["quantity"],
            f"{clean_idemp}:{prep['variant'].id}" if clean_idemp else None,
        )
        for prep, line in zip(line_preparations, order_lines)
    ]
    create_stock_reservations_batch(db, reservation_requests)
    if order_data.cart_session_hash:
        db.execute(
            delete(CartHold).where(
                CartHold.session_hash == order_data.cart_session_hash,
                CartHold.supplier_variant_id.in_(list(quantities_by_sv.keys())),
            )
        )
    order._newly_placed = True
    return order


def upload_payment_receipt(
    db: Session,
    *,
    order_id: uuid.UUID,
    receipt_image_url: str,
    bank_reference: str | None = None,
    sender_name: str | None = None,
    sender_account: str | None = None,
    sender_note: str | None = None,
    max_receipts: int | None = None,
) -> PaymentReceipt:
    """Record an uploaded bank transfer or EasyPaisa payment receipt screenshot for an order."""
    order = _locked_order(db, order_id)
    clean_url = receipt_image_url.strip()
    clean_reference = (bank_reference or '').strip() or None
    clean_sender_name = (sender_name or '').strip() or None
    clean_sender_account = (sender_account or '').strip() or None
    clean_sender_note = (sender_note or '').strip() or None

    existing = db.scalars(select(PaymentReceipt).where(
        PaymentReceipt.order_id == order.id,
        PaymentReceipt.receipt_image_url == clean_url,
        PaymentReceipt.bank_reference == clean_reference,
    ).order_by(PaymentReceipt.id).limit(1)).first()
    if existing is not None:
        return existing
    if max_receipts and db.scalar(select(PaymentReceipt.id).where(PaymentReceipt.order_id == order.id)
                                 .order_by(PaymentReceipt.id).offset(max_receipts - 1).limit(1)) is not None:
        raise ValueError('This order has reached its payment proof limit. Contact AlphaZee to add more evidence.')
    if order.payment_method not in ('bank_transfer', 'easypaisa') or order.payment_status != 'pending' or order.order_status in ('cancelled', 'delivered', 'rto'):
        raise ValueError('Payment proof can only be submitted for an active pending prepaid order.')
    if order.payment_method == 'bank_transfer' and order.payment_instructions_sent_at is None:
        raise ValueError('Payment proof can be submitted only after bank instructions are sent for an active order.')
    if order.payment_method == 'easypaisa':
        if not clean_reference or len(clean_reference) < 4:
            raise ValueError('Enter your EasyPaisa Transaction ID (TID) to submit payment proof.')
        if not clean_sender_name or len(clean_sender_name) < 2:
            raise ValueError('Enter the sender full name used for the EasyPaisa transfer.')
        if not clean_sender_account or len(clean_sender_account) < 3:
            raise ValueError('Enter the sender EasyPaisa account name or mobile number.')
        if order.payment_review_status == 'required':
            order.payment_review_status = 'none'
            order.payment_review_note = None
    elif order.payment_deadline_at and order.payment_deadline_at < _utcnow() and order.payment_review_status == 'none':
        order.payment_review_status = 'required'
        order.payment_review_started_at = _utcnow()

    now = _utcnow()
    receipt = PaymentReceipt(
        order_id=order.id,
        receipt_image_url=clean_url,
        bank_reference=clean_reference,
        sender_name=clean_sender_name,
        sender_account=clean_sender_account,
        sender_note=clean_sender_note,
        amount_claimed_minor=order.total_minor,
        evidence_expires_at=now + timedelta(days=5),
    )
    db.add(receipt)
    db.flush()
    return receipt


def verify_bank_payment(
    db: Session,
    *,
    order_id: uuid.UUID,
    verified_by_user_id: uuid.UUID,
    receipt_id: uuid.UUID | None = None,
    allow_review: bool = False,
    confirm_order: bool = False,
) -> Order:
    """
    Owner confirms cleared funds in AlphaZee's bank or EasyPaisa account.
    Marks payment as verified; optionally advances a placed order to confirmed in the same transaction.
    """
    order = _locked_order(db, order_id)
    if order.payment_method not in ('bank_transfer', 'easypaisa') or order.order_status in ('cancelled', 'delivered', 'rto'):
        raise ValueError('Payment can only be verified for an active bank transfer or EasyPaisa order.')
    if order.payment_method == 'bank_transfer' and not allow_review and (
        order.payment_review_status == 'required' or
        (order.payment_deadline_at and order.payment_deadline_at <= _utcnow())
    ):
        raise ValueError('Resolve the expired payment review before verifying funds.')
    if order.payment_status == 'verified':
        if confirm_order and order.order_status == 'placed':
            confirm_supplier_acceptance(db, order_id=order.id)
        return order
    if order.payment_status != 'pending':
        raise ValueError(f'Cannot verify payment in status {order.payment_status!r}.')

    now = _utcnow()
    if receipt_id:
        receipt = db.get(PaymentReceipt, receipt_id)
        if receipt is None or receipt.order_id != order.id:
            raise ValueError('Receipt does not belong to this order.')
        receipt.verified_at = now
        receipt.verified_by_user_id = verified_by_user_id
    elif order.payment_method == 'easypaisa' and order.receipts:
        latest = sorted(order.receipts, key=lambda r: r.uploaded_at, reverse=True)[0]
        latest.verified_at = now
        latest.verified_by_user_id = verified_by_user_id

    order.payment_status = 'verified'
    order.payment_verified_at = now
    order.payment_verified_by_user_id = verified_by_user_id
    if order.payment_method == 'easypaisa':
        order.payment_review_status = 'resolved_paid'
        order.payment_reviewed_at = now
        order.payment_reviewed_by_user_id = verified_by_user_id

    db.flush()
    if confirm_order and order.order_status == 'placed':
        confirm_supplier_acceptance(db, order_id=order.id)
    return order


def reject_easypaisa_payment(
    db: Session,
    *,
    order_id: uuid.UUID,
    actor_user_id: uuid.UUID,
    action: str,
    reason: str,
    receipt_id: uuid.UUID | None = None,
) -> Order:
    """Reject an EasyPaisa payment proof: either request re-upload or cancel the order and release stock."""
    if action not in {'request_reupload', 'cancel_order'}:
        raise ValueError("Choose 'request_reupload' or 'cancel_order'.")
    clean_reason = (reason or '').strip()
    if len(clean_reason) < 3:
        raise ValueError('Provide a short reason (at least 3 characters) for rejecting the payment proof.')

    order = _locked_order(db, order_id)
    if order.payment_method != 'easypaisa':
        raise ValueError('Payment proof rejection is only applicable to EasyPaisa orders.')
    if order.order_status in ('cancelled', 'delivered', 'rto'):
        raise ValueError(f"Cannot reject payment proof for order in '{order.order_status}' status.")
    if order.payment_status != 'pending':
        raise ValueError(f"Cannot reject payment in status '{order.payment_status}'.")

    now = _utcnow()
    target_receipt = None
    if receipt_id:
        target_receipt = db.get(PaymentReceipt, receipt_id)
        if target_receipt is None or target_receipt.order_id != order.id:
            raise ValueError('Receipt does not belong to this order.')
    elif order.receipts:
        unrejected = [r for r in order.receipts if r.rejected_at is None]
        pool = unrejected or list(order.receipts)
        target_receipt = sorted(pool, key=lambda r: r.uploaded_at, reverse=True)[0]

    if target_receipt is not None:
        target_receipt.rejected_at = now
        target_receipt.rejected_by_user_id = actor_user_id
        target_receipt.rejection_reason = clean_reason[:300]

    order.payment_reviewed_at = now
    order.payment_reviewed_by_user_id = actor_user_id
    order.payment_review_note = clean_reason[:500]

    if action == 'request_reupload':
        order.payment_review_status = 'required'
        order.payment_review_started_at = order.payment_review_started_at or now
        db.flush()
        return order

    order.payment_status = 'failed'
    order.payment_review_status = 'released_unpaid'
    cancel_order(db, order_id=order.id, reason=clean_reason, review_release=True)
    db.flush()
    return order


def confirm_supplier_acceptance(
    db: Session,
    *,
    order_id: uuid.UUID,
    supplier_notes: str | None = None,
) -> Order:
    """
    Confirm operational supplier acceptance and readiness to fulfill.
    Advances order_status to 'confirmed' and all open reservations to 'confirmed'.
    """
    order = _locked_order(db, order_id)

    if order.order_status != "placed":
        raise ValueError(f"Cannot confirm supplier acceptance for order in status '{order.order_status}'.")

    now = _utcnow()
    order.order_status = "confirmed"
    order.supplier_confirmed_at = now
    if supplier_notes:
        order.supplier_notes = supplier_notes.strip()

    # Every purchased quantity must still have a real held allocation.
    stmt = (
        select(StockReservation)
        .where(
            StockReservation.order_line_id.in_([line.id for line in order.lines if line.fulfillment_kind == 'original']),
        )
        .order_by(StockReservation.id)
        .with_for_update()
    )
    reservations = db.scalars(stmt).all()
    original_lines = [line for line in order.lines if line.fulfillment_kind == 'original']
    if not original_lines or any(sum(r.quantity for r in reservations if r.order_line_id == line.id
                                  and r.stage == 'held') != line.quantity for line in original_lines):
        raise ValueError('Supplier acceptance requires complete held allocations for every order line.')
    for res in reservations:
        if res.stage != 'held':
            continue
        transition_reservation_stage(db, reservation_id=res.id, new_stage="confirmed")

    db.flush()
    return order


def confirm_supplier_pickup(db: Session, order_id: uuid.UUID, actor_user_id=None) -> Order:
    order = _locked_order(db, order_id)
    if order.supplier_picked_up_at:
        return order
    if order.order_status != 'confirmed' or not order.supplier_confirmed_at:
        raise ValueError('Confirm supplier acceptance before recording physical pickup.')
    order.supplier_picked_up_at = _utcnow()
    from app.services.supplier_finance import post_event_liability_if_applicable
    post_event_liability_if_applicable(db, order, 'confirmed_pickup', actor_id=actor_user_id)
    db.flush()
    return order


def preview_bank_instructions(db: Session, order_id: uuid.UUID) -> dict:
    order = db.get(Order, order_id)
    if order is None or order.payment_method != 'bank_transfer':
        raise ValueError('Bank transfer order not found.')
    if order.order_status != 'confirmed' or not order.supplier_confirmed_at:
        raise ValueError('Confirm all supplier allocations before preparing payment instructions.')
    if order.payment_instructions_sent_at:
        return {'order_number': order.order_number, 'total_minor': order.total_minor,
                'bank_name': order.payment_bank_name_snapshot, 'account_title': order.payment_account_title_snapshot,
                'account_number': order.payment_account_number_snapshot, 'iban': order.payment_iban_snapshot,
                'already_sent_at': order.payment_instructions_sent_at}
    if not settings.bank_transfer_enabled:
        raise ValueError('Bank transfer account is not configured.')
    return {'order_number': order.order_number, 'total_minor': order.total_minor,
            'bank_name': settings.bank_name.strip(), 'account_title': settings.bank_account_title.strip(),
            'account_number': settings.bank_account_number.strip(), 'iban': settings.bank_iban.replace(' ', '').upper(),
            'already_sent_at': order.payment_instructions_sent_at}


def record_payment_instructions_sent(db: Session, *, order_id: uuid.UUID, actor_user_id: uuid.UUID,
                                     channel: str, reference: str) -> Order:
    """Record an owner's explicit confirmation of an external successful handoff."""
    order = _locked_order(db, order_id)
    if order.payment_method != 'bank_transfer' or order.order_status != 'confirmed' or not order.supplier_confirmed_at:
        raise ValueError('Confirm the supplier before sending bank instructions.')
    if order.payment_instructions_sent_at:
        return order  # Never extend the original payment deadline on retries/resends.
    if order.payment_status != 'pending' or order.payment_review_status != 'none':
        raise ValueError('Payment instructions cannot be sent in the current payment state.')
    if not settings.bank_transfer_enabled:
        raise ValueError('Bank transfer account is not configured.')
    clean_channel = channel.strip().lower()
    clean_reference = reference.strip()
    if clean_channel not in {'whatsapp', 'sms', 'email', 'phone', 'other'} or len(clean_reference) < 3:
        raise ValueError('Record a supported handoff channel and reference.')
    # Recheck the allocation before inviting payment.
    reservations = db.scalars(select(StockReservation).where(
        StockReservation.order_line_id.in_([line.id for line in order.lines if line.fulfillment_kind == 'original']),
        StockReservation.stage == 'confirmed').with_for_update()).all()
    original_lines = [line for line in order.lines if line.fulfillment_kind == 'original']
    if not original_lines or any(sum(r.quantity for r in reservations if r.order_line_id == line.id)
                                  != line.quantity for line in original_lines):
        raise ValueError('All order quantities must be supplier confirmed before payment instructions.')
    now = _utcnow()
    order.payment_instructions_sent_at = now
    order.payment_deadline_at = now + timedelta(hours=4)
    order.payment_instructions_channel = clean_channel
    order.payment_instructions_reference = clean_reference
    order.payment_instructions_sent_by_user_id = actor_user_id
    order.payment_bank_name_snapshot = settings.bank_name.strip()
    order.payment_account_title_snapshot = settings.bank_account_title.strip()
    order.payment_account_number_snapshot = settings.bank_account_number.strip()
    order.payment_iban_snapshot = settings.bank_iban.replace(' ', '').upper()
    db.flush()
    return order


def mark_expired_bank_orders_for_review(db: Session, *, limit: int | None = None) -> list[Order]:
    """Flag expired unpaid transfers; keep their physical stock and holds intact."""
    now = _utcnow()
    stmt = (
        select(Order)
        .where(
            Order.order_status == "confirmed",
            Order.payment_method == "bank_transfer",
            Order.payment_status == "pending",
            Order.payment_instructions_sent_at.is_not(None),
            Order.payment_deadline_at.is_not(None),
            Order.payment_deadline_at <= now,
            Order.payment_review_status == 'none',
        )
        .order_by(Order.id)
        .with_for_update(skip_locked=True)
    )
    if limit is not None:
        stmt = stmt.limit(limit)
    expired_orders = db.scalars(stmt).all()
    for order in expired_orders:
        order.payment_review_status = 'required'
        order.payment_review_started_at = now
    db.flush()
    return expired_orders


def release_expired_unconfirmed_hold(db: Session) -> uuid.UUID | None:
    """Cancel one app-created bank order with no evidence of payment or fulfillment."""
    now = _utcnow()
    reservations = select(StockReservation.id).join(OrderLine, OrderLine.id == StockReservation.order_line_id).where(
        OrderLine.order_id == Order.id,
    )
    order_id = db.scalar(select(Order.id).where(
        Order.order_status == 'placed',
        Order.payment_method == 'bank_transfer',
        Order.payment_status == 'pending',
        Order.unconfirmed_hold_expires_at <= now,
        Order.hold_released_at.is_(None),
        Order.payment_review_status == 'none',
        Order.payment_instructions_sent_at.is_(None),
        Order.payment_instructions_reference.is_(None),
        Order.payment_instructions_sent_by_user_id.is_(None),
        Order.payment_bank_name_snapshot.is_(None),
        Order.payment_account_title_snapshot.is_(None),
        Order.payment_account_number_snapshot.is_(None),
        Order.payment_iban_snapshot.is_(None),
        Order.payment_deadline_at.is_(None),
        Order.payment_verified_at.is_(None),
        Order.payment_verified_by_user_id.is_(None),
        Order.supplier_confirmed_at.is_(None),
        Order.supplier_picked_up_at.is_(None),
        ~Order.receipts.any(),
        ~Order.shipments.any(),
        reservations.where(StockReservation.stage == 'held').exists(),
        ~reservations.where(StockReservation.stage.not_in(('held', 'cancelled'))).exists(),
    ).order_by(Order.unconfirmed_hold_expires_at, Order.id).limit(1).with_for_update(skip_locked=True))
    if order_id is None:
        return None
    order = cancel_order(db, order_id=order_id)
    order.hold_released_at = now
    db.flush()
    return order_id


def resolve_payment_review(db: Session, *, order_id: uuid.UUID, actor_user_id: uuid.UUID,
                           resolution: str, note: str, funds_checked: bool) -> Order:
    order = _locked_order(db, order_id)
    if resolution not in {'payment_received', 'release_unpaid'}:
        raise ValueError('Choose payment_received or release_unpaid.')
    expected_status = 'released_unpaid' if resolution == 'release_unpaid' else 'resolved_paid'
    if (order.payment_method == 'bank_transfer' and order.payment_review_status == expected_status
            and funds_checked and order.payment_review_note == note.strip()
            and order.payment_reviewed_by_user_id == actor_user_id):
        return order
    # Owners may have shared a preview outside the app. Cancelling a confirmed
    # bank order requires a funds check, even before the recorded deadline.
    early_release = resolution == 'release_unpaid' and order.payment_review_status == 'none'
    if (order.payment_method != 'bank_transfer' or order.order_status != 'confirmed'
            or (order.payment_review_status != 'required' and not early_release)
            or not funds_checked or len(note.strip()) < 5):
        raise ValueError('Review requires a confirmed bank order, confirmed funds check, and a note.')
    if resolution == 'payment_received':
        verify_bank_payment(db, order_id=order.id, verified_by_user_id=actor_user_id, allow_review=True)
        order.payment_review_status = 'resolved_paid'
    else:
        if order.payment_status != 'pending':
            raise ValueError('Stock cannot be released for an order with verified payment.')
        if early_release:
            order.payment_review_status = 'required'
            order.payment_review_started_at = _utcnow()
            db.flush()
        cancel_order(db, order_id=order.id, review_release=True)
        order.payment_review_status = 'released_unpaid'
    order.payment_reviewed_at = _utcnow()
    order.payment_reviewed_by_user_id = actor_user_id
    order.payment_review_note = note.strip()
    db.flush()
    return order


class OrderNotCancellableError(ValueError):
    """Raised when attempting to cancel an order in a non-cancellable state (e.g. dispatched/in-transit)."""


def cancel_order(
    db: Session,
    *,
    order_id: uuid.UUID,
    reason: str | None = None,
    review_release: bool = False,
) -> Order:
    """
    Cancel an order and immediately release all held stock reservations.
    Refuses cancellation if order is already dispatched (must go through RTO flow).
    """
    order = _locked_order(db, order_id)
    if order.payment_method == 'bank_transfer':
        if order.payment_status == 'verified':
            raise OrderNotCancellableError('Verified bank payments require the refund workflow before stock release.')
        review_due = (order.order_status == 'confirmed' or order.payment_instructions_sent_at is not None
                      or order.payment_deadline_at is not None or order.payment_review_status == 'required'
                      or bool(order.receipts))
        if review_due and not review_release:
            raise OrderNotCancellableError('Bank orders with possible payment require an explicit funds review before releasing stock.')
        if review_release and order.payment_review_status != 'required':
            raise OrderNotCancellableError('Review release requires a pending payment review.')
    elif order.payment_method == 'easypaisa':
        if order.payment_status == 'verified':
            raise OrderNotCancellableError('Verified EasyPaisa payments require the refund workflow before stock release.')
        if bool(order.receipts) and order.payment_status == 'pending' and not review_release:
            raise OrderNotCancellableError('EasyPaisa orders with submitted payment proof must be rejected via payment review before releasing stock.')

    if order.order_status == "dispatched":
        raise OrderNotCancellableError(
            f"Cannot cancel order {order.order_number} in 'dispatched' status. "
            f"Parcel is in transit with courier; initiate RTO instead."
        )

    if order.order_status in ("delivered", "cancelled"):
        raise ValueError(f"Cannot cancel order in {order.order_status!r} status.")

    order.order_status = "cancelled"
    if order.coupon_code_snapshot:
        release_coupon_usage(db, order.coupon_code_snapshot)

    # Cancel all associated reservations
    stmt = (
        select(StockReservation)
        .where(
            StockReservation.order_line_id.in_([line.id for line in order.lines if line.fulfillment_kind == 'original']),
            StockReservation.stage.in_(["held", "confirmed", "dispatched"]),
        )
    ).order_by(StockReservation.supplier_variant_id, StockReservation.id)
    reservations = db.scalars(stmt).all()
    for res in reservations:
        transition_reservation_stage(db, reservation_id=res.id, new_stage="cancelled")

    db.flush()
    return order


def deliver_order(
    db: Session,
    *,
    order_id: uuid.UUID,
    actor_user_id: uuid.UUID | None = None,
) -> Order:
    """Deliver an existing allocated shipment without changing physical stock."""
    order = _locked_order(db, order_id)
    from app.models.shipments import Shipment
    from app.services.shipments import update_shipment_status
    shipment = db.scalar(select(Shipment).where(Shipment.order_id == order.id,
        Shipment.replacement_return_id.is_(None),
        Shipment.status.in_(['dispatched', 'in_transit', 'out_for_delivery']))
        .order_by(Shipment.created_at.desc()))
    if shipment is None:
        raise ValueError('Delivery requires a previously dispatched shipment with exact allocations.')
    update_shipment_status(db, shipment_id=shipment.id, status='delivered',
                           actor_user_id=actor_user_id)
    return order

