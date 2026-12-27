"""Storefront API routes for Customer Auth, Profile, Addresses, and Isolated Orders."""
from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app.api.v1.orders import _order_to_response
from app.database import get_db
from app.dependencies.auth import require_trusted_origin
from app.dependencies.customer_auth import (
    CustomerPrincipal,
    optional_customer_session,
    require_customer_session,
)
from app.models.customers import Customer, CustomerCredential
from app.models.orders import Order, PaymentReceipt
from app.schemas.customer_portal import (
    CustomerAddressCreate,
    CustomerAddressOut,
    CustomerAddressPatch,
    CustomerLoginRequest,
    CustomerOrderListResponse,
    CustomerPasswordChangeRequest,
    CustomerProfileOut,
    CustomerProfileUpdateRequest,
    CustomerSessionResponse,
    CustomerSignupRequest,
)
from app.schemas.orders import OrderResponseSchema, PaymentReceiptResponseSchema
from app.schemas.returns import OrderReturnCreateRequest, OrderReturnResponseSchema
from app.services.client_address import client_address
from app.services.customer_portal import (
    CustomerAccountConflictError,
    create_customer_address,
    customer_to_profile_out,
    delete_customer_address_entry,
    get_default_address_out,
    list_customer_addresses,
    signup_customer,
    update_customer_address_entry,
    update_customer_profile,
)
from app.services.customer_session_store import (
    clear_customer_cookie,
    consume_customer_login_attempt,
    customer_cookie_name,
    customer_csrf_token,
    issue_customer_session,
    normalize_email,
    revoke_customer_sessions,
    set_customer_cookie,
    utcnow,
)
from app.services.payment_evidence import payment_evidence_response, store_payment_evidence, validate_payment_evidence
from app.services.passwords import DUMMY_HASH, hash_password, verify_password_bounded
from app.services.returns import create_return_request

router = APIRouter(prefix="/customer", tags=["Customer Account & Portal"])


@router.get("/auth/session", response_model=CustomerSessionResponse)
def get_customer_session(
    response: Response,
    principal: CustomerPrincipal | None = Depends(optional_customer_session),
    db: Session = Depends(get_db),
) -> CustomerSessionResponse:
    response.headers["Cache-Control"] = "no-store"
    if principal is None:
        return CustomerSessionResponse(authenticated=False)
    return CustomerSessionResponse(
        authenticated=True,
        csrf_token=customer_csrf_token(principal.token),
        customer=customer_to_profile_out(principal.customer, principal.credential),
        default_address=get_default_address_out(db, principal.customer.id),
    )


@router.post(
    "/auth/signup",
    response_model=CustomerSessionResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_trusted_origin)],
)
def customer_signup(
    payload: CustomerSignupRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> CustomerSessionResponse:
    response.headers["Cache-Control"] = "no-store"
    try:
        customer, cred = signup_customer(
            db,
            full_name=payload.full_name,
            phone=payload.phone,
            email=str(payload.email),
            password=payload.password,
            marketing_opt_in=payload.marketing_opt_in,
        )
    except CustomerAccountConflictError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": err.code, "field": err.field, "message": str(err)},
        ) from err
    except ValueError as err:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err

    previous_token = request.cookies.get(customer_cookie_name())
    token, _ = issue_customer_session(
        db,
        customer.id,
        user_agent=request.headers.get("user-agent"),
        previous_token=previous_token,
    )
    db.commit()
    set_customer_cookie(response, token)
    return CustomerSessionResponse(
        authenticated=True,
        csrf_token=customer_csrf_token(token),
        customer=customer_to_profile_out(customer, cred),
        default_address=get_default_address_out(db, customer.id),
    )


@router.post(
    "/auth/login",
    response_model=CustomerSessionResponse,
    dependencies=[Depends(require_trusted_origin)],
)
async def customer_login(
    payload: CustomerLoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> CustomerSessionResponse:
    response.headers["Cache-Control"] = "no-store"
    clean_email = normalize_email(str(payload.email))
    client_ip = client_address(request)
    if consume_customer_login_attempt(db, clean_email, client_ip):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many sign-in attempts. Please wait 15 minutes before trying again.",
            headers={"Retry-After": "900"},
        )

    cred = db.scalar(
        select(CustomerCredential)
        .options(selectinload(CustomerCredential.customer))
        .where(CustomerCredential.email_normalized == clean_email)
    )
    target_hash = cred.password_hash if cred is not None else DUMMY_HASH
    password_ok = await verify_password_bounded(payload.password, target_hash)
    if cred is None or not cred.is_active or not password_ok:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid email or password.")

    cred.last_login_at = utcnow()
    previous_token = request.cookies.get(customer_cookie_name())
    token, _ = issue_customer_session(
        db,
        cred.customer_id,
        user_agent=request.headers.get("user-agent"),
        previous_token=previous_token,
    )
    db.commit()
    set_customer_cookie(response, token)
    return CustomerSessionResponse(
        authenticated=True,
        csrf_token=customer_csrf_token(token),
        customer=customer_to_profile_out(cred.customer, cred),
        default_address=get_default_address_out(db, cred.customer_id),
    )


@router.post("/auth/logout")
def customer_logout(
    request: Request,
    response: Response,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    principal.session.revoked_at = utcnow()
    db.commit()
    clear_customer_cookie(response)
    return {"authenticated": False}


@router.patch("/profile", response_model=CustomerProfileOut)
def patch_customer_profile(
    payload: CustomerProfileUpdateRequest,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> CustomerProfileOut:
    try:
        updated = update_customer_profile(db, principal.customer, principal.credential, payload)
        db.commit()
        return updated
    except ValueError as err:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err


@router.post("/auth/password")
async def change_customer_password(
    payload: CustomerPasswordChangeRequest,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
):
    ok = await verify_password_bounded(payload.current_password, principal.credential.password_hash)
    if not ok:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Current password is incorrect.")
    principal.credential.password_hash = hash_password(payload.new_password, min_length=8)
    principal.credential.password_changed_at = utcnow()
    revoke_customer_sessions(db, principal.customer.id, keep_token=principal.token)
    db.commit()
    return {"ok": True}


@router.get("/addresses", response_model=list[CustomerAddressOut])
def get_my_addresses(
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> list[CustomerAddressOut]:
    return list_customer_addresses(db, principal.customer.id)


@router.post("/addresses", response_model=CustomerAddressOut, status_code=status.HTTP_201_CREATED)
def add_my_address(
    payload: CustomerAddressCreate,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> CustomerAddressOut:
    created = create_customer_address(db, principal.customer.id, payload)
    db.commit()
    return created


@router.patch("/addresses/{address_id}", response_model=CustomerAddressOut)
def edit_my_address(
    address_id: uuid.UUID,
    payload: CustomerAddressPatch,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> CustomerAddressOut:
    updated = update_customer_address_entry(db, principal.customer.id, address_id, payload)
    if updated is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found.")
    db.commit()
    return updated


@router.delete("/addresses/{address_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_my_address(
    address_id: uuid.UUID,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> Response:
    deleted = delete_customer_address_entry(db, principal.customer.id, address_id)
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found.")
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/orders", response_model=CustomerOrderListResponse)
def list_my_orders(
    response: Response,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=1, le=50),
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> CustomerOrderListResponse:
    response.headers["Cache-Control"] = "no-store"
    total = int(
        db.scalar(
            select(func.count(Order.id)).where(Order.customer_id == principal.customer.id)
        )
        or 0
    )
    rows = db.scalars(
        select(Order)
        .options(
            selectinload(Order.lines),
            selectinload(Order.receipts),
            selectinload(Order.shipments),
            selectinload(Order.returns),
        )
        .where(Order.customer_id == principal.customer.id)
        .order_by(Order.placed_at.desc(), Order.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    return CustomerOrderListResponse(
        orders=[_order_to_response(o, include_line_media=True) for o in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


def _get_owned_order_or_404(db: Session, customer_id: uuid.UUID, order_number: str) -> Order:
    clean_num = (order_number or "").strip().lower()
    order = db.scalar(
        select(Order)
        .options(
            selectinload(Order.lines),
            selectinload(Order.receipts),
            selectinload(Order.shipments),
            selectinload(Order.returns),
        )
        .where(
            func.lower(Order.order_number) == clean_num,
            Order.customer_id == customer_id,
        )
    )
    if order is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Order not found in your account.")
    return order


@router.get("/orders/{order_number}", response_model=OrderResponseSchema)
def get_my_order_detail(
    order_number: str,
    response: Response,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    response.headers["Cache-Control"] = "no-store"
    order = _get_owned_order_or_404(db, principal.customer.id, order_number)
    return _order_to_response(order, include_line_media=True)


@router.post(
    "/orders/{order_number}/receipts",
    response_model=OrderResponseSchema,
    status_code=status.HTTP_201_CREATED,
)
async def upload_my_order_receipt(
    order_number: str,
    file: UploadFile = File(...),
    bank_reference: str | None = Form(default=None, max_length=100),
    sender_name: str | None = Form(default=None, max_length=120),
    sender_account: str | None = Form(default=None, max_length=120),
    sender_note: str | None = Form(default=None, max_length=300),
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> OrderResponseSchema:
    order = _get_owned_order_or_404(db, principal.customer.id, order_number)
    if order.payment_method not in ("bank_transfer", "easypaisa"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Receipt upload is only applicable for Bank Transfer or EasyPaisa orders.",
        )
    content, content_type = validate_payment_evidence(file.file)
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
    except ValueError as err:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(err)) from err
    db.refresh(order)
    return _order_to_response(order, include_line_media=True)


@router.get("/orders/{order_number}/payment-evidence/{digest}")
def download_my_payment_evidence(
    order_number: str,
    digest: str,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> Response:
    order = _get_owned_order_or_404(db, principal.customer.id, order_number)
    url = f"/api/v1/orders/{order.order_number}/payment-evidence/{digest}"
    return payment_evidence_response(db, PaymentReceipt.receipt_image_url == url)


@router.post(
    "/orders/{order_number}/returns",
    response_model=OrderReturnResponseSchema,
    status_code=status.HTTP_201_CREATED,
)
def submit_my_order_return(
    order_number: str,
    payload: OrderReturnCreateRequest,
    principal: CustomerPrincipal = Depends(require_customer_session),
    db: Session = Depends(get_db),
) -> OrderReturnResponseSchema:
    order = _get_owned_order_or_404(db, principal.customer.id, order_number)
    if payload.order_id != order.id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="This return request does not match the selected order.")
    try:
        ret = create_return_request(
            db,
            order_id=order.id,
            order_line_id=payload.order_line_id,
            return_type=payload.return_type,
            reason=payload.reason,
            customer_notes=payload.customer_notes,
            exchange_variant_id=payload.exchange_variant_id,
            quantity=payload.quantity,
        )
        db.commit()
        db.refresh(ret)
        return OrderReturnResponseSchema.from_return(ret)
    except ValueError as err:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err
