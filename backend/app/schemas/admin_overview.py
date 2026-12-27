"""Pydantic V2 schemas for the Admin Overview Command Center & drill-down drawers."""
from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Optional

from pydantic import BaseModel, Field


class OverviewActionQueue(BaseModel):
    confirm_new_orders: int = 0
    ready_to_dispatch: int = 0
    payment_hold_review_due: int = 0
    pending_easypaisa_count: int = 0
    unremitted_cod_shipments: int = 0
    unremitted_cod_minor: int = 0
    open_returns: int = 0
    uninspected_rto_shipments: int = 0
    open_shortages: int = 0
    ownership_reviews_required: int = 0


class OverviewKpiSet(BaseModel):
    booked_orders_count: int = 0
    booked_gmv_minor: int = 0
    booked_aov_minor: int = 0
    booked_delta_pct: Optional[float] = None

    delivered_orders_count: int = 0
    delivered_net_sales_minor: int = 0
    delivered_gross_sales_minor: int = 0
    delivered_discounts_minor: int = 0
    delivered_sales_reversals_minor: int = 0
    delivered_delta_pct: Optional[float] = None

    cogs_minor: int = 0
    freight_minor: int = 0
    estimated_contribution_minor: int = 0
    contribution_margin_pct: float = 0.0

    cash_received_minor: int = 0
    bank_receipts_minor: int = 0
    cod_remitted_minor: int = 0
    refunds_paid_minor: int = 0

    courier_held_cod_minor: int = 0
    courier_held_cod_shipments: int = 0

    operating_expenses_minor: int = 0
    top_expense_category: Optional[str] = None
    net_operating_result_minor: int = 0

    total_shipments_count: int = 0
    delivered_shipments_count: int = 0
    rto_shipments_count: int = 0
    rto_rate_percent: float = 0.0
    rto_freight_minor: int = 0

    total_skus: int = 0
    total_physical_units: int = 0
    total_held_units: int = 0
    total_available_units: int = 0
    stock_value_cost_minor: int = 0

    out_of_stock_skus: int = 0
    low_stock_skus: int = 0
    blocked_skus: int = 0
    at_risk_skus_total: int = 0

    supplier_payables_outstanding_minor: int = 0
    suppliers_with_balance_count: int = 0

    refund_outstanding_minor: int = 0
    open_returns_count: int = 0

    unique_visitors: int = 0
    conversion_rate_pct: float = 0.0
    new_customers_period: int = 0
    repeat_customers_period: int = 0
    total_customers: int = 0
    vip_customers: int = 0
    watchlist_customers: int = 0


class OverviewDailyTrendPoint(BaseModel):
    date: date
    label: str
    booked_orders: int = 0
    booked_minor: int = 0
    delivered_orders: int = 0
    delivered_minor: int = 0
    rto_count: int = 0


class OverviewPipelineSegment(BaseModel):
    status: str
    label: str
    count: int = 0
    share_pct: float = 0.0
    amount_minor: int = 0


class OverviewFunnelStep(BaseModel):
    step: str
    label: str
    sessions: int = 0
    conversion_from_prev_pct: Optional[float] = None
    conversion_from_top_pct: float = 0.0


class OverviewChannelRow(BaseModel):
    utm_source: str
    visitors: int = 0
    orders_count: int = 0
    conversion_pct: float = 0.0
    booked_minor: int = 0


class OverviewWaterfallBar(BaseModel):
    key: str
    label: str
    amount_minor: int = 0
    kind: str = "positive"  # positive | negative | subtotal | total
    target_section: str = ""


class OverviewTopSkuRow(BaseModel):
    supplier_variant_id: Optional[uuid.UUID] = None
    variant_id: int
    product_id: Optional[str] = None
    product_title: str
    sku: str
    color: Optional[str] = None
    size: Optional[str] = None
    image_url: Optional[str] = None
    units_sold: int = 0
    revenue_minor: int = 0
    available_to_sell: int = 0
    held_reservations: int = 0
    has_open_shortage: bool = False
    ownership_review_required: bool = False


class OverviewRecentOrderRow(BaseModel):
    order_id: uuid.UUID
    order_number: str
    placed_at: datetime
    customer_id: Optional[uuid.UUID] = None
    customer_name: str
    city: str
    total_minor: int
    order_status: str
    payment_method: str
    payment_status: str
    image_url: Optional[str] = None
    items_count: int = 0


class OverviewSupplierSummaryRow(BaseModel):
    supplier_id: uuid.UUID
    handle: str
    name: str
    active_skus: int = 0
    physical_units: int = 0
    open_shortages: int = 0
    payable_outstanding_minor: int = 0


class OverviewCourierSummaryRow(BaseModel):
    courier_code: str
    in_transit_count: int = 0
    delivered_count: int = 0
    rto_count: int = 0
    rto_rate_pct: float = 0.0
    unremitted_cod_count: int = 0
    unremitted_cod_minor: int = 0


class AdminOverviewDashboardResponse(BaseModel):
    preset: str
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    timezone: str = "Asia/Karachi"
    checkout_enabled: bool = False
    action_queue: OverviewActionQueue
    kpis: OverviewKpiSet
    daily_trend: list[OverviewDailyTrendPoint] = Field(default_factory=list)
    order_pipeline: list[OverviewPipelineSegment] = Field(default_factory=list)
    funnel_steps: list[OverviewFunnelStep] = Field(default_factory=list)
    channel_attribution: list[OverviewChannelRow] = Field(default_factory=list)
    pnl_waterfall: list[OverviewWaterfallBar] = Field(default_factory=list)
    top_skus: list[OverviewTopSkuRow] = Field(default_factory=list)
    risk_skus: list[OverviewTopSkuRow] = Field(default_factory=list)
    recent_orders: list[OverviewRecentOrderRow] = Field(default_factory=list)
    supplier_summaries: list[OverviewSupplierSummaryRow] = Field(default_factory=list)
    courier_summaries: list[OverviewCourierSummaryRow] = Field(default_factory=list)


class CodReceivableShipmentItem(BaseModel):
    shipment_id: uuid.UUID
    order_id: uuid.UUID
    order_number: str
    courier_code: str
    tracking_number: str
    delivered_at: Optional[datetime] = None
    customer_name: str
    city: str
    cod_amount_minor: int
    cod_remitted_amount_minor: int
    settlement_deductions_minor: int
    outstanding_minor: int


class OverviewCodReceivablesResponse(BaseModel):
    total_outstanding_minor: int = 0
    total_shipments: int = 0
    by_courier: list[OverviewCourierSummaryRow] = Field(default_factory=list)
    shipments: list[CodReceivableShipmentItem] = Field(default_factory=list)


class OverviewProductFunnelRow(BaseModel):
    product_id: str
    product_title: str
    product_slug: Optional[str] = None
    image_url: Optional[str] = None
    primary_supplier_variant_id: Optional[uuid.UUID] = None
    views: int = 0
    add_to_cart: int = 0
    orders_count: int = 0
    view_to_cart_pct: float = 0.0
    view_to_order_pct: float = 0.0


class OverviewProductFunnelResponse(BaseModel):
    preset: str
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    products: list[OverviewProductFunnelRow] = Field(default_factory=list)


class OverviewRtoCityRow(BaseModel):
    city: str
    rto_count: int = 0
    delivered_count: int = 0
    rto_rate_pct: float = 0.0
    rto_freight_minor: int = 0


class OverviewRtoReasonRow(BaseModel):
    reason: str
    count: int = 0
    freight_minor: int = 0


class OverviewRtoDiagnosticsResponse(BaseModel):
    preset: str
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    total_shipments: int = 0
    delivered_shipments: int = 0
    rto_shipments: int = 0
    rto_rate_percent: float = 0.0
    rto_freight_minor: int = 0
    by_city: list[OverviewRtoCityRow] = Field(default_factory=list)
    by_courier: list[OverviewCourierSummaryRow] = Field(default_factory=list)
    by_reason: list[OverviewRtoReasonRow] = Field(default_factory=list)
