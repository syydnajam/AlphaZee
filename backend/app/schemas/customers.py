"""Pydantic schemas for the Admin Customers directory and Customer 360 view."""
from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class AdminCustomerSummarySchema(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    phone: str
    full_name: str
    email: str | None = None
    city: str | None = None
    province: str | None = None
    city_zone: Literal["karachi", "other_cities"] = "other_cities"
    risk_flag: Literal["normal", "vip", "watchlist"] = "normal"
    cod_blocked: bool = False
    delivery_reliability_pct: float | None = None
    tags: list[str] = Field(default_factory=list)
    acquisition_source: str | None = None
    marketing_opt_in: bool = False
    admin_notes: str | None = None
    order_count: int = 0
    delivered_count: int = 0
    rto_count: int = 0
    cancelled_count: int = 0
    total_spent_minor: int = 0
    first_order_at: datetime | None = None
    last_order_at: datetime | None = None


class AdminCustomerKpiSummarySchema(BaseModel):
    total_customers: int = 0
    repeat_customers: int = 0
    karachi_customers: int = 0
    other_city_customers: int = 0
    vip_customers: int = 0
    watchlist_customers: int = 0
    cod_blocked_customers: int = 0


class AdminCustomerListResponse(BaseModel):
    items: list[AdminCustomerSummarySchema]
    total: int
    page: int
    page_size: int
    kpis: AdminCustomerKpiSummarySchema


class AdminCustomerOrderLineBrief(BaseModel):
    id: uuid.UUID
    variant_id: int
    product_title: str
    variant_sku: str
    size: str | None = None
    color: str | None = None
    quantity: int
    unit_price_minor: int
    line_total_minor: int
    fulfillment_kind: str = "original"


class AdminCustomerShipmentBrief(BaseModel):
    id: uuid.UUID
    courier_code: str
    tracking_number: str
    tracking_url: str | None = None
    status: str
    cod_amount_minor: int = 0
    cod_remitted_amount_minor: int = 0
    cod_remittance_status: str = "pending_remittance"
    rto_reason: str | None = None
    rto_courier_cost_minor: int = 0
    dispatched_at: datetime | None = None
    delivered_at: datetime | None = None


class AdminCustomerReturnBrief(BaseModel):
    id: uuid.UUID
    order_id: uuid.UUID
    order_number: str
    order_line_id: uuid.UUID
    return_type: str
    reason: str
    status: str
    inspection_state: str
    quantity: int | None = None
    received_quantity: int = 0
    sellable_quantity: int = 0
    damaged_quantity: int = 0
    refund_amount_minor: int = 0
    refund_adjustment_minor: int | None = None
    refund_adjustment_kind: str | None = None
    refund_reference: str | None = None
    created_at: datetime


class AdminCustomerItemSummary(BaseModel):
    variant_id: int
    product_title: str
    variant_sku: str
    size: str | None = None
    color: str | None = None
    total_quantity: int = 0
    total_spent_minor: int = 0
    order_count: int = 0
    returned_quantity: int = 0
    last_ordered_at: datetime | None = None


class CustomerEventCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event_type: Literal["note", "whatsapp", "call", "email"] = "note"
    order_id: uuid.UUID | None = None
    summary: str = Field(..., min_length=1, max_length=280)
    body: str | None = Field(default=None, max_length=5000)


class CustomerEventResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    customer_id: uuid.UUID
    order_id: uuid.UUID | None = None
    order_number: str | None = None
    event_type: str
    summary: str
    body: str | None = None
    created_by_user_id: uuid.UUID | None = None
    created_by_name: str | None = None
    created_at: datetime


class CustomerEventListResponse(BaseModel):
    items: list[CustomerEventResponse]
    total: int
    page: int
    page_size: int


class CustomerAddressUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str | None = Field(default=None, max_length=64)
    delivery_instructions: str | None = Field(default=None, max_length=300)
    is_default: bool | None = None


class CustomerAddressResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    customer_id: uuid.UUID
    label: str | None = None
    address_line1: str
    address_line2: str | None = None
    city: str
    province: str
    postal_code: str | None = None
    delivery_instructions: str | None = None
    is_default: bool = False
    use_count: int = 1
    delivered_count: int = 0
    rto_count: int = 0
    last_used_at: datetime
    created_at: datetime
    updated_at: datetime


class AdminCustomerOrderBriefSchema(BaseModel):
    id: uuid.UUID
    order_number: str
    placed_at: datetime
    total_minor: int
    shipping_fee_minor: int
    subtotal_minor: int = 0
    discount_amount_minor: int = 0
    coupon_code_snapshot: str | None = None
    payment_method: str
    payment_status: str
    payment_review_status: str = "none"
    payment_receipts_count: int = 0
    order_status: str
    shipping_city: str
    shipping_province: str
    shipping_address_line1: str
    shipping_address_line2: str | None = None
    shipping_postal_code: str | None = None
    customer_notes: str | None = None
    utm_source: str | None = None
    utm_medium: str | None = None
    utm_campaign: str | None = None
    lines: list[AdminCustomerOrderLineBrief] = Field(default_factory=list)
    shipments: list[AdminCustomerShipmentBrief] = Field(default_factory=list)


class AdminCustomerDetailResponse(AdminCustomerSummarySchema):
    alternate_phone: str | None = None
    preferred_payment_method: str | None = None
    preferred_channel: str | None = None
    preferred_size: str | None = None
    marketing_opt_in_at: datetime | None = None
    last_address_line1: str | None = None
    last_address_line2: str | None = None
    postal_code: str | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None

    # Computed 360 metrics
    aov_minor: int = 0
    total_discount_minor: int = 0
    total_refunded_minor: int = 0
    total_rto_cost_minor: int = 0
    estimated_contribution_minor: int = 0
    payment_mix: dict[str, int] = Field(default_factory=dict)
    top_sizes: list[str] = Field(default_factory=list)
    top_colors: list[str] = Field(default_factory=list)
    coupons_used: list[str] = Field(default_factory=list)
    utm_first: dict[str, str | None] | None = None
    utm_last: dict[str, str | None] | None = None
    days_since_last_order: int | None = None

    orders: list[AdminCustomerOrderBriefSchema] = Field(default_factory=list)
    items_summary: list[AdminCustomerItemSummary] = Field(default_factory=list)
    returns: list[AdminCustomerReturnBrief] = Field(default_factory=list)
    addresses: list[CustomerAddressResponse] = Field(default_factory=list)
    events: list[CustomerEventResponse] = Field(default_factory=list)
    has_account: bool = False
    account_email: str | None = None
    account_active: bool | None = None
    last_login_at: datetime | None = None


class AdminCustomerUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    full_name: str | None = Field(default=None, min_length=1, max_length=200)
    email: str | None = Field(default=None, max_length=255)
    alternate_phone: str | None = Field(default=None, max_length=50)
    risk_flag: Literal["normal", "vip", "watchlist"] | None = None
    cod_blocked: bool | None = None
    preferred_payment_method: Literal["cod", "bank_transfer", "easypaisa"] | None = None
    preferred_channel: Literal["whatsapp", "call", "email", "sms"] | None = None
    preferred_size: str | None = Field(default=None, max_length=32)
    marketing_opt_in: bool | None = None
    tags: list[str] | None = None
    admin_notes: str | None = Field(default=None, max_length=2000)
