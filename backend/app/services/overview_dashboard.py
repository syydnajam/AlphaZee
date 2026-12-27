"""Overview Command Center aggregation service.

Computes period-scoped KPIs, action queues, daily trends, order pipeline,
conversion funnel, P&L waterfall, top/at-risk SKUs, supplier payables,
and courier COD receivables using authoritative financial & inventory rules.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from typing import Optional
import uuid

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session, joinedload, selectinload

from app.config import settings
from app.models.analytics import StorefrontFunnelEvent
from app.models.business_expenses import BusinessExpense
from app.models.catalog import Product, Variant
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, StockReservation, SupplierVariant
from app.models.media import ProductMedia
from app.models.orders import Order, OrderLine
from app.models.returns import OrderReturn
from app.models.shipments import Shipment
from app.models.supplier_finance import SupplierLedgerEntry
from app.models.suppliers import Supplier
from app.models.vendor_portal import VendorStockShortage
from app.queries.reservations import get_inventory_metrics_bulk
from app.queries.stock_rules import holding_predicate
from app.schemas.admin_overview import (
    AdminOverviewDashboardResponse,
    CodReceivableShipmentItem,
    OverviewActionQueue,
    OverviewChannelRow,
    OverviewCodReceivablesResponse,
    OverviewCourierSummaryRow,
    OverviewDailyTrendPoint,
    OverviewFunnelStep,
    OverviewKpiSet,
    OverviewPipelineSegment,
    OverviewProductFunnelResponse,
    OverviewProductFunnelRow,
    OverviewRecentOrderRow,
    OverviewRtoCityRow,
    OverviewRtoDiagnosticsResponse,
    OverviewRtoReasonRow,
    OverviewSupplierSummaryRow,
    OverviewTopSkuRow,
    OverviewWaterfallBar,
)
from app.services.financial_report import KARACHI_TZ, get_period_financial_report


def resolve_preset_dates(
    preset: str,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> tuple[str, Optional[date], Optional[date], Optional[date], Optional[date]]:
    """Return (normalized_preset, start_date, end_date, prev_start_date, prev_end_date) in Asia/Karachi."""
    today_pkt = datetime.now(KARACHI_TZ).date()
    p = (preset or "30d").strip().lower()

    if start_date and end_date:
        span_days = max(1, (end_date - start_date).days + 1)
        prev_end = start_date - timedelta(days=1)
        prev_start = prev_end - timedelta(days=span_days - 1)
        return "custom", start_date, end_date, prev_start, prev_end

    if p == "today":
        prev = today_pkt - timedelta(days=1)
        return "today", today_pkt, today_pkt, prev, prev
    if p == "7d":
        s = today_pkt - timedelta(days=6)
        prev_end = s - timedelta(days=1)
        return "7d", s, today_pkt, prev_end - timedelta(days=6), prev_end
    if p == "this_month":
        s = today_pkt.replace(day=1)
        last_prev_month = s - timedelta(days=1)
        prev_s = last_prev_month.replace(day=1)
        return "this_month", s, today_pkt, prev_s, last_prev_month
    if p == "last_month":
        this_first = today_pkt.replace(day=1)
        e = this_first - timedelta(days=1)
        s = e.replace(day=1)
        prev_e = s - timedelta(days=1)
        prev_s = prev_e.replace(day=1)
        return "last_month", s, e, prev_s, prev_e
    if p == "all_time":
        return "all_time", None, None, None, None

    # Default: 30d
    s = today_pkt - timedelta(days=29)
    prev_end = s - timedelta(days=1)
    return "30d", s, today_pkt, prev_end - timedelta(days=29), prev_end


def _bounds_utc(start_d: Optional[date], end_d: Optional[date]) -> tuple[Optional[datetime], Optional[datetime]]:
    start_dt = datetime.combine(start_d, time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc) if start_d else None
    end_dt = (
        datetime.combine(end_d + timedelta(days=1), time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc)
        if end_d
        else None
    )
    return start_dt, end_dt


def _pct_delta(current_val: int, prev_val: Optional[int]) -> Optional[float]:
    if prev_val is None or prev_val == 0:
        return None
    return round(((current_val - prev_val) / abs(prev_val)) * 100.0, 1)


def _resolve_media_map(db: Session, product_ids: list[str]) -> dict[str, list[ProductMedia]]:
    if not product_ids:
        return {}
    out: dict[str, list[ProductMedia]] = {}
    rows = db.scalars(
        select(ProductMedia)
        .where(ProductMedia.product_id.in_(product_ids))
        .order_by(ProductMedia.display_order.asc(), ProductMedia.id.asc())
    ).all()
    for link in rows:
        out.setdefault(link.product_id, []).append(link)
    return out


def _pick_image(product: Product | None, variant_id: int | None, media_map: dict[str, list[ProductMedia]]) -> Optional[str]:
    if product is None:
        return None
    links = media_map.get(product.id, [])
    if variant_id is not None:
        for link in links:
            if link.variant_id == variant_id:
                return f"/api/v1/media/{link.asset_id}/content"
    for link in links:
        if link.role == "primary" and link.variant_id is None:
            return f"/api/v1/media/{link.asset_id}/content"
    if links:
        return f"/api/v1/media/{links[0].asset_id}/content"
    if getattr(product, "legacy_media", True) is not False:
        return product.image_url
    return None


def _compute_supplier_payables(db: Session, supplier_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """Compute net unpaid supplier balance per supplier from SupplierLedgerEntry."""
    if not supplier_ids:
        return {}
    rows = db.execute(
        select(
            SupplierLedgerEntry.supplier_id,
            SupplierLedgerEntry.direction,
            func.coalesce(func.sum(SupplierLedgerEntry.amount_minor), 0),
        )
        .where(
            SupplierLedgerEntry.supplier_id.in_(supplier_ids),
            SupplierLedgerEntry.status == "posted",
        )
        .group_by(SupplierLedgerEntry.supplier_id, SupplierLedgerEntry.direction)
    ).all()
    bal: dict[uuid.UUID, int] = defaultdict(int)
    for sid, direction, amt in rows:
        val = int(amt or 0)
        if direction == "credit":
            bal[sid] += val
        elif direction == "debit":
            bal[sid] -= val
    return bal


def build_overview_dashboard(
    db: Session,
    *,
    preset: str = "30d",
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> AdminOverviewDashboardResponse:
    norm_preset, s_date, e_date, prev_s, prev_e = resolve_preset_dates(preset, start_date, end_date)
    start_dt, end_dt = _bounds_utc(s_date, e_date)
    prev_start_dt, prev_end_dt = _bounds_utc(prev_s, prev_e)
    now = datetime.now(timezone.utc)

    # 0. Checkout status
    checkout_enabled = bool(settings.production_checkout_enabled)

    # 1. Financial Report (authoritative P&L + Cash + Freight + Overhead + Liabilities)
    period_fin = get_period_financial_report(db, start_date=s_date, end_date=e_date)
    prev_fin = (
        get_period_financial_report(db, start_date=prev_s, end_date=prev_e)
        if prev_s and prev_e
        else None
    )

    # 2. Action Queue (Live point-in-time operational items)
    confirm_new = int(db.scalar(select(func.count(Order.id)).where(Order.order_status == "placed")) or 0)
    ready_dispatch = int(
        db.scalar(
            select(func.count(Order.id)).where(
                Order.order_status == "confirmed",
                ~select(Shipment.id).where(Shipment.order_id == Order.id).exists(),
            )
        )
        or 0
    )
    has_hold = (
        select(StockReservation.id)
        .join(OrderLine, OrderLine.id == StockReservation.order_line_id)
        .where(OrderLine.order_id == Order.id, holding_predicate())
        .exists()
    )
    holds_due_count = int(
        db.scalar(
            select(func.count(Order.id)).where(
                Order.order_status.in_(("placed", "confirmed")),
                has_hold,
                or_(
                    Order.placed_at <= now - timedelta(hours=settings.order_hold_review_hours),
                    Order.payment_review_status == "required",
                    (Order.payment_status == "pending") & (Order.payment_deadline_at <= now),
                    (Order.order_status == "placed") & (Order.unconfirmed_hold_expires_at <= now),
                ),
            )
        )
        or 0
    )
    open_returns_count = int(
        db.scalar(
            select(func.count(OrderReturn.id)).where(
                OrderReturn.status.in_(("requested", "approved", "received", "inspected"))
            )
        )
        or 0
    )
    uninspected_rto = int(
        db.scalar(
            select(func.count(Shipment.id)).where(
                Shipment.status == "rto_delivered",
                Shipment.rto_restocked_at.is_(None),
            )
        )
        or 0
    )
    open_shortages_count = int(
        db.scalar(select(func.count(VendorStockShortage.id)).where(VendorStockShortage.status == "open")) or 0
    )
    ownership_review_count = int(
        db.scalar(
            select(func.count(InventoryBalance.supplier_variant_id))
            .join(SupplierVariant, SupplierVariant.id == InventoryBalance.supplier_variant_id)
            .where(SupplierVariant.active.is_(True), InventoryBalance.ownership_review_required.is_(True))
        )
        or 0
    )

    # Unremitted COD shipments (authoritative settlement_outstanding_minor)
    cod_shipments = db.scalars(
        select(Shipment)
        .where(
            Shipment.status == "delivered",
            Shipment.cod_amount_minor > 0,
            Shipment.cod_remittance_status != "remitted",
        )
        .options(selectinload(Shipment.settlement_entries))
    ).all()
    unremitted_cod_rows = [sh for sh in cod_shipments if sh.settlement_outstanding_minor > 0]
    unremitted_cod_count = len(unremitted_cod_rows)
    unremitted_cod_minor = sum(sh.settlement_outstanding_minor for sh in unremitted_cod_rows)

    pending_easypaisa_count = int(
        db.scalar(
            select(func.count(Order.id)).where(
                Order.payment_method == "easypaisa",
                Order.payment_status == "pending",
                Order.order_status.not_in(("cancelled", "delivered", "rto")),
            )
        )
        or 0
    )

    action_queue = OverviewActionQueue(
        confirm_new_orders=confirm_new,
        ready_to_dispatch=ready_dispatch,
        payment_hold_review_due=holds_due_count,
        pending_easypaisa_count=pending_easypaisa_count,
        unremitted_cod_shipments=unremitted_cod_count,
        unremitted_cod_minor=unremitted_cod_minor,
        open_returns=open_returns_count,
        uninspected_rto_shipments=uninspected_rto,
        open_shortages=open_shortages_count,
        ownership_reviews_required=ownership_review_count,
    )

    # 3. Booked Order Volume & Pipeline in Period
    booked_filters = [Order.order_status != "cancelled"]
    period_order_filters = []
    if start_dt:
        booked_filters.append(Order.placed_at >= start_dt)
        period_order_filters.append(Order.placed_at >= start_dt)
    if end_dt:
        booked_filters.append(Order.placed_at < end_dt)
        period_order_filters.append(Order.placed_at < end_dt)

    booked_row = db.execute(
        select(
            func.count(Order.id),
            func.coalesce(func.sum(Order.total_minor), 0),
        ).where(*booked_filters)
    ).one()
    booked_count = int(booked_row[0] or 0)
    booked_gmv = int(booked_row[1] or 0)
    booked_aov = int(round(booked_gmv / booked_count)) if booked_count > 0 else 0

    prev_booked_gmv: Optional[int] = None
    if prev_start_dt and prev_end_dt:
        prev_booked_gmv = int(
            db.scalar(
                select(func.coalesce(func.sum(Order.total_minor), 0)).where(
                    Order.order_status != "cancelled",
                    Order.placed_at >= prev_start_dt,
                    Order.placed_at < prev_end_dt,
                )
            )
            or 0
        )

    # Order Pipeline grouped by order_status
    pipe_rows = db.execute(
        select(
            Order.order_status,
            func.count(Order.id),
            func.coalesce(func.sum(Order.total_minor), 0),
        )
        .where(*period_order_filters)
        .group_by(Order.order_status)
    ).all()
    pipe_map = {st: (int(cnt or 0), int(amt or 0)) for st, cnt, amt in pipe_rows}
    pipe_total = sum(v[0] for v in pipe_map.values())
    pipeline_order = [
        ("placed", "Placed"),
        ("confirmed", "Confirmed"),
        ("dispatched", "Dispatched"),
        ("delivered", "Delivered"),
        ("rto", "RTO"),
        ("cancelled", "Cancelled"),
    ]
    order_pipeline = [
        OverviewPipelineSegment(
            status=st,
            label=lbl,
            count=pipe_map.get(st, (0, 0))[0],
            share_pct=round((pipe_map.get(st, (0, 0))[0] / pipe_total) * 100.0, 1) if pipe_total > 0 else 0.0,
            amount_minor=pipe_map.get(st, (0, 0))[1],
        )
        for st, lbl in pipeline_order
    ]

    # 4. Daily Trend (Booked + Delivered + RTO per PKT day)
    trend_days = (e_date - s_date).days + 1 if (s_date and e_date) else 30
    trend_end_d = e_date or datetime.now(KARACHI_TZ).date()
    trend_start_d = s_date or (trend_end_d - timedelta(days=29))
    if trend_days > 90:
        trend_start_d = trend_end_d - timedelta(days=89)
    t_start_dt, t_end_dt = _bounds_utc(trend_start_d, trend_end_d)

    pkt_day_placed = func.date(func.timezone("Asia/Karachi", Order.placed_at))
    booked_daily_rows = db.execute(
        select(
            pkt_day_placed.label("d"),
            func.count(Order.id),
            func.coalesce(func.sum(Order.total_minor), 0),
        )
        .where(
            Order.order_status != "cancelled",
            Order.placed_at >= t_start_dt,
            Order.placed_at < t_end_dt,
        )
        .group_by(pkt_day_placed)
    ).all()
    booked_by_day = {r[0]: (int(r[1] or 0), int(r[2] or 0)) for r in booked_daily_rows}

    pkt_day_deliv = func.date(func.timezone("Asia/Karachi", Shipment.delivered_at))
    deliv_daily_rows = db.execute(
        select(
            pkt_day_deliv.label("d"),
            func.count(func.distinct(Order.id)),
            func.coalesce(func.sum(Order.total_minor), 0),
        )
        .join(Order, Order.id == Shipment.order_id)
        .where(
            Order.order_status == "delivered",
            Shipment.replacement_return_id.is_(None),
            Shipment.delivered_at.is_not(None),
            Shipment.delivered_at >= t_start_dt,
            Shipment.delivered_at < t_end_dt,
        )
        .group_by(pkt_day_deliv)
    ).all()
    deliv_by_day = {r[0]: (int(r[1] or 0), int(r[2] or 0)) for r in deliv_daily_rows}

    rto_daily_rows = db.execute(
        select(
            pkt_day_placed.label("d"),
            func.count(Order.id),
        )
        .where(
            Order.order_status == "rto",
            Order.placed_at >= t_start_dt,
            Order.placed_at < t_end_dt,
        )
        .group_by(pkt_day_placed)
    ).all()
    rto_by_day = {r[0]: int(r[1] or 0) for r in rto_daily_rows}

    daily_trend: list[OverviewDailyTrendPoint] = []
    cur_d = trend_start_d
    while cur_d <= trend_end_d:
        b_cnt, b_amt = booked_by_day.get(cur_d, (0, 0))
        d_cnt, d_amt = deliv_by_day.get(cur_d, (0, 0))
        r_cnt = rto_by_day.get(cur_d, 0)
        daily_trend.append(
            OverviewDailyTrendPoint(
                date=cur_d,
                label=cur_d.strftime("%d %b"),
                booked_orders=b_cnt,
                booked_minor=b_amt,
                delivered_orders=d_cnt,
                delivered_minor=d_amt,
                rto_count=r_cnt,
            )
        )
        cur_d += timedelta(days=1)

    # 5. Inventory Valuation, Risk SKUs & Supplier Summaries
    active_svs = db.scalars(
        select(SupplierVariant)
        .where(SupplierVariant.active.is_(True))
        .options(
            joinedload(SupplierVariant.variant).joinedload(Variant.product),
            joinedload(SupplierVariant.supplier),
            joinedload(SupplierVariant.balance),
        )
    ).unique().all()
    sv_metrics = get_inventory_metrics_bulk(db, active_svs)
    open_shortage_pairs = set(
        db.execute(
            select(VendorStockShortage.vendor_id, VendorStockShortage.variant_id).where(
                VendorStockShortage.status == "open"
            )
        ).all()
    )

    total_physical = 0
    total_held = 0
    total_available = 0
    stock_value_cost_minor = 0
    out_of_stock_skus = 0
    low_stock_skus = 0
    blocked_skus = 0
    sv_by_variant_id: dict[int, SupplierVariant] = {}
    risk_candidates: list[tuple[int, int, SupplierVariant]] = []
    supplier_sku_counts: dict[uuid.UUID, int] = defaultdict(int)
    supplier_stock_units: dict[uuid.UUID, int] = defaultdict(int)
    supplier_shortage_counts: dict[uuid.UUID, int] = defaultdict(int)

    for sv in active_svs:
        sv_by_variant_id[sv.variant_id] = sv
        m = sv_metrics[sv.id]
        total_physical += m.physical
        total_held += m.held
        total_available += m.available
        if sv.supplier_cost_minor is not None:
            stock_value_cost_minor += m.physical * sv.supplier_cost_minor

        supplier_sku_counts[sv.supplier_id] += 1
        supplier_stock_units[sv.supplier_id] += m.physical

        has_shortage = (sv.supplier_id, sv.variant_id) in open_shortage_pairs
        if has_shortage:
            supplier_shortage_counts[sv.supplier_id] += 1
        needs_review = bool(sv.balance and sv.balance.ownership_review_required)
        if has_shortage or needs_review:
            blocked_skus += 1
        elif m.available == 0:
            out_of_stock_skus += 1
        elif m.available <= 2:
            low_stock_skus += 1

        if has_shortage or needs_review or m.available <= 2:
            severity = 0 if (has_shortage or needs_review) else (1 if m.available == 0 else 2)
            risk_candidates.append((severity, -m.held, sv))

    at_risk_skus_total = out_of_stock_skus + low_stock_skus + blocked_skus

    # 6. Top Selling Variants in Period
    top_line_filters = [Order.order_status != "cancelled"]
    if start_dt:
        top_line_filters.append(Order.placed_at >= start_dt)
    if end_dt:
        top_line_filters.append(Order.placed_at < end_dt)
    top_rows = db.execute(
        select(
            OrderLine.variant_id,
            func.max(OrderLine.product_title_snapshot),
            func.max(OrderLine.variant_sku_snapshot),
            func.max(OrderLine.variant_color_snapshot),
            func.max(OrderLine.variant_size_snapshot),
            func.coalesce(func.sum(OrderLine.quantity), 0).label("units"),
            func.coalesce(func.sum(OrderLine.line_total_minor), 0).label("rev"),
        )
        .join(Order, Order.id == OrderLine.order_id)
        .where(*top_line_filters)
        .group_by(OrderLine.variant_id)
        .order_by(func.sum(OrderLine.quantity).desc(), func.sum(OrderLine.line_total_minor).desc())
        .limit(6)
    ).all()

    risk_candidates.sort(key=lambda item: (item[0], item[1], item[2].variant_id))
    risk_svs = [item[2] for item in risk_candidates[:6]]

    # 7. Recent Orders (latest 6)
    recent_orders_rows = db.scalars(
        select(Order)
        .options(selectinload(Order.lines))
        .order_by(Order.placed_at.desc(), Order.id.desc())
        .limit(6)
    ).all()

    # Batch media for top_rows, risk_svs, and recent_orders
    needed_variant_ids = {r[0] for r in top_rows if r[0]} | {sv.variant_id for sv in risk_svs}
    for ord_obj in recent_orders_rows:
        if ord_obj.lines:
            needed_variant_ids.add(ord_obj.lines[0].variant_id)

    variant_map: dict[int, Variant] = {}
    if needed_variant_ids:
        for v in db.scalars(
            select(Variant).where(Variant.id.in_(needed_variant_ids)).options(joinedload(Variant.product))
        ).unique().all():
            variant_map[v.id] = v

    needed_prod_ids = list({v.product_id for v in variant_map.values() if v.product_id})
    media_map = _resolve_media_map(db, needed_prod_ids)

    top_skus: list[OverviewTopSkuRow] = []
    for vid, title, sku, color, size, units, rev in top_rows:
        sv = sv_by_variant_id.get(vid)
        var = variant_map.get(vid)
        prod = var.product if var else None
        m = sv_metrics.get(sv.id) if sv else None
        has_shortage = bool(sv and (sv.supplier_id, sv.variant_id) in open_shortage_pairs)
        needs_rev = bool(sv and sv.balance and sv.balance.ownership_review_required)
        top_skus.append(
            OverviewTopSkuRow(
                supplier_variant_id=sv.id if sv else None,
                variant_id=vid,
                product_id=prod.id if prod else None,
                product_title=(prod.title if prod and prod.title else title) or "Product",
                sku=sku or (var.sku if var else "SKU"),
                color=color or (var.color if var else None),
                size=size or (var.size if var else None),
                image_url=_pick_image(prod, vid, media_map),
                units_sold=int(units or 0),
                revenue_minor=int(rev or 0),
                available_to_sell=m.available if m else 0,
                held_reservations=m.held if m else 0,
                has_open_shortage=has_shortage,
                ownership_review_required=needs_rev,
            )
        )

    risk_skus: list[OverviewTopSkuRow] = []
    for sv in risk_svs:
        var = sv.variant or variant_map.get(sv.variant_id)
        prod = var.product if var else None
        m = sv_metrics[sv.id]
        has_shortage = (sv.supplier_id, sv.variant_id) in open_shortage_pairs
        needs_rev = bool(sv.balance and sv.balance.ownership_review_required)
        risk_skus.append(
            OverviewTopSkuRow(
                supplier_variant_id=sv.id,
                variant_id=sv.variant_id,
                product_id=prod.id if prod else None,
                product_title=(prod.title if prod and prod.title else "Product"),
                sku=var.sku if var else "SKU",
                color=var.color if var else None,
                size=var.size if var else None,
                image_url=_pick_image(prod, sv.variant_id, media_map),
                units_sold=0,
                revenue_minor=0,
                available_to_sell=m.available,
                held_reservations=m.held,
                has_open_shortage=has_shortage,
                ownership_review_required=needs_rev,
            )
        )

    recent_orders: list[OverviewRecentOrderRow] = []
    for o in recent_orders_rows:
        first_vid = o.lines[0].variant_id if o.lines else None
        var = variant_map.get(first_vid) if first_vid else None
        prod = var.product if var else None
        recent_orders.append(
            OverviewRecentOrderRow(
                order_id=o.id,
                order_number=o.order_number,
                placed_at=o.placed_at,
                customer_id=o.customer_id,
                customer_name=o.customer_name,
                city=o.shipping_city,
                total_minor=o.total_minor,
                order_status=o.order_status,
                payment_method=o.payment_method,
                payment_status=o.payment_status,
                image_url=_pick_image(prod, first_vid, media_map),
                items_count=sum(l.quantity for l in o.lines),
            )
        )

    # 8. Funnel & Channel Attribution
    funnel_filters = []
    if start_dt:
        funnel_filters.append(StorefrontFunnelEvent.occurred_at >= start_dt)
    if end_dt:
        funnel_filters.append(StorefrontFunnelEvent.occurred_at < end_dt)

    funnel_rows = db.execute(
        select(
            StorefrontFunnelEvent.event_type,
            func.count(func.distinct(StorefrontFunnelEvent.session_key)),
        )
        .where(*funnel_filters)
        .group_by(StorefrontFunnelEvent.event_type)
    ).all()
    funnel_counts = {ev_type: int(cnt or 0) for ev_type, cnt in funnel_rows}
    # Ensure order_placed is at least booked_count if funnel table was newly added
    visits = funnel_counts.get("store_visit", 0)
    prod_views = funnel_counts.get("product_view", 0)
    cart_adds = funnel_counts.get("add_to_cart", 0)
    chk_starts = funnel_counts.get("checkout_start", 0)
    orders_placed_funnel = max(funnel_counts.get("order_placed", 0), booked_count)

    raw_steps = [
        ("store_visit", "Store Visits", visits),
        ("product_view", "Product Views", prod_views),
        ("add_to_cart", "Add to Cart", cart_adds),
        ("checkout_start", "Checkout Started", chk_starts),
        ("order_placed", "Orders Placed", orders_placed_funnel),
    ]
    top_count = max(visits, prod_views, orders_placed_funnel, 1)
    funnel_steps: list[OverviewFunnelStep] = []
    prev_step_cnt: Optional[int] = None
    for key, lbl, cnt in raw_steps:
        conv_prev = round((cnt / prev_step_cnt) * 100.0, 1) if (prev_step_cnt and prev_step_cnt > 0) else None
        conv_top = round((cnt / top_count) * 100.0, 1) if visits > 0 else 0.0
        funnel_steps.append(
            OverviewFunnelStep(
                step=key,
                label=lbl,
                sessions=cnt,
                conversion_from_prev_pct=conv_prev,
                conversion_from_top_pct=conv_top,
            )
        )
        prev_step_cnt = cnt

    # Channel attribution combining funnel visitors + booked orders
    vis_by_source_rows = db.execute(
        select(
            func.coalesce(func.nullif(func.trim(StorefrontFunnelEvent.utm_source), ""), "direct").label("src"),
            func.count(func.distinct(StorefrontFunnelEvent.session_key)),
        )
        .where(*funnel_filters, StorefrontFunnelEvent.event_type == "store_visit")
        .group_by("src")
    ).all()
    vis_by_src = {r[0]: int(r[1] or 0) for r in vis_by_source_rows}

    ord_by_source_rows = db.execute(
        select(
            func.coalesce(func.nullif(func.trim(Order.utm_source), ""), "direct").label("src"),
            func.count(Order.id),
            func.coalesce(func.sum(Order.total_minor), 0),
        )
        .where(*booked_filters)
        .group_by("src")
    ).all()
    ord_by_src = {r[0]: (int(r[1] or 0), int(r[2] or 0)) for r in ord_by_source_rows}
    all_sources = sorted(set(vis_by_src.keys()) | set(ord_by_src.keys()), key=lambda s: (-(ord_by_src.get(s, (0, 0))[1]), -vis_by_src.get(s, 0)))
    channel_attribution = [
        OverviewChannelRow(
            utm_source=src,
            visitors=vis_by_src.get(src, 0),
            orders_count=ord_by_src.get(src, (0, 0))[0],
            conversion_pct=round((ord_by_src.get(src, (0, 0))[0] / vis_by_src[src]) * 100.0, 1) if vis_by_src.get(src, 0) > 0 else 0.0,
            booked_minor=ord_by_src.get(src, (0, 0))[1],
        )
        for src in all_sources[:6]
    ]

    # 9. Customer Acquisition & Segments
    total_customers = int(db.scalar(select(func.count(Customer.id))) or 0)
    vip_customers = int(db.scalar(select(func.count(Customer.id)).where(Customer.risk_flag == "vip")) or 0)
    watchlist_customers = int(
        db.scalar(select(func.count(Customer.id)).where(or_(Customer.risk_flag == "watchlist", Customer.cod_blocked.is_(True)))) or 0
    )
    cust_period_filters = []
    if start_dt:
        cust_period_filters.append(Customer.first_order_at >= start_dt)
    if end_dt:
        cust_period_filters.append(Customer.first_order_at < end_dt)
    new_customers_period = int(
        db.scalar(select(func.count(Customer.id)).where(Customer.first_order_at.is_not(None), *cust_period_filters)) or 0
    )
    distinct_order_customers = int(
        db.scalar(select(func.count(func.distinct(Order.customer_id))).where(*booked_filters, Order.customer_id.is_not(None))) or 0
    )
    repeat_customers_period = max(0, distinct_order_customers - new_customers_period)

    # 10. Supplier Payables & Summaries
    ext_suppliers = db.scalars(
        select(Supplier)
        .where(Supplier.status == "active", Supplier.supplier_type == "external_vendor")
        .order_by(Supplier.name.asc())
    ).all()
    sup_payables = _compute_supplier_payables(db, [s.id for s in ext_suppliers])
    supplier_summaries = [
        OverviewSupplierSummaryRow(
            supplier_id=s.id,
            handle=s.slug,
            name=s.name,
            active_skus=supplier_sku_counts.get(s.id, 0),
            physical_units=supplier_stock_units.get(s.id, 0),
            open_shortages=supplier_shortage_counts.get(s.id, 0),
            payable_outstanding_minor=max(0, sup_payables.get(s.id, 0)),
        )
        for s in ext_suppliers
    ]
    supplier_summaries.sort(key=lambda r: (-r.payable_outstanding_minor, -r.open_shortages, -r.active_skus))
    suppliers_with_balance = sum(1 for r in supplier_summaries if r.payable_outstanding_minor > 0)

    # 11. Courier Summaries (in period + live unremitted COD)
    courier_ship_filters = []
    if start_dt:
        courier_ship_filters.append(Shipment.dispatched_at >= start_dt)
    if end_dt:
        courier_ship_filters.append(Shipment.dispatched_at < end_dt)
    courier_rows = db.execute(
        select(
            Shipment.courier_code,
            func.count(Shipment.id).filter(Shipment.status.in_(("pending", "in_transit", "out_for_delivery"))),
            func.count(Shipment.id).filter(Shipment.status == "delivered"),
            func.count(Shipment.id).filter(Shipment.status.in_(("rto_initiated", "rto_delivered"))),
        )
        .where(*courier_ship_filters)
        .group_by(Shipment.courier_code)
    ).all()
    cod_by_c: dict[str, tuple[int, int]] = defaultdict(lambda: (0, 0))
    for sh in unremitted_cod_rows:
        c_cnt, c_amt = cod_by_c[sh.courier_code]
        cod_by_c[sh.courier_code] = (c_cnt + 1, c_amt + sh.settlement_outstanding_minor)
    c_stats = {c: (int(tr or 0), int(dl or 0), int(rt or 0)) for c, tr, dl, rt in courier_rows}
    all_couriers = sorted(set(c_stats.keys()) | set(cod_by_c.keys()))
    courier_summaries = []
    for c in all_couriers:
        tr, dl, rt = c_stats.get(c, (0, 0, 0))
        closed = dl + rt
        uc_cnt, uc_amt = cod_by_c.get(c, (0, 0))
        courier_summaries.append(
            OverviewCourierSummaryRow(
                courier_code=c,
                in_transit_count=tr,
                delivered_count=dl,
                rto_count=rt,
                rto_rate_pct=round((rt / closed) * 100.0, 1) if closed > 0 else 0.0,
                unremitted_cod_count=uc_cnt,
                unremitted_cod_minor=uc_amt,
            )
        )
    courier_summaries.sort(key=lambda r: (-r.unremitted_cod_minor, -(r.delivered_count + r.in_transit_count)))

    # 12. Overhead top category in period
    exp_filters = []
    if s_date:
        exp_filters.append(BusinessExpense.incurred_date >= s_date)
    if e_date:
        exp_filters.append(BusinessExpense.incurred_date <= e_date)
    top_exp_row = db.execute(
        select(BusinessExpense.category, func.sum(BusinessExpense.amount_minor).label("tot"))
        .where(*exp_filters)
        .group_by(BusinessExpense.category)
        .order_by(func.sum(BusinessExpense.amount_minor).desc())
        .limit(1)
    ).first()
    top_expense_category = top_exp_row[0] if top_exp_row else None

    # 13. Assemble KPIs & P&L Waterfall
    rev = period_fin["revenue"]
    cogs = period_fin["cogs"]
    freight = period_fin["freight"]
    overhead = period_fin["overhead"]
    op_res = period_fin["operating_result"]
    cash = period_fin["cash_reconciliation"]

    delivered_delta = (
        _pct_delta(rev["net_revenue_minor"], prev_fin["revenue"]["net_revenue_minor"]) if prev_fin else None
    )
    conv_rate = round((booked_count / visits) * 100.0, 2) if visits > 0 else 0.0

    kpis = OverviewKpiSet(
        booked_orders_count=booked_count,
        booked_gmv_minor=booked_gmv,
        booked_aov_minor=booked_aov,
        booked_delta_pct=_pct_delta(booked_gmv, prev_booked_gmv),
        delivered_orders_count=period_fin["delivered_orders_count"],
        delivered_net_sales_minor=rev["net_revenue_minor"],
        delivered_gross_sales_minor=rev["gross_sales_minor"],
        delivered_discounts_minor=rev["discounts_minor"],
        delivered_sales_reversals_minor=rev["sales_reversals_minor"],
        delivered_delta_pct=delivered_delta,
        cogs_minor=cogs["net_cogs_minor"],
        freight_minor=freight["total_freight_minor"],
        estimated_contribution_minor=op_res["contribution_before_overhead_minor"],
        contribution_margin_pct=op_res["contribution_margin_percent"],
        cash_received_minor=cash["total_cash_inflow_minor"] - cash["refunds_paid_minor"],
        bank_receipts_minor=cash["bank_customer_receipts_minor"],
        cod_remitted_minor=cash["courier_cod_remitted_minor"],
        refunds_paid_minor=cash["refunds_paid_minor"],
        courier_held_cod_minor=cash["courier_held_cod_outstanding_minor"],
        courier_held_cod_shipments=unremitted_cod_count,
        operating_expenses_minor=overhead["total_overhead_minor"],
        top_expense_category=top_expense_category,
        net_operating_result_minor=op_res["net_operating_result_minor"],
        total_shipments_count=period_fin["total_shipments_count"],
        delivered_shipments_count=period_fin["delivered_shipments_count"],
        rto_shipments_count=period_fin["rto_shipments_count"],
        rto_rate_percent=period_fin["rto_rate_percent"],
        rto_freight_minor=freight["rto_freight_minor"],
        total_skus=len(active_svs),
        total_physical_units=total_physical,
        total_held_units=total_held,
        total_available_units=total_available,
        stock_value_cost_minor=stock_value_cost_minor,
        out_of_stock_skus=out_of_stock_skus,
        low_stock_skus=low_stock_skus,
        blocked_skus=blocked_skus,
        at_risk_skus_total=at_risk_skus_total,
        supplier_payables_outstanding_minor=cash["supplier_liabilities_outstanding_minor"],
        suppliers_with_balance_count=suppliers_with_balance,
        refund_outstanding_minor=cash["refund_liabilities_outstanding_minor"],
        open_returns_count=open_returns_count,
        unique_visitors=visits,
        conversion_rate_pct=conv_rate,
        new_customers_period=new_customers_period,
        repeat_customers_period=repeat_customers_period,
        total_customers=total_customers,
        vip_customers=vip_customers,
        watchlist_customers=watchlist_customers,
    )

    pnl_waterfall = [
        OverviewWaterfallBar(
            key="net_sales",
            label="Delivered Net Sales",
            amount_minor=rev["net_revenue_minor"],
            kind="positive",
            target_section="reports:pnl-revenue",
        ),
        OverviewWaterfallBar(
            key="cogs",
            label="Net COGS",
            amount_minor=-cogs["net_cogs_minor"],
            kind="negative",
            target_section="reports:pnl-cogs",
        ),
        OverviewWaterfallBar(
            key="freight",
            label="Courier & RTO Freight",
            amount_minor=-freight["total_freight_minor"],
            kind="negative",
            target_section="reports:pnl-freight",
        ),
        OverviewWaterfallBar(
            key="contribution",
            label="Contribution",
            amount_minor=op_res["contribution_before_overhead_minor"],
            kind="subtotal",
            target_section="reports:unit-economics",
        ),
        OverviewWaterfallBar(
            key="opex",
            label="Operating Expenses",
            amount_minor=-overhead["total_overhead_minor"],
            kind="negative",
            target_section="expenses",
        ),
        OverviewWaterfallBar(
            key="net_result",
            label="Net Operating Result",
            amount_minor=op_res["net_operating_result_minor"],
            kind="total",
            target_section="reports:pnl-result",
        ),
    ]

    return AdminOverviewDashboardResponse(
        preset=norm_preset,
        start_date=s_date,
        end_date=e_date,
        timezone="Asia/Karachi",
        checkout_enabled=checkout_enabled,
        action_queue=action_queue,
        kpis=kpis,
        daily_trend=daily_trend,
        order_pipeline=order_pipeline,
        funnel_steps=funnel_steps,
        channel_attribution=channel_attribution,
        pnl_waterfall=pnl_waterfall,
        top_skus=top_skus,
        risk_skus=risk_skus,
        recent_orders=recent_orders,
        supplier_summaries=supplier_summaries[:8],
        courier_summaries=courier_summaries,
    )


def get_cod_receivables_detail(
    db: Session,
    *,
    courier: Optional[str] = None,
) -> OverviewCodReceivablesResponse:
    filters = [
        Shipment.status == "delivered",
        Shipment.cod_amount_minor > 0,
        Shipment.cod_remittance_status != "remitted",
    ]
    if courier and courier.strip():
        filters.append(Shipment.courier_code == courier.strip().lower())

    rows = db.execute(
        select(Shipment, Order)
        .join(Order, Order.id == Shipment.order_id)
        .where(*filters)
        .options(selectinload(Shipment.settlement_entries))
        .order_by(Shipment.delivered_at.asc(), Shipment.id.asc())
        .limit(100)
    ).all()

    by_c: dict[str, tuple[int, int]] = defaultdict(lambda: (0, 0))
    items: list[CodReceivableShipmentItem] = []
    total_outstanding = 0

    for sh, ord_obj in rows:
        out_minor = sh.settlement_outstanding_minor
        if out_minor <= 0:
            continue
        total_outstanding += out_minor
        c_cnt, c_amt = by_c[sh.courier_code]
        by_c[sh.courier_code] = (c_cnt + 1, c_amt + out_minor)
        items.append(
            CodReceivableShipmentItem(
                shipment_id=sh.id,
                order_id=ord_obj.id,
                order_number=ord_obj.order_number,
                courier_code=sh.courier_code,
                tracking_number=sh.tracking_number,
                delivered_at=sh.delivered_at,
                customer_name=ord_obj.customer_name,
                city=ord_obj.shipping_city,
                cod_amount_minor=sh.cod_amount_minor,
                cod_remitted_amount_minor=sh.cod_remitted_amount_minor,
                settlement_deductions_minor=sh.settlement_deductions_minor,
                outstanding_minor=out_minor,
            )
        )

    courier_rows = [
        OverviewCourierSummaryRow(
            courier_code=c,
            unremitted_cod_count=cnt,
            unremitted_cod_minor=amt,
        )
        for c, (cnt, amt) in sorted(by_c.items(), key=lambda kv: -kv[1][1])
    ]
    return OverviewCodReceivablesResponse(
        total_outstanding_minor=total_outstanding,
        total_shipments=len(items),
        by_courier=courier_rows,
        shipments=items,
    )


def get_product_funnel_detail(
    db: Session,
    *,
    preset: str = "30d",
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> OverviewProductFunnelResponse:
    norm_preset, s_date, e_date, _, _ = resolve_preset_dates(preset, start_date, end_date)
    start_dt, end_dt = _bounds_utc(s_date, e_date)

    ev_filters = [StorefrontFunnelEvent.product_id.is_not(None)]
    if start_dt:
        ev_filters.append(StorefrontFunnelEvent.occurred_at >= start_dt)
    if end_dt:
        ev_filters.append(StorefrontFunnelEvent.occurred_at < end_dt)

    ev_rows = db.execute(
        select(
            StorefrontFunnelEvent.product_id,
            func.count(func.distinct(StorefrontFunnelEvent.session_key)).filter(
                StorefrontFunnelEvent.event_type == "product_view"
            ),
            func.count(func.distinct(StorefrontFunnelEvent.session_key)).filter(
                StorefrontFunnelEvent.event_type == "add_to_cart"
            ),
        )
        .where(*ev_filters)
        .group_by(StorefrontFunnelEvent.product_id)
    ).all()
    views_map = {pid: (int(v or 0), int(c or 0)) for pid, v, c in ev_rows if pid}

    ord_filters = [Order.order_status != "cancelled"]
    if start_dt:
        ord_filters.append(Order.placed_at >= start_dt)
    if end_dt:
        ord_filters.append(Order.placed_at < end_dt)
    ord_rows = db.execute(
        select(
            Variant.product_id,
            func.count(func.distinct(Order.id)),
        )
        .join(OrderLine, OrderLine.variant_id == Variant.id)
        .join(Order, Order.id == OrderLine.order_id)
        .where(*ord_filters)
        .group_by(Variant.product_id)
    ).all()
    ord_map = {pid: int(cnt or 0) for pid, cnt in ord_rows if pid}

    all_pids = list(set(views_map.keys()) | set(ord_map.keys()))
    if not all_pids:
        return OverviewProductFunnelResponse(preset=norm_preset, start_date=s_date, end_date=e_date, products=[])

    products = db.scalars(select(Product).where(Product.id.in_(all_pids))).all()
    media_map = _resolve_media_map(db, all_pids)
    sv_rows = db.execute(
        select(Variant.product_id, SupplierVariant.id)
        .join(SupplierVariant, SupplierVariant.variant_id == Variant.id)
        .where(Variant.product_id.in_(all_pids), SupplierVariant.active.is_(True))
        .order_by(Variant.id.asc())
    ).all()
    sv_by_prod: dict[str, uuid.UUID] = {}
    for pid, svid in sv_rows:
        sv_by_prod.setdefault(pid, svid)

    out: list[OverviewProductFunnelRow] = []
    for p in products:
        views, adds = views_map.get(p.id, (0, 0))
        ords = ord_map.get(p.id, 0)
        v2c = round((adds / views) * 100.0, 1) if views > 0 else 0.0
        v2o = round((ords / views) * 100.0, 1) if views > 0 else 0.0
        out.append(
            OverviewProductFunnelRow(
                product_id=p.id,
                product_title=p.title or "Untitled draft",
                product_slug=p.slug,
                image_url=_pick_image(p, None, media_map),
                primary_supplier_variant_id=sv_by_prod.get(p.id),
                views=views,
                add_to_cart=adds,
                orders_count=ords,
                view_to_cart_pct=v2c,
                view_to_order_pct=v2o,
            )
        )
    out.sort(key=lambda r: (-r.views, -r.orders_count, r.product_title))
    return OverviewProductFunnelResponse(
        preset=norm_preset,
        start_date=s_date,
        end_date=e_date,
        products=out[:25],
    )


def get_rto_diagnostics_detail(
    db: Session,
    *,
    preset: str = "30d",
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> OverviewRtoDiagnosticsResponse:
    norm_preset, s_date, e_date, _, _ = resolve_preset_dates(preset, start_date, end_date)
    start_dt, end_dt = _bounds_utc(s_date, e_date)
    filters = []
    if start_dt:
        filters.append(Shipment.dispatched_at >= start_dt)
    if end_dt:
        filters.append(Shipment.dispatched_at < end_dt)

    rows = db.execute(
        select(
            Shipment.status,
            Shipment.courier_code,
            Shipment.rto_reason,
            Shipment.rto_courier_cost_minor,
            Order.shipping_city,
        )
        .join(Order, Order.id == Shipment.order_id)
        .where(*filters)
    ).all()

    total = len(rows)
    delivered = 0
    rto = 0
    rto_freight = 0
    city_map: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])  # rto, delivered, freight
    cour_map: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])  # in_transit, delivered, rto
    reason_map: dict[str, list[int]] = defaultdict(lambda: [0, 0])

    for st, courier, reason, rto_cost, city in rows:
        cost = int(rto_cost or 0)
        c_name = (city or "Unknown").strip()
        if st == "delivered":
            delivered += 1
            city_map[c_name][1] += 1
            cour_map[courier][1] += 1
        elif st in ("rto_initiated", "rto_delivered"):
            rto += 1
            rto_freight += cost
            city_map[c_name][0] += 1
            city_map[c_name][2] += cost
            cour_map[courier][2] += 1
            rsn = (reason or "Not specified").strip()
            reason_map[rsn][0] += 1
            reason_map[rsn][1] += cost
        else:
            cour_map[courier][0] += 1

    closed = delivered + rto
    by_city = [
        OverviewRtoCityRow(
            city=c,
            rto_count=vals[0],
            delivered_count=vals[1],
            rto_rate_pct=round((vals[0] / (vals[0] + vals[1])) * 100.0, 1) if (vals[0] + vals[1]) > 0 else 0.0,
            rto_freight_minor=vals[2],
        )
        for c, vals in city_map.items()
        if vals[0] > 0
    ]
    by_city.sort(key=lambda r: (-r.rto_count, -r.rto_rate_pct))

    by_courier = [
        OverviewCourierSummaryRow(
            courier_code=c,
            in_transit_count=vals[0],
            delivered_count=vals[1],
            rto_count=vals[2],
            rto_rate_pct=round((vals[2] / (vals[1] + vals[2])) * 100.0, 1) if (vals[1] + vals[2]) > 0 else 0.0,
        )
        for c, vals in cour_map.items()
    ]
    by_courier.sort(key=lambda r: (-r.rto_count, -r.rto_rate_pct))

    by_reason = [
        OverviewRtoReasonRow(reason=rsn, count=vals[0], freight_minor=vals[1])
        for rsn, vals in sorted(reason_map.items(), key=lambda kv: -kv[1][0])
    ]

    return OverviewRtoDiagnosticsResponse(
        preset=norm_preset,
        start_date=s_date,
        end_date=e_date,
        total_shipments=total,
        delivered_shipments=delivered,
        rto_shipments=rto,
        rto_rate_percent=round((rto / closed) * 100.0, 1) if closed > 0 else 0.0,
        rto_freight_minor=rto_freight,
        by_city=by_city[:10],
        by_courier=by_courier,
        by_reason=by_reason[:10],
    )
