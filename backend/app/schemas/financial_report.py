"""Pydantic V2 schemas for VF4 Comprehensive Financial Reports and Order Economics."""

import uuid
from datetime import date, datetime, timedelta
from typing import Any, List, Literal, Optional
from pydantic import BaseModel, ConfigDict, Field, model_validator


class OrderReportExportRequest(BaseModel):
    start_date: date | None = Field(default=None, ge=date(1900, 1, 1))
    end_date: date | None = Field(default=None, ge=date(1900, 1, 1), le=date.max - timedelta(days=2))
    order_id: uuid.UUID | None = None
    status: str | None = Field(default=None, max_length=32)
    search: str | None = Field(default=None, max_length=120)

    @model_validator(mode='after')
    def validate_dates(self):
        if self.start_date and self.end_date and self.start_date > self.end_date:
            raise ValueError('The start date must come before the end date.')
        self.search = (self.search or '').strip() or None
        self.status = (self.status or '').strip() or None
        return self


class OrderReportExportStatus(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    state: Literal['queued', 'running', 'ready', 'failed']
    created_at: datetime
    snapshot_at: datetime | None
    expires_at: datetime
    failure: Literal['narrow_filters', 'interrupted'] | None


class OrderEconomicsLineItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    order_line_id: uuid.UUID
    variant_id: int
    title: str
    sku: Optional[str] = None
    size: Optional[str] = None
    color: Optional[str] = None
    quantity: int
    unit_price_minor: int
    unit_cost_minor: int
    total_price_minor: int
    total_cost_minor: int
    line_contribution_minor: int
    ownership_source: str
    supplier_name: Optional[str] = None


class OrderEconomicsItem(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    order_id: uuid.UUID
    order_number: str
    placed_at: datetime
    delivered_at: Optional[datetime] = None
    order_status: str
    payment_method: str
    payment_status: str
    customer_id: Optional[uuid.UUID] = None
    customer_name: Optional[str] = None
    coupon_code: Optional[str] = None
    customer_total_minor: int
    subtotal_minor: int
    shipping_fee_minor: int
    discount_minor: int
    cogs_minor: int
    outbound_shipping_cost_minor: int
    rto_courier_cost_minor: int
    total_logistics_cost_minor: int
    supplier_charges_minor: int
    supplier_payments_minor: int
    supplier_outstanding_minor: int
    refunded_sales_minor: int = 0
    damaged_writeoff_minor: int = 0
    extra_return_freight_minor: int = 0
    attributed_overhead_minor: int = 0
    returned_cogs_minor: int = 0
    estimated_contribution_minor: int
    lines: List[OrderEconomicsLineItem] = []


class OrderEconomicsListResponse(BaseModel):
    orders: List[OrderEconomicsItem]
    total_orders: int
    page: int
    limit: int


class RevenueBreakdown(BaseModel):
    gross_sales_minor: int
    shipping_revenue_minor: int
    discounts_minor: int
    sales_reversals_minor: int
    net_revenue_minor: int
    formatted_net_revenue: str


class CogsBreakdown(BaseModel):
    inventory_writeoffs_minor: int = 0
    gross_cogs_minor: int
    cogs_reversals_minor: int
    net_cogs_minor: int
    formatted_net_cogs: str


class FreightBreakdown(BaseModel):
    outbound_freight_minor: int
    rto_freight_minor: int
    customer_return_freight_minor: int
    total_freight_minor: int
    formatted_total_freight: str
    policy_note: str = "AlphaZee strictly bears 100% of RTO and customer-return transport expenses."


class OverheadBreakdown(BaseModel):
    packaging_minor: int
    advertising_minor: int
    platform_hosting_minor: int
    salaries_minor: int
    office_supplies_minor: int
    other_overhead_minor: int
    total_overhead_minor: int
    formatted_total_overhead: str


class OperatingResultBreakdown(BaseModel):
    contribution_before_overhead_minor: int
    formatted_contribution_before_overhead: str
    contribution_margin_percent: float
    total_operating_costs_minor: int
    net_operating_result_minor: int
    formatted_net_operating_result: str
    disclaimer: str = (
        "Estimated operational snapshot based on recorded transactions and business expenses. "
        "Excludes unrecorded corporate income taxes and unallocated offline overhead."
    )


class CashReconciliationBreakdown(BaseModel):
    bank_customer_receipts_minor: int
    courier_cod_remitted_minor: int
    total_cash_inflow_minor: int
    refunds_paid_minor: int
    supplier_payments_paid_minor: int
    business_expenses_paid_cash_or_bank_minor: int
    courier_deductions_settled_minor: int
    total_cash_outflow_minor: int
    net_cash_movement_minor: int
    formatted_net_cash_movement: str
    courier_held_cod_outstanding_minor: int
    supplier_liabilities_outstanding_minor: int
    refund_liabilities_outstanding_minor: int


class BookedSummaryBreakdown(BaseModel):
    booked_orders_count: int = 0
    booked_subtotal_minor: int = 0
    booked_discounts_minor: int = 0
    booked_shipping_minor: int = 0
    booked_total_minor: int = 0
    cancelled_orders_count: int = 0
    cancelled_discounts_minor: int = 0


class ReportDailyPoint(BaseModel):
    date: date
    label: str
    booked_minor: int = 0
    delivered_net_minor: int = 0
    discounts_minor: int = 0
    cogs_and_freight_minor: int = 0
    rto_loss_minor: int = 0
    orders_count: int = 0
    delivered_count: int = 0
    rto_count: int = 0


class CouponPerformanceItem(BaseModel):
    code: str
    discount_type: str = "promo"
    booked_orders: int = 0
    delivered_orders: int = 0
    rto_orders: int = 0
    booked_discount_minor: int = 0
    delivered_discount_minor: int = 0
    delivered_net_sales_minor: int = 0


class LossBreakdown(BaseModel):
    rto_shipments_count: int = 0
    rto_outbound_freight_lost_minor: int = 0
    rto_return_freight_minor: int = 0
    damaged_inventory_writeoffs_minor: int = 0
    completed_refund_reversals_minor: int = 0
    customer_return_freight_minor: int = 0
    total_rto_and_return_loss_minor: int = 0


class PeriodFinancialReportResponse(BaseModel):
    timezone: str = "Asia/Karachi"
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    date_basis: str = (
        "Delivered sales recognized by delivery date; expenses recognized by incurred date; "
        "cash movements recognized by settlement/payment date."
    )
    revenue: RevenueBreakdown
    cogs: CogsBreakdown
    freight: FreightBreakdown
    overhead: OverheadBreakdown
    operating_result: OperatingResultBreakdown
    cash_reconciliation: CashReconciliationBreakdown
    total_orders_count: int
    delivered_orders_count: int
    total_shipments_count: int
    delivered_shipments_count: int
    rto_shipments_count: int
    rto_rate_percent: float
    booked_summary: Optional[BookedSummaryBreakdown] = None
    daily_series: List[ReportDailyPoint] = Field(default_factory=list)
    coupon_breakdown: List[CouponPerformanceItem] = Field(default_factory=list)
    loss_breakdown: Optional[LossBreakdown] = None
