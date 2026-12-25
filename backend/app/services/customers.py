"""Service layer for automatic customer profile sync, Admin Customers directory, and Customer 360."""
from __future__ import annotations

import csv
import hashlib
import io
import uuid
from collections import Counter
from datetime import datetime, timezone

from sqlalchemy import case, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, selectinload

from app.models.customers import Customer, CustomerAddress, CustomerCredential, CustomerEvent
from app.models.orders import Order, PaymentReceipt
from app.models.suppliers import UserAccount
from app.schemas.customers import (
    AdminCustomerDetailResponse,
    AdminCustomerItemSummary,
    AdminCustomerKpiSummarySchema,
    AdminCustomerListResponse,
    AdminCustomerOrderBriefSchema,
    AdminCustomerOrderLineBrief,
    AdminCustomerReturnBrief,
    AdminCustomerShipmentBrief,
    AdminCustomerSummarySchema,
    AdminCustomerUpdateRequest,
    CustomerAddressResponse,
    CustomerAddressUpdate,
    CustomerEventCreate,
    CustomerEventListResponse,
    CustomerEventResponse,
)
from app.services.shipping import KARACHI_ALIASES, is_karachi_city


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def compute_address_hash(
    address_line1: str,
    address_line2: str | None,
    city: str,
    province: str,
    postal_code: str | None,
) -> str:
    """Compute a deterministic SHA-256 hash matching the SQL migration backfill."""
    parts = [
        " ".join((address_line1 or "").strip().lower().split()),
        " ".join((address_line2 or "").strip().lower().split()),
        " ".join((city or "").strip().lower().split()),
        " ".join((province or "").strip().lower().split()),
        " ".join((postal_code or "").strip().lower().split()),
    ]
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()


def _sanitize_csv_cell(value: object) -> str:
    """Neutralize CSV formula injection (=, +, -, @, tab, CR)."""
    if value is None:
        return ""
    text_val = str(value)
    if text_val and text_val[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text_val
    return text_val


def _calc_reliability_pct(delivered_count: int, rto_count: int) -> float | None:
    denom = delivered_count + rto_count
    if denom <= 0:
        return None
    return round((delivered_count / denom) * 100.0, 1)


def upsert_customer_from_order(
    db: Session,
    *,
    phone: str,
    full_name: str,
    email: str | None,
    address_line1: str,
    address_line2: str | None,
    city: str,
    province: str,
    postal_code: str | None,
    placed_at: datetime,
    utm_source: str | None = None,
) -> uuid.UUID:
    """Create or update a Customer profile and sync CustomerAddress, returning Customer.id."""
    now = _utcnow()
    clean_email = email.strip() if email and email.strip() else None
    clean_addr1 = address_line1.strip()
    clean_addr2 = address_line2.strip() if address_line2 and address_line2.strip() else None
    clean_city = city.strip()
    clean_province = province.strip()
    clean_postal = postal_code.strip() if postal_code and postal_code.strip() else None
    clean_utm = utm_source.strip() if utm_source and utm_source.strip() else None

    stmt = (
        pg_insert(Customer)
        .values(
            phone=phone,
            full_name=full_name.strip(),
            email=clean_email,
            last_address_line1=clean_addr1,
            last_address_line2=clean_addr2,
            city=clean_city,
            province=clean_province,
            postal_code=clean_postal,
            acquisition_source=clean_utm,
            first_order_at=placed_at,
            last_order_at=placed_at,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=[Customer.phone],
            set_={
                "full_name": full_name.strip(),
                "email": func.coalesce(clean_email, Customer.email),
                "last_address_line1": clean_addr1,
                "last_address_line2": clean_addr2,
                "city": clean_city,
                "province": clean_province,
                "postal_code": clean_postal,
                "acquisition_source": func.coalesce(Customer.acquisition_source, clean_utm),
                "first_order_at": func.coalesce(Customer.first_order_at, placed_at),
                "last_order_at": func.greatest(func.coalesce(Customer.last_order_at, placed_at), placed_at),
                "updated_at": now,
            },
        )
        .returning(Customer.id)
    )
    customer_id = db.execute(stmt).scalar_one()

    # Sync CustomerAddress (increment use_count on conflict)
    addr_hash = compute_address_hash(clean_addr1, clean_addr2, clean_city, clean_province, clean_postal)
    has_default = db.scalar(
        select(CustomerAddress.id)
        .where(CustomerAddress.customer_id == customer_id, CustomerAddress.is_default.is_(True))
        .limit(1)
    )
    addr_stmt = (
        pg_insert(CustomerAddress)
        .values(
            customer_id=customer_id,
            address_line1=clean_addr1,
            address_line2=clean_addr2,
            city=clean_city,
            province=clean_province,
            postal_code=clean_postal,
            address_hash=addr_hash,
            is_default=(has_default is None),
            use_count=1,
            last_used_at=placed_at,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_update(
            constraint="uq_customer_addresses_customer_hash",
            set_={
                "address_line1": clean_addr1,
                "address_line2": clean_addr2,
                "city": clean_city,
                "province": clean_province,
                "postal_code": clean_postal,
                "use_count": CustomerAddress.use_count + 1,
                "last_used_at": func.greatest(CustomerAddress.last_used_at, placed_at),
                "updated_at": now,
            },
        )
    )
    db.execute(addr_stmt)
    return customer_id


def _order_stats_subquery():
    return (
        select(
            Order.customer_id.label("customer_id"),
            func.count(Order.id).label("order_count"),
            func.coalesce(
                func.sum(case((Order.order_status == "delivered", 1), else_=0)),
                0,
            ).label("delivered_count"),
            func.coalesce(
                func.sum(case((Order.order_status == "rto", 1), else_=0)),
                0,
            ).label("rto_count"),
            func.coalesce(
                func.sum(case((Order.order_status == "cancelled", 1), else_=0)),
                0,
            ).label("cancelled_count"),
            func.coalesce(
                func.sum(
                    case(
                        (Order.order_status.notin_(["cancelled", "rto"]), Order.total_minor),
                        else_=0,
                    )
                ),
                0,
            ).label("total_spent_minor"),
        )
        .where(Order.customer_id.is_not(None))
        .group_by(Order.customer_id)
        .subquery()
    )


def _city_zone_for(city: str | None) -> str:
    return "karachi" if is_karachi_city(city) else "other_cities"


def _sql_karachi_predicate():
    normalized = func.btrim(
        func.regexp_replace(
            func.regexp_replace(
                func.lower(func.coalesce(Customer.city, "")),
                r"[^a-z0-9\s]+",
                " ",
                "g",
            ),
            r"\s+",
            " ",
            "g",
        )
    )
    return or_(
        normalized.in_(list(KARACHI_ALIASES)),
        normalized.like("karachi %"),
        normalized.like("% karachi"),
    )


def _row_to_summary(customer: Customer, stats_row) -> AdminCustomerSummarySchema:
    delivered = int(stats_row.delivered_count or 0) if stats_row is not None else 0
    rto = int(stats_row.rto_count or 0) if stats_row is not None else 0
    return AdminCustomerSummarySchema(
        id=customer.id,
        phone=customer.phone,
        full_name=customer.full_name,
        email=customer.email,
        city=customer.city,
        province=customer.province,
        city_zone=_city_zone_for(customer.city),
        risk_flag=customer.risk_flag,
        cod_blocked=bool(customer.cod_blocked),
        delivery_reliability_pct=_calc_reliability_pct(delivered, rto),
        tags=list(customer.tags or []),
        acquisition_source=customer.acquisition_source,
        marketing_opt_in=bool(customer.marketing_opt_in),
        admin_notes=customer.admin_notes,
        order_count=int(stats_row.order_count or 0) if stats_row is not None else 0,
        delivered_count=delivered,
        rto_count=rto,
        cancelled_count=int(stats_row.cancelled_count or 0) if stats_row is not None else 0,
        total_spent_minor=int(stats_row.total_spent_minor or 0) if stats_row is not None else 0,
        first_order_at=customer.first_order_at,
        last_order_at=customer.last_order_at,
    )


def _apply_customer_filters(
    stmt,
    stats_sq,
    *,
    search: str | None = None,
    city_zone: str | None = None,
    risk_flag: str | None = None,
    repeat_only: bool = False,
    cod_blocked: bool | None = None,
    has_rto: bool | None = None,
    marketing_opt_in: bool | None = None,
    tag: str | None = None,
):
    if search and search.strip():
        q = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                Customer.full_name.ilike(q),
                Customer.phone.ilike(q),
                Customer.alternate_phone.ilike(q),
                Customer.email.ilike(q),
                Customer.city.ilike(q),
            )
        )

    if city_zone == "karachi":
        stmt = stmt.where(_sql_karachi_predicate())
    elif city_zone == "other_cities":
        stmt = stmt.where(~_sql_karachi_predicate())

    if risk_flag in {"normal", "vip", "watchlist"}:
        stmt = stmt.where(Customer.risk_flag == risk_flag)

    if repeat_only:
        stmt = stmt.where(func.coalesce(stats_sq.c.order_count, 0) >= 2)

    if cod_blocked is True:
        stmt = stmt.where(Customer.cod_blocked.is_(True))
    elif cod_blocked is False:
        stmt = stmt.where(Customer.cod_blocked.is_(False))

    if has_rto is True:
        stmt = stmt.where(func.coalesce(stats_sq.c.rto_count, 0) > 0)
    elif has_rto is False:
        stmt = stmt.where(func.coalesce(stats_sq.c.rto_count, 0) == 0)

    if marketing_opt_in is True:
        stmt = stmt.where(Customer.marketing_opt_in.is_(True))
    elif marketing_opt_in is False:
        stmt = stmt.where(Customer.marketing_opt_in.is_(False))

    if tag and tag.strip():
        stmt = stmt.where(Customer.tags.contains([tag.strip()]))

    return stmt


def _apply_customer_sort(stmt, stats_sq, sort: str):
    if sort == "total_spent":
        return stmt.order_by(
            func.coalesce(stats_sq.c.total_spent_minor, 0).desc(),
            Customer.last_order_at.desc().nullslast(),
            Customer.created_at.desc(),
        )
    if sort == "orders":
        return stmt.order_by(
            func.coalesce(stats_sq.c.order_count, 0).desc(),
            Customer.last_order_at.desc().nullslast(),
            Customer.created_at.desc(),
        )
    if sort == "rto":
        return stmt.order_by(
            func.coalesce(stats_sq.c.rto_count, 0).desc(),
            Customer.last_order_at.desc().nullslast(),
            Customer.created_at.desc(),
        )
    return stmt.order_by(
        Customer.last_order_at.desc().nullslast(),
        Customer.created_at.desc(),
    )


def list_customers(
    db: Session,
    *,
    search: str | None = None,
    city_zone: str | None = None,
    risk_flag: str | None = None,
    repeat_only: bool = False,
    cod_blocked: bool | None = None,
    has_rto: bool | None = None,
    marketing_opt_in: bool | None = None,
    tag: str | None = None,
    sort: str = "last_order",
    page: int = 1,
    page_size: int = 25,
) -> AdminCustomerListResponse:
    stats_sq = _order_stats_subquery()

    # Compute KPI strip across all customers in SQL
    karachi_pred = _sql_karachi_predicate()
    kpi_row = db.execute(
        select(
            func.count(Customer.id).label("total_customers"),
            func.coalesce(
                func.sum(case((func.coalesce(stats_sq.c.order_count, 0) >= 2, 1), else_=0)),
                0,
            ).label("repeat_customers"),
            func.coalesce(
                func.sum(case((karachi_pred, 1), else_=0)),
                0,
            ).label("karachi_customers"),
            func.coalesce(
                func.sum(case((~karachi_pred, 1), else_=0)),
                0,
            ).label("other_city_customers"),
            func.coalesce(
                func.sum(case((Customer.risk_flag == "vip", 1), else_=0)),
                0,
            ).label("vip_customers"),
            func.coalesce(
                func.sum(case((Customer.risk_flag == "watchlist", 1), else_=0)),
                0,
            ).label("watchlist_customers"),
            func.coalesce(
                func.sum(case((Customer.cod_blocked.is_(True), 1), else_=0)),
                0,
            ).label("cod_blocked_customers"),
        ).outerjoin(stats_sq, stats_sq.c.customer_id == Customer.id)
    ).one()

    kpis = AdminCustomerKpiSummarySchema(
        total_customers=int(kpi_row.total_customers or 0),
        repeat_customers=int(kpi_row.repeat_customers or 0),
        karachi_customers=int(kpi_row.karachi_customers or 0),
        other_city_customers=int(kpi_row.other_city_customers or 0),
        vip_customers=int(kpi_row.vip_customers or 0),
        watchlist_customers=int(kpi_row.watchlist_customers or 0),
        cod_blocked_customers=int(kpi_row.cod_blocked_customers or 0),
    )

    count_stmt = select(func.count(Customer.id)).outerjoin(
        stats_sq, stats_sq.c.customer_id == Customer.id
    )
    count_stmt = _apply_customer_filters(
        count_stmt,
        stats_sq,
        search=search,
        city_zone=city_zone,
        risk_flag=risk_flag,
        repeat_only=repeat_only,
        cod_blocked=cod_blocked,
        has_rto=has_rto,
        marketing_opt_in=marketing_opt_in,
        tag=tag,
    )
    total = int(db.scalar(count_stmt) or 0)

    stmt = select(
        Customer,
        func.coalesce(stats_sq.c.order_count, 0).label("order_count"),
        func.coalesce(stats_sq.c.delivered_count, 0).label("delivered_count"),
        func.coalesce(stats_sq.c.rto_count, 0).label("rto_count"),
        func.coalesce(stats_sq.c.cancelled_count, 0).label("cancelled_count"),
        func.coalesce(stats_sq.c.total_spent_minor, 0).label("total_spent_minor"),
    ).outerjoin(stats_sq, stats_sq.c.customer_id == Customer.id)

    stmt = _apply_customer_filters(
        stmt,
        stats_sq,
        search=search,
        city_zone=city_zone,
        risk_flag=risk_flag,
        repeat_only=repeat_only,
        cod_blocked=cod_blocked,
        has_rto=has_rto,
        marketing_opt_in=marketing_opt_in,
        tag=tag,
    )
    stmt = _apply_customer_sort(stmt, stats_sq, sort)
    offset = max(0, (page - 1) * page_size)
    stmt = stmt.offset(offset).limit(page_size)

    rows = db.execute(stmt).all()
    items = [_row_to_summary(r[0], r) for r in rows]
    return AdminCustomerListResponse(
        items=items,
        total=total,
        page=page,
        page_size=page_size,
        kpis=kpis,
    )


def get_customer_detail(db: Session, customer_id: uuid.UUID) -> AdminCustomerDetailResponse | None:
    stats_sq = _order_stats_subquery()
    row = db.execute(
        select(
            Customer,
            func.coalesce(stats_sq.c.order_count, 0).label("order_count"),
            func.coalesce(stats_sq.c.delivered_count, 0).label("delivered_count"),
            func.coalesce(stats_sq.c.rto_count, 0).label("rto_count"),
            func.coalesce(stats_sq.c.cancelled_count, 0).label("cancelled_count"),
            func.coalesce(stats_sq.c.total_spent_minor, 0).label("total_spent_minor"),
        )
        .outerjoin(stats_sq, stats_sq.c.customer_id == Customer.id)
        .where(Customer.id == customer_id)
    ).first()

    if row is None:
        return None

    customer: Customer = row[0]
    orders = list(
        db.scalars(
            select(Order)
            .options(
                selectinload(Order.lines),
                selectinload(Order.shipments),
                selectinload(Order.returns),
            )
            .where(Order.customer_id == customer.id)
            .order_by(Order.placed_at.desc(), Order.id.desc())
        ).all()
    )

    order_ids = [o.id for o in orders]
    receipt_counts: dict[uuid.UUID, int] = {}
    if order_ids:
        receipt_rows = db.execute(
            select(PaymentReceipt.order_id, func.count(PaymentReceipt.id))
            .where(PaymentReceipt.order_id.in_(order_ids))
            .group_by(PaymentReceipt.order_id)
        ).all()
        receipt_counts = {r[0]: int(r[1]) for r in receipt_rows}

    # Addresses + per-address delivered/rto counts
    addr_stats: dict[str, dict[str, int]] = {}
    for o in orders:
        h = compute_address_hash(
            o.shipping_address_line1,
            o.shipping_address_line2,
            o.shipping_city,
            o.shipping_province,
            o.shipping_postal_code,
        )
        bucket = addr_stats.setdefault(h, {"delivered": 0, "rto": 0})
        if o.order_status == "delivered":
            bucket["delivered"] += 1
        elif o.order_status == "rto":
            bucket["rto"] += 1

    address_rows = list(
        db.scalars(
            select(CustomerAddress)
            .where(CustomerAddress.customer_id == customer.id)
            .order_by(CustomerAddress.is_default.desc(), CustomerAddress.last_used_at.desc())
        ).all()
    )
    addresses_out = [
        CustomerAddressResponse(
            id=a.id,
            customer_id=a.customer_id,
            label=a.label,
            address_line1=a.address_line1,
            address_line2=a.address_line2,
            city=a.city,
            province=a.province,
            postal_code=a.postal_code,
            delivery_instructions=a.delivery_instructions,
            is_default=bool(a.is_default),
            use_count=int(a.use_count or 1),
            delivered_count=addr_stats.get(a.address_hash, {}).get("delivered", 0),
            rto_count=addr_stats.get(a.address_hash, {}).get("rto", 0),
            last_used_at=a.last_used_at,
            created_at=a.created_at,
            updated_at=a.updated_at,
        )
        for a in address_rows
    ]

    # Events (latest 50)
    events_res = list_customer_events(db, customer.id, page=1, page_size=50)
    events_out = events_res.items if events_res is not None else []

    # Computed metrics & aggregations
    non_cancelled_orders = [o for o in orders if o.order_status not in ("cancelled", "rto")]
    aov_minor = (
        int(round(sum(o.total_minor for o in non_cancelled_orders) / len(non_cancelled_orders)))
        if non_cancelled_orders
        else 0
    )
    total_discount_minor = sum(o.discount_amount_minor for o in non_cancelled_orders)

    total_refunded_minor = 0
    returns_out: list[AdminCustomerReturnBrief] = []
    returned_qty_by_variant: dict[int, int] = {}
    line_variant_map: dict[uuid.UUID, int] = {}
    for o in orders:
        for line in o.lines:
            line_variant_map[line.id] = line.variant_id

    for o in orders:
        for ret in o.returns:
            if ret.status != "rejected":
                total_refunded_minor += int(ret.refund_amount_minor or 0)
                vid = line_variant_map.get(ret.order_line_id)
                if vid is not None:
                    qty_ret = int(ret.quantity or ret.received_quantity or 1)
                    returned_qty_by_variant[vid] = returned_qty_by_variant.get(vid, 0) + qty_ret
            returns_out.append(
                AdminCustomerReturnBrief(
                    id=ret.id,
                    order_id=ret.order_id,
                    order_number=o.order_number,
                    order_line_id=ret.order_line_id,
                    return_type=ret.return_type,
                    reason=ret.reason,
                    status=ret.status,
                    inspection_state=ret.inspection_state,
                    quantity=ret.quantity,
                    received_quantity=ret.received_quantity,
                    sellable_quantity=ret.sellable_quantity,
                    damaged_quantity=ret.damaged_quantity,
                    refund_amount_minor=ret.refund_amount_minor,
                    refund_adjustment_minor=ret.refund_adjustment_minor,
                    refund_adjustment_kind=ret.refund_adjustment_kind,
                    refund_reference=ret.refund_reference,
                    created_at=ret.created_at,
                )
            )
    returns_out.sort(key=lambda r: r.created_at, reverse=True)

    total_rto_cost_minor = 0
    total_shipping_cost_minor = 0
    for o in orders:
        for s in o.shipments:
            total_rto_cost_minor += int(s.rto_courier_cost_minor or 0)
            total_shipping_cost_minor += int(s.shipping_cost_minor or 0)

    total_cogs_minor = 0
    size_counter: Counter[str] = Counter()
    color_counter: Counter[str] = Counter()
    items_agg: dict[int, dict] = {}
    for o in orders:
        is_valid_sale = o.order_status not in ("cancelled", "rto")
        for line in o.lines:
            if is_valid_sale:
                unit_cost = line.unit_cost_minor if line.unit_cost_minor is not None else (line.acquisition_cost_minor or 0)
                total_cogs_minor += int(unit_cost) * int(line.quantity)
                if line.variant_size_snapshot:
                    size_counter[line.variant_size_snapshot.strip()] += int(line.quantity)
                if line.variant_color_snapshot:
                    color_counter[line.variant_color_snapshot.strip()] += int(line.quantity)
                bucket = items_agg.get(line.variant_id)
                if bucket is None:
                    bucket = {
                        "variant_id": line.variant_id,
                        "product_title": line.product_title_snapshot,
                        "variant_sku": line.variant_sku_snapshot,
                        "size": line.variant_size_snapshot,
                        "color": line.variant_color_snapshot,
                        "total_quantity": 0,
                        "total_spent_minor": 0,
                        "order_ids": set(),
                        "last_ordered_at": o.placed_at,
                    }
                    items_agg[line.variant_id] = bucket
                bucket["total_quantity"] += int(line.quantity)
                bucket["total_spent_minor"] += int(line.line_total_minor)
                bucket["order_ids"].add(o.id)
                if o.placed_at > bucket["last_ordered_at"]:
                    bucket["last_ordered_at"] = o.placed_at

    items_summary = [
        AdminCustomerItemSummary(
            variant_id=b["variant_id"],
            product_title=b["product_title"],
            variant_sku=b["variant_sku"],
            size=b["size"],
            color=b["color"],
            total_quantity=b["total_quantity"],
            total_spent_minor=b["total_spent_minor"],
            order_count=len(b["order_ids"]),
            returned_quantity=returned_qty_by_variant.get(b["variant_id"], 0),
            last_ordered_at=b["last_ordered_at"],
        )
        for b in sorted(items_agg.values(), key=lambda x: x["total_spent_minor"], reverse=True)
    ]

    gross_sales_minor = sum(o.total_minor for o in non_cancelled_orders)
    estimated_contribution_minor = (
        gross_sales_minor
        - total_cogs_minor
        - total_shipping_cost_minor
        - total_rto_cost_minor
        - total_refunded_minor
    )

    payment_mix: dict[str, int] = {}
    coupons_seen: list[str] = []
    for o in orders:
        payment_mix[o.payment_method] = payment_mix.get(o.payment_method, 0) + 1
        if o.coupon_code_snapshot and o.coupon_code_snapshot not in coupons_seen:
            coupons_seen.append(o.coupon_code_snapshot)

    utm_orders = [
        o for o in reversed(orders)  # chronological oldest -> newest
        if (o.utm_source or o.utm_medium or o.utm_campaign)
    ]
    utm_first = (
        {
            "utm_source": utm_orders[0].utm_source,
            "utm_medium": utm_orders[0].utm_medium,
            "utm_campaign": utm_orders[0].utm_campaign,
        }
        if utm_orders
        else None
    )
    utm_last = (
        {
            "utm_source": utm_orders[-1].utm_source,
            "utm_medium": utm_orders[-1].utm_medium,
            "utm_campaign": utm_orders[-1].utm_campaign,
        }
        if utm_orders
        else None
    )

    days_since_last_order: int | None = None
    if customer.last_order_at is not None:
        last_dt = customer.last_order_at
        if last_dt.tzinfo is None:
            last_dt = last_dt.replace(tzinfo=timezone.utc)
        days_since_last_order = max(0, (_utcnow() - last_dt).days)

    summary = _row_to_summary(customer, row)
    cred = db.get(CustomerCredential, customer.id)
    return AdminCustomerDetailResponse(
        **summary.model_dump(),
        alternate_phone=customer.alternate_phone,
        preferred_payment_method=customer.preferred_payment_method,
        preferred_channel=customer.preferred_channel,
        preferred_size=customer.preferred_size,
        marketing_opt_in_at=customer.marketing_opt_in_at,
        last_address_line1=customer.last_address_line1,
        last_address_line2=customer.last_address_line2,
        postal_code=customer.postal_code,
        created_at=customer.created_at,
        updated_at=customer.updated_at,
        aov_minor=aov_minor,
        total_discount_minor=total_discount_minor,
        total_refunded_minor=total_refunded_minor,
        total_rto_cost_minor=total_rto_cost_minor,
        estimated_contribution_minor=estimated_contribution_minor,
        payment_mix=payment_mix,
        top_sizes=[k for k, _ in size_counter.most_common(5)],
        top_colors=[k for k, _ in color_counter.most_common(5)],
        coupons_used=coupons_seen,
        utm_first=utm_first,
        utm_last=utm_last,
        days_since_last_order=days_since_last_order,
        orders=[
            AdminCustomerOrderBriefSchema(
                id=o.id,
                order_number=o.order_number,
                placed_at=o.placed_at,
                total_minor=o.total_minor,
                shipping_fee_minor=o.shipping_fee_minor,
                subtotal_minor=o.subtotal_minor,
                discount_amount_minor=o.discount_amount_minor,
                coupon_code_snapshot=o.coupon_code_snapshot,
                payment_method=o.payment_method,
                payment_status=o.payment_status,
                payment_review_status=o.payment_review_status,
                payment_receipts_count=receipt_counts.get(o.id, 0),
                order_status=o.order_status,
                shipping_city=o.shipping_city,
                shipping_province=o.shipping_province,
                shipping_address_line1=o.shipping_address_line1,
                shipping_address_line2=o.shipping_address_line2,
                shipping_postal_code=o.shipping_postal_code,
                customer_notes=o.customer_notes,
                utm_source=o.utm_source,
                utm_medium=o.utm_medium,
                utm_campaign=o.utm_campaign,
                lines=[
                    AdminCustomerOrderLineBrief(
                        id=l.id,
                        variant_id=l.variant_id,
                        product_title=l.product_title_snapshot,
                        variant_sku=l.variant_sku_snapshot,
                        size=l.variant_size_snapshot,
                        color=l.variant_color_snapshot,
                        quantity=l.quantity,
                        unit_price_minor=l.unit_price_minor,
                        line_total_minor=l.line_total_minor,
                        fulfillment_kind=l.fulfillment_kind,
                    )
                    for l in o.lines
                ],
                shipments=[
                    AdminCustomerShipmentBrief(
                        id=s.id,
                        courier_code=s.courier_code,
                        tracking_number=s.tracking_number,
                        tracking_url=s.tracking_url,
                        status=s.status,
                        cod_amount_minor=s.cod_amount_minor,
                        cod_remitted_amount_minor=s.cod_remitted_amount_minor,
                        cod_remittance_status=s.cod_remittance_status,
                        rto_reason=s.rto_reason,
                        rto_courier_cost_minor=s.rto_courier_cost_minor,
                        dispatched_at=s.dispatched_at,
                        delivered_at=s.delivered_at,
                    )
                    for s in o.shipments
                ],
            )
            for o in orders
        ],
        items_summary=items_summary,
        returns=returns_out,
        addresses=addresses_out,
        events=events_out,
        has_account=cred is not None,
        account_email=cred.email_normalized if cred is not None else None,
        account_active=bool(cred.is_active) if cred is not None else None,
        last_login_at=cred.last_login_at if cred is not None else None,
    )


def update_customer(
    db: Session,
    customer_id: uuid.UUID,
    payload: AdminCustomerUpdateRequest,
    *,
    actor_user_id: uuid.UUID | None = None,
) -> AdminCustomerDetailResponse | None:
    customer = db.get(Customer, customer_id)
    if customer is None:
        return None

    now = _utcnow()
    data = payload.model_dump(exclude_unset=True)
    changed_profile_fields: list[str] = []

    if "risk_flag" in data and data["risk_flag"] is not None:
        old_risk = customer.risk_flag
        new_risk = data["risk_flag"]
        if old_risk != new_risk:
            customer.risk_flag = new_risk
            db.add(
                CustomerEvent(
                    customer_id=customer.id,
                    event_type="risk_change",
                    summary=f"Risk flag changed from {old_risk} to {new_risk}",
                    created_by_user_id=actor_user_id,
                    created_at=now,
                )
            )

    if "cod_blocked" in data and data["cod_blocked"] is not None:
        old_block = bool(customer.cod_blocked)
        new_block = bool(data["cod_blocked"])
        if old_block != new_block:
            customer.cod_blocked = new_block
            db.add(
                CustomerEvent(
                    customer_id=customer.id,
                    event_type="cod_block_change",
                    summary="COD blocked for customer" if new_block else "COD unblocked for customer",
                    created_by_user_id=actor_user_id,
                    created_at=now,
                )
            )

    if "full_name" in data and data["full_name"] is not None:
        clean_name = data["full_name"].strip()
        if clean_name and clean_name != customer.full_name:
            customer.full_name = clean_name
            changed_profile_fields.append("full_name")

    if "email" in data:
        clean_email = data["email"].strip() if data["email"] and data["email"].strip() else None
        if clean_email != customer.email:
            customer.email = clean_email
            changed_profile_fields.append("email")

    if "alternate_phone" in data:
        clean_alt = data["alternate_phone"].strip() if data["alternate_phone"] and data["alternate_phone"].strip() else None
        if clean_alt != customer.alternate_phone:
            customer.alternate_phone = clean_alt
            changed_profile_fields.append("alternate_phone")

    if "preferred_payment_method" in data:
        if data["preferred_payment_method"] != customer.preferred_payment_method:
            customer.preferred_payment_method = data["preferred_payment_method"]
            changed_profile_fields.append("preferred_payment_method")

    if "preferred_channel" in data:
        if data["preferred_channel"] != customer.preferred_channel:
            customer.preferred_channel = data["preferred_channel"]
            changed_profile_fields.append("preferred_channel")

    if "preferred_size" in data:
        clean_size = data["preferred_size"].strip() if data["preferred_size"] and data["preferred_size"].strip() else None
        if clean_size != customer.preferred_size:
            customer.preferred_size = clean_size
            changed_profile_fields.append("preferred_size")

    if "marketing_opt_in" in data and data["marketing_opt_in"] is not None:
        new_opt_in = bool(data["marketing_opt_in"])
        if new_opt_in != bool(customer.marketing_opt_in):
            customer.marketing_opt_in = new_opt_in
            customer.marketing_opt_in_at = now if new_opt_in else None
            changed_profile_fields.append("marketing_opt_in")

    if "tags" in data and data["tags"] is not None:
        seen_tags: list[str] = []
        for t in data["tags"]:
            clean_t = t.strip()
            if clean_t and clean_t not in seen_tags:
                seen_tags.append(clean_t)
        if seen_tags != list(customer.tags or []):
            customer.tags = seen_tags
            changed_profile_fields.append("tags")

    if "admin_notes" in data:
        notes = data["admin_notes"]
        clean_notes = notes.strip() if notes and notes.strip() else None
        if clean_notes != customer.admin_notes:
            customer.admin_notes = clean_notes
            changed_profile_fields.append("admin_notes")

    if changed_profile_fields:
        db.add(
            CustomerEvent(
                customer_id=customer.id,
                event_type="profile_edit",
                summary=f"Updated profile fields: {', '.join(changed_profile_fields)}",
                created_by_user_id=actor_user_id,
                created_at=now,
            )
        )

    customer.updated_at = now
    db.flush()
    return get_customer_detail(db, customer_id)


def create_customer_event(
    db: Session,
    customer_id: uuid.UUID,
    payload: CustomerEventCreate,
    *,
    actor_user_id: uuid.UUID | None = None,
) -> CustomerEventResponse | None:
    customer = db.get(Customer, customer_id)
    if customer is None:
        return None

    order_number: str | None = None
    if payload.order_id is not None:
        order = db.scalar(
            select(Order).where(Order.id == payload.order_id, Order.customer_id == customer_id)
        )
        if order is None:
            raise ValueError("Referenced order does not belong to this customer.")
        order_number = order.order_number

    ev = CustomerEvent(
        customer_id=customer_id,
        order_id=payload.order_id,
        event_type=payload.event_type,
        summary=payload.summary.strip(),
        body=payload.body.strip() if payload.body and payload.body.strip() else None,
        created_by_user_id=actor_user_id,
        created_at=_utcnow(),
    )
    db.add(ev)
    db.flush()

    actor_name: str | None = None
    if actor_user_id is not None:
        actor = db.get(UserAccount, actor_user_id)
        if actor is not None:
            actor_name = actor.display_name

    return CustomerEventResponse(
        id=ev.id,
        customer_id=ev.customer_id,
        order_id=ev.order_id,
        order_number=order_number,
        event_type=ev.event_type,
        summary=ev.summary,
        body=ev.body,
        created_by_user_id=ev.created_by_user_id,
        created_by_name=actor_name,
        created_at=ev.created_at,
    )


def list_customer_events(
    db: Session,
    customer_id: uuid.UUID,
    *,
    page: int = 1,
    page_size: int = 50,
) -> CustomerEventListResponse | None:
    exists = db.scalar(select(Customer.id).where(Customer.id == customer_id))
    if exists is None:
        return None

    total = int(
        db.scalar(
            select(func.count(CustomerEvent.id)).where(CustomerEvent.customer_id == customer_id)
        )
        or 0
    )
    offset = max(0, (page - 1) * page_size)
    rows = db.execute(
        select(CustomerEvent, UserAccount.display_name, Order.order_number)
        .outerjoin(UserAccount, UserAccount.id == CustomerEvent.created_by_user_id)
        .outerjoin(Order, Order.id == CustomerEvent.order_id)
        .where(CustomerEvent.customer_id == customer_id)
        .order_by(CustomerEvent.created_at.desc(), CustomerEvent.id.desc())
        .offset(offset)
        .limit(page_size)
    ).all()

    items = [
        CustomerEventResponse(
            id=ev.id,
            customer_id=ev.customer_id,
            order_id=ev.order_id,
            order_number=order_num,
            event_type=ev.event_type,
            summary=ev.summary,
            body=ev.body,
            created_by_user_id=ev.created_by_user_id,
            created_by_name=actor_name,
            created_at=ev.created_at,
        )
        for ev, actor_name, order_num in rows
    ]
    return CustomerEventListResponse(
        items=items,
        total=total,
        page=page,
        page_size=page_size,
    )


def update_customer_address(
    db: Session,
    customer_id: uuid.UUID,
    address_id: uuid.UUID,
    payload: CustomerAddressUpdate,
) -> CustomerAddressResponse | None:
    addr = db.scalar(
        select(CustomerAddress).where(
            CustomerAddress.id == address_id,
            CustomerAddress.customer_id == customer_id,
        )
    )
    if addr is None:
        return None

    data = payload.model_dump(exclude_unset=True)
    if "label" in data:
        lbl = data["label"]
        addr.label = lbl.strip() if lbl and lbl.strip() else None
    if "delivery_instructions" in data:
        instr = data["delivery_instructions"]
        addr.delivery_instructions = instr.strip() if instr and instr.strip() else None
    if "is_default" in data and data["is_default"] is True:
        db.execute(
            update(CustomerAddress)
            .where(CustomerAddress.customer_id == customer_id, CustomerAddress.id != address_id)
            .values(is_default=False)
        )
        addr.is_default = True
    elif "is_default" in data and data["is_default"] is False:
        addr.is_default = False

    addr.updated_at = _utcnow()
    db.flush()

    orders = db.scalars(
        select(Order).where(Order.customer_id == customer_id)
    ).all()
    delivered_count = 0
    rto_count = 0
    for o in orders:
        if compute_address_hash(
            o.shipping_address_line1,
            o.shipping_address_line2,
            o.shipping_city,
            o.shipping_province,
            o.shipping_postal_code,
        ) == addr.address_hash:
            if o.order_status == "delivered":
                delivered_count += 1
            elif o.order_status == "rto":
                rto_count += 1

    return CustomerAddressResponse(
        id=addr.id,
        customer_id=addr.customer_id,
        label=addr.label,
        address_line1=addr.address_line1,
        address_line2=addr.address_line2,
        city=addr.city,
        province=addr.province,
        postal_code=addr.postal_code,
        delivery_instructions=addr.delivery_instructions,
        is_default=bool(addr.is_default),
        use_count=int(addr.use_count or 1),
        delivered_count=delivered_count,
        rto_count=rto_count,
        last_used_at=addr.last_used_at,
        created_at=addr.created_at,
        updated_at=addr.updated_at,
    )


def list_customer_tags(db: Session) -> list[str]:
    tag_elem = func.jsonb_array_elements_text(Customer.tags).label("tag")
    rows = db.scalars(
        select(tag_elem).distinct().order_by(tag_elem.asc())
    ).all()
    return [r for r in rows if r]


def export_customers_csv(
    db: Session,
    *,
    search: str | None = None,
    city_zone: str | None = None,
    risk_flag: str | None = None,
    repeat_only: bool = False,
    cod_blocked: bool | None = None,
    has_rto: bool | None = None,
    marketing_opt_in: bool | None = None,
    tag: str | None = None,
    sort: str = "last_order",
) -> str:
    stats_sq = _order_stats_subquery()
    stmt = select(
        Customer,
        func.coalesce(stats_sq.c.order_count, 0).label("order_count"),
        func.coalesce(stats_sq.c.delivered_count, 0).label("delivered_count"),
        func.coalesce(stats_sq.c.rto_count, 0).label("rto_count"),
        func.coalesce(stats_sq.c.cancelled_count, 0).label("cancelled_count"),
        func.coalesce(stats_sq.c.total_spent_minor, 0).label("total_spent_minor"),
    ).outerjoin(stats_sq, stats_sq.c.customer_id == Customer.id)
    stmt = _apply_customer_filters(
        stmt,
        stats_sq,
        search=search,
        city_zone=city_zone,
        risk_flag=risk_flag,
        repeat_only=repeat_only,
        cod_blocked=cod_blocked,
        has_rto=has_rto,
        marketing_opt_in=marketing_opt_in,
        tag=tag,
    )
    stmt = _apply_customer_sort(stmt, stats_sq, sort)
    rows = db.execute(stmt).all()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "ID",
            "Full Name",
            "Phone",
            "Email",
            "City",
            "Province",
            "City Zone",
            "Risk Flag",
            "COD Blocked",
            "Orders",
            "Delivered",
            "RTO",
            "Cancelled",
            "Delivery Reliability %",
            "Total Spent (PKR)",
            "Tags",
            "Acquisition Source",
            "Marketing Opt-In",
            "Last Order At",
        ]
    )
    for r in rows:
        summary = _row_to_summary(r[0], r)
        writer.writerow(
            [
                _sanitize_csv_cell(summary.id),
                _sanitize_csv_cell(summary.full_name),
                _sanitize_csv_cell(summary.phone),
                _sanitize_csv_cell(summary.email),
                _sanitize_csv_cell(summary.city),
                _sanitize_csv_cell(summary.province),
                _sanitize_csv_cell(summary.city_zone),
                _sanitize_csv_cell(summary.risk_flag),
                _sanitize_csv_cell("Yes" if summary.cod_blocked else "No"),
                summary.order_count,
                summary.delivered_count,
                summary.rto_count,
                summary.cancelled_count,
                "" if summary.delivery_reliability_pct is None else summary.delivery_reliability_pct,
                f"{summary.total_spent_minor / 100:.2f}",
                _sanitize_csv_cell(", ".join(summary.tags)),
                _sanitize_csv_cell(summary.acquisition_source),
                _sanitize_csv_cell("Yes" if summary.marketing_opt_in else "No"),
                _sanitize_csv_cell(summary.last_order_at.isoformat() if summary.last_order_at else ""),
            ]
        )
    return buf.getvalue()
