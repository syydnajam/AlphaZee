"""
Customer order routes for AlphaZee Storefront API (v1).

Handles:
- POST /api/v1/orders: Authoritative order placement and atomic stock reservations.
- POST /api/v1/orders/{order_number}/receipt: Payment proof submission for Bank Transfer orders.
- GET /api/v1/orders/{order_number}: Customer order status and tracking.
"""

from __future__ import annotations

import logging
from typing import Optional
from pydantic import BaseModel, ConfigDict, Field
from app.schemas.orders import OrderItemRequest
import uuid

logger = logging.getLogger("alphazee.orders.api")

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, object_session, selectinload

from app.database import get_db
from app.dependencies.checkout import require_checkout_enabled
from app.dependencies.auth import require_trusted_origin
from app.dependencies.customer_auth import CustomerPrincipal, optional_customer_session
from app.services.cart_holds import get_cart_session_hash
from app.services.checkout_attempts import (
    CheckoutAttemptClosed, checkout_session_hash, lock_checkout_attempt, mint_checkout_session,
    record_checkout_abandonment, require_checkout_session,
)
from app.models.orders import Order, PaymentReceipt
from app.config import settings
from app.services import cache
from app.services.payment_evidence import (
    payment_evidence_response, store_payment_evidence, validate_payment_evidence,
)
from app.upload_intake import RECEIPT_BODY_LIMIT
from app.models.catalog import Variant
from app.services.order_access import (
    consume_checkout_abandonment, exchange_access_code, issue_checkout_access,
    require_order_access, set_order_session_cookie,
)
from app.queries.reservations import InsufficientStockError
from app.schemas.catalog import CurrencyAmount
from app.schemas.orders import (
    BankInstructionsSchema,
    OrderCreateRequest,
    OrderCreateResponseSchema,
    OrderAccessExchangeRequest,
    OrderLineResponseSchema,
    OrderResponseSchema,
    PaymentReceiptResponseSchema,
    PaymentReceiptUploadRequest,
    ShipmentInfoSchema,
)
from app.schemas.returns import OrderReturnResponseSchema
from app.services.orders import (
    CreateOrderDTO,
    CheckoutAttemptConflict,
    OrderItemDTO,
    place_order,
    upload_payment_receipt,
)
from app.services.customer_portal import CustomerAccountConflictError

router = APIRouter(prefix="/orders", tags=["Storefront Orders"])


class CheckoutQuoteRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    items: list[OrderItemRequest] = Field(min_length=1, max_length=100)
    shipping_city: str = Field(min_length=2, max_length=60)
    shipping_province: str = Field(min_length=2, max_length=60)
    coupon_code: str | None = None


@router.post('/quote', dependencies=[Depends(require_checkout_enabled), Depends(require_trusted_origin)])
def checkout_quote(payload: CheckoutQuoteRequest, request: Request, db: Session = Depends(get_db)):
    from datetime import datetime, timezone
    from sqlalchemy import func
    from app.models.catalog import AvailabilityStatus, Collection, Product
    from app.models.inventory import CartHold, SupplierVariant
    from app.queries.reservations import get_inventory_metrics_bulk
    from app.services.shipping import quote_shipping
    from app.services.promotions import validate_coupon
    quantities = {}
    for item in payload.items:
        quantities[item.variant_id] = quantities.get(item.variant_id, 0) + item.quantity
    cart_sess_hash = get_cart_session_hash(request)
    subtotal = 0
    try:
        variants_by_id = {
            v.id: v
            for v in db.scalars(
                select(Variant)
                .options(selectinload(Variant.product).selectinload(Product.collection))
                .where(Variant.id.in_(quantities.keys()))
            )
        }
        sv_by_variant = {
            sv.variant_id: sv
            for sv in db.scalars(
                select(SupplierVariant)
                .where(SupplierVariant.variant_id.in_(quantities.keys()), SupplierVariant.active.is_(True))
            )
        }
        metrics_by_sv = get_inventory_metrics_bulk(db, list(sv_by_variant.values()))
        own_cart_holds: dict[uuid.UUID, int] = {}
        if cart_sess_hash and sv_by_variant:
            now = datetime.now(timezone.utc)
            own_cart_holds = {
                sv_id: int(qty or 0)
                for sv_id, qty in db.execute(
                    select(
                        CartHold.supplier_variant_id,
                        func.coalesce(func.sum(CartHold.quantity), 0),
                    )
                    .where(
                        CartHold.session_hash == cart_sess_hash,
                        CartHold.supplier_variant_id.in_([sv.id for sv in sv_by_variant.values()]),
                        CartHold.expires_at > now,
                    )
                    .group_by(CartHold.supplier_variant_id)
                ).all()
            }
        for variant_id, quantity in quantities.items():
            variant = variants_by_id.get(variant_id)
            if not variant or not variant.is_active or variant.price_minor is None:
                raise ValueError('A cart item is unavailable. Refresh your cart.')
            product = variant.product
            collection = product.collection if product and product.collection_id else None
            if (
                product is None
                or product.status != 'published'
                or not product.is_active
                or (product.collection_id is not None and (collection is None or not collection.is_active))
                or variant.availability != AvailabilityStatus.AVAILABLE
            ):
                raise ValueError('This product is no longer available for new orders.')
            sv = sv_by_variant.get(variant_id)
            metric = metrics_by_sv.get(sv.id) if sv else None
            available_for_buyer = (metric.available + own_cart_holds.get(sv.id, 0)) if (sv and metric) else 0
            if sv is None or sv.supplier.status != 'active' or sv.supplier_cost_minor is None or metric is None or available_for_buyer < quantity:
                raise ValueError('An item in your cart does not have enough stock available. Refresh your cart.')
            subtotal += variant.price_minor * quantity
        fee, rule = quote_shipping(db, subtotal, payload.shipping_city.strip(), payload.shipping_province.strip())
        discount = validate_coupon(db, code=payload.coupon_code, subtotal_minor=subtotal,
            shipping_fee_minor=fee).discount_amount_minor if payload.coupon_code else 0
        return {'subtotal_minor': subtotal, 'shipping_fee_minor': fee,
                'discount_minor': discount, 'total_minor': max(0, subtotal - discount + fee),
                'shipping_rule': rule}
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    finally:
        cache.increment_funnel_counter("cart_quote_requested")


@router.get('/checkout-session', dependencies=[Depends(require_checkout_enabled)])
def start_checkout_session(request: Request, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    cache.increment_funnel_counter("checkout_started")
    return mint_checkout_session(request, response)


def _order_to_response(order: Order, *, newly_created: bool = False, include_line_media: bool = False) -> OrderResponseSchema:
    """Serialize SQLAlchemy Order into detailed Pydantic response."""
    variant_media_by_id: dict[int, tuple[str | None, str | None]] = {}
    variant_ids = [line.variant_id for line in order.lines if line.variant_id is not None]
    if include_line_media and variant_ids and (sess := object_session(order)) is not None:
        from app.models.catalog import Product
        for vid, img_url, pslug in sess.execute(
            select(Variant.id, Product.image_url, Product.slug)
            .join(Product, Product.id == Variant.product_id)
            .where(Variant.id.in_(variant_ids))
        ):
            variant_media_by_id[vid] = (img_url, pslug)

    lines = []
    for line in order.lines:
        img_url, pslug = variant_media_by_id.get(line.variant_id, (None, None))
        lines.append(
            OrderLineResponseSchema(
                id=line.id,
                fulfillment_kind=line.fulfillment_kind,
                replacement_return_id=line.replacement_return_id,
                variant_id=line.variant_id,
                product_title=line.product_title_snapshot,
                variant_sku=line.variant_sku_snapshot,
                size=line.variant_size_snapshot,
                color=line.variant_color_snapshot,
                image_url=img_url,
                product_slug=pslug,
                unit_price=CurrencyAmount.from_minor(line.unit_price_minor),
                quantity=line.quantity,
                line_total=CurrencyAmount.from_minor(line.line_total_minor),
            )
        )

    receipts = [] if newly_created else [
        PaymentReceiptResponseSchema(
            id=rec.id,
            receipt_image_url=rec.receipt_image_url,
            bank_reference=rec.bank_reference,
            sender_name=getattr(rec, 'sender_name', None),
            sender_account=getattr(rec, 'sender_account', None),
            sender_note=getattr(rec, 'sender_note', None),
            amount_claimed_minor=getattr(rec, 'amount_claimed_minor', None),
            uploaded_at=rec.uploaded_at,
            verified_at=rec.verified_at,
            evidence_expires_at=getattr(rec, 'evidence_expires_at', None),
            evidence_purged_at=getattr(rec, 'evidence_purged_at', None),
            rejection_reason=getattr(rec, 'rejection_reason', None),
            rejected_at=getattr(rec, 'rejected_at', None),
        )
        for rec in order.receipts
    ]

    shipments = [] if newly_created else [
        ShipmentInfoSchema.from_orm_model(s)
        for s in getattr(order, "shipments", [])
    ]

    returns = [] if newly_created else [
        OrderReturnResponseSchema.from_return(r)
        for r in getattr(order, "returns", [])
    ]

    bank_instructions = None
    if (order.payment_method == 'bank_transfer' and order.order_status != 'cancelled' and order.payment_instructions_sent_at
            and all((order.payment_bank_name_snapshot, order.payment_account_title_snapshot,
                     order.payment_account_number_snapshot, order.payment_iban_snapshot))):
        bank_instructions = BankInstructionsSchema(
            bank_name=order.payment_bank_name_snapshot,
            account_title=order.payment_account_title_snapshot,
            account_number=order.payment_account_number_snapshot,
            iban=order.payment_iban_snapshot,
        )

    return OrderResponseSchema(
        supplier_picked_up_at=order.supplier_picked_up_at,
        id=order.id,
        order_number=order.order_number,
        idempotency_key=order.idempotency_key,
        customer_name=order.customer_name,
        customer_phone=order.customer_phone,
        customer_email=order.customer_email,
        shipping_address_line1=order.shipping_address_line1,
        shipping_address_line2=order.shipping_address_line2,
        shipping_city=order.shipping_city,
        shipping_province=order.shipping_province,
        shipping_postal_code=order.shipping_postal_code,
        payment_method=order.payment_method,
        payment_status=order.payment_status,
        order_status=order.order_status,
        subtotal=CurrencyAmount.from_minor(order.subtotal_minor),
        discount_amount=CurrencyAmount.from_minor(order.discount_amount_minor),
        coupon_code=order.coupon_code_snapshot,
        shipping_fee=CurrencyAmount.from_minor(order.shipping_fee_minor),
        total=CurrencyAmount.from_minor(order.total_minor),
        utm_source=order.utm_source,
        utm_medium=order.utm_medium,
        utm_campaign=order.utm_campaign,
        customer_notes=order.customer_notes,
        payment_deadline_at=order.payment_deadline_at,
        unconfirmed_hold_expires_at=(order.unconfirmed_hold_expires_at
                                    if order.order_status == 'placed' and order.payment_status == 'pending' else None),
        hold_released_at=order.hold_released_at,
        payment_instructions_sent_at=order.payment_instructions_sent_at,
        payment_instructions_channel=order.payment_instructions_channel,
        payment_verified_at=order.payment_verified_at,
        payment_review_status=order.payment_review_status,
        payment_review_started_at=order.payment_review_started_at,
        payment_reviewed_at=order.payment_reviewed_at,
        payment_review_note=order.payment_review_note,
        payment_account_title_snapshot=order.payment_account_title_snapshot,
        payment_account_number_snapshot=order.payment_account_number_snapshot,
        supplier_confirmed_at=order.supplier_confirmed_at,
        supplier_notes=order.supplier_notes,
        placed_at=order.placed_at,
        lines=lines,
        receipts=receipts,
        shipments=shipments,
        returns=returns,
        bank_instructions=bank_instructions,
    )


@router.post(
    "",
    response_model=OrderCreateResponseSchema,
    status_code=status.HTTP_201_CREATED,
    summary="Place a new customer order",
    dependencies=[Depends(require_checkout_enabled), Depends(require_trusted_origin)],
    description=(
        "Authoritatively recalculates prices from catalog, holds required stock "
        "reservations, and creates immutable purchase snapshots."
    ),
)
def create_customer_order(
    payload: OrderCreateRequest,
    request: Request,
    response: Response,
    idempotency_key: str = Header(..., alias="Idempotency-Key", min_length=16, max_length=64,
                                  pattern=r'^[A-Za-z0-9_-]+$'),
    checkout_token: str = Depends(require_checkout_session),
    customer_principal: CustomerPrincipal | None = Depends(optional_customer_session),
    db: Session = Depends(get_db),
) -> OrderCreateResponseSchema:
    if payload.idempotency_key and payload.idempotency_key != idempotency_key:
        raise HTTPException(status.HTTP_409_CONFLICT, 'Your checkout session changed. Please refresh checkout and try again.')
    effective_idemp = idempotency_key

    dto = CreateOrderDTO(
        expected_total_minor=payload.expected_total_minor,
        customer_name=payload.customer_name,
        customer_phone=payload.customer_phone,
        customer_email=payload.customer_email,
        shipping_address_line1=payload.shipping_address_line1,
        shipping_address_line2=payload.shipping_address_line2,
        shipping_city=payload.shipping_city,
        shipping_province=payload.shipping_province,
        shipping_postal_code=payload.shipping_postal_code,
        payment_method=payload.payment_method,
        coupon_code=payload.coupon_code,
        utm_source=payload.utm_source,
        utm_medium=payload.utm_medium,
        utm_campaign=payload.utm_campaign,
        customer_notes=payload.customer_notes,
        idempotency_key=effective_idemp,
        checkout_session_hash=checkout_session_hash(checkout_token),
        account_password=payload.account_password,
        authenticated_customer_id=customer_principal.customer.id if customer_principal is not None else None,
        cart_session_hash=get_cart_session_hash(request),
        items=[
            OrderItemDTO(variant_id=item.variant_id, quantity=item.quantity)
            for item in payload.items
        ],
    )

    try:
        order = place_order(db, dto)
        created = bool(getattr(order, "_newly_placed", False))
        access_code, session_token = issue_checkout_access(db, order, checkout_token)
        db.commit()
        if created:
            from app.services.stock_events import publish_stock_update
            publish_stock_update([item.variant_id for item in payload.items], db)
        order = db.scalar(
            select(Order)
            .where(Order.id == order.id)
            .options(
                selectinload(Order.lines),
                *(() if created else (
                    selectinload(Order.receipts),
                    selectinload(Order.shipments),
                    selectinload(Order.returns),
                )),
            )
        )
    except CustomerAccountConflictError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": err.code, "field": err.field, "message": str(err)},
        ) from err
    except CheckoutAttemptConflict as err:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(err)) from err
    except CheckoutAttemptClosed as err:
        db.rollback()
        raise HTTPException(409, {'code': 'checkout_attempt_closed', 'message': str(err)}) from err
    except IntegrityError as err:
        db.rollback()
        if getattr(getattr(err.orig, 'diag', None), 'constraint_name', None) != 'guard_checkout_attempt_insert':
            raise
        raise HTTPException(409, {'code': 'checkout_attempt_closed',
                                  'message': 'This checkout attempt has ended. Start a new order.'}) from err
    except InsufficientStockError as err:
        db.rollback()
        cache.increment_funnel_counter("checkout_validation_failed")
        logger.warning("Checkout insufficient_stock: %s", err)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                'code': 'insufficient_stock',
                'message': 'Unable to place order: Insufficient stock for one or more items in your cart. Please review your cart and try again.',
            },
        ) from err
    except ValueError as err:
        db.rollback()
        cache.increment_funnel_counter("checkout_validation_failed")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    if created:
        cache.increment_funnel_counter("checkout_succeeded")
        try:
            from app.models.analytics import StorefrontFunnelEvent
            sess_key = (checkout_session_hash(checkout_token) or "")[:64] or str(order.id)
            db.add(
                StorefrontFunnelEvent(
                    session_key=sess_key,
                    event_type="order_placed",
                    order_id=order.id,
                    utm_source=(payload.utm_source or "").strip()[:100] or None,
                    utm_medium=(payload.utm_medium or "").strip()[:100] or None,
                    utm_campaign=(payload.utm_campaign or "").strip()[:100] or None,
                )
            )
            db.commit()
        except Exception:
            db.rollback()
    set_order_session_cookie(response, session_token)
    return OrderCreateResponseSchema(
        **_order_to_response(order, newly_created=created).model_dump(),
        access_code=access_code,
    )


@router.post('/recover', response_model=OrderCreateResponseSchema,
             dependencies=[Depends(require_checkout_enabled), Depends(require_trusted_origin)])
def recover_checkout(
    response: Response,
    idempotency_key: str = Header(..., alias='Idempotency-Key', min_length=16, max_length=64,
                                  pattern=r'^[A-Za-z0-9_-]+$'),
    checkout_token: str = Depends(require_checkout_session),
    db: Session = Depends(get_db),
) -> OrderCreateResponseSchema:
    lock_checkout_attempt(db, idempotency_key)
    order = db.scalar(select(Order).where(Order.idempotency_key == idempotency_key,
                                        Order.checkout_session_hash == checkout_session_hash(checkout_token)))
    if order is None:
        raise HTTPException(404, 'No order has been confirmed for this checkout yet.')
    return _confirm_recovered_checkout(db, response, order, checkout_token)


@router.post('/abandon', response_model=OrderCreateResponseSchema, responses={204: {'description': 'Attempt closed'}},
             dependencies=[Depends(require_checkout_enabled), Depends(require_trusted_origin)])
def abandon_checkout(
    request: Request,
    response: Response,
    idempotency_key: str = Header(..., alias='Idempotency-Key', min_length=16, max_length=64,
                                  pattern=r'^[A-Za-z0-9_-]+$'),
    checkout_token: str = Depends(require_checkout_session),
    db: Session = Depends(get_db),
) -> OrderCreateResponseSchema | Response:
    consume_checkout_abandonment(db, request)
    lock_checkout_attempt(db, idempotency_key)
    session_hash = checkout_session_hash(checkout_token)
    order = db.scalar(select(Order).where(Order.idempotency_key == idempotency_key))
    if order is not None:
        if order.checkout_session_hash != session_hash:
            raise HTTPException(409, 'This checkout session belongs to a different browser or tab. Please start a fresh order.')
        return _confirm_recovered_checkout(db, response, order, checkout_token)
    try:
        record_checkout_abandonment(db, idempotency_key, session_hash)
    except CheckoutAttemptClosed as err:
        raise HTTPException(409, str(err)) from err
    db.commit()
    return Response(status_code=204, headers={'Cache-Control': 'no-store'})


def _confirm_recovered_checkout(db, response, order, checkout_token) -> OrderCreateResponseSchema:
    access_code, session_token = issue_checkout_access(db, order, checkout_token)
    result = OrderCreateResponseSchema(**_order_to_response(order).model_dump(), access_code=access_code)
    db.commit()
    set_order_session_cookie(response, session_token)
    return result


@router.post('/access', response_model=OrderResponseSchema,
             dependencies=[Depends(require_trusted_origin)])
def access_customer_order(payload: OrderAccessExchangeRequest, request: Request,
                          response: Response, db: Session = Depends(get_db)) -> OrderResponseSchema:
    if not settings.legacy_public_order_tracking_enabled:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="Order tracking has moved to your AlphaZee customer account. Please sign in at /login.",
        )
    order = exchange_access_code(db, order_number=payload.order_number,
                                 code=payload.access_code, request=request, response=response)
    return _order_to_response(order, include_line_media=True)


@router.get('/{order_number}/exchange-options/{line_id}')
def exchange_options(order_number: str, line_id: uuid.UUID, request: Request,
                     db: Session = Depends(get_db)) -> list[dict]:
    order = require_order_access(db, request, order_number=order_number)
    line = next((item for item in order.lines if item.id == line_id and item.fulfillment_kind == 'original'), None)
    if line is None:
        raise HTTPException(404, 'Order access unavailable')
    variants = db.scalars(select(Variant).where(Variant.product_id == line.variant.product_id,
        Variant.id != line.variant_id, Variant.is_active.is_(True)).order_by(Variant.id)).all()
    return [{'id': v.id, 'size': v.size, 'color': v.color, 'sku': v.sku} for v in variants]


@router.post(
    "/{order_number}/receipt",
    response_model=OrderResponseSchema,
    status_code=status.HTTP_200_OK,
    summary="Upload bank transfer payment proof",
    dependencies=[Depends(require_trusted_origin)],
)
def upload_order_receipt(
    order_number: str,
    payload: PaymentReceiptUploadRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    order = require_order_access(db, request, order_number=order_number)
    if settings.is_production:
        raise HTTPException(410, 'Refresh checkout and upload the payment proof file directly.')

    if order.payment_method != "bank_transfer":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Receipt upload is only applicable for Bank Transfer orders.",
        )

    try:
        upload_payment_receipt(
            db,
            order_id=order.id,
            receipt_image_url=payload.receipt_image_url,
            bank_reference=payload.bank_reference,
        )
        db.commit()
    except ValueError as error:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(error)) from error
    db.refresh(order)

    return _order_to_response(order)


@router.post('/{order_number}/receipt-file', response_model=OrderResponseSchema,
             dependencies=[Depends(require_trusted_origin)], max_body_size=RECEIPT_BODY_LIMIT,
             openapi_extra={'requestBody': {'required': True, 'content': {'multipart/form-data': {
                 'schema': {'type': 'object', 'required': ['file'], 'properties': {
                     'file': {'type': 'string', 'format': 'binary'},
                     'bank_reference': {'type': 'string', 'maxLength': 100},
                     'sender_name': {'type': 'string', 'maxLength': 120},
                     'sender_account': {'type': 'string', 'maxLength': 120},
                     'sender_note': {'type': 'string', 'maxLength': 300},
                 }},
             }}}})
async def upload_order_receipt_file(order_number: str, request: Request,
                                    db: Session = Depends(get_db)) -> OrderResponseSchema:
    def begin():
        identifier = require_order_access(db, request, order_number=order_number).id
        db.rollback()
        return identifier

    order_id = await run_in_threadpool(begin)

    def save(file, bank_reference, sender_name, sender_account, sender_note):
        content, content_type = validate_payment_evidence(file.file)
        # Revocation takes the same order lock. Recheck access after acquiring it.
        db.scalar(select(Order.id).where(Order.id == order_id).with_for_update())
        order = require_order_access(db, request, order_id=order_id)
        try:
            store_payment_evidence(
                db,
                order,
                content,
                content_type,
                bank_reference,
                sender_name=sender_name,
                sender_account=sender_account,
                sender_note=sender_note,
            )
            db.commit()
        except ValueError as error:
            db.rollback()
            raise HTTPException(409, str(error)) from error
        db.refresh(order)
        return _order_to_response(order)

    async with request.form(max_files=1, max_fields=4, max_part_size=1024) as form:
        file = form.get('file')
        bank_reference = form.get('bank_reference')
        sender_name = form.get('sender_name')
        sender_account = form.get('sender_account')
        sender_note = form.get('sender_note')
        if not isinstance(file, UploadFile):
            raise HTTPException(422, 'Choose one payment proof file.')
        if bank_reference is not None and (not isinstance(bank_reference, str) or len(bank_reference) > 100):
            raise HTTPException(422, 'The transaction ID can contain at most 100 characters.')
        if sender_name is not None and (not isinstance(sender_name, str) or len(sender_name) > 120):
            raise HTTPException(422, 'Sender name can contain at most 120 characters.')
        if sender_account is not None and (not isinstance(sender_account, str) or len(sender_account) > 120):
            raise HTTPException(422, 'Sender account can contain at most 120 characters.')
        if sender_note is not None and (not isinstance(sender_note, str) or len(sender_note) > 300):
            raise HTTPException(422, 'Sender note can contain at most 300 characters.')
        return await run_in_threadpool(save, file, bank_reference, sender_name, sender_account, sender_note)


@router.get('/{order_number}/payment-evidence/{digest}')
def download_customer_payment_evidence(order_number: str, digest: str, request: Request,
                                       db: Session = Depends(get_db)) -> Response:
    order = require_order_access(db, request, order_number=order_number)
    url = f'/api/v1/orders/{order.order_number}/payment-evidence/{digest}'
    return payment_evidence_response(db, PaymentReceipt.receipt_image_url == url)


@router.get(
    "/{order_number}",
    response_model=OrderResponseSchema,
    summary="Track order status with an order-scoped session",
)
def track_order(
    order_number: str,
    request: Request,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    if not settings.legacy_public_order_tracking_enabled:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="Order tracking has moved to your AlphaZee customer account. Please sign in at /login.",
        )
    order = require_order_access(db, request, order_number=order_number)
    return _order_to_response(order, include_line_media=True)
