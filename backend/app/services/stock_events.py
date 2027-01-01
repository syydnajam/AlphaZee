"""Real-time stock update events over Redis Pub/Sub (fail-open) with local fallback."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
import threading
from typing import AsyncIterator, Sequence

import redis.asyncio as aioredis
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.models.catalog import AvailabilityStatus, Collection, Product, ProductCollection, Variant
from app.models.inventory import CartHold, InventoryBalance, StockReservation, SupplierVariant
from app.models.suppliers import Supplier
from app.models.vendor_portal import VendorStockShortage
from app.queries.catalog_stock import compute_stock_status
from app.queries.stock_rules import holding_predicate
from app.services import cache

logger = logging.getLogger("alphazee.stock_events")

STOCK_UPDATES_CHANNEL = "alphazee:stock:updates"

_LOCAL_SUBS_LOCK = threading.Lock()
_LOCAL_SUBS: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str]]] = set()


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _broadcast_local(payload_json: str) -> None:
    with _LOCAL_SUBS_LOCK:
        subs = list(_LOCAL_SUBS)
    for loop, queue in subs:
        try:
            loop.call_soon_threadsafe(_enqueue_drop_oldest, queue, payload_json)
        except Exception:
            pass


def _enqueue_drop_oldest(queue: asyncio.Queue[str], item: str) -> None:
    if queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        queue.put_nowait(item)
    except asyncio.QueueFull:
        pass


def compute_stock_event_items(variant_ids: Sequence[int], db: Session) -> list[dict]:
    """Compute fresh public and internal stock snapshots for the given variant_ids."""
    unique_ids = sorted({int(vid) for vid in variant_ids if vid is not None})
    if not unique_ids:
        return []

    variants = list(
        db.scalars(select(Variant).where(Variant.id.in_(unique_ids))).all()
    )
    if not variants:
        return []

    product_ids = list({v.product_id for v in variants if v.product_id})
    products = {
        p.id: p
        for p in db.scalars(select(Product).where(Product.id.in_(product_ids))).all()
    } if product_ids else {}
    collection_ids = list({p.collection_id for p in products.values() if p.collection_id})
    m2m_rows = (
        db.execute(
            select(ProductCollection.product_id, ProductCollection.collection_id).where(
                ProductCollection.product_id.in_(product_ids)
            )
        ).all()
        if product_ids
        else []
    )
    m2m_by_product: dict[str, set[str]] = {}
    for pid, cid in m2m_rows:
        m2m_by_product.setdefault(pid, set()).add(cid)
        if cid not in collection_ids:
            collection_ids.append(cid)
    collections = {
        c.id: c
        for c in db.scalars(select(Collection).where(Collection.id.in_(collection_ids))).all()
    } if collection_ids else {}

    active_svs = {
        sv.variant_id: sv
        for sv in db.scalars(
            select(SupplierVariant).where(
                SupplierVariant.variant_id.in_(unique_ids),
                SupplierVariant.active.is_(True),
            )
        ).all()
    }
    sv_ids = [sv.id for sv in active_svs.values()]
    supplier_ids = list({sv.supplier_id for sv in active_svs.values()})

    suppliers = {
        s.id: s
        for s in db.scalars(select(Supplier).where(Supplier.id.in_(supplier_ids))).all()
    } if supplier_ids else {}

    balances = {
        b.supplier_variant_id: b
        for b in db.scalars(
            select(InventoryBalance).where(InventoryBalance.supplier_variant_id.in_(sv_ids))
        ).all()
    } if sv_ids else {}

    order_held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(
                StockReservation.supplier_variant_id,
                func.coalesce(func.sum(StockReservation.quantity), 0),
            )
            .where(
                StockReservation.supplier_variant_id.in_(sv_ids),
                holding_predicate(),
            )
            .group_by(StockReservation.supplier_variant_id)
        ).all()
    } if sv_ids else {}

    now = _utcnow()
    cart_held_map = {
        sv_id: int(qty or 0)
        for sv_id, qty in db.execute(
            select(
                CartHold.supplier_variant_id,
                func.coalesce(func.sum(CartHold.quantity), 0),
            )
            .where(
                CartHold.supplier_variant_id.in_(sv_ids),
                CartHold.expires_at > now,
            )
            .group_by(CartHold.supplier_variant_id)
        ).all()
    } if sv_ids else {}

    open_shortages = set(
        db.execute(
            select(VendorStockShortage.vendor_id, VendorStockShortage.variant_id).where(
                VendorStockShortage.status == "open",
                VendorStockShortage.variant_id.in_(unique_ids),
            )
        ).all()
    )

    items: list[dict] = []
    for v in variants:
        product = products.get(v.product_id)
        collection = collections.get(product.collection_id) if product and product.collection_id else None
        sv = active_svs.get(v.id)
        supplier = suppliers.get(sv.supplier_id) if sv else None
        balance = balances.get(sv.id) if sv else None

        physical = balance.on_hand if balance is not None else 0
        order_held = order_held_map.get(sv.id, 0) if sv else 0
        cart_held = cart_held_map.get(sv.id, 0) if sv else 0
        held = order_held + cart_held
        has_shortage = bool(sv and (sv.supplier_id, v.id) in open_shortages)
        ownership_review = bool(balance and balance.ownership_review_required)
        available = 0 if (has_shortage or ownership_review or sv is None) else max(0, physical - order_held - cart_held)

        linked_cids = set(m2m_by_product.get(v.product_id, set()))
        if product and product.collection_id:
            linked_cids.add(product.collection_id)
        collection_ok = (
            len(linked_cids) == 0
            or any((c := collections.get(cid)) is not None and c.is_active for cid in linked_cids)
        )
        product_publishable = bool(
            product is not None
            and product.is_active
            and product.status == "published"
            and collection_ok
        )
        sv_eligible = bool(
            sv is not None
            and supplier is not None
            and supplier.status == "active"
            and sv.supplier_cost_minor is not None
            and sv.supplier_cost_minor >= 0
            and not has_shortage
            and not ownership_review
        )
        meta_sellable = bool(
            v.is_active
            and v.price_minor is not None
            and v.availability == AvailabilityStatus.AVAILABLE
            and product_publishable
            and sv_eligible
        )

        if v.availability != AvailabilityStatus.AVAILABLE:
            pub_avail = v.availability.value
            stock_status, low_stock_count, cart_held_any = "out_of_stock", None, False
        elif not meta_sellable:
            pub_avail = "unavailable"
            stock_status, low_stock_count, cart_held_any = "out_of_stock", None, False
        else:
            pub_avail = "available" if available > 0 else "unavailable"
            stock_status, low_stock_count, cart_held_any = compute_stock_status(
                available, cart_held, eligible=True
            )

        items.append({
            "variant_id": v.id,
            "product_id": v.product_id,
            "supplier_variant_id": str(sv.id) if sv else None,
            "supplier_id": str(sv.supplier_id) if sv else None,
            "physical": physical,
            "order_held": order_held,
            "cart_held": cart_held,
            "held": held,
            "available": available,
            "version": balance.version if balance is not None else 0,
            "public": {
                "variant_id": v.id,
                "product_id": v.product_id,
                "availability": pub_avail,
                "stock_status": stock_status,
                "low_stock_count": low_stock_count,
                "cart_held_any": cart_held_any,
                "hold_backed": bool(meta_sellable and physical >= order_held + cart_held),
            },
        })
    return items


def publish_stock_update(variant_ids: Sequence[int], db: Session) -> list[dict]:
    """
    Compute fresh stock snapshots after DB commit and publish to Redis Pub/Sub.
    Fail-open if Redis is unavailable; falls back to local subscribers.
    """
    try:
        items = compute_stock_event_items(variant_ids, db)
    except Exception as exc:
        logger.warning("Failed to compute stock update payload (%s)", type(exc).__name__)
        return []

    if not items:
        return []

    payload_json = json.dumps({"variants": items}, separators=(",", ":"), ensure_ascii=False)
    published_redis = False
    if cache.cache_enabled():
        client = cache._get_client()
        if client is not None:
            try:
                client.publish(STOCK_UPDATES_CHANNEL, payload_json.encode("utf-8"))
                published_redis = True
            except Exception as exc:
                logger.warning("Redis stock publish failed (%s); falling back locally", type(exc).__name__)

    if not published_redis:
        _broadcast_local(payload_json)
    return items


async def subscribe_stock_updates() -> AsyncIterator[list[dict]]:
    """
    Async generator yielding lists of variant stock update dicts.
    Uses Redis Pub/Sub when configured, with automatic fallback to local queue.
    """
    redis_url = (settings.redis_url or "").strip()
    if redis_url:
        while True:
            client: aioredis.Redis | None = None
            pubsub = None
            try:
                client = aioredis.from_url(
                    redis_url,
                    decode_responses=True,
                    socket_connect_timeout=float(settings.redis_socket_timeout_seconds),
                )
                pubsub = client.pubsub()
                await pubsub.subscribe(STOCK_UPDATES_CHANNEL)
                while True:
                    msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=25.0)
                    if msg is None:
                        yield []  # Keepalive tick
                        continue
                    raw = msg.get("data")
                    if not raw:
                        continue
                    try:
                        data = json.loads(raw)
                        variants = data.get("variants") or []
                        if variants:
                            yield variants
                    except Exception:
                        continue
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Redis SSE subscriber transient error (%s); reconnecting in 1s", type(exc).__name__)
                await asyncio.sleep(1.0)
                yield []
            finally:
                if pubsub is not None:
                    try:
                        await pubsub.unsubscribe(STOCK_UPDATES_CHANNEL)
                        await pubsub.close()
                    except Exception:
                        pass
                if client is not None:
                    try:
                        await client.aclose()
                    except Exception:
                        pass

    # Local in-process fallback (used when Redis is disabled or unavailable)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=256)
    entry = (loop, queue)
    with _LOCAL_SUBS_LOCK:
        _LOCAL_SUBS.add(entry)
    try:
        while True:
            try:
                raw = await asyncio.wait_for(queue.get(), timeout=25.0)
                data = json.loads(raw)
                variants = data.get("variants") or []
                if variants:
                    yield variants
            except TimeoutError:
                yield []  # Keepalive tick
    finally:
        with _LOCAL_SUBS_LOCK:
            _LOCAL_SUBS.discard(entry)
