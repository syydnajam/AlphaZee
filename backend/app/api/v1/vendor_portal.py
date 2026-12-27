"""API endpoints for Vendor Stock Portal & Authentication (VS2-VS3)."""
from datetime import datetime
from typing import Optional
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.dependencies.vendor_auth import (
    VendorPrincipal,
    require_vendor_session,
    require_vendor_trusted_origin,
    vendor_cookie_name,
)
from app.models.suppliers import Supplier
from app.models.vendor_portal import VendorSession, VendorUser
from app.queries.inventory import StaleInventoryError
from app.schemas.admin import VendorProfileUpdateRequest
from app.schemas.vendor_portal import (
    ReportShortageRequest,
    VendorAuditHistoryResponse,
    VendorLoginRequest,
    VendorSessionResponse,
    VendorShortageResponse,
    VendorStockCountUpdateRequest,
    VendorStockCountUpdateResponse,
    VendorStockListResponse,
)
from app.services import vendor_portal as vp_service
from app.services.client_address import client_address
from app.services.passwords import DUMMY_HASH, verify_password_bounded
from app.services.vendor_session_store import (
    consume_vendor_login_attempt,
    csrf_token,
    issue_vendor_session,
    token_hash,
    utcnow,
)

router = APIRouter(
    prefix="/vendor",
    tags=["Vendor Stock Portal"],
)


@router.post(
    "/auth/login",
    response_model=VendorSessionResponse,
    dependencies=[Depends(require_vendor_trusted_origin)],
    summary="Authenticate vendor user and set session cookie",
)
async def vendor_login_endpoint(
    payload: VendorLoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> VendorSessionResponse:
    client_ip = client_address(request)
    if consume_vendor_login_attempt(db, payload.username, client_ip):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed login attempts. Please wait 15 minutes before trying again.",
            headers={"Retry-After": "900"},
        )

    clean_username = payload.username.strip().lower()
    expected_hash = db.scalar(
        select(VendorUser.password_hash)
        .where(VendorUser.username == clean_username, VendorUser.is_active.is_(True))
    )
    # Release read transaction / DB snapshot before CPU-bound PBKDF2 hashing.
    db.rollback()

    valid_password = await verify_password_bounded(
        payload.password,
        expected_hash if expected_hash is not None else DUMMY_HASH,
    )

    if expected_hash is None or not valid_password:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid vendor username or password",
        )

    vendor_user = db.scalar(
        select(VendorUser).where(
            VendorUser.username == clean_username,
            VendorUser.is_active.is_(True),
            VendorUser.password_hash == expected_hash,
        )
    )
    if not vendor_user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid vendor username or password",
        )

    vendor = db.get(Supplier, vendor_user.vendor_id)
    if not vendor:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Vendor shop record not found.",
        )

    # Issue session (revoking any previous vendor session cookie)
    c_name = vendor_cookie_name()
    token, session_obj = issue_vendor_session(
        db,
        vendor_user,
        previous_token=request.cookies.get(c_name),
    )
    db.commit()

    # Set cookie
    response.set_cookie(
        key=c_name,
        value=token,
        max_age=settings.session_max_age_seconds,
        httponly=True,
        samesite="strict",
        secure=settings.is_production,
        path="/",
    )

    c_token = csrf_token(token)
    return VendorSessionResponse(
        username=vendor_user.username,
        vendor_id=vendor.id,
        vendor_name=vendor.name,
        vendor_slug=vendor.slug,
        onboarding_status=vendor.onboarding_status,
        whatsapp_number=vendor.whatsapp_number,
        contact_person=vendor.contact_person,
        city=vendor.city,
        warehouse_address=vendor.warehouse_address,
        bank_name=vendor.bank_name,
        bank_account_title=vendor.bank_account_title,
        bank_iban=vendor.bank_iban,
        lead_time_days=vendor.lead_time_days,
        csrf_token=c_token,
        authenticated=True,
    )


@router.get(
    "/auth/session",
    response_model=VendorSessionResponse,
    summary="Validate existing vendor session and return active shop profile",
)
def vendor_session_endpoint(
    principal: VendorPrincipal = Depends(require_vendor_session),
) -> VendorSessionResponse:
    c_token = csrf_token(principal.token)
    v = principal.vendor
    return VendorSessionResponse(
        username=principal.vendor_user.username,
        vendor_id=v.id,
        vendor_name=v.name,
        vendor_slug=v.slug,
        onboarding_status=v.onboarding_status,
        whatsapp_number=v.whatsapp_number,
        contact_person=v.contact_person,
        city=v.city,
        warehouse_address=v.warehouse_address,
        bank_name=v.bank_name,
        bank_account_title=v.bank_account_title,
        bank_iban=v.bank_iban,
        cnic=v.cnic,
        csrf_token=c_token,
        authenticated=True,
    )


@router.get(
    "/profile",
    response_model=VendorSessionResponse,
    summary="Get authenticated vendor profile and onboarding status",
)
def get_vendor_profile_endpoint(
    principal: VendorPrincipal = Depends(require_vendor_session),
) -> VendorSessionResponse:
    return vendor_session_endpoint(principal)


@router.put(
    "/profile",
    response_model=VendorSessionResponse,
    summary="Complete vendor onboarding and update profile",
)
def update_vendor_profile_endpoint(
    payload: VendorProfileUpdateRequest,
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
) -> VendorSessionResponse:
    vendor = db.get(Supplier, principal.vendor.id)
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")

    vendor.contact_person = payload.contact_person.strip()
    if payload.business_type:
        vendor.business_type = payload.business_type.strip()
    vendor.cnic = payload.cnic.strip()
    if payload.ntn:
        vendor.ntn = payload.ntn.strip()
    if payload.email:
        vendor.email = payload.email.strip().lower()
    vendor.warehouse_address = payload.warehouse_address.strip()
    vendor.city = payload.city.strip()
    vendor.bank_name = payload.bank_name.strip()
    vendor.bank_account_title = payload.account_title.strip()
    vendor.bank_iban = payload.iban.strip()
    if payload.lead_time_days is not None:
        vendor.lead_time_days = payload.lead_time_days

    # Mark onboarding as completed
    vendor.onboarding_status = "active"

    db.commit()
    db.refresh(vendor)
    principal.vendor = vendor
    return vendor_session_endpoint(principal)


@router.post(
    "/auth/logout",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Revoke active vendor session and clear cookie",
)
def vendor_logout_endpoint(
    response: Response,
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
):
    principal.session.revoked_at = utcnow()
    db.commit()

    response.delete_cookie(
        key=vendor_cookie_name(),
        path="/",
        secure=settings.is_production,
        httponly=True,
        samesite="strict",
    )
    return None


@router.get(
    "/stock",
    response_model=VendorStockListResponse,
    summary="List paginated products and variants assigned to authenticated vendor",
)
def get_vendor_stock_endpoint(
    search: Optional[str] = Query(None, description="Search by title, SKU, size, or color"),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
) -> VendorStockListResponse:
    items, total = vp_service.get_vendor_stock_list(
        db,
        vendor_id=principal.vendor_id,
        search=search,
        limit=limit,
        offset=offset,
    )
    return VendorStockListResponse(
        items=items,
        total_items=total,
        page=(offset // limit) + 1,
        limit=limit,
    )


@router.post(
    "/stock/{variant_id}/count",
    response_model=VendorStockCountUpdateResponse,
    summary="Update vendor allocated on-hand count with optimistic concurrency check",
)
def update_vendor_count_endpoint(
    variant_id: int,
    payload: VendorStockCountUpdateRequest,
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
) -> VendorStockCountUpdateResponse:
    try:
        res = vp_service.update_vendor_counted_quantity(
            db,
            vendor_id=principal.vendor_id,
            vendor_user=principal.vendor_user,
            variant_id=variant_id,
            counted_quantity=payload.counted_quantity,
            expected_version=payload.expected_version,
            reason=payload.reason,
            note=payload.note,
            request_ref=payload.request_ref,
        )
        db.commit()
        from app.services.stock_events import publish_stock_update
        publish_stock_update([variant_id], db)
        return VendorStockCountUpdateResponse(**res)
    except StaleInventoryError as stale_err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(stale_err),
        )
    except ValueError as val_err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(val_err),
        )


@router.post(
    "/stock/{variant_id}/shortage",
    response_model=VendorShortageResponse,
    summary="Report stock shortage for an assigned variant",
)
def report_shortage_endpoint(
    variant_id: int,
    payload: ReportShortageRequest,
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
) -> VendorShortageResponse:
    try:
        shortage = vp_service.report_vendor_shortage(
            db,
            vendor_id=principal.vendor_id,
            vendor_user=principal.vendor_user,
            variant_id=variant_id,
            reported_count=payload.reported_count,
            note=payload.note,
        )
        db.commit()
        from app.services.stock_events import publish_stock_update
        publish_stock_update([variant_id], db)
        return VendorShortageResponse(
            id=shortage.id,
            variant_id=shortage.variant_id,
            vendor_id=shortage.vendor_id,
            reported_count=shortage.reported_count,
            held_reservations=shortage.held_reservations,
            physical_on_hand_snapshot=shortage.physical_on_hand_snapshot,
            status=shortage.status,
            notes=shortage.notes,
            reported_at=shortage.reported_at,
            resolved_at=shortage.resolved_at,
            resolution_note=shortage.resolution_note,
        )
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


@router.get(
    "/stock/history",
    response_model=VendorAuditHistoryResponse,
    summary="Get recent count update audit events for authenticated vendor",
)
def get_vendor_history_endpoint(
    limit: int = Query(30, ge=1, le=100),
    principal: VendorPrincipal = Depends(require_vendor_session),
    db: Session = Depends(get_db),
) -> VendorAuditHistoryResponse:
    history, total = vp_service.get_vendor_update_history(
        db,
        vendor_id=principal.vendor_id,
        limit=limit,
    )
    return VendorAuditHistoryResponse(
        history=history,
        total=total,
    )
