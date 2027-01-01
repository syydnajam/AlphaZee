"""
analytics.py — Financial profit & loss calculation, COGS aggregation, and unit economics reporting.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Optional

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app.models.orders import Order, OrderLine
from app.models.returns import OrderReturn
from app.models.shipments import Shipment
from app.models.inventory import StockReservation
from app.services.financial_report import KARACHI_TZ


def get_profit_loss_summary(db: Session) -> dict:
    """
    Compute real-time financial economics:
    - Gross revenue from valid orders (placed/confirmed/dispatched/delivered, excluding cancelled)
    - Wholesale Cost of Goods Sold (COGS) from purchase-time snapshots
    - Customer shipping fees collected
    - Outbound and RTO courier costs incurred
    - Net Gross Profit (in integer paisas)
    - Return-to-Origin (RTO) rate percentage
    - COD Cash Remittance progress
    """
    # 1. Orders financial totals
    # Realized revenue counts only orders where payment has been verified (bank) or collected on delivery (COD)
    order_stmt = select(
        func.coalesce(func.sum(Order.total_minor), 0).label("gross_revenue"),
        func.coalesce(func.sum(Order.subtotal_minor), 0).label("subtotal_revenue"),
        func.coalesce(func.sum(Order.discount_amount_minor), 0).label("discount_total"),
        func.coalesce(func.sum(Order.shipping_fee_minor), 0).label("shipping_revenue"),
        func.count(Order.id).label("total_orders"),
    ).where(
        Order.order_status.in_(["placed", "confirmed", "dispatched", "delivered"]),
        Order.payment_status.in_(["verified", "verified_received", "cod_collected"]),
    )

    res_orders = db.execute(order_stmt).one()
    gross_revenue_minor = int(res_orders.gross_revenue)
    replacement_revenue = db.scalar(select(func.coalesce(func.sum(Shipment.cod_amount_minor), 0)).where(
        Shipment.replacement_return_id.is_not(None), Shipment.status == 'delivered')) or 0
    gross_revenue_minor += int(replacement_revenue)
    subtotal_revenue_minor = int(res_orders.subtotal_revenue)
    discount_total_minor = int(res_orders.discount_total)
    shipping_revenue_minor = int(res_orders.shipping_revenue)
    total_orders_count = int(res_orders.total_orders)

    # 1b. Customer return refund deductions linked to verified orders
    refund_stmt = (
        select(func.coalesce(func.sum(OrderReturn.refund_amount_minor), 0))
        .join(Order, OrderReturn.order_id == Order.id)
        .where(
            Order.order_status.in_(["placed", "confirmed", "dispatched", "delivered"]),
            Order.payment_status.in_(["verified", "verified_received", "cod_collected"]),
            OrderReturn.status == "completed",
        )
    )
    refund_total_minor = int(db.scalar(refund_stmt) or 0)
    net_revenue_minor = max(0, gross_revenue_minor - refund_total_minor)

    # 2. COGS (Cost of Goods Sold) from line item snapshots of realized orders
    cogs_stmt = (
        select(func.coalesce(func.sum(OrderLine.unit_cost_minor * OrderLine.quantity), 0))
        .join(Order, OrderLine.order_id == Order.id)
        .where(
            Order.order_status.in_(["placed", "confirmed", "dispatched", "delivered"]),
            Order.payment_status.in_(["verified", "verified_received", "cod_collected"]),
            OrderLine.fulfillment_kind == 'original',
        )
    )
    cogs_minor = int(db.scalar(cogs_stmt) or 0)
    replacement_cogs = db.scalar(select(func.coalesce(func.sum(
        OrderLine.unit_cost_minor * StockReservation.quantity), 0)).join(
        StockReservation, StockReservation.order_line_id == OrderLine.id).where(
        OrderLine.fulfillment_kind == 'replacement',
        StockReservation.stage.in_(['dispatched', 'fulfilled', 'returned']))) or 0
    cogs_minor += int(replacement_cogs)

    # 3. Courier expenses and RTO metrics from shipments
    ship_stmt = select(
        func.coalesce(func.sum(Shipment.shipping_cost_minor), 0).label("outbound_cost"),
        func.coalesce(func.sum(Shipment.rto_courier_cost_minor), 0).label("rto_cost"),
        func.count(Shipment.id).label("total_shipments"),
        func.coalesce(
            func.sum(
                case(
                    (Shipment.status.in_(["rto_initiated", "rto_delivered"]), 1),
                    else_=0,
                )
            ),
            0,
        ).label("rto_shipments"),
        func.coalesce(
            func.sum(
                case(
                    (Shipment.status == "delivered", 1),
                    else_=0,
                )
            ),
            0,
        ).label("delivered_shipments"),
        func.coalesce(
            func.sum(
                case(
                    (
                        (Shipment.cod_remittance_status == "pending_remittance")
                        & (Shipment.status == "delivered"),
                        Shipment.cod_amount_minor,
                    ),
                    else_=0,
                )
            ),
            0,
        ).label("cod_pending_minor"),
        func.coalesce(
            func.sum(
                case(
                    (Shipment.cod_remittance_status == "remitted", Shipment.cod_remitted_amount_minor),
                    else_=0,
                )
            ),
            0,
        ).label("cod_remitted_minor"),
    )

    res_ship = db.execute(ship_stmt).one()
    outbound_courier_cost_minor = int(res_ship.outbound_cost)
    rto_courier_cost_minor = int(res_ship.rto_cost)
    total_courier_expenses_minor = outbound_courier_cost_minor + rto_courier_cost_minor
    total_shipments_count = int(res_ship.total_shipments)
    rto_shipments_count = int(res_ship.rto_shipments)
    delivered_shipments_count = int(res_ship.delivered_shipments)
    cod_pending_remittance_minor = int(res_ship.cod_pending_minor)
    cod_remitted_minor = int(res_ship.cod_remitted_minor)

    # Calculate Net Gross Profit: Net Revenue - COGS - Courier Expenses
    gross_profit_minor = net_revenue_minor - cogs_minor - total_courier_expenses_minor

    # RTO Rate
    if total_shipments_count > 0:
        rto_rate_percent = round((rto_shipments_count / total_shipments_count) * 100.0, 2)
    else:
        rto_rate_percent = 0.0

    return {
        "gross_revenue_minor": gross_revenue_minor,
        "net_revenue_minor": net_revenue_minor,
        "refund_total_minor": refund_total_minor,
        "subtotal_revenue_minor": subtotal_revenue_minor,
        "discount_total_minor": discount_total_minor,
        "shipping_revenue_minor": shipping_revenue_minor,
        "cogs_minor": cogs_minor,
        "outbound_courier_cost_minor": outbound_courier_cost_minor,
        "rto_courier_cost_minor": rto_courier_cost_minor,
        "total_courier_expenses_minor": total_courier_expenses_minor,
        "gross_profit_minor": gross_profit_minor,
        "total_orders_count": total_orders_count,
        "total_shipments_count": total_shipments_count,
        "delivered_shipments_count": delivered_shipments_count,
        "rto_shipments_count": rto_shipments_count,
        "rto_rate_percent": rto_rate_percent,
        "cod_pending_remittance_minor": cod_pending_remittance_minor,
        "cod_remitted_minor": cod_remitted_minor,
    }


def get_marketing_attribution_summary(
    db: Session,
    *,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> list[dict]:
    """
    Aggregate orders, booked vs delivered revenue, RTO counts, and discounts by marketing UTM campaign/source.
    """
    filters = [Order.order_status.in_(["placed", "confirmed", "dispatched", "delivered", "rto"])]
    if start_date:
        start_dt = datetime.combine(start_date, time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc)
        filters.append(Order.placed_at >= start_dt)
    if end_date:
        end_dt = datetime.combine(end_date + timedelta(days=1), time.min, tzinfo=KARACHI_TZ).astimezone(timezone.utc)
        filters.append(Order.placed_at < end_dt)

    stmt = (
        select(
            func.coalesce(Order.utm_source, "direct").label("source"),
            func.coalesce(Order.utm_medium, "none").label("medium"),
            func.coalesce(Order.utm_campaign, "none").label("campaign"),
            func.count(Order.id).label("orders_count"),
            func.coalesce(func.sum(Order.total_minor), 0).label("revenue_minor"),
            func.coalesce(func.sum(Order.discount_amount_minor), 0).label("discount_minor"),
            func.count(Order.id).filter(Order.order_status == "delivered").label("delivered_orders_count"),
            func.coalesce(func.sum(case((Order.order_status == "delivered", Order.total_minor), else_=0)), 0).label("delivered_revenue_minor"),
            func.count(Order.id).filter(Order.order_status == "rto").label("rto_orders_count"),
        )
        .where(*filters)
        .group_by(Order.utm_source, Order.utm_medium, Order.utm_campaign)
        .order_by(func.sum(Order.total_minor).desc())
    )

    rows = db.execute(stmt).all()
    results = []
    for r in rows:
        results.append(
            {
                "utm_source": r.source,
                "utm_medium": r.medium,
                "utm_campaign": r.campaign,
                "orders_count": int(r.orders_count),
                "revenue_minor": int(r.revenue_minor),
                "discount_minor": int(r.discount_minor),
                "delivered_orders_count": int(r.delivered_orders_count or 0),
                "delivered_revenue_minor": int(r.delivered_revenue_minor or 0),
                "rto_orders_count": int(r.rto_orders_count or 0),
            }
        )
    return results
