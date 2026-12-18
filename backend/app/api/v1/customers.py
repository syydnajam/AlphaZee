"""Owner Admin API endpoints for the Customers directory and Customer 360 view."""
from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.database import get_db
from app.dependencies.auth import OwnerPrincipal, require_owner_session
from app.schemas.customers import (
    AdminCustomerDetailResponse,
    AdminCustomerListResponse,
    AdminCustomerUpdateRequest,
    CustomerAddressResponse,
    CustomerAddressUpdate,
    CustomerEventCreate,
    CustomerEventListResponse,
    CustomerEventResponse,
)
from app.services import customers as service

admin_router = APIRouter(prefix="/admin/customers", tags=["admin-customers"])


@admin_router.get("", response_model=AdminCustomerListResponse)
def list_admin_customers(
    search: str | None = Query(default=None, max_length=120),
    city_zone: str | None = Query(default=None, pattern="^(karachi|other_cities)$"),
    risk_flag: str | None = Query(default=None, pattern="^(normal|vip|watchlist)$"),
    repeat_only: bool = Query(default=False),
    cod_blocked: bool | None = Query(default=None),
    has_rto: bool | None = Query(default=None),
    marketing_opt_in: bool | None = Query(default=None),
    tag: str | None = Query(default=None, max_length=64),
    sort: str = Query(default="last_order", pattern="^(last_order|total_spent|orders|rto)$"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """List customer profiles with order aggregates, search, filters, and sorting."""
    return service.list_customers(
        db,
        search=search,
        city_zone=city_zone,
        risk_flag=risk_flag,
        repeat_only=repeat_only,
        cod_blocked=cod_blocked,
        has_rto=has_rto,
        marketing_opt_in=marketing_opt_in,
        tag=tag,
        sort=sort,
        page=page,
        page_size=page_size,
    )


@admin_router.get("/tags", response_model=list[str])
def list_admin_customer_tags(
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """List distinct tags currently assigned across customers."""
    return service.list_customer_tags(db)


@admin_router.get("/export.csv")
def export_admin_customers_csv(
    search: str | None = Query(default=None, max_length=120),
    city_zone: str | None = Query(default=None, pattern="^(karachi|other_cities)$"),
    risk_flag: str | None = Query(default=None, pattern="^(normal|vip|watchlist)$"),
    repeat_only: bool = Query(default=False),
    cod_blocked: bool | None = Query(default=None),
    has_rto: bool | None = Query(default=None),
    marketing_opt_in: bool | None = Query(default=None),
    tag: str | None = Query(default=None, max_length=64),
    sort: str = Query(default="last_order", pattern="^(last_order|total_spent|orders|rto)$"),
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """Export filtered customers as a formula-injection-safe CSV."""
    csv_text = service.export_customers_csv(
        db,
        search=search,
        city_zone=city_zone,
        risk_flag=risk_flag,
        repeat_only=repeat_only,
        cod_blocked=cod_blocked,
        has_rto=has_rto,
        marketing_opt_in=marketing_opt_in,
        tag=tag,
        sort=sort,
    )
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="alphazee-customers.csv"'},
    )


@admin_router.get("/{customer_id}", response_model=AdminCustomerDetailResponse)
def get_admin_customer(
    customer_id: uuid.UUID,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """Fetch a single customer's Customer 360 profile, metrics, addresses, events, and orders."""
    detail = service.get_customer_detail(db, customer_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    return detail


@admin_router.put("/{customer_id}", response_model=AdminCustomerDetailResponse)
def update_admin_customer(
    customer_id: uuid.UUID,
    payload: AdminCustomerUpdateRequest,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """Update a customer's CRM profile, risk/COD block flags, tags, and notes."""
    detail = service.update_customer(
        db,
        customer_id,
        payload,
        actor_user_id=principal.owner.user_id,
    )
    if detail is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    db.commit()
    return detail


@admin_router.get("/{customer_id}/events", response_model=CustomerEventListResponse)
def list_admin_customer_events(
    customer_id: uuid.UUID,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """List chronological CRM interaction and audit events for a customer."""
    res = service.list_customer_events(db, customer_id, page=page, page_size=page_size)
    if res is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    return res


@admin_router.post("/{customer_id}/events", response_model=CustomerEventResponse, status_code=201)
def create_admin_customer_event(
    customer_id: uuid.UUID,
    payload: CustomerEventCreate,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """Log a new CRM interaction event (note, whatsapp, call, email) for a customer."""
    try:
        ev = service.create_customer_event(
            db,
            customer_id,
            payload,
            actor_user_id=principal.owner.user_id,
        )
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    if ev is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    db.commit()
    return ev


@admin_router.patch("/{customer_id}/addresses/{address_id}", response_model=CustomerAddressResponse)
def update_admin_customer_address(
    customer_id: uuid.UUID,
    address_id: uuid.UUID,
    payload: CustomerAddressUpdate,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    """Update a customer's saved address label, delivery instructions, or default status."""
    addr = service.update_customer_address(db, customer_id, address_id, payload)
    if addr is None:
        raise HTTPException(status_code=404, detail="Customer address not found.")
    db.commit()
    return addr
