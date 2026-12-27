"""Scoped Server-Sent Events (SSE) stock stream endpoints for Storefront, Admin, and Vendor."""
from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse

from app.dependencies.auth import OwnerPrincipal, require_owner_session
from app.dependencies.vendor_auth import VendorPrincipal, require_vendor_session
from app.services.stock_events import subscribe_stock_updates

router = APIRouter(tags=["Real-Time Stock Stream"])

_SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
}


def _format_sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'), ensure_ascii=False)}\n\n"


@router.get("/storefront/stock-stream")
async def storefront_stock_stream(
    request: Request,
    product_id: str | None = Query(default=None),
) -> StreamingResponse:
    """Public SSE stream pushing only safe public stock tier fields."""

    async def event_generator():
        yield ": connected\n\n"
        try:
            async for variants in subscribe_stock_updates():
                if await request.is_disconnected():
                    break
                if not variants:
                    yield ": keepalive\n\n"
                    continue
                filtered = [
                    v["public"]
                    for v in variants
                    if product_id is None or v.get("product_id") == product_id
                ]
                if filtered:
                    yield _format_sse("stock_update", {"variants": filtered})
        except asyncio.CancelledError:
            return

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers=_SSE_HEADERS,
    )


@router.get("/admin/stock-stream")
async def admin_stock_stream(
    request: Request,
    _principal: OwnerPrincipal = Depends(require_owner_session),
) -> StreamingResponse:
    """Owner-authenticated SSE stream pushing full internal stock counters."""

    async def event_generator():
        yield ": connected\n\n"
        try:
            async for variants in subscribe_stock_updates():
                if await request.is_disconnected():
                    break
                if not variants:
                    yield ": keepalive\n\n"
                    continue
                payload = [
                    {
                        "variant_id": v["variant_id"],
                        "product_id": v["product_id"],
                        "supplier_variant_id": v["supplier_variant_id"],
                        "physical": v["physical"],
                        "order_held": v["order_held"],
                        "cart_held": v["cart_held"],
                        "held": v["held"],
                        "available": v["available"],
                        "version": v["version"],
                    }
                    for v in variants
                ]
                yield _format_sse("stock_update", {"variants": payload})
        except asyncio.CancelledError:
            return

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers=_SSE_HEADERS,
    )


@router.get("/vendor/stock-stream")
async def vendor_stock_stream(
    request: Request,
    principal: VendorPrincipal = Depends(require_vendor_session),
) -> StreamingResponse:
    """Vendor-authenticated SSE stream strictly filtered to principal.vendor_id."""
    vendor_id_str = str(principal.vendor_id)

    async def event_generator():
        yield ": connected\n\n"
        try:
            async for variants in subscribe_stock_updates():
                if await request.is_disconnected():
                    break
                if not variants:
                    yield ": keepalive\n\n"
                    continue
                filtered = [
                    {
                        "variant_id": v["variant_id"],
                        "product_id": v["product_id"],
                        "physical": v["physical"],
                        "order_held": v["order_held"],
                        "cart_held": v["cart_held"],
                        "held": v["held"],
                        "available": v["available"],
                        "version": v["version"],
                    }
                    for v in variants
                    if v.get("supplier_id") == vendor_id_str
                ]
                if filtered:
                    yield _format_sse("stock_update", {"variants": filtered})
        except asyncio.CancelledError:
            return

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers=_SSE_HEADERS,
    )
