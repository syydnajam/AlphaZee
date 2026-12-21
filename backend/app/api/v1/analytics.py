"""Public storefront funnel analytics ingestion endpoint (zero-PII, non-blocking)."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.analytics import StorefrontFunnelEvent
from app.models.catalog import Product, Variant

router = APIRouter(prefix="/analytics", tags=["Storefront Analytics"])


class FunnelEventCreateRequest(BaseModel):
    session_key: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    event_type: Literal["store_visit", "product_view", "add_to_cart", "checkout_start"]
    product_id: Optional[str] = Field(default=None, max_length=100)
    variant_id: Optional[int] = Field(default=None, ge=1)
    utm_source: Optional[str] = Field(default=None, max_length=100)
    utm_medium: Optional[str] = Field(default=None, max_length=100)
    utm_campaign: Optional[str] = Field(default=None, max_length=100)


def _clean_utm(val: str | None) -> str | None:
    if not val:
        return None
    cleaned = val.strip()[:100]
    return cleaned or None


@router.post(
    "/events",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Record an anonymous storefront funnel event",
)
def record_funnel_event(
    payload: FunnelEventCreateRequest,
    db: Session = Depends(get_db),
) -> Response:
    product_id = (payload.product_id or "").strip() or None
    if product_id is not None:
        exists_prod = db.scalar(select(Product.id).where(Product.id == product_id))
        if exists_prod is None:
            product_id = None

    variant_id = payload.variant_id
    if variant_id is not None:
        exists_var = db.scalar(select(Variant.id).where(Variant.id == variant_id))
        if exists_var is None:
            variant_id = None

    ev = StorefrontFunnelEvent(
        session_key=payload.session_key,
        event_type=payload.event_type,
        product_id=product_id,
        variant_id=variant_id,
        utm_source=_clean_utm(payload.utm_source),
        utm_medium=_clean_utm(payload.utm_medium),
        utm_campaign=_clean_utm(payload.utm_campaign),
    )
    db.add(ev)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT, headers={"Cache-Control": "no-store"})
