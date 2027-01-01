"""Storefront cart hold API endpoints (/api/v1/cart)."""
from __future__ import annotations

from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.dependencies.auth import require_trusted_origin
from app.dependencies.customer_auth import CustomerPrincipal, optional_customer_session
from app.queries.reservations import InsufficientStockError
from app.services.cart_holds import (
    CartHoldLimitError,
    extend_session_holds_for_checkout,
    get_cart_session_hash,
    get_or_mint_cart_session,
    get_session_cart_holds,
    release_cart_hold,
    upsert_cart_hold,
)
from app.services.stock_events import publish_stock_update

router = APIRouter(prefix="/cart", tags=["Storefront Cart Holds"])


class CartHoldUpsertRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    quantity: int = Field(..., ge=0, le=50)


class CartHoldItemResponse(BaseModel):
    id: Optional[str] = None
    variant_id: int
    supplier_variant_id: Optional[str] = None
    quantity: int
    expires_at: Optional[datetime] = None
    extended_once: bool = False
    released: bool = False
    backed: bool = True


class CartHoldListResponse(BaseModel):
    holds: list[CartHoldItemResponse]


@router.get("/holds", response_model=CartHoldListResponse)
def list_cart_holds(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> CartHoldListResponse:
    response.headers["Cache-Control"] = "no-store"
    session_hash = get_cart_session_hash(request)
    if not session_hash:
        return CartHoldListResponse(holds=[])
    holds = get_session_cart_holds(db, session_hash)
    return CartHoldListResponse(holds=[CartHoldItemResponse(**h) for h in holds])


@router.put(
    "/holds/{variant_id}",
    response_model=CartHoldItemResponse,
    dependencies=[Depends(require_trusted_origin)],
)
def upsert_cart_hold_endpoint(
    variant_id: int,
    payload: CartHoldUpsertRequest,
    request: Request,
    response: Response,
    customer_principal: CustomerPrincipal | None = Depends(optional_customer_session),
    db: Session = Depends(get_db),
) -> CartHoldItemResponse:
    response.headers["Cache-Control"] = "no-store"
    session_hash = get_or_mint_cart_session(request, response)
    customer_id = customer_principal.customer.id if customer_principal is not None else None
    try:
        result = upsert_cart_hold(
            db,
            session_hash,
            variant_id,
            payload.quantity,
            customer_id=customer_id,
        )
        db.commit()
    except CartHoldLimitError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "cart_hold_limit_exceeded", "message": str(err)},
        ) from err
    except InsufficientStockError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "insufficient_stock", "message": str(err)},
        ) from err
    except ValueError as err:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_cart_hold", "message": str(err)},
        ) from err

    publish_stock_update([variant_id], db)
    return CartHoldItemResponse(**result)


@router.delete(
    "/holds/{variant_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_trusted_origin)],
)
def delete_cart_hold_endpoint(
    variant_id: int,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> None:
    response.headers["Cache-Control"] = "no-store"
    session_hash = get_cart_session_hash(request)
    if not session_hash:
        return None
    deleted = release_cart_hold(db, session_hash, variant_id)
    db.commit()
    if deleted:
        publish_stock_update([variant_id], db)
    return None


@router.post(
    "/holds/extend",
    response_model=CartHoldListResponse,
    dependencies=[Depends(require_trusted_origin)],
)
def extend_cart_holds_endpoint(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> CartHoldListResponse:
    response.headers["Cache-Control"] = "no-store"
    session_hash = get_cart_session_hash(request)
    if not session_hash:
        return CartHoldListResponse(holds=[])
    holds = extend_session_holds_for_checkout(db, session_hash)
    db.commit()
    return CartHoldListResponse(holds=[CartHoldItemResponse(**h) for h in holds])
