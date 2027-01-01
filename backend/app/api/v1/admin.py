"""
Owner administrative routes for AlphaZee API (v1).

Handles:
- Inventory summary and stock metrics (Physical | Held | Available).
- Concurrency-guarded physical inventory adjustments.
- Order management, manual payment verification, dispatch/delivery, and cancellation.
"""

from __future__ import annotations

import logging
import uuid
from datetime import date, datetime, time, timedelta, timezone
from typing import Optional
from pydantic import BaseModel, Field

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import case, func, select, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload, selectinload

from app.api.v1.orders import _order_to_response
from app.config import settings
from app.services import cache
from app.database import get_db
from app.models.catalog import Variant, Product, Collection
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, StockEvent, StockReservation, SupplierVariant
from app.models.media import ProductMedia
from app.models.orders import Order, OrderLine, PaymentReceipt
from app.models.owned_stock import OwnedStockAllocation, OwnedStockLot
from app.models.returns import OrderReturn
from app.services.payment_evidence import payment_evidence_response
from app.services.stock_events import publish_stock_update
from app.queries.catalog_stock import public_availability as compute_public_availability, variant_stock as compute_variant_stock
from app.queries.stock_rules import holding_predicate
from app.models.shipments import Shipment, ShipmentAllocation
from app.models.suppliers import Supplier, UserAccount
from app.models.vendor_portal import VendorStockShortage, VendorUser
from app.queries.inventory import StaleInventoryError, adjust_inventory
from app.queries.reservations import (
    InsufficientStockError,
    get_inventory_metrics_bulk,
    get_inventory_summary as get_stock_summary,
)
from app.schemas.admin import (
    AdminInventoryDetailResponse,
    AdminOrderCustomerSummarySchema,
    AdminOrderDetailResponse,
    AdminOrderLineDetailSchema,
    AdminOrderListResponse,
    AdminOverviewMetricsResponse,
    CodRemittanceRequest,
    EasypaisaRejectRequest,
    InventoryAdjustRequest,
    InventoryHistoricalMappingItem,
    InventoryHoldCustomerOrderItem,
    InventoryMetricResponse,
    InventoryOwnedLotItem,
    InventoryShortageItem,
    InventorySiblingVariantItem,
    InventoryStockEventItem,
    InventorySummaryResponse,
    InventorySupplierCard,
    InventoryVendorUserSummary,
    MarketingAttributionItemSchema,
    MarketingAttributionResponseSchema,
    OrderRtoInitiateRequest,
    ProfitLossResponseSchema,
    RtoInspectionRequest,
    RtoReceivedRequest,
    LegacyShipmentReconcileRequest,
    ShipmentAdminResponseSchema,
    ShipmentCreateRequest,
    ShipmentStatusUpdateRequest,
    SupplierCreateRequest,
    SupplierQuickProvisionRequest,
    SupplierUpdateRequest,
    SupplierListResponse,
    SupplierResponseSchema,
    SupplierVariantAssignRequest,
    SupplierVariantResponseSchema,
    CatalogVariantAdminSchema,
    SupplierAcceptanceRequest,
    PaymentInstructionsSentRequest,
    PaymentReviewResolutionRequest,
)
from app.schemas.catalog import CurrencyAmount
from app.schemas.orders import OrderResponseSchema
from app.schemas.promotions import CouponCreateRequest, CouponResponseSchema, CouponUpdateRequest
from app.schemas.returns import (
    OrderReturnApproveRequest,
    OrderReturnCompleteRequest,
    OrderReturnReceiveRequest,
    OrderReturnInspectRequest,
    OrderReturnResponseSchema,
    AdminOrderReturnResponse,
    RefundExecutionRequest,
    RefundExecutionResponse,
)
from app.schemas.admin_overview import (
    AdminOverviewDashboardResponse,
    OverviewCodReceivablesResponse,
    OverviewProductFunnelResponse,
    OverviewRtoDiagnosticsResponse,
)
from app.services.overview_dashboard import (
    build_overview_dashboard,
    get_cod_receivables_detail,
    get_product_funnel_detail,
    get_rto_diagnostics_detail,
)
from app.services.finance import FinanceError, record_refund_execution, record_settlement
from app.services.analytics import get_marketing_attribution_summary
from app.services.customers import _calc_reliability_pct
from app.services.financial_report import get_financial_summary, get_single_order_economics
from app.services.orders import (
    OrderNotCancellableError,
    mark_expired_bank_orders_for_review,
    cancel_order,
    confirm_supplier_acceptance,
    deliver_order,
    preview_bank_instructions,
    record_payment_instructions_sent,
    resolve_payment_review,
    verify_bank_payment,
)
from app.services.promotions import (
    create_coupon,
    delete_coupon,
    get_coupon_financial_stats,
    list_coupons,
    update_coupon,
)
from app.services.returns import (
    approve_return_request,
    complete_return_and_restock,
    receive_return_items,
    inspect_return_items,
    list_order_returns,
    reject_return_request,
)
from app.services.shipments import (
    OrderNotDispatchableError,
    InvalidRemittanceError,
    ShipmentError,
    ShipmentNotFoundError,
    create_shipment,
    dispatch_replacement,
    initiate_rto_order,
    inspect_and_restock_order,
    inspect_rto_shipment,
    mark_cod_remitted,
    receive_rto_parcel,
    record_cod_remittance,
    update_shipment_status,
    preview_legacy_stock,
    reconcile_legacy_stock,
)
from app.dependencies.auth import OwnerPrincipal, require_owner_session
from app.config import settings
from app.services import cache
from app.services.order_access import issue_access, revoke_order_access

router = APIRouter(
    prefix="/admin",
    tags=["Owner Administration"],
    dependencies=[Depends(require_owner_session)],
)


class OrderAccessRecoveryRequest(BaseModel):
    verification_note: str = Field(min_length=10, max_length=500)


@router.post('/orders/{order_id}/access-recovery')
def recover_order_access(order_id: uuid.UUID, payload: OrderAccessRecoveryRequest,
                         response: Response, db: Session = Depends(get_db),
                         principal: OwnerPrincipal = Depends(require_owner_session)) -> dict:
    order = db.scalar(select(Order).where(Order.id == order_id).with_for_update())
    if order is None:
        raise HTTPException(404, 'Order not found')
    code, _ = issue_access(db, order, issued_by_user_id=principal.owner.user_id,
                           note=payload.verification_note)
    db.commit()
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Referrer-Policy'] = 'no-referrer'
    return {'order_number': order.order_number, 'access_code': code}


@router.get('/orders/payment-evidence/{receipt_id}')
def download_owner_payment_evidence(receipt_id: uuid.UUID, db: Session = Depends(get_db)) -> Response:
    return payment_evidence_response(db, PaymentReceipt.id == receipt_id)


@router.post('/orders/{order_id}/access-revoke')
def revoke_customer_access(order_id: uuid.UUID, db: Session = Depends(get_db)) -> dict:
    if db.get(Order, order_id) is None:
        raise HTTPException(404, 'Order not found')
    count = revoke_order_access(db, order_id)
    db.commit()
    return {'revoked_grants': count}


@router.get(
    "/inventory/summary",
    response_model=InventorySummaryResponse,
    summary="Get real-time inventory metrics across all active supplier variants",
)
def get_inventory_summary_endpoint(db: Session = Depends(get_db)) -> InventorySummaryResponse:
    stmt = (
        select(SupplierVariant)
        .where(SupplierVariant.active.is_(True))
        .options(
            joinedload(SupplierVariant.variant).joinedload(Variant.product),
            joinedload(SupplierVariant.supplier),
            joinedload(SupplierVariant.balance),
        )
    )
    supplier_variants = db.scalars(stmt).unique().all()
    metrics = get_inventory_metrics_bulk(db, supplier_variants)

    variants = [sv.variant for sv in supplier_variants if sv.variant is not None]
    product_ids = list({v.product_id for v in variants if v.product_id})
    media_by_product: dict[str, list[ProductMedia]] = {}
    if product_ids:
        for link in db.scalars(
            select(ProductMedia)
            .where(ProductMedia.product_id.in_(product_ids))
            .order_by(ProductMedia.display_order.asc(), ProductMedia.id.asc())
        ).all():
            media_by_product.setdefault(link.product_id, []).append(link)

    open_shortage_pairs = set(
        db.execute(
            select(VendorStockShortage.vendor_id, VendorStockShortage.variant_id).where(
                VendorStockShortage.status == "open"
            )
        ).all()
    )

    items = []
    for sv in supplier_variants:
        summary = metrics[sv.id]
        variant = sv.variant
        product = variant.product if variant else None
        balance = sv.balance
        has_shortage = (sv.supplier_id, sv.variant_id) in open_shortage_pairs
        pub_avail = None
        if variant is not None:
            if variant.availability.value != "available":
                pub_avail = variant.availability.value
            elif (
                variant.is_active
                and variant.price_minor is not None
                and sv.supplier.status == "active"
                and sv.supplier_cost_minor is not None
                and sv.supplier_cost_minor >= 0
                and summary.available > 0
                and not has_shortage
                and not (balance and balance.ownership_review_required)
            ):
                pub_avail = "available"
            else:
                pub_avail = "unavailable"

        items.append(
            InventoryMetricResponse(
                supplier_variant_id=sv.id,
                supplier_id=sv.supplier_id,
                supplier_name=sv.supplier.name,
                variant_id=sv.variant_id,
                product_title=(product.title or 'Untitled draft') if product else "Unknown Product",
                sku=variant.sku if variant else "UNKNOWN",
                size=variant.size if variant else None,
                color=variant.color if variant else None,
                physical_on_hand=summary.physical,
                held_reservations=summary.held,
                order_held=summary.order_held,
                cart_held=summary.cart_held,
                available_to_sell=summary.available,
                version=summary.version,
                product_id=product.id if product else None,
                product_slug=product.slug if product else None,
                image_url=_resolve_line_image_url(product, sv.variant_id, media_by_product),
                supplier_handle=sv.supplier.slug if sv.supplier else None,
                supplier_type=sv.supplier.supplier_type if sv.supplier else None,
                supplier_cost_minor=sv.supplier_cost_minor,
                retail_price_minor=variant.price_minor if variant else None,
                public_availability=pub_avail,
                has_open_shortage=has_shortage,
                ownership_review_required=bool(balance and balance.ownership_review_required),
                last_counted_at=balance.last_counted_at if balance else None,
            )
        )

    return InventorySummaryResponse(
        items=items,
        total_variants=len(items),
    )


@router.get(
    "/inventory/{supplier_variant_id}",
    response_model=AdminInventoryDetailResponse,
    summary="Get full enriched inventory item detail with customer holds, supplier, lots, and audit events",
)
def get_inventory_detail_endpoint(
    supplier_variant_id: uuid.UUID,
    events_page: int = Query(1, ge=1),
    events_page_size: int = Query(25, ge=1, le=100),
    events_reason: Optional[str] = Query(None, max_length=50),
    db: Session = Depends(get_db),
) -> AdminInventoryDetailResponse:
    sv = db.scalar(
        select(SupplierVariant)
        .where(SupplierVariant.id == supplier_variant_id)
        .options(
            joinedload(SupplierVariant.variant).joinedload(Variant.product).joinedload(Product.collection),
            joinedload(SupplierVariant.supplier),
            joinedload(SupplierVariant.balance),
        )
    )
    if sv is None or sv.variant is None or sv.variant.product is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Inventory item {supplier_variant_id} not found",
        )

    variant = sv.variant
    product = variant.product
    supplier = sv.supplier
    collection = product.collection

    # Shared lock on balance for consistent physical/held/available numbers
    balance = db.scalar(
        select(InventoryBalance)
        .where(InventoryBalance.supplier_variant_id == sv.id)
        .with_for_update(read=True)
        .execution_options(populate_existing=True)
    )
    summary = get_stock_summary(db, sv.id)
    vstock = compute_variant_stock(db, variant.id) or {}

    # Product & variant media gallery
    media_links = db.scalars(
        select(ProductMedia)
        .where(ProductMedia.product_id == product.id)
        .order_by(ProductMedia.display_order.asc(), ProductMedia.id.asc())
    ).all()
    media_by_product = {product.id: media_links}
    primary_image = _resolve_line_image_url(product, variant.id, media_by_product)
    gallery_urls: list[str] = []
    if primary_image:
        gallery_urls.append(primary_image)
    for link in media_links:
        url = f"/api/v1/media/{link.asset_id}/content"
        if url not in gallery_urls:
            gallery_urls.append(url)
    if getattr(product, "legacy_media", True) is not False:
        for url in (product.image_url, product.hover_image_url):
            if url and url not in gallery_urls:
                gallery_urls.append(url)

    # Margin & valuation calculations (exact integer minor units)
    retail_minor = variant.price_minor
    cost_minor = sv.supplier_cost_minor
    unit_margin_minor: Optional[int] = None
    margin_percent: Optional[float] = None
    if retail_minor is not None and cost_minor is not None:
        unit_margin_minor = retail_minor - cost_minor
        if retail_minor > 0:
            margin_percent = round((unit_margin_minor / retail_minor) * 100, 1)
    stock_value_cost_minor = (summary.physical * cost_minor) if cost_minor is not None else None

    # Active holds + recent closed reservations linked to Orders & Customers
    def _build_hold_rows(where_clauses, limit=None):
        q = (
            select(
                StockReservation,
                Order.id,
                Order.order_number,
                Order.order_status,
                Order.payment_method,
                Order.payment_status,
                Order.placed_at,
                Customer.id,
                Customer.full_name,
                Customer.phone,
                Customer.city,
            )
            .outerjoin(OrderLine, OrderLine.id == StockReservation.order_line_id)
            .outerjoin(Order, Order.id == OrderLine.order_id)
            .outerjoin(Customer, Customer.id == Order.customer_id)
            .where(*where_clauses)
        )
        if limit is not None:
            q = q.order_by(StockReservation.created_at.desc(), StockReservation.id.desc()).limit(limit)
        else:
            q = q.order_by(StockReservation.created_at.asc(), StockReservation.id.asc())
        rows = db.execute(q).all()
        res_ids = [r[0].id for r in rows]
        owned_by_res: dict[uuid.UUID, int] = {}
        if res_ids:
            for rid, qty in db.execute(
                select(OwnedStockAllocation.reservation_id, func.coalesce(func.sum(OwnedStockAllocation.quantity), 0))
                .where(OwnedStockAllocation.reservation_id.in_(res_ids))
                .group_by(OwnedStockAllocation.reservation_id)
            ).all():
                owned_by_res[rid] = int(qty or 0)
        return [
            InventoryHoldCustomerOrderItem(
                reservation_id=res.id,
                order_line_id=res.order_line_id,
                quantity=res.quantity,
                stage=res.stage,
                legacy_stock_hold=res.legacy_stock_hold,
                created_at=res.created_at,
                closed_at=res.closed_at,
                supplier_accepted_at=res.supplier_accepted_at,
                payment_due_at=res.payment_due_at,
                order_id=order_id,
                order_number=order_number,
                order_status=order_status,
                payment_method=payment_method,
                payment_status=payment_status,
                order_placed_at=placed_at,
                customer_id=customer_id,
                customer_name=customer_name,
                customer_phone=customer_phone,
                customer_city=customer_city,
                owned_lot_units=owned_by_res.get(res.id, 0),
            )
            for (
                res,
                order_id,
                order_number,
                order_status,
                payment_method,
                payment_status,
                placed_at,
                customer_id,
                customer_name,
                customer_phone,
                customer_city,
            ) in rows
        ]

    active_holds = _build_hold_rows(
        [StockReservation.supplier_variant_id == sv.id, holding_predicate()],
    )
    recent_orders = _build_hold_rows(
        [StockReservation.supplier_variant_id == sv.id, ~holding_predicate()],
        limit=20,
    )

    # Owned stock lots
    owned_lots_rows = db.scalars(
        select(OwnedStockLot)
        .where(OwnedStockLot.supplier_variant_id == sv.id, OwnedStockLot.remaining_quantity > 0)
        .order_by(OwnedStockLot.created_at.asc(), OwnedStockLot.id.asc())
    ).all()
    owned_lots = [
        InventoryOwnedLotItem(
            id=lot.id,
            source_ref=lot.source_ref,
            remaining_quantity=lot.remaining_quantity,
            unit_cost_minor=lot.unit_cost_minor,
            created_at=lot.created_at,
        )
        for lot in owned_lots_rows
    ]
    owned_units_total = sum(lot.remaining_quantity for lot in owned_lots_rows)

    # Vendor stock shortages (open + recent resolved/cancelled)
    shortage_rows = db.scalars(
        select(VendorStockShortage)
        .where(
            VendorStockShortage.variant_id == variant.id,
            VendorStockShortage.vendor_id == supplier.id,
        )
        .order_by(VendorStockShortage.reported_at.desc())
        .limit(15)
    ).all()
    open_shortages = [
        InventoryShortageItem(
            id=s.id,
            vendor_id=s.vendor_id,
            reported_count=s.reported_count,
            held_reservations=s.held_reservations,
            physical_on_hand_snapshot=s.physical_on_hand_snapshot,
            status=s.status,
            notes=s.notes,
            reported_at=s.reported_at,
            resolved_at=s.resolved_at,
            resolution_note=s.resolution_note,
        )
        for s in shortage_rows
        if s.status == "open"
    ]
    recent_shortages = [
        InventoryShortageItem(
            id=s.id,
            vendor_id=s.vendor_id,
            reported_count=s.reported_count,
            held_reservations=s.held_reservations,
            physical_on_hand_snapshot=s.physical_on_hand_snapshot,
            status=s.status,
            notes=s.notes,
            reported_at=s.reported_at,
            resolved_at=s.resolved_at,
            resolution_note=s.resolution_note,
        )
        for s in shortage_rows
        if s.status != "open"
    ]

    # Supplier & vendor users
    vendor_users = db.scalars(
        select(VendorUser)
        .where(VendorUser.vendor_id == supplier.id)
        .order_by(VendorUser.username.asc())
    ).all()
    supplier_card = InventorySupplierCard(
        id=supplier.id,
        handle=supplier.slug,
        name=supplier.name,
        supplier_type=supplier.supplier_type,
        status=supplier.status,
        whatsapp_number=supplier.whatsapp_number,
        contact_name=supplier.contact_person,
        city=supplier.city,
        vendor_users=[
            InventoryVendorUserSummary(
                id=vu.id,
                username=vu.username,
                is_active=vu.is_active,
                last_login_at=vu.last_login_at,
            )
            for vu in vendor_users
        ],
    )

    # Sibling variants for the same product
    sibling_svs = db.scalars(
        select(SupplierVariant)
        .join(Variant, Variant.id == SupplierVariant.variant_id)
        .where(
            Variant.product_id == product.id,
            SupplierVariant.active.is_(True),
        )
        .options(joinedload(SupplierVariant.variant))
        .order_by(Variant.color.asc(), Variant.size.asc(), Variant.id.asc())
    ).unique().all()
    sibling_metrics = get_inventory_metrics_bulk(db, sibling_svs) if sibling_svs else {}
    sibling_variants = [
        InventorySiblingVariantItem(
            supplier_variant_id=sib.id,
            variant_id=sib.variant_id,
            sku=sib.variant.sku if sib.variant else "UNKNOWN",
            size=sib.variant.size if sib.variant else None,
            color=sib.variant.color if sib.variant else None,
            physical_on_hand=sibling_metrics[sib.id].physical if sib.id in sibling_metrics else 0,
            held_reservations=sibling_metrics[sib.id].held if sib.id in sibling_metrics else 0,
            available_to_sell=sibling_metrics[sib.id].available if sib.id in sibling_metrics else 0,
            is_active=bool(sib.variant.is_active) if sib.variant else False,
        )
        for sib in sibling_svs
    ]

    # Historical mappings (previous suppliers for this variant)
    hist_svs = db.scalars(
        select(SupplierVariant)
        .where(SupplierVariant.variant_id == variant.id, SupplierVariant.id != sv.id)
        .options(joinedload(SupplierVariant.supplier))
        .order_by(SupplierVariant.updated_at.desc())
    ).unique().all()
    hist_metrics = get_inventory_metrics_bulk(db, hist_svs) if hist_svs else {}
    historical_mappings = [
        InventoryHistoricalMappingItem(
            supplier_variant_id=h.id,
            supplier_id=h.supplier_id,
            supplier_handle=h.supplier.slug if h.supplier else "",
            supplier_name=h.supplier.name if h.supplier else "Unknown",
            supplier_status=h.supplier.status if h.supplier else "unknown",
            supplier_cost_minor=h.supplier_cost_minor,
            physical_on_hand=hist_metrics[h.id].physical if h.id in hist_metrics else 0,
            held_reservations=hist_metrics[h.id].held if h.id in hist_metrics else 0,
        )
        for h in hist_svs
    ]

    # Paginated StockEvent audit log
    event_filters = [StockEvent.supplier_variant_id == sv.id]
    if events_reason and events_reason.strip() and events_reason.strip() != "all":
        event_filters.append(StockEvent.reason == events_reason.strip())
    events_total = db.scalar(select(func.count(StockEvent.id)).where(*event_filters)) or 0
    event_rows = db.scalars(
        select(StockEvent)
        .where(*event_filters)
        .options(joinedload(StockEvent.actor_user))
        .order_by(StockEvent.occurred_at.desc(), StockEvent.id.desc())
        .offset((events_page - 1) * events_page_size)
        .limit(events_page_size)
    ).unique().all()
    actor_ids = [ev.actor_user_id for ev in event_rows if ev.actor_user_id]
    vendor_actor_map: dict[uuid.UUID, str] = {}
    if actor_ids:
        for vu_user_id, vu_username in db.execute(
            select(VendorUser.user_id, VendorUser.username).where(VendorUser.user_id.in_(actor_ids))
        ).all():
            vendor_actor_map[vu_user_id] = vu_username

    stock_events = []
    for ev in event_rows:
        actor = ev.actor_user
        actor_name = None
        actor_role = None
        if ev.actor_user_id and ev.actor_user_id in vendor_actor_map:
            actor_name = f"@{vendor_actor_map[ev.actor_user_id]}"
            actor_role = "vendor"
        elif actor is not None:
            actor_name = actor.display_name or actor.auth_subject or "Owner"
            actor_role = "owner"
        else:
            actor_name = "System"
            actor_role = "system"
        stock_events.append(
            InventoryStockEventItem(
                id=ev.id,
                previous_on_hand=ev.previous_on_hand,
                new_on_hand=ev.new_on_hand,
                delta=ev.delta,
                reason=ev.reason,
                notes=ev.notes,
                source_ref=ev.source_ref,
                occurred_at=ev.occurred_at,
                actor_user_id=ev.actor_user_id,
                actor_name=actor_name,
                actor_role=actor_role,
            )
        )

    return AdminInventoryDetailResponse(
        supplier_variant_id=sv.id,
        active=sv.active,
        variant_id=variant.id,
        sku=variant.sku,
        size=variant.size,
        color=variant.color,
        variant_is_active=variant.is_active,
        owner_availability=variant.availability.value,
        public_availability=str(vstock.get("public_availability") or "unknown"),
        readiness_reasons=list(vstock.get("readiness_reasons") or []),
        retail_price_minor=retail_minor,
        supplier_cost_minor=cost_minor,
        unit_margin_minor=unit_margin_minor,
        margin_percent=margin_percent,
        stock_value_cost_minor=stock_value_cost_minor,
        product_id=product.id,
        product_slug=product.slug,
        product_title=product.title or "Untitled draft",
        product_status=product.status,
        stock_management_source=product.stock_management_source,
        collection_id=collection.id if collection else None,
        collection_name=collection.name if collection else None,
        collection_is_active=collection.is_active if collection else None,
        image_url=primary_image,
        gallery_urls=gallery_urls,
        physical_on_hand=summary.physical,
        held_reservations=summary.held,
        order_held=summary.order_held,
        cart_held=summary.cart_held,
        available_to_sell=summary.available,
        version=balance.version if balance else 0,
        last_counted_at=balance.last_counted_at if balance else None,
        ownership_review_required=bool(balance and balance.ownership_review_required),
        supplier=supplier_card,
        active_holds=active_holds,
        recent_orders=recent_orders,
        owned_lots=owned_lots,
        owned_units_total=owned_units_total,
        open_shortages=open_shortages,
        recent_shortages=recent_shortages,
        sibling_variants=sibling_variants,
        historical_mappings=historical_mappings,
        stock_events=stock_events,
        events_total=events_total,
        events_page=events_page,
        events_page_size=events_page_size,
    )



@router.post(
    "/inventory/adjust",
    response_model=InventoryMetricResponse,
    status_code=status.HTTP_200_OK,
    summary="Adjust physical inventory with optimistic concurrency check",
)
def adjust_inventory_endpoint(
    payload: InventoryAdjustRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> InventoryMetricResponse:
    current_balance = db.get(InventoryBalance, payload.supplier_variant_id)
    if current_balance is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Inventory balance not found for supplier variant {payload.supplier_variant_id}",
        )

    new_on_hand = current_balance.on_hand + payload.quantity_delta
    if new_on_hand < 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Adjustment would result in negative stock ({new_on_hand})",
        )

    try:
        _event = adjust_inventory(
            db,
            supplier_variant_id=payload.supplier_variant_id,
            actor_user_id=principal.owner.user_id,
            new_on_hand=new_on_hand,
            reason=payload.reason,
            expected_version=payload.expected_version,
            notes=' | '.join(value for value in (payload.reference_id, payload.notes) if value) or None,
            last_counted_at=datetime.now(timezone.utc) if payload.reason == 'manual_count' else None,
        )
        db.commit()
    except StaleInventoryError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Inventory was modified concurrently: {err}",
        ) from err
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    sv = db.get(SupplierVariant, payload.supplier_variant_id)
    if sv is not None:
        publish_stock_update([sv.variant_id], db)
    summary = get_stock_summary(db, payload.supplier_variant_id)
    balance = db.get(InventoryBalance, payload.supplier_variant_id)
    variant = sv.variant if sv else None
    product = variant.product if variant else None

    return InventoryMetricResponse(
        supplier_variant_id=payload.supplier_variant_id,
        supplier_id=sv.supplier_id,
        supplier_name=sv.supplier.name,
        variant_id=sv.variant_id if sv else 0,
        product_title=(product.title or 'Untitled draft') if product else "Unknown Product",
        sku=variant.sku if variant else "UNKNOWN",
        size=variant.size if variant else None,
        color=variant.color if variant else None,
        physical_on_hand=summary.physical,
        held_reservations=summary.held,
        order_held=summary.order_held,
        cart_held=summary.cart_held,
        available_to_sell=summary.available,
        version=balance.version if balance else 1,
    )


@router.get(
    "/orders",
    response_model=AdminOrderListResponse,
    summary="List all customer orders with status filtering and pagination",
)
def list_admin_orders(
    order_status: Optional[str] = Query(None, description="Filter by status: placed, confirmed, delivered, cancelled, pending_easypaisa"),
    payment_method: Optional[str] = Query(None, description="Filter by payment method: cod, bank_transfer, easypaisa"),
    order_id: Optional[uuid.UUID] = Query(None),
    q: Optional[str] = Query(None, max_length=100),
    coupon_code: Optional[str] = Query(None, max_length=50),
    start_date: Optional[date] = Query(None, description="Filter placed_at >= start_date (Asia/Karachi)"),
    end_date: Optional[date] = Query(None, description="Filter placed_at <= end_date (Asia/Karachi)"),
    attention: Optional[str] = Query(None, description="Filter by attention queue: review_due"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: Session = Depends(get_db),
) -> AdminOrderListResponse:
    base_stmt = select(Order)
    now = datetime.now(timezone.utc)
    has_hold = (select(StockReservation.id).join(OrderLine, OrderLine.id == StockReservation.order_line_id)
                .where(OrderLine.order_id == Order.id, holding_predicate()).exists())
    holds_due = (
        Order.order_status.in_(('placed', 'confirmed')), has_hold,
        or_(Order.placed_at <= now - timedelta(hours=settings.order_hold_review_hours),
            Order.payment_review_status == 'required',
            (Order.payment_status == 'pending') & (Order.payment_deadline_at <= now),
            (Order.order_status == 'placed') & (Order.unconfirmed_hold_expires_at <= now)),
    )
    if order_id: base_stmt = base_stmt.where(Order.id == order_id)
    if isinstance(coupon_code, str) and coupon_code.strip():
        base_stmt = base_stmt.where(func.upper(func.btrim(Order.coupon_code_snapshot)) == coupon_code.strip().upper())
    if isinstance(q, str) and q.strip():
        term = '%' + q.strip().replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
        base_stmt = base_stmt.where(or_(Order.order_number.ilike(term, escape='\\'),
                                       Order.customer_name.ilike(term, escape='\\'),
                                       Order.customer_phone.ilike(term, escape='\\'),
                                       Order.coupon_code_snapshot.ilike(term, escape='\\'),
                                       Order.utm_source.ilike(term, escape='\\')))
    if isinstance(start_date, date) or isinstance(end_date, date):
        from app.services.financial_report import KARACHI_TZ
        if isinstance(start_date, date):
            s_dt = datetime.combine(start_date, time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc)
            base_stmt = base_stmt.where(Order.placed_at >= s_dt)
        if isinstance(end_date, date):
            e_dt = datetime.combine(end_date + timedelta(days=1), time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc)
            base_stmt = base_stmt.where(Order.placed_at < e_dt)
    if isinstance(attention, str) and attention.strip().lower() == 'review_due':
        base_stmt = base_stmt.where(*holds_due)
    if isinstance(payment_method, str) and payment_method.strip():
        base_stmt = base_stmt.where(Order.payment_method == payment_method.strip().lower())
    if order_status:
        selection = order_status.strip().lower()
        if selection == 'hold_review':
            base_stmt = base_stmt.where(*holds_due)
        elif selection == 'pending_easypaisa':
            base_stmt = base_stmt.where(
                Order.payment_method == 'easypaisa',
                Order.payment_status == 'pending',
                Order.order_status.not_in(('cancelled', 'delivered', 'rto')),
            )
        else:
            base_stmt = base_stmt.where(Order.order_status == selection)

    count_stmt = select(func.count()).select_from(base_stmt.subquery())
    total = db.scalar(count_stmt) or 0
    hold_review_total = db.scalar(select(func.count()).select_from(Order).where(*holds_due)) or 0
    filtered_subq = base_stmt.with_only_columns(
        Order.order_status,
        Order.total_minor,
        Order.discount_amount_minor,
    ).subquery()
    fin_agg = db.execute(
        select(
            func.coalesce(func.sum(case((filtered_subq.c.order_status != "cancelled", filtered_subq.c.total_minor), else_=0)), 0),
            func.coalesce(func.sum(case((filtered_subq.c.order_status != "cancelled", filtered_subq.c.discount_amount_minor), else_=0)), 0),
            func.coalesce(func.sum(case((filtered_subq.c.order_status == "delivered", filtered_subq.c.total_minor), else_=0)), 0),
            func.count().filter(filtered_subq.c.order_status == "rto"),
        )
    ).one()

    stmt = (
        base_stmt.options(
            selectinload(Order.lines),
            selectinload(Order.receipts),
            selectinload(Order.shipments)
            .selectinload(Shipment.allocations)
            .selectinload(ShipmentAllocation.reservation),
            selectinload(Order.returns).selectinload(OrderReturn.refund_executions),
        )
        .order_by(Order.placed_at.desc(), Order.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    orders = db.scalars(stmt).unique().all()

    return AdminOrderListResponse(
        orders=[_order_to_response(o) for o in orders],
        total=total,
        page=page,
        page_size=page_size,
        hold_review_total=hold_review_total,
        filtered_booked_minor=int(fin_agg[0] or 0),
        filtered_discount_minor=int(fin_agg[1] or 0),
        filtered_delivered_minor=int(fin_agg[2] or 0),
        filtered_rto_count=int(fin_agg[3] or 0),
    )


def _resolve_line_image_url(
    product: Product | None,
    variant_id: int,
    media_by_product: dict[str, list[ProductMedia]],
) -> str | None:
    if product is None:
        return None
    links = media_by_product.get(product.id, [])
    for link in links:
        if link.variant_id == variant_id:
            return f"/api/v1/media/{link.asset_id}/content"
    for link in links:
        if link.role == "primary" and link.variant_id is None:
            return f"/api/v1/media/{link.asset_id}/content"
    if getattr(product, "legacy_media", True) is not False:
        return product.image_url
    return None


@router.get(
    "/orders/{order_id}",
    response_model=AdminOrderDetailResponse,
    summary="Get full enriched order detail for the dedicated Order Detail Page",
)
def get_order_detail(
    order_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> AdminOrderDetailResponse:
    stmt = (
        select(Order)
        .where(Order.id == order_id)
        .options(
            selectinload(Order.lines),
            selectinload(Order.receipts),
            selectinload(Order.shipments)
            .selectinload(Shipment.allocations)
            .selectinload(ShipmentAllocation.reservation),
            selectinload(Order.returns).selectinload(OrderReturn.refund_executions),
        )
    )
    order = db.scalars(stmt).unique().first()
    if order is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Order not found.",
        )

    base = _order_to_response(order)
    base_lines_by_id = {line.id: line for line in base.lines}

    line_ids = [line.id for line in order.lines]
    variant_ids = list({line.variant_id for line in order.lines})

    # Batch 1: Variants & Products
    variant_by_id: dict[int, Variant] = {}
    if variant_ids:
        variants = db.scalars(
            select(Variant)
            .where(Variant.id.in_(variant_ids))
            .options(joinedload(Variant.product))
        ).unique().all()
        variant_by_id = {v.id: v for v in variants}

    product_ids = list({v.product_id for v in variant_by_id.values() if v.product_id})

    # Batch 2: ProductMedia & MediaAsset
    media_by_product: dict[str, list[ProductMedia]] = {}
    if product_ids:
        media_links = db.scalars(
            select(ProductMedia)
            .where(ProductMedia.product_id.in_(product_ids))
            .options(joinedload(ProductMedia.asset))
            .order_by(ProductMedia.display_order.asc(), ProductMedia.id.asc())
        ).unique().all()
        for link in media_links:
            asset = link.asset
            if asset is None or asset.state != "ready" or asset.kind != "image":
                continue
            media_by_product.setdefault(link.product_id, []).append(link)

    # Batch 3: StockReservations
    reservations_by_line: dict[uuid.UUID, list[StockReservation]] = {}
    if line_ids:
        reservations = db.scalars(
            select(StockReservation)
            .where(StockReservation.order_line_id.in_(line_ids))
            .order_by(StockReservation.created_at.desc(), StockReservation.id.desc())
        ).all()
        for res in reservations:
            reservations_by_line.setdefault(res.order_line_id, []).append(res)

    # Batch 4: SupplierVariants & Suppliers
    sv_ids = list({r.supplier_variant_id for res_list in reservations_by_line.values() for r in res_list})
    sv_by_id: dict[uuid.UUID, SupplierVariant] = {}
    active_sv_by_variant: dict[int, SupplierVariant] = {}
    if sv_ids or variant_ids:
        sv_conditions = []
        if sv_ids:
            sv_conditions.append(SupplierVariant.id.in_(sv_ids))
        if variant_ids:
            sv_conditions.append(
                (SupplierVariant.variant_id.in_(variant_ids)) & SupplierVariant.active.is_(True)
            )
        sv_rows = db.scalars(
            select(SupplierVariant)
            .where(or_(*sv_conditions))
            .options(joinedload(SupplierVariant.supplier))
        ).unique().all()
        for sv in sv_rows:
            sv_by_id[sv.id] = sv
            if sv.active:
                active_sv_by_variant[sv.variant_id] = sv

    vendor_ids = list({
        v.product.vendor_id
        for v in variant_by_id.values()
        if v.product is not None and v.product.vendor_id is not None
    })
    vendor_by_id: dict[uuid.UUID, Supplier] = {}
    if vendor_ids:
        vendors = db.scalars(select(Supplier).where(Supplier.id.in_(vendor_ids))).all()
        vendor_by_id = {s.id: s for s in vendors}

    # Build enriched lines & cost totals
    enriched_lines: list[AdminOrderLineDetailSchema] = []
    total_acquisition_cost_minor = 0

    for line in order.lines:
        base_line = base_lines_by_id[line.id]
        variant = variant_by_id.get(line.variant_id)
        product = variant.product if variant else None

        line_res = reservations_by_line.get(line.id, [])
        active_res = [r for r in line_res if r.stage not in ("cancelled", "returned")]
        primary_res = active_res[0] if active_res else (line_res[0] if line_res else None)

        reservation_stage = primary_res.stage if primary_res else None
        reservation_quantity = (
            sum(r.quantity for r in active_res)
            if active_res
            else (primary_res.quantity if primary_res else None)
        )
        legacy_stock_hold = any(bool(r.legacy_stock_hold) for r in line_res)

        supplier: Supplier | None = None
        if primary_res and primary_res.supplier_variant_id in sv_by_id:
            supplier = sv_by_id[primary_res.supplier_variant_id].supplier
        elif line.variant_id in active_sv_by_variant:
            supplier = active_sv_by_variant[line.variant_id].supplier
        elif product is not None and product.vendor_id is not None:
            supplier = vendor_by_id.get(product.vendor_id)

        line_cost_minor = (
            line.acquisition_cost_minor
            if line.acquisition_cost_minor is not None
            else (line.unit_cost_minor or 0) * line.quantity
        )
        total_acquisition_cost_minor += line_cost_minor

        enriched_lines.append(
            AdminOrderLineDetailSchema(
                **base_line.model_dump(exclude={"product_slug", "image_url"}),
                product_id=product.id if product else None,
                product_slug=product.slug if product else None,
                image_url=_resolve_line_image_url(product, line.variant_id, media_by_product),
                unit_cost_minor=line.unit_cost_minor,
                acquisition_cost_minor=line.acquisition_cost_minor,
                ownership_source=line.ownership_source or "vendor_consignment",
                supplier_id=supplier.id if supplier else None,
                supplier_name=supplier.name if supplier else None,
                supplier_handle=supplier.slug if supplier else None,
                reservation_stage=reservation_stage,
                reservation_quantity=reservation_quantity,
                legacy_stock_hold=legacy_stock_hold,
            )
        )

    # Batch 5: Customer risk & order history summary
    customer_summary: AdminOrderCustomerSummarySchema | None = None
    if order.customer_id is not None:
        customer = db.get(Customer, order.customer_id)
        if customer is not None:
            stats_row = db.execute(
                select(
                    func.count(Order.id).label("total_orders"),
                    func.coalesce(
                        func.sum(case((Order.order_status == "delivered", 1), else_=0)), 0
                    ).label("delivered_orders"),
                    func.coalesce(
                        func.sum(case((Order.order_status == "rto", 1), else_=0)), 0
                    ).label("rto_orders"),
                ).where(Order.customer_id == customer.id)
            ).first()
            total_orders = int(stats_row.total_orders or 0) if stats_row is not None else 0
            delivered_orders = int(stats_row.delivered_orders or 0) if stats_row is not None else 0
            rto_orders = int(stats_row.rto_orders or 0) if stats_row is not None else 0
            customer_summary = AdminOrderCustomerSummarySchema(
                customer_id=customer.id,
                total_orders=total_orders,
                delivered_orders=delivered_orders,
                rto_orders=rto_orders,
                reliability_pct=_calc_reliability_pct(delivered_orders, rto_orders),
                is_vip=(customer.risk_flag == "vip"),
                is_blacklisted=bool(customer.cod_blocked or customer.risk_flag == "watchlist"),
            )

    econ = get_single_order_economics(db, order) or {}
    outbound_shipping = int(econ.get("outbound_shipping_cost_minor", 0))
    rto_cost = int(econ.get("rto_courier_cost_minor", 0))
    extra_return_freight = int(econ.get("extra_return_freight_minor", 0))
    damaged_writeoff = int(econ.get("damaged_writeoff_minor", 0))
    refunded_sales = int(econ.get("refunded_sales_minor", 0))
    returned_cogs = int(econ.get("returned_cogs_minor", 0))
    attributed_overhead = int(econ.get("attributed_overhead_minor", 0))
    estimated_contribution_minor = int(econ.get("estimated_contribution_minor", 0))

    from app.models.order_access import OrderAccessGrant
    from app.models.suppliers import UserAccount
    from app.schemas.admin import AdminOrderAccessGrantItem, AdminOrderAccessSummarySchema

    now_utc = datetime.now(timezone.utc)
    grant_rows = db.execute(
        select(OrderAccessGrant, UserAccount.auth_subject)
        .outerjoin(UserAccount, UserAccount.id == OrderAccessGrant.issued_by_user_id)
        .where(OrderAccessGrant.order_id == order.id)
        .order_by(OrderAccessGrant.created_at.desc())
    ).all()
    active_grants = [
        g for g, _uname in grant_rows
        if g.revoked_at is None and g.expires_at > now_utc
    ]
    revoked_grants = [g for g, _uname in grant_rows if g.revoked_at is not None]
    access_summary = AdminOrderAccessSummarySchema(
        active_grant_count=len(active_grants),
        revoked_grant_count=len(revoked_grants),
        latest_expires_at=max((g.expires_at for g in active_grants), default=None),
        recent_grants=[
            AdminOrderAccessGrantItem(
                id=g.id,
                created_at=g.created_at,
                expires_at=g.expires_at,
                revoked_at=g.revoked_at,
                issue_note=g.issue_note,
                issued_by_username=uname.split(':', 1)[-1] if uname else None,
            )
            for g, uname in grant_rows[:5]
        ],
    )

    from app.schemas.admin import PaymentFraudAlertItem

    fraud_alerts: list[PaymentFraudAlertItem] = []
    if order.receipts:
        tids = sorted({r.bank_reference.strip().lower() for r in order.receipts if r.bank_reference and r.bank_reference.strip()})
        if tids:
            dup_tid_orders = db.scalars(
                select(Order.order_number)
                .join(PaymentReceipt, PaymentReceipt.order_id == Order.id)
                .where(
                    Order.id != order.id,
                    PaymentReceipt.bank_reference.is_not(None),
                    func.lower(func.trim(PaymentReceipt.bank_reference)).in_(tids),
                )
                .distinct()
                .order_by(Order.order_number.asc())
            ).all()
            if dup_tid_orders:
                fraud_alerts.append(
                    PaymentFraudAlertItem(
                        kind="duplicate_tid",
                        message=f"Duplicate Transaction ID (TID) also submitted on order(s): {', '.join(dup_tid_orders)}.",
                        matching_order_numbers=list(dup_tid_orders),
                    )
                )
        digests = sorted({
            r.receipt_image_url.rsplit("/payment-evidence/", 1)[-1]
            for r in order.receipts
            if "/payment-evidence/" in (r.receipt_image_url or "")
        })
        if digests:
            dup_img_clauses = [PaymentReceipt.receipt_image_url.like(f"%/payment-evidence/{d}") for d in digests]
            dup_img_orders = db.scalars(
                select(Order.order_number)
                .join(PaymentReceipt, PaymentReceipt.order_id == Order.id)
                .where(Order.id != order.id, or_(*dup_img_clauses))
                .distinct()
                .order_by(Order.order_number.asc())
            ).all()
            if dup_img_orders:
                fraud_alerts.append(
                    PaymentFraudAlertItem(
                        kind="duplicate_screenshot",
                        message=f"Identical payment screenshot image was also uploaded on order(s): {', '.join(dup_img_orders)}.",
                        matching_order_numbers=list(dup_img_orders),
                    )
                )

    base_data = base.model_dump()
    base_data["lines"] = enriched_lines
    return AdminOrderDetailResponse(
        **base_data,
        customer_summary=customer_summary,
        access_summary=access_summary,
        shipping_rule_snapshot=order.shipping_rule_snapshot,
        payment_instructions_reference=order.payment_instructions_reference,
        payment_fraud_alerts=fraud_alerts,
        total_acquisition_cost_minor=total_acquisition_cost_minor,
        estimated_contribution_minor=estimated_contribution_minor,
        outbound_shipping_cost_minor=outbound_shipping,
        rto_courier_cost_minor=rto_cost,
        extra_return_freight_minor=extra_return_freight,
        damaged_writeoff_minor=damaged_writeoff,
        refunded_sales_minor=refunded_sales,
        returned_cogs_minor=returned_cogs,
        attributed_overhead_minor=attributed_overhead,
    )


@router.post(
    "/orders/{order_id}/verify-payment",
    response_model=OrderResponseSchema,
    summary="Owner verifies received bank transfer or EasyPaisa payment funds",
)
def verify_payment_endpoint(
    order_id: uuid.UUID,
    receipt_id: Optional[uuid.UUID] = Query(None),
    confirm_order: bool = Query(False),
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> OrderResponseSchema:
    try:
        order = verify_bank_payment(
            db,
            order_id=order_id,
            verified_by_user_id=principal.owner.user_id,
            receipt_id=receipt_id,
            confirm_order=confirm_order,
        )
        db.commit()
        db.refresh(order)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _order_to_response(order)


@router.post(
    "/orders/{order_id}/reject-payment",
    response_model=OrderResponseSchema,
    summary="Owner rejects EasyPaisa payment proof (request re-upload or cancel order)",
)
def reject_payment_endpoint(
    order_id: uuid.UUID,
    payload: EasypaisaRejectRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> OrderResponseSchema:
    from app.services.orders import reject_easypaisa_payment
    try:
        order = reject_easypaisa_payment(
            db,
            order_id=order_id,
            actor_user_id=principal.owner.user_id,
            action=payload.action,
            reason=payload.reason,
            receipt_id=payload.receipt_id,
        )
        variant_ids = [line.variant_id for line in order.lines if line.variant_id is not None]
        db.commit()
        db.refresh(order)
        if payload.action == 'cancel_order' and variant_ids:
            from app.services.stock_events import publish_stock_update
            publish_stock_update(variant_ids, db)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _order_to_response(order)


@router.post(
    "/orders/{order_id}/confirm-supplier",
    response_model=OrderResponseSchema,
    summary="Record operational supplier acceptance and allocate inventory for fulfillment",
)
def confirm_supplier_endpoint(
    order_id: uuid.UUID,
    payload: Optional[SupplierAcceptanceRequest] = None,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    notes = payload.notes if payload else None
    try:
        order = confirm_supplier_acceptance(
            db,
            order_id=order_id,
            supplier_notes=notes,
        )
        db.commit()
        db.refresh(order)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _order_to_response(order)


@router.post('/orders/{order_id}/confirm-pickup', response_model=OrderResponseSchema)
def confirm_pickup_endpoint(order_id: uuid.UUID, db: Session = Depends(get_db),
                            principal: OwnerPrincipal = Depends(require_owner_session)):
    from app.services.orders import confirm_supplier_pickup
    try:
        order = confirm_supplier_pickup(db, order_id, principal.owner.user_id)
        db.commit()
        return _order_to_response(order)
    except ValueError as error:
        db.rollback()
        raise HTTPException(409, str(error)) from error


class OwnershipLotInput(BaseModel):
    quantity: int = Field(ge=1, le=2147483647)
    unit_cost_minor: int = Field(ge=0, le=2147483647)


class OwnershipReviewInput(BaseModel):
    expected_version: int = Field(ge=0)
    owned_lots: list[OwnershipLotInput] = Field(default_factory=list, max_length=100)
    note: str = Field(min_length=5, max_length=500)


@router.post('/inventory/{mapping_id}/ownership-review')
def reconcile_inventory_ownership(mapping_id: uuid.UUID, payload: OwnershipReviewInput,
    db: Session = Depends(get_db), principal: OwnerPrincipal = Depends(require_owner_session)):
    from app.models.owned_stock import OwnedStockLot
    balance = db.scalar(select(InventoryBalance).where(InventoryBalance.supplier_variant_id == mapping_id)
                        .with_for_update().execution_options(populate_existing=True))
    if not balance or not balance.ownership_review_required:
        raise HTTPException(409, 'No pending legacy ownership review for this source.')
    mapping = db.get(SupplierVariant, mapping_id)
    product = mapping.variant.product
    if (product.stock_management_source == 'vendor_managed' and product.vendor_id != mapping.supplier_id) or (
            product.stock_management_source == 'alphazee_managed' and mapping.supplier.supplier_type != 'alphazee_internal'):
        raise HTTPException(409, 'Reconcile the product stock responsibility first; it must agree with this inventory source.')
    summary = get_stock_summary(db, mapping_id)
    if summary.held or balance.version != payload.expected_version:
        raise HTTPException(409, 'Resolve holds and reload the latest inventory before reviewing ownership.')
    from app.services.stock_ownership import owned_physical
    if sum(lot.quantity for lot in payload.owned_lots) + owned_physical(db, mapping_id) > balance.on_hand:
        raise HTTPException(422, 'Owned units cannot exceed the existing physical balance.')
    adjust_inventory(db, supplier_variant_id=mapping_id, actor_user_id=principal.owner.user_id,
        new_on_hand=balance.on_hand, expected_version=balance.version, reason='adjustment_correction',
        notes=f'Legacy ownership review: {payload.note}')
    for index, lot in enumerate(payload.owned_lots):
        db.add(OwnedStockLot(supplier_variant_id=mapping_id, remaining_quantity=lot.quantity,
            unit_cost_minor=lot.unit_cost_minor, source_ref=f'ownership_review:{mapping_id}:{balance.version}:{index}'))
    balance.ownership_review_required = False
    db.commit()
    return {'reviewed': True}


@router.get('/orders/{order_id}/payment-instructions-preview')
def payment_instructions_preview_endpoint(order_id: uuid.UUID, db: Session = Depends(get_db)) -> dict:
    try:
        return preview_bank_instructions(db, order_id)
    except ValueError as error:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post('/orders/{order_id}/instructions-sent', response_model=OrderResponseSchema)
def instructions_sent_endpoint(order_id: uuid.UUID, payload: PaymentInstructionsSentRequest,
                               db: Session = Depends(get_db),
                               principal: OwnerPrincipal = Depends(require_owner_session)) -> OrderResponseSchema:
    try:
        order = record_payment_instructions_sent(db, order_id=order_id,
            actor_user_id=principal.owner.user_id, channel=payload.channel, reference=payload.reference)
        db.commit()
        db.refresh(order)
        return _order_to_response(order)
    except ValueError as error:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post('/orders/review-expired', summary='Flag expired unpaid bank transfers for owner review')
def review_expired_orders_endpoint(
    db: Session = Depends(get_db),
) -> dict:
    review_orders = mark_expired_bank_orders_for_review(db)
    db.commit()
    return {
        'review_count': len(review_orders),
        'review_order_ids': [str(order.id) for order in review_orders],
    }


@router.post('/orders/{order_id}/payment-review', response_model=OrderResponseSchema)
def resolve_payment_review_endpoint(order_id: uuid.UUID, payload: PaymentReviewResolutionRequest,
                                    db: Session = Depends(get_db),
                                    principal: OwnerPrincipal = Depends(require_owner_session)) -> OrderResponseSchema:
    try:
        order = resolve_payment_review(db, order_id=order_id,
            actor_user_id=principal.owner.user_id, resolution=payload.resolution,
            funds_checked=payload.funds_checked, note=payload.note)
        db.commit()
        db.refresh(order)
        return _order_to_response(order)
    except ValueError as error:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post(
    "/orders/{order_id}/deliver",
    response_model=OrderResponseSchema,
    summary="Mark order as delivered, fulfilling reservations and decrementing inventory",
)
def deliver_order_endpoint(
    order_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    try:
        order = deliver_order(db, order_id=order_id)
        db.commit()
        db.refresh(order)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _order_to_response(order)


@router.post(
    "/orders/{order_id}/cancel",
    response_model=OrderResponseSchema,
    summary="Cancel order and immediately release all held reservations",
)
def cancel_order_endpoint(
    order_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    try:
        order = cancel_order(db, order_id=order_id)
        db.commit()
        db.refresh(order)
        publish_stock_update([l.variant_id for l in order.lines if l.variant_id is not None], db)
    except OrderNotCancellableError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(err),
        ) from err
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _order_to_response(order)


@router.post(
    "/orders/{order_id}/rto",
    response_model=OrderResponseSchema,
    summary="Initiate RTO return for a dispatched order in transit with courier",
)
def initiate_rto_endpoint(
    order_id: uuid.UUID,
    payload: Optional[OrderRtoInitiateRequest] = None,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    reason = payload.reason if payload else None
    courier_cost = payload.rto_courier_cost_minor if payload else 0
    try:
        shipment = initiate_rto_order(
            db,
            order_id=order_id,
            rto_reason=reason,
            rto_courier_cost_minor=courier_cost,
        )
        db.commit()
        db.refresh(shipment.order)
        publish_stock_update([l.variant_id for l in shipment.order.lines if l.variant_id is not None], db)
        return _order_to_response(shipment.order)
    except OrderNotDispatchableError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(err),
        ) from err
    except ShipmentError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.post(
    "/orders/{order_id}/rto-received",
    response_model=OrderResponseSchema,
    summary="Record received RTO quantities in quarantine",
)
def receive_rto_endpoint(
    order_id: uuid.UUID,
    payload: RtoReceivedRequest,
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    try:
        received = {line.order_line_id: line.received_quantity for line in payload.lines}
        if len(received) != len(payload.lines):
            raise ShipmentError('Each order line must appear once in the receipt.')
        shipment = receive_rto_parcel(db, order_id=order_id, received_quantities=received)
        db.commit()
        db.refresh(shipment.order)
        publish_stock_update([l.variant_id for l in shipment.order.lines if l.variant_id is not None], db)
        return _order_to_response(shipment.order)
    except ShipmentError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.post(
    "/orders/{order_id}/rto-inspect",
    response_model=OrderResponseSchema,
    summary="Record physical condition inspection and restock resalable RTO inventory",
)
def inspect_rto_endpoint(
    order_id: uuid.UUID,
    payload: RtoInspectionRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> OrderResponseSchema:
    try:
        lines = {line.order_line_id: (line.sellable_quantity, line.damaged_quantity)
                 for line in payload.lines}
        if len(lines) != len(payload.lines):
            raise ShipmentError('Each order line must appear once in the inspection.')
        shipment = inspect_and_restock_order(
            db,
            order_id=order_id,
            lines=lines,
            notes=payload.notes,
            actor_user_id=principal.owner.user_id,
        )
        db.commit()
        db.refresh(shipment.order)
        publish_stock_update([l.variant_id for l in shipment.order.lines if l.variant_id is not None], db)
        return _order_to_response(shipment.order)
    except ShipmentError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err




@router.get(
    "/overview",
    response_model=AdminOverviewMetricsResponse,
    summary="Get high-level business metrics for owner dashboard",
)
def get_admin_overview(db: Session = Depends(get_db)) -> AdminOverviewMetricsResponse:
    cache_key: str | None = None
    if cache.cache_enabled():
        cache_key = cache.admin_overview_key(cache.db_scope(db))
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict):
            try:
                return AdminOverviewMetricsResponse.model_validate(cached)
            except Exception:
                pass

    # A bank prepayment is cash, not a delivered sale. Keep the legacy field name
    # for API compatibility while showing the delivered-sales definition.
    financial = get_financial_summary(db)
    gross_rev_minor = financial['delivered_sales_minor']

    # 2. Orders breakdown (single aggregate scan)
    order_counts = db.execute(
        select(
            func.count(Order.id),
            func.count(Order.id).filter(Order.order_status == "placed"),
            func.count(Order.id).filter(Order.order_status == "confirmed"),
            func.count(Order.id).filter(Order.order_status == "delivered"),
        )
    ).one()
    total_orders = int(order_counts[0] or 0)
    pending_orders = int(order_counts[1] or 0)
    confirmed_orders = int(order_counts[2] or 0)
    delivered_orders = int(order_counts[3] or 0)

    # 3. Catalog inventory summary & low stock (< 3 units available)
    sv_stmt = select(SupplierVariant).where(SupplierVariant.active.is_(True))
    active_svs = db.scalars(sv_stmt).all()
    total_skus = len(active_svs)
    metrics = get_inventory_metrics_bulk(db, active_svs)
    low_stock_count = sum(1 for m in metrics.values() if m.available <= 2)

    formatted_rev = (
        f"PKR {gross_rev_minor // 100:,}"
        if gross_rev_minor % 100 == 0
        else f"PKR {gross_rev_minor / 100:,.2f}"
    )

    result = AdminOverviewMetricsResponse(
        gross_revenue_minor=gross_rev_minor,
        formatted_gross_revenue=formatted_rev,
        total_orders=total_orders,
        pending_orders=pending_orders,
        confirmed_orders=confirmed_orders,
        delivered_orders=delivered_orders,
        total_skus=total_skus,
        low_stock_skus=low_stock_count,
        cash_received_minor=financial['business_cash_received_minor'],
        courier_held_cod_minor=financial['courier_held_cod_minor'],
        refund_outstanding_minor=financial['refund_outstanding_minor'],
        estimated_contribution_minor=financial['gross_profit_minor'],
    )
    if cache_key is not None:
        cache.set_json(cache_key, result.model_dump(mode="json"), 15)
    return result


@router.get(
    "/overview/dashboard",
    response_model=AdminOverviewDashboardResponse,
    summary="Get full Overview Command Center metrics, trends, funnel, and action queue",
)
def get_admin_overview_dashboard(
    preset: str = Query("30d", description="today, 7d, 30d, this_month, last_month, all_time, custom"),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    db: Session = Depends(get_db),
) -> AdminOverviewDashboardResponse:
    cache_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        adm_ov_ep = cache.get_epochs_for_scope(scope, "adm_ov")[0]
        cache_key = f"{cache.admin_overview_key(scope)}:dash:{adm_ov_ep}:{preset}:{start_date}:{end_date}"
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict):
            try:
                return AdminOverviewDashboardResponse.model_validate(cached)
            except Exception:
                pass
    result = build_overview_dashboard(db, preset=preset, start_date=start_date, end_date=end_date)
    if cache_key is not None:
        cache.set_json(cache_key, result.model_dump(mode="json"), 15)
    return result


@router.get(
    "/overview/cod-receivables",
    response_model=OverviewCodReceivablesResponse,
    summary="Get unremitted delivered COD shipments grouped by courier for drill-down drawer",
)
def get_overview_cod_receivables(
    courier: Optional[str] = Query(None),
    db: Session = Depends(get_db),
) -> OverviewCodReceivablesResponse:
    return get_cod_receivables_detail(db, courier=courier)


@router.get(
    "/overview/funnel-products",
    response_model=OverviewProductFunnelResponse,
    summary="Get per-product storefront funnel (views, cart adds, orders) for drill-down drawer",
)
def get_overview_funnel_products(
    preset: str = Query("30d"),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    db: Session = Depends(get_db),
) -> OverviewProductFunnelResponse:
    return get_product_funnel_detail(db, preset=preset, start_date=start_date, end_date=end_date)


@router.get(
    "/overview/rto-diagnostics",
    response_model=OverviewRtoDiagnosticsResponse,
    summary="Get RTO breakdown by city, courier, and reason for drill-down drawer",
)
def get_overview_rto_diagnostics(
    preset: str = Query("30d"),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    db: Session = Depends(get_db),
) -> OverviewRtoDiagnosticsResponse:
    return get_rto_diagnostics_detail(db, preset=preset, start_date=start_date, end_date=end_date)


def _build_supplier_detail_response(
    db: Session,
    supplier: Supplier,
    *,
    portal_username: Optional[str] = None,
) -> SupplierResponseSchema:
    supplier_product_filter = or_(
        Product.vendor_id == supplier.id,
        Product.id.in_(
            select(Variant.product_id)
            .join(SupplierVariant, SupplierVariant.variant_id == Variant.id)
            .where(
                SupplierVariant.supplier_id == supplier.id,
                SupplierVariant.active.is_(True),
            )
        ),
    )
    status_rows = db.execute(
        select(Product.status, func.count(func.distinct(Product.id)))
        .where(supplier_product_filter)
        .group_by(Product.status)
    ).all()
    status_counts = {row[0]: int(row[1]) for row in status_rows}
    published_products_count = status_counts.get("published", 0)
    draft_products_count = status_counts.get("draft", 0)
    main_products_count = published_products_count + draft_products_count

    total_stock_count = int(
        db.scalar(
            select(func.coalesce(func.sum(InventoryBalance.on_hand), 0))
            .select_from(SupplierVariant)
            .outerjoin(InventoryBalance, InventoryBalance.supplier_variant_id == SupplierVariant.id)
            .where(SupplierVariant.supplier_id == supplier.id, SupplierVariant.active.is_(True))
        )
        or 0
    )

    login_rows = db.execute(
        select(VendorUser.username, VendorUser.is_active)
        .where(VendorUser.vendor_id == supplier.id)
        .order_by(VendorUser.created_at.asc())
    ).all()
    total_logins_count = len(login_rows)
    active_logins_count = sum(1 for _, is_active in login_rows if is_active)
    resolved_username = portal_username
    if resolved_username is None:
        resolved_username = next(
            (uname for uname, is_active in login_rows if is_active),
            login_rows[0][0] if login_rows else None,
        )

    open_shortages_count = int(
        db.scalar(
            select(func.count(VendorStockShortage.id)).where(
                VendorStockShortage.vendor_id == supplier.id,
                VendorStockShortage.status == "open",
            )
        )
        or 0
    )

    return SupplierResponseSchema(
        id=supplier.id,
        name=supplier.name,
        slug=supplier.slug,
        status=supplier.status,
        supplier_type=supplier.supplier_type,
        whatsapp_number=supplier.whatsapp_number,
        contact_person=supplier.contact_person,
        business_type=supplier.business_type,
        cnic=supplier.cnic,
        ntn=supplier.ntn,
        email=supplier.email,
        warehouse_address=supplier.warehouse_address,
        city=supplier.city,
        bank_name=supplier.bank_name,
        bank_account_title=supplier.bank_account_title,
        bank_iban=supplier.bank_iban,
        lead_time_days=supplier.lead_time_days,
        onboarding_status=supplier.onboarding_status,
        portal_username=resolved_username,
        main_products_count=main_products_count,
        total_stock_count=total_stock_count,
        notes=supplier.notes,
        created_at=supplier.created_at,
        updated_at=supplier.updated_at,
        published_products_count=published_products_count,
        draft_products_count=draft_products_count,
        open_shortages_count=open_shortages_count,
        active_logins_count=active_logins_count,
        total_logins_count=total_logins_count,
    )


@router.get(
    "/suppliers/by-handle/{handle}",
    response_model=SupplierResponseSchema,
    summary="Get full supplier detail by UUID, portal username, slug, or name",
)
def get_supplier_by_handle_endpoint(
    handle: str,
    db: Session = Depends(get_db),
) -> SupplierResponseSchema:
    from app.api.v1.supplier_finance import resolve_supplier_by_handle

    supplier, portal_username = resolve_supplier_by_handle(db, handle)
    return _build_supplier_detail_response(db, supplier, portal_username=portal_username)


@router.patch(
    "/suppliers/{supplier_id}",
    response_model=SupplierResponseSchema,
    summary="Update supplier profile, status, or onboarding state",
)
def update_supplier_endpoint(
    supplier_id: uuid.UUID,
    payload: SupplierUpdateRequest,
    db: Session = Depends(get_db),
) -> SupplierResponseSchema:
    supplier = db.get(Supplier, supplier_id)
    if not supplier:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Supplier not found.",
        )

    if (
        supplier.supplier_type == "alphazee_internal"
        and "status" in payload.model_fields_set
        and payload.status != "active"
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot deactivate or suspend the internal AlphaZee supplier.",
        )

    non_nullable_fields = {"name", "status", "onboarding_status", "lead_time_days"}
    for field_name in payload.model_fields_set:
        value = getattr(payload, field_name)
        if field_name in non_nullable_fields:
            if value is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Field '{field_name}' cannot be null.",
                )
            if isinstance(value, str):
                value = value.strip()
                if not value or (field_name == "name" and len(value) < 2):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Field '{field_name}' cannot be empty.",
                    )
            setattr(supplier, field_name, value)
        else:
            if isinstance(value, str):
                trimmed = value.strip()
                value = trimmed if trimmed else None
            setattr(supplier, field_name, value)

    try:
        db.commit()
        db.refresh(supplier)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return _build_supplier_detail_response(db, supplier)


@router.get(
    "/suppliers",
    response_model=SupplierListResponse,
    summary="List all registered suppliers",
)
def list_suppliers_endpoint(
    include_internal: bool = False,
    db: Session = Depends(get_db),
) -> SupplierListResponse:
    cache_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        adm_sup_ep = cache.get_epochs_for_scope(scope, "adm_sup")[0]
        cache_key = cache.admin_key(scope, "suppliers", adm_sup_ep, "all" if include_internal else "ext")
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict):
            try:
                return SupplierListResponse.model_validate(cached)
            except Exception:
                pass
    stmt = select(Supplier).order_by(Supplier.name.asc())
    if not include_internal:
        stmt = stmt.where(Supplier.supplier_type != "alphazee_internal")
    suppliers = db.scalars(stmt).all()

    # Pre-aggregate main product counts and stock units per supplier
    counts_stmt = (
        select(
            SupplierVariant.supplier_id,
            func.count(func.distinct(Variant.product_id)).label("main_products_count"),
            func.coalesce(func.sum(InventoryBalance.on_hand), 0).label("total_stock_count"),
        )
        .select_from(SupplierVariant)
        .join(Variant, Variant.id == SupplierVariant.variant_id)
        .outerjoin(InventoryBalance, InventoryBalance.supplier_variant_id == SupplierVariant.id)
        .where(SupplierVariant.active.is_(True))
        .group_by(SupplierVariant.supplier_id)
    )
    counts_map = {row.supplier_id: (row.main_products_count, int(row.total_stock_count)) for row in db.execute(counts_stmt).all()}

    # Pre-fetch portal usernames
    vu_stmt = (
        select(VendorUser.vendor_id, VendorUser.username)
        .where(VendorUser.is_active.is_(True))
        .order_by(VendorUser.created_at.asc())
    )
    username_map = {row.vendor_id: row.username for row in db.execute(vu_stmt).all()}

    result = SupplierListResponse(
        suppliers=[
            SupplierResponseSchema(
                id=s.id,
                name=s.name,
                slug=s.slug,
                status=s.status,
                supplier_type=s.supplier_type,
                whatsapp_number=s.whatsapp_number,
                contact_person=s.contact_person,
                business_type=s.business_type,
                cnic=s.cnic,
                ntn=s.ntn,
                email=s.email,
                warehouse_address=s.warehouse_address,
                city=s.city,
                bank_name=s.bank_name,
                bank_account_title=s.bank_account_title,
                bank_iban=s.bank_iban,
                lead_time_days=s.lead_time_days,
                onboarding_status=s.onboarding_status,
                portal_username=username_map.get(s.id),
                main_products_count=counts_map.get(s.id, (0, 0))[0],
                total_stock_count=counts_map.get(s.id, (0, 0))[1],
                notes=s.notes,
            )
            for s in suppliers
        ],
        total=len(suppliers),
    )
    if cache_key:
        cache.set_json(cache_key, result.model_dump(mode="json"), 300)
    return result


@router.post(
    "/suppliers",
    response_model=SupplierResponseSchema,
    status_code=status.HTTP_201_CREATED,
    summary="Register a new supplier",
)
def create_supplier_endpoint(
    payload: SupplierCreateRequest,
    db: Session = Depends(get_db),
) -> SupplierResponseSchema:
    existing = db.scalars(select(Supplier).where(Supplier.slug == payload.slug.strip())).first()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Supplier slug {payload.slug!r} is already in use.",
        )

    try:
        supplier = Supplier(
            name=payload.name.strip(),
            slug=payload.slug.strip(),
            status=payload.status.strip(),
            onboarding_status="active",
            notes=payload.notes.strip() if payload.notes else None,
        )
        db.add(supplier)
        db.commit()
        db.refresh(supplier)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err

    return SupplierResponseSchema(
        id=supplier.id,
        name=supplier.name,
        slug=supplier.slug,
        status=supplier.status,
        onboarding_status=supplier.onboarding_status,
        notes=supplier.notes,
    )


@router.post(
    "/suppliers/quick-provision",
    response_model=SupplierResponseSchema,
    status_code=status.HTTP_201_CREATED,
    summary="Atomically register an approved supplier and provision initial vendor user login",
)
def quick_provision_supplier_endpoint(
    payload: SupplierQuickProvisionRequest,
    db: Session = Depends(get_db),
) -> SupplierResponseSchema:
    import re
    clean_username = payload.username.strip().lower()
    existing_user = db.scalars(select(VendorUser).where(VendorUser.username == clean_username)).first()
    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Portal username '{clean_username}' is already in use.",
        )

    base_slug = re.sub(r'[^a-z0-9]+', '-', payload.name.lower()).strip('-')
    if not base_slug:
        base_slug = re.sub(r'[^a-z0-9]+', '-', clean_username).strip('-')
    if not base_slug:
        base_slug = f"sup-{uuid.uuid4().hex[:6]}"

    slug = base_slug
    counter = 1
    while db.scalars(select(Supplier).where(Supplier.slug == slug)).first():
        slug = f"{base_slug}-{counter}"
        counter += 1

    try:
        supplier = Supplier(
            name=payload.name.strip(),
            slug=slug,
            whatsapp_number=payload.whatsapp_number.strip(),
            status="active",
            onboarding_status="pending_profile",
            lead_time_days=2,
            notes=payload.notes.strip() if payload.notes else None,
        )
        db.add(supplier)
        db.flush()

        from app.services import vendor_portal as vp_service
        from app.services import supplier_finance as sf_service

        vp_service.provision_vendor_user(
            db,
            vendor_id=supplier.id,
            username=clean_username,
            password=payload.password,
            allow_short_local=False,
        )

        sf_service.get_or_create_supplier_agreement(db, supplier.id)

        db.commit()
        db.refresh(supplier)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err
    except Exception:
        db.rollback()
        logging.getLogger("alphazee.admin").exception("Failed to quick-provision supplier")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Unable to provision supplier right now. Please try again.",
        )

    return SupplierResponseSchema(
        id=supplier.id,
        name=supplier.name,
        slug=supplier.slug,
        status=supplier.status,
        supplier_type=supplier.supplier_type,
        whatsapp_number=supplier.whatsapp_number,
        onboarding_status=supplier.onboarding_status,
        portal_username=clean_username,
        main_products_count=0,
        total_stock_count=0,
        notes=supplier.notes,
    )


@router.get('/catalog/variants', response_model=list[CatalogVariantAdminSchema])
def list_catalog_variants_for_owner(db: Session = Depends(get_db)) -> list[CatalogVariantAdminSchema]:
    variants = db.scalars(select(Variant).options(joinedload(Variant.product)).order_by(Variant.sku)).all()
    active_links = db.scalars(select(SupplierVariant).where(SupplierVariant.active.is_(True))).all()
    links = {link.variant_id: link for link in active_links}
    return [CatalogVariantAdminSchema(
        id=variant.id, product_title=variant.product.title or 'Untitled draft', sku=variant.sku,
        size=variant.size, color=variant.color, is_active=variant.is_active,
        active_supplier_id=links[variant.id].supplier_id if variant.id in links else None,
        supplier_cost_minor=links[variant.id].supplier_cost_minor if variant.id in links else None,
    ) for variant in variants]


@router.post(
    "/suppliers/{supplier_id}/variants",
    response_model=SupplierVariantResponseSchema,
    status_code=status.HTTP_200_OK,
    summary="Assign a catalog variant to a supplier and set wholesale cost",
)
def assign_supplier_variant_endpoint(
    supplier_id: uuid.UUID,
    payload: SupplierVariantAssignRequest,
    db: Session = Depends(get_db),
) -> SupplierVariantResponseSchema:
    supplier = db.get(Supplier, supplier_id)
    if not supplier:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Supplier {supplier_id} not found.",
        )

    product_id = db.scalar(select(Variant.product_id).where(Variant.id == payload.variant_id))
    db.scalar(select(Product).where(Product.id == product_id).with_for_update().execution_options(populate_existing=True))
    variant = db.scalar(select(Variant).where(Variant.id == payload.variant_id).with_for_update().execution_options(populate_existing=True))
    if not variant:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Variant {payload.variant_id} not found in catalog.",
        )

    if payload.active and supplier.status != 'active':
        raise HTTPException(422, 'Choose an active supplier before enabling its mapping')
    product = variant.product
    if payload.active:
        expected_supplier = product.vendor_id
        if product.stock_management_source == 'alphazee_managed':
            from app.models.suppliers import get_or_create_internal_supplier
            expected_supplier = get_or_create_internal_supplier(db).id
        if supplier_id != expected_supplier:
            raise HTTPException(409, 'Change stock responsibility in the product editor first; variant suppliers must match the product.')
    # The variant lock serializes assignment with checkout and other assignments.
    if payload.active:
        stmt = (
            select(SupplierVariant)
            .where(
                SupplierVariant.variant_id == payload.variant_id,
                SupplierVariant.active.is_(True),
            )
        )
        existing_actives = db.scalars(stmt).all()
        for sv in existing_actives:
            if sv.supplier_id != supplier_id:
                sv.active = False
        db.flush()  # Release the partial unique active-mapping index before insert.

    # Check if a link already exists between this supplier and variant
    existing_sv = db.scalars(
        select(SupplierVariant).where(
            SupplierVariant.supplier_id == supplier_id,
            SupplierVariant.variant_id == payload.variant_id,
        )
    ).first()

    if existing_sv:
        existing_sv.supplier_cost_minor = payload.supplier_cost_minor
        existing_sv.active = payload.active
        target_sv = existing_sv
    else:
        target_sv = SupplierVariant(
            supplier_id=supplier_id,
            variant_id=payload.variant_id,
            supplier_cost_minor=payload.supplier_cost_minor,
            active=payload.active,
        )
        db.add(target_sv)
        db.flush()

    # A retained legacy link may not yet have a balance. Creating an empty
    # balance never moves stock or reservations from another supplier.
    bal = db.get(InventoryBalance, target_sv.id)
    if not bal:
        bal = InventoryBalance(supplier_variant_id=target_sv.id, on_hand=0, version=1)
        db.add(bal)

    try:
        db.flush()
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, 'Supplier mapping changed concurrently; reload and retry') from None
    db.refresh(target_sv)

    return SupplierVariantResponseSchema(
        id=target_sv.id,
        supplier_id=target_sv.supplier_id,
        variant_id=target_sv.variant_id,
        supplier_cost_minor=target_sv.supplier_cost_minor or 0,
        active=target_sv.active,
    )


@router.post(
    "/orders/{order_id}/dispatch",
    response_model=ShipmentAdminResponseSchema,
    status_code=status.HTTP_201_CREATED,
    summary="Dispatch an order via courier with tracking number and shipping cost",
)
def dispatch_order_endpoint(
    order_id: uuid.UUID,
    payload: ShipmentCreateRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> ShipmentAdminResponseSchema:
    try:
        shipment = create_shipment(
            db,
            order_id=order_id,
            courier_code=payload.courier_code,
            tracking_number=payload.tracking_number,
            shipping_cost_minor=payload.shipping_cost_minor,
            tracking_url=payload.tracking_url,
            actor_user_id=principal.owner.user_id,
        )
        db.commit()
        db.refresh(shipment)
        if shipment.order is not None:
            publish_stock_update([l.variant_id for l in shipment.order.lines if l.variant_id is not None], db)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except ShipmentError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )
    except ValueError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(e),
        )


@router.post('/returns/{return_id}/dispatch-replacement', response_model=ShipmentAdminResponseSchema)
def dispatch_replacement_endpoint(return_id: uuid.UUID, payload: ShipmentCreateRequest,
                                  db: Session = Depends(get_db),
                                  principal: OwnerPrincipal = Depends(require_owner_session)) -> ShipmentAdminResponseSchema:
    try:
        shipment = dispatch_replacement(db, return_id=return_id,
            courier_code=payload.courier_code, tracking_number=payload.tracking_number,
            shipping_cost_minor=payload.shipping_cost_minor, tracking_url=payload.tracking_url,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(shipment)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except (ShipmentError, InsufficientStockError, ValueError) as err:
        db.rollback()
        raise HTTPException(400, str(err)) from err


@router.post('/shipments/{shipment_id}/inspect-rto', response_model=ShipmentAdminResponseSchema)
def inspect_shipment_rto_endpoint(shipment_id: uuid.UUID, payload: RtoInspectionRequest,
                                  db: Session = Depends(get_db),
                                  principal: OwnerPrincipal = Depends(require_owner_session)) -> ShipmentAdminResponseSchema:
    try:
        shipment = inspect_rto_shipment(db, shipment_id=shipment_id,
            lines={line.order_line_id: (line.sellable_quantity, line.damaged_quantity)
                   for line in payload.lines}, notes=payload.notes,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(shipment)
        if shipment.order is not None:
            publish_stock_update([l.variant_id for l in shipment.order.lines if l.variant_id is not None], db)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except (ShipmentError, ValueError) as err:
        db.rollback()
        raise HTTPException(400, str(err)) from err


@router.post(
    "/shipments/{shipment_id}/status",
    response_model=ShipmentAdminResponseSchema,
    status_code=status.HTTP_200_OK,
    summary="Update courier shipment delivery status or record RTO return",
)
def update_shipment_status_endpoint(
    shipment_id: uuid.UUID,
    payload: ShipmentStatusUpdateRequest,
    db: Session = Depends(get_db),
) -> ShipmentAdminResponseSchema:
    try:
        if payload.received_lines is not None and len({line.order_line_id for line in payload.received_lines}) != len(payload.received_lines):
            raise ShipmentError('Each order line must appear once in the receipt.')
        shipment = update_shipment_status(
            db,
            shipment_id=shipment_id,
            status=payload.status,
            rto_reason=payload.rto_reason,
            rto_courier_cost_minor=payload.rto_courier_cost_minor,
            received_quantities=({line.order_line_id: line.received_quantity
                                  for line in payload.received_lines}
                                 if payload.received_lines is not None else None),
        )
        db.commit()
        db.refresh(shipment)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except ShipmentNotFoundError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except (ShipmentError, ValueError) as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.get('/shipments/{shipment_id}/stock-reconciliation')
def preview_legacy_stock_endpoint(shipment_id: uuid.UUID,
                                  db: Session = Depends(get_db)) -> dict:
    try:
        return preview_legacy_stock(db, shipment_id)
    except ShipmentError as error:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post('/shipments/{shipment_id}/stock-reconciliation',
             response_model=ShipmentAdminResponseSchema)
def reconcile_legacy_stock_endpoint(shipment_id: uuid.UUID,
                                    payload: LegacyShipmentReconcileRequest,
                                    db: Session = Depends(get_db),
                                    principal: OwnerPrincipal = Depends(require_owner_session)) -> ShipmentAdminResponseSchema:
    decisions = {line.reservation_id: (line.physical_deducted, line.received_quantity)
                 for line in payload.lines}
    if len(decisions) != len(payload.lines):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, 'Each reservation must appear once.')
    try:
        shipment = reconcile_legacy_stock(db, shipment_id=shipment_id,
            decisions=decisions, note=payload.note, actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(shipment)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except (ShipmentError, ValueError) as error:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.get('/shipments/{shipment_id}/settlement', response_model=ShipmentAdminResponseSchema)
def get_shipment_settlement(shipment_id: uuid.UUID, db: Session = Depends(get_db)) -> ShipmentAdminResponseSchema:
    shipment = db.get(Shipment, shipment_id)
    if shipment is None:
        raise HTTPException(404, 'Shipment not found.')
    return ShipmentAdminResponseSchema.model_validate(shipment)


@router.post(
    "/shipments/{shipment_id}/remittance",
    response_model=ShipmentAdminResponseSchema,
    status_code=status.HTTP_200_OK,
    summary="Record courier COD cash remittance into bank account",
)
def record_cod_remittance_endpoint(
    shipment_id: uuid.UUID,
    payload: CodRemittanceRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> ShipmentAdminResponseSchema:
    try:
        shipment = record_settlement(db, shipment_id=shipment_id,
            amount_minor=payload.remitted_amount_minor, reference=payload.reference,
            deductions=[(item.entry_type, item.amount_minor, item.reference, item.note)
                        for item in payload.deductions], final_statement=payload.final_statement,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(shipment)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except IntegrityError as e:
        db.rollback()
        raise HTTPException(409, 'Settlement reference already recorded.') from e
    except (InvalidRemittanceError, FinanceError) as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(e),
        )
    except ShipmentNotFoundError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except ShipmentError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.post(
    "/orders/{order_id}/remittance",
    response_model=ShipmentAdminResponseSchema,
    status_code=status.HTTP_200_OK,
    summary="Record courier COD cash remittance for an order by order ID",
)
def record_order_cod_remittance_endpoint(
    order_id: uuid.UUID,
    payload: CodRemittanceRequest,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> ShipmentAdminResponseSchema:
    try:
        target = db.scalar(select(Shipment).where(Shipment.order_id == order_id,
            Shipment.replacement_return_id.is_(None)))
        if target is None:
            raise ShipmentNotFoundError('Original order shipment not found.')
        shipment = record_settlement(db, shipment_id=target.id,
            amount_minor=payload.remitted_amount_minor, reference=payload.reference,
            deductions=[(item.entry_type, item.amount_minor, item.reference, item.note)
                        for item in payload.deductions], final_statement=payload.final_statement,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(shipment)
        return ShipmentAdminResponseSchema.model_validate(shipment)
    except IntegrityError as e:
        db.rollback()
        raise HTTPException(409, 'Settlement reference already recorded.') from e
    except (InvalidRemittanceError, FinanceError) as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(e),
        )
    except ShipmentNotFoundError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except ShipmentError as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.get(
    "/analytics/profit-loss",
    response_model=ProfitLossResponseSchema,
    summary="Get owner gross profit, COGS, courier costs, and unit economics report",
)
def get_profit_loss_endpoint(db: Session = Depends(get_db)) -> ProfitLossResponseSchema:
    data = get_financial_summary(db)

    gross_rev = data["gross_revenue_minor"]
    net_rev = data.get("net_revenue_minor", gross_rev)
    refund_tot = data.get("refund_total_minor", 0)
    gross_prof = data["gross_profit_minor"]

    if net_rev > 0:
        margin_pct = round((gross_prof / net_rev) * 100.0, 2)
    elif gross_rev > 0:
        margin_pct = round((gross_prof / gross_rev) * 100.0, 2)
    else:
        margin_pct = 0.0

    return ProfitLossResponseSchema(
        order_value_minor=data['order_value_minor'],
        delivered_sales_minor=data['delivered_sales_minor'],
        bank_customer_payments_minor=data['bank_customer_payments_minor'],
        cod_collected_minor=data['cod_collected_minor'],
        courier_held_cod_minor=data['courier_held_cod_minor'],
        courier_deductions_minor=data['courier_deductions_minor'],
        other_deductions_minor=data['other_deductions_minor'],
        business_cash_received_minor=data['business_cash_received_minor'],
        refund_paid_minor=data['refund_paid_minor'],
        refund_outstanding_minor=data['refund_outstanding_minor'],
        sales_reversals_minor=data['sales_reversals_minor'],
        cogs_reversals_minor=data['cogs_reversals_minor'],
        gross_revenue_minor=gross_rev,
        formatted_gross_revenue=CurrencyAmount.from_minor(gross_rev).formatted,
        net_revenue_minor=net_rev,
        formatted_net_revenue=CurrencyAmount.from_minor(net_rev).formatted,
        refund_total_minor=refund_tot,
        formatted_refund_total=CurrencyAmount.from_minor(refund_tot).formatted,
        subtotal_revenue_minor=data["subtotal_revenue_minor"],
        shipping_revenue_minor=data["shipping_revenue_minor"],
        cogs_minor=data["cogs_minor"],
        formatted_cogs=CurrencyAmount.from_minor(data["cogs_minor"]).formatted,
        outbound_courier_cost_minor=data["outbound_courier_cost_minor"],
        rto_courier_cost_minor=data["rto_courier_cost_minor"],
        total_courier_expenses_minor=data["total_courier_expenses_minor"],
        formatted_courier_expenses=CurrencyAmount.from_minor(data["total_courier_expenses_minor"]).formatted,
        gross_profit_minor=gross_prof,
        formatted_gross_profit=CurrencyAmount.from_minor(gross_prof).formatted,
        gross_margin_percent=margin_pct,
        total_orders_count=data["total_orders_count"],
        total_shipments_count=data["total_shipments_count"],
        delivered_shipments_count=data["delivered_shipments_count"],
        rto_shipments_count=data["rto_shipments_count"],
        rto_rate_percent=data["rto_rate_percent"],
        cod_pending_remittance_minor=data["cod_pending_remittance_minor"],
        cod_remitted_minor=data["cod_remitted_minor"],
    )


@router.get(
    "/analytics/marketing",
    response_model=MarketingAttributionResponseSchema,
    summary="Get marketing UTM campaigns performance and discount breakdown",
)
def get_marketing_attribution_endpoint(
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    db: Session = Depends(get_db),
) -> MarketingAttributionResponseSchema:
    channels_raw = get_marketing_attribution_summary(db, start_date=start_date, end_date=end_date)
    items = [
        MarketingAttributionItemSchema(
            utm_source=c["utm_source"],
            utm_medium=c["utm_medium"],
            utm_campaign=c["utm_campaign"],
            orders_count=c["orders_count"],
            revenue_minor=c["revenue_minor"],
            formatted_revenue=CurrencyAmount.from_minor(c["revenue_minor"]).formatted,
            discount_minor=c["discount_minor"],
            formatted_discount=CurrencyAmount.from_minor(c["discount_minor"]).formatted,
            delivered_orders_count=c.get("delivered_orders_count", 0),
            delivered_revenue_minor=c.get("delivered_revenue_minor", 0),
            formatted_delivered_revenue=CurrencyAmount.from_minor(c.get("delivered_revenue_minor", 0)).formatted,
            rto_orders_count=c.get("rto_orders_count", 0),
        )
        for c in channels_raw
    ]
    return MarketingAttributionResponseSchema(
        channels=items,
        total_campaigns=len(items),
    )


# --- Coupon Management ---


def _coupon_to_schema(c, stats: dict[str, dict[str, int]]) -> CouponResponseSchema:
    st = stats.get(str(c.code).upper(), {})
    return CouponResponseSchema(
        id=c.id,
        code=c.code,
        discount_type=c.discount_type,
        discount_value=c.discount_value,
        min_subtotal=CurrencyAmount.from_minor(c.min_subtotal_minor),
        max_discount=CurrencyAmount.from_minor(c.max_discount_minor) if c.max_discount_minor else None,
        usage_limit=c.usage_limit,
        times_used=c.times_used,
        valid_from=c.valid_from,
        valid_until=c.valid_until,
        is_active=c.is_active,
        created_at=c.created_at,
        booked_orders_count=st.get("booked_orders_count", 0),
        delivered_orders_count=st.get("delivered_orders_count", 0),
        rto_orders_count=st.get("rto_orders_count", 0),
        cancelled_orders_count=st.get("cancelled_orders_count", 0),
        booked_discount_minor=st.get("booked_discount_minor", 0),
        delivered_discount_minor=st.get("delivered_discount_minor", 0),
        booked_sales_minor=st.get("booked_sales_minor", 0),
        delivered_sales_minor=st.get("delivered_sales_minor", 0),
    )


@router.get(
    "/coupons",
    response_model=list[CouponResponseSchema],
    summary="List all promotional coupons with order & discount impact",
)
def list_admin_coupons_endpoint(
    active_only: bool = Query(default=False),
    db: Session = Depends(get_db),
) -> list[CouponResponseSchema]:
    coupons = list_coupons(db, active_only=active_only)
    stats = get_coupon_financial_stats(db)
    return [_coupon_to_schema(c, stats) for c in coupons]


@router.patch(
    "/coupons/{coupon_id}",
    response_model=CouponResponseSchema,
    summary="Update or pause/activate an existing promotional coupon",
)
def update_admin_coupon_endpoint(
    coupon_id: uuid.UUID,
    payload: CouponUpdateRequest,
    db: Session = Depends(get_db),
) -> CouponResponseSchema:
    coupon = update_coupon(
        db,
        coupon_id,
        is_active=payload.is_active,
        usage_limit=payload.usage_limit,
        clear_usage_limit=payload.clear_usage_limit,
        min_subtotal_minor=payload.min_subtotal_minor,
        max_discount_minor=payload.max_discount_minor,
        clear_max_discount=payload.clear_max_discount,
        valid_until=payload.valid_until,
        clear_valid_until=payload.clear_valid_until,
    )
    if coupon is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Coupon {coupon_id} not found.",
        )
    db.commit()
    db.refresh(coupon)
    stats = get_coupon_financial_stats(db)
    return _coupon_to_schema(coupon, stats)


@router.post(
    "/coupons",
    response_model=CouponResponseSchema,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new promotional discount coupon",
)
def create_admin_coupon_endpoint(
    payload: CouponCreateRequest,
    db: Session = Depends(get_db),
) -> CouponResponseSchema:
    try:
        coupon = create_coupon(
            db,
            code=payload.code,
            discount_type=payload.discount_type,
            discount_value=payload.discount_value,
            min_subtotal_minor=payload.min_subtotal_minor,
            max_discount_minor=payload.max_discount_minor,
            usage_limit=payload.usage_limit,
            valid_from=payload.valid_from,
            valid_until=payload.valid_until,
            is_active=payload.is_active,
        )
        db.commit()
        db.refresh(coupon)
        return CouponResponseSchema(
            id=coupon.id,
            code=coupon.code,
            discount_type=coupon.discount_type,
            discount_value=coupon.discount_value,
            min_subtotal=CurrencyAmount.from_minor(coupon.min_subtotal_minor),
            max_discount=CurrencyAmount.from_minor(coupon.max_discount_minor) if coupon.max_discount_minor else None,
            usage_limit=coupon.usage_limit,
            times_used=coupon.times_used,
            valid_from=coupon.valid_from,
            valid_until=coupon.valid_until,
            is_active=coupon.is_active,
            created_at=coupon.created_at,
        )
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.delete(
    "/coupons/{coupon_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Delete a coupon",
)
def delete_admin_coupon_endpoint(
    coupon_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> Response:
    deleted = delete_coupon(db, coupon_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Coupon {coupon_id} not found.",
        )
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Order Return & Size Exchange Management ---


@router.get(
    "/returns",
    response_model=list[AdminOrderReturnResponse],
    summary="List all customer return and size exchange requests",
)
def list_admin_returns_endpoint(
    order_id: Optional[uuid.UUID] = Query(default=None),
    return_status: Optional[str] = Query(default=None, alias="status"),
    db: Session = Depends(get_db),
) -> list[AdminOrderReturnResponse]:
    stmt = (
        select(OrderReturn)
        .options(
            joinedload(OrderReturn.order).selectinload(Order.lines),
            joinedload(OrderReturn.order).selectinload(Order.shipments),
            selectinload(OrderReturn.refund_executions),
        )
        .order_by(OrderReturn.created_at.desc())
    )
    if order_id is not None:
        stmt = stmt.where(OrderReturn.order_id == order_id)
    if return_status is not None:
        stmt = stmt.where(OrderReturn.status == return_status)
    returns = db.scalars(stmt).unique().all()
    return [
        AdminOrderReturnResponse.from_return(r)
        for r in returns
    ]


@router.post(
    "/returns/{return_id}/approve",
    response_model=AdminOrderReturnResponse,
    summary="Approve customer return request",
)
def approve_admin_return_endpoint(
    return_id: uuid.UUID,
    payload: Optional[OrderReturnApproveRequest] = None,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
) -> AdminOrderReturnResponse:
    payload = payload or OrderReturnApproveRequest()
    try:
        ret = approve_return_request(db, return_id=return_id, refund_amount_minor=payload.refund_amount_minor,
            replacement_charge_minor=payload.replacement_charge_minor, refund_adjustment=payload.refund_adjustment,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(ret)
        return AdminOrderReturnResponse.from_return(ret)
    except InsufficientStockError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(err),
        ) from err
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.post('/returns/{return_id}/receive', response_model=OrderReturnResponseSchema)
def receive_admin_return_endpoint(return_id: uuid.UUID, payload: OrderReturnReceiveRequest,
                                  db: Session = Depends(get_db)) -> OrderReturnResponseSchema:
    try:
        ret = receive_return_items(db, return_id=return_id,
                                   received_quantity=payload.received_quantity)
        db.commit()
        db.refresh(ret)
        line_vid = db.scalar(select(OrderLine.variant_id).where(OrderLine.id == ret.order_line_id))
        ret_vids = [vid for vid in (line_vid, ret.exchange_variant_id) if vid is not None]
        if ret_vids:
            publish_stock_update(ret_vids, db)
        return OrderReturnResponseSchema.from_return(ret)
    except ValueError as error:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post('/returns/{return_id}/inspect', response_model=OrderReturnResponseSchema)
def inspect_admin_return_endpoint(return_id: uuid.UUID, payload: OrderReturnInspectRequest,
                                  db: Session = Depends(get_db),
                                  principal: OwnerPrincipal = Depends(require_owner_session)) -> OrderReturnResponseSchema:
    try:
        ret = inspect_return_items(db, return_id=return_id,
            sellable_quantity=payload.sellable_quantity, damaged_quantity=payload.damaged_quantity,
            notes=payload.notes, actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(ret)
        line_vid = db.scalar(select(OrderLine.variant_id).where(OrderLine.id == ret.order_line_id))
        ret_vids = [vid for vid in (line_vid, ret.exchange_variant_id) if vid is not None]
        if ret_vids:
            publish_stock_update(ret_vids, db)
        return OrderReturnResponseSchema.from_return(ret)
    except ValueError as error:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error


@router.post(
    "/returns/{return_id}/complete",
    response_model=OrderReturnResponseSchema,
    summary="Complete return, record bank refund ref, and restock inventory",
)
def complete_admin_return_endpoint(
    return_id: uuid.UUID,
    payload: OrderReturnCompleteRequest,
    db: Session = Depends(get_db),
) -> OrderReturnResponseSchema:
    try:
        ret = complete_return_and_restock(
            db,
            return_id=return_id,
            refund_reference=payload.refund_reference,
            should_restock=payload.should_restock,
        )
        db.commit()
        db.refresh(ret)
        return OrderReturnResponseSchema.from_return(ret)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.post(
    "/returns/{return_id}/reject",
    response_model=OrderReturnResponseSchema,
    summary="Reject customer return request",
)
def reject_admin_return_endpoint(
    return_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> OrderReturnResponseSchema:
    try:
        ret = reject_return_request(db, return_id=return_id)
        db.commit()
        db.refresh(ret)
        return OrderReturnResponseSchema.from_return(ret)
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(err),
        ) from err


@router.post('/returns/{return_id}/refund-executions', response_model=RefundExecutionResponse)
def record_refund_execution_endpoint(return_id: uuid.UUID, payload: RefundExecutionRequest,
                                     db: Session = Depends(get_db),
                                     principal: OwnerPrincipal = Depends(require_owner_session)) -> RefundExecutionResponse:
    try:
        execution = record_refund_execution(db, return_id=return_id,
            amount_minor=payload.amount_minor, reference=payload.reference,
            channel=payload.channel, note=payload.note,
            actor_user_id=principal.owner.user_id)
        db.commit()
        db.refresh(execution)
        return RefundExecutionResponse.model_validate(execution)
    except FinanceError as error:
        db.rollback()
        raise HTTPException(422, str(error)) from error
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(409, 'Refund reference already recorded.') from error


@router.get('/system/health', summary='Owner runtime, Redis, DB pool, and funnel diagnostics')
def get_system_health(response: Response) -> dict:
    from app.database import engine
    from app.request_context import get_runtime_telemetry

    response.headers['Cache-Control'] = 'no-store'
    pool = getattr(engine, 'pool', None)
    pool_info: dict[str, int] = {}
    for metric, attr in (('size', 'size'), ('checkedin', 'checkedin'), ('checkedout', 'checkedout'), ('overflow', 'overflow')):
        fn = getattr(pool, attr, None)
        if callable(fn):
            try:
                pool_info[metric] = int(fn())
            except Exception:
                pass
    return {
        'redis_health': cache.redis_health(),
        'runtime': get_runtime_telemetry(),
        'database_pool': pool_info,
        'funnel_today': cache.get_funnel_counters_today(),
    }



