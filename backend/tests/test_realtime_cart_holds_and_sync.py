"""Isolated verification tests for Real-Time Three-Portal Stock Sync & Cart Holds."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json
import uuid

from fastapi.testclient import TestClient
from sqlalchemy import select
from starlette.requests import Request

from app.api.v1.stock_stream import admin_stock_stream, storefront_stock_stream, vendor_stock_stream
from app.config import settings
from app.database import get_db
from app.dependencies.checkout import require_checkout_enabled
from app.main import app
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import CartHold, InventoryBalance, StockReservation, SupplierVariant
from app.models.suppliers import Supplier, SupplierMembership, UserAccount
from app.models.vendor_portal import VendorSession, VendorUser
from app.queries.catalog_stock import public_variant_stock_details
from app.queries.reservations import get_inventory_metrics_bulk, transition_reservation_stage
from app.services.cart_holds import (
    cart_cookie_name,
    cart_session_hash,
    sweep_expired_cart_holds,
)
from app.services.orders import CreateOrderDTO, OrderItemDTO, place_order
from app.services.stock_events import publish_stock_update
from app.services.vendor_portal import get_vendor_stock_list
from app.services.vendor_session_store import token_hash as vendor_token_hash


def _seed_catalog_and_stock(db_session, *, on_hand: int = 3, slug_suffix: str | None = None):
    suf = slug_suffix or uuid.uuid4().hex[:8]
    col = Collection(
        id=f"col-{suf}",
        slug=f"col-{suf}",
        name=f"Collection {suf}",
        is_active=True,
        display_order=1,
    )
    db_session.add(col)

    supplier = Supplier(
        name=f"Vendor {suf}",
        slug=f"vendor-{suf}",
        status="active",
        supplier_type="external_vendor",
        onboarding_status="active",
    )
    db_session.add(supplier)
    db_session.flush()

    prod = Product(
        id=f"prod-{suf}",
        slug=f"prod-{suf}",
        title=f"Kurta {suf}",
        collection_id=col.id,
        is_active=True,
        status="published",
        vendor_id=supplier.id,
        stock_management_source="vendor_managed",
    )
    db_session.add(prod)
    db_session.flush()

    variant = Variant(
        product_id=prod.id,
        sku=f"SKU-{suf}",
        size="M",
        color="Ivory",
        price_minor=250000,
        availability=AvailabilityStatus.AVAILABLE,
        is_active=True,
    )
    db_session.add(variant)
    db_session.flush()

    sv = SupplierVariant(
        supplier_id=supplier.id,
        variant_id=variant.id,
        active=True,
        supplier_cost_minor=150000,
    )
    db_session.add(sv)
    db_session.flush()

    bal = InventoryBalance(
        supplier_variant_id=sv.id,
        on_hand=on_hand,
        version=1,
    )
    db_session.add(bal)
    db_session.flush()
    return col, supplier, prod, variant, sv, bal


def _make_vendor_principal(db_session, supplier: Supplier, sample_password_hash: str):
    suf = uuid.uuid4().hex[:6]
    ua = UserAccount(
        auth_subject=f"vendor:v_{suf}",
        display_name=f"Vendor User {suf}",
        is_active=True,
    )
    db_session.add(ua)
    db_session.flush()
    vu = VendorUser(
        user_id=ua.id,
        vendor_id=supplier.id,
        username=f"v_{suf}",
        password_hash=sample_password_hash,
        is_active=True,
    )
    db_session.add(vu)
    db_session.flush()
    db_session.add(SupplierMembership(user_id=ua.id, supplier_id=supplier.id, active=True))
    raw_token = "V" * 43
    vs = VendorSession(
        token_hash=vendor_token_hash(raw_token),
        vendor_user_id=vu.id,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=2),
    )
    db_session.add(vs)
    db_session.flush()
    return vu, vs, raw_token


def test_cart_hold_syncs_three_portals_without_changing_physical(db_session, client, admin_client):
    _, supplier, prod, variant, sv, bal = _seed_catalog_and_stock(db_session, on_hand=3)

    # Initial state: available = 3 -> low_stock, low_stock_count = 3
    resp = client.get(f"/api/v1/products/{prod.slug}")
    assert resp.status_code == 200
    v_data = resp.json()["variants"][0]
    assert v_data["stock_status"] == "low_stock"
    assert v_data["low_stock_count"] == 3
    assert v_data["cart_held_any"] is False

    # Shopper adds 2 to cart
    put_resp = client.put(
        f"/api/v1/cart/holds/{variant.id}",
        json={"quantity": 2},
        headers={"Origin": "http://localhost:3000"},
    )
    assert put_resp.status_code == 200
    body = put_resp.json()
    assert body["quantity"] == 2
    assert body["variant_id"] == variant.id
    assert cart_cookie_name() in put_resp.cookies

    # Storefront PDP now shows 1 left (last_piece, cart_held_any=True)
    details = public_variant_stock_details(db_session, [variant])[variant.id]
    assert details["stock_status"] == "last_piece"
    assert details["low_stock_count"] == 1
    assert details["cart_held_any"] is True

    # Admin inventory shows physical=3 unchanged, order_held=0, cart_held=2, available=1
    snap = get_inventory_metrics_bulk(db_session, [sv])[sv.id]
    assert snap.physical == 3
    assert snap.order_held == 0
    assert snap.cart_held == 2
    assert snap.held == 2
    assert snap.available == 1

    # Vendor stock list shows allocated_on_hand=3, order_held_quantity=0, cart_held_quantity=2, available=1
    v_items, _ = get_vendor_stock_list(db_session, supplier.id)
    assert len(v_items) == 1
    assert v_items[0]["allocated_on_hand"] == 3
    assert v_items[0]["order_held_quantity"] == 0
    assert v_items[0]["cart_held_quantity"] == 2
    assert v_items[0]["held_quantity"] == 2
    assert v_items[0]["available_quantity"] == 1


def test_two_sessions_racing_for_last_unit(db_session):
    _, _, prod, variant, sv, _ = _seed_catalog_and_stock(db_session, on_hand=1)

    def override_get_db():
        yield db_session

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[require_checkout_enabled] = lambda: None
    try:
        with TestClient(app) as client_a, TestClient(app) as client_b:
            r_a = client_a.put(
                f"/api/v1/cart/holds/{variant.id}",
                json={"quantity": 1},
                headers={"Origin": "http://localhost:3000"},
            )
            assert r_a.status_code == 200

            r_b = client_b.put(
                f"/api/v1/cart/holds/{variant.id}",
                json={"quantity": 1},
                headers={"Origin": "http://localhost:3000"},
            )
            assert r_b.status_code == 409
            assert r_b.json()["detail"]["code"] == "insufficient_stock"

            # Storefront now shows held_in_carts for other shoppers
            details = public_variant_stock_details(db_session, [variant])[variant.id]
            assert details["stock_status"] == "held_in_carts"
            assert details["low_stock_count"] is None
            assert details["cart_held_any"] is True
            assert details["availability"] == "unavailable"
    finally:
        app.dependency_overrides.pop(get_db, None)
        app.dependency_overrides.pop(require_checkout_enabled, None)


def test_checkout_consumes_own_cart_hold_without_double_counting(db_session, client):
    _, _, _, variant, sv, _ = _seed_catalog_and_stock(db_session, on_hand=1)

    # Buyer holds the last piece in their cart
    put_resp = client.put(
        f"/api/v1/cart/holds/{variant.id}",
        json={"quantity": 1},
        headers={"Origin": "http://localhost:3000"},
    )
    assert put_resp.status_code == 200
    cookie_val = put_resp.cookies.get(cart_cookie_name())
    sess_hash = cart_session_hash(cookie_val)

    # Checkout converts the cart hold into a StockReservation atomically
    dto = CreateOrderDTO(
        customer_name="Ayesha Khan",
        customer_phone="03001234567",
        shipping_address_line1="House 12, Clifton Block 5",
        shipping_city="Karachi",
        shipping_province="Sindh",
        payment_method="cod",
        items=[OrderItemDTO(variant_id=variant.id, quantity=1)],
        cart_session_hash=sess_hash,
    )
    order = place_order(db_session, dto)
    db_session.flush()
    assert order.order_number.startswith("AZ-")

    # CartHold must be deleted; StockReservation must be held; available must be 0 (not -1 / no double count)
    remaining_holds = db_session.scalars(
        select(CartHold).where(CartHold.session_hash == sess_hash)
    ).all()
    assert remaining_holds == []

    snap = get_inventory_metrics_bulk(db_session, [sv])[sv.id]
    assert snap.physical == 1
    assert snap.order_held == 1
    assert snap.cart_held == 0
    assert snap.held == 1
    assert snap.available == 0


def test_expired_cart_hold_sweeper_restores_availability(db_session):
    _, _, _, variant, sv, _ = _seed_catalog_and_stock(db_session, on_hand=2)
    expired = CartHold(
        session_hash="a" * 64,
        supplier_variant_id=sv.id,
        variant_id=variant.id,
        quantity=2,
        expires_at=datetime.now(timezone.utc) - timedelta(minutes=1),
    )
    db_session.add(expired)
    db_session.flush()

    affected = sweep_expired_cart_holds(db_session)
    assert variant.id in affected

    snap = get_inventory_metrics_bulk(db_session, [sv])[sv.id]
    assert snap.cart_held == 0
    assert snap.available == 2


def test_cart_hold_caps_and_single_extend_guardrail(db_session, client):
    # Variant 1 has 10 units -> per-variant cap is 5
    _, _, _, v1, sv1, _ = _seed_catalog_and_stock(db_session, on_hand=10, slug_suffix="cap1")
    _, _, _, v2, sv2, _ = _seed_catalog_and_stock(db_session, on_hand=10, slug_suffix="cap2")
    _, _, _, v3, sv3, _ = _seed_catalog_and_stock(db_session, on_hand=10, slug_suffix="cap3")
    _, _, _, v4, sv4, _ = _seed_catalog_and_stock(db_session, on_hand=10, slug_suffix="cap4")
    db_session.commit()

    over_variant = client.put(
        f"/api/v1/cart/holds/{v1.id}",
        json={"quantity": 6},
        headers={"Origin": "http://localhost:3000"},
    )
    assert over_variant.status_code == 400
    assert over_variant.json()["detail"]["code"] == "cart_hold_limit_exceeded"

    # Hold 5 + 5 + 5 = 15 (allowed)
    for v in (v1, v2, v3):
        r = client.put(
            f"/api/v1/cart/holds/{v.id}",
            json={"quantity": 5},
            headers={"Origin": "http://localhost:3000"},
        )
        assert r.status_code == 200

    # 16th unit exceeds total session cap of 15
    over_total = client.put(
        f"/api/v1/cart/holds/{v4.id}",
        json={"quantity": 1},
        headers={"Origin": "http://localhost:3000"},
    )
    assert over_total.status_code == 400
    assert over_total.json()["detail"]["code"] == "cart_hold_limit_exceeded"

    # Force expires_at to < 5 min remaining, then test single +5 min extend
    hold = db_session.scalar(select(CartHold).where(CartHold.variant_id == v1.id))
    orig_exp = datetime.now(timezone.utc) + timedelta(minutes=3)
    hold.expires_at = orig_exp
    db_session.flush()

    ext1 = client.post("/api/v1/cart/holds/extend", headers={"Origin": "http://localhost:3000"})
    assert ext1.status_code == 200
    h1 = next(h for h in ext1.json()["holds"] if h["variant_id"] == v1.id)
    assert h1["extended_once"] is True
    assert datetime.fromisoformat(h1["expires_at"]) > orig_exp + timedelta(minutes=4)

    # Calling extend a second time does NOT extend again
    exp_after_first = h1["expires_at"]
    ext2 = client.post("/api/v1/cart/holds/extend", headers={"Origin": "http://localhost:3000"})
    assert ext2.status_code == 200
    h2 = next(h for h in ext2.json()["holds"] if h["variant_id"] == v1.id)
    assert h2["expires_at"] == exp_after_first


def test_admin_settings_cart_hold_ttl_validation(admin_client):
    bad_low = admin_client.put("/api/v1/admin/settings", json={"cart_hold_ttl_minutes": 4})
    assert bad_low.status_code == 422

    bad_high = admin_client.put("/api/v1/admin/settings", json={"cart_hold_ttl_minutes": 31})
    assert bad_high.status_code == 422

    ok = admin_client.put("/api/v1/admin/settings", json={"cart_hold_ttl_minutes": 20})
    assert ok.status_code == 200
    assert ok.json()["cart_hold_ttl_minutes"] == 20


def test_sse_cross_vendor_isolation_and_public_scoping(db_session, sample_password_hash, monkeypatch):
    # Ensure local fallback pub/sub is used cleanly in this test
    monkeypatch.setattr(settings, "redis_url", None)

    _, vendor_a, prod_a, var_a, _, _ = _seed_catalog_and_stock(db_session, on_hand=8, slug_suffix="va")
    _, vendor_b, prod_b, var_b, _, _ = _seed_catalog_and_stock(db_session, on_hand=8, slug_suffix="vb")
    vu_a, vs_a, _ = _make_vendor_principal(db_session, vendor_a, sample_password_hash)

    from app.dependencies.vendor_auth import VendorPrincipal

    principal_a = VendorPrincipal(session=vs_a, vendor_user=vu_a, vendor=vendor_a, token="V" * 43)

    async def _run():
        scope = {"type": "http", "method": "GET", "path": "/api/v1/vendor/stock-stream", "headers": []}

        async def _never_disconnect():
            await asyncio.sleep(30)
            return {"type": "http.disconnect"}

        req = Request(scope, receive=_never_disconnect)
        resp_vendor = await vendor_stock_stream(req, principal=principal_a)
        resp_public = await storefront_stock_stream(req, product_id=prod_a.id)

        gen_vendor = resp_vendor.body_iterator
        gen_public = resp_public.body_iterator

        # Consume initial ": connected\n\n"
        assert await anext(gen_vendor) == ": connected\n\n"
        assert await anext(gen_public) == ": connected\n\n"

        # Start both stream tasks so subscribe_stock_updates() registers before publish
        task_vendor = asyncio.create_task(anext(gen_vendor))
        task_public = asyncio.create_task(anext(gen_public))
        await asyncio.sleep(0.05)

        # Publish update for BOTH vendor A and vendor B
        publish_stock_update([var_a.id, var_b.id], db_session)

        vendor_chunk = await asyncio.wait_for(task_vendor, timeout=2.0)
        assert f'"variant_id":{var_a.id}' in vendor_chunk
        assert f'"variant_id":{var_b.id}' not in vendor_chunk

        public_chunk = await asyncio.wait_for(task_public, timeout=2.0)
        assert f'"variant_id":{var_a.id}' in public_chunk
        assert f'"variant_id":{var_b.id}' not in public_chunk
        # Public stream must never leak physical warehouse counts
        assert '"physical"' not in public_chunk
        assert '"order_held"' not in public_chunk

        await gen_vendor.aclose()
        await gen_public.aclose()

    asyncio.run(_run())


def test_dispatch_decrements_on_hand_and_clears_order_held(db_session, client):
    _, supplier, _, variant, sv, _ = _seed_catalog_and_stock(db_session, on_hand=4)

    put_resp = client.put(
        f"/api/v1/cart/holds/{variant.id}",
        json={"quantity": 2},
        headers={"Origin": "http://localhost:3000"},
    )
    assert put_resp.status_code == 200
    sess_hash = cart_session_hash(put_resp.cookies.get(cart_cookie_name()))

    order = place_order(
        db_session,
        CreateOrderDTO(
            customer_name="Zainab Tariq",
            customer_phone="03009876543",
            shipping_address_line1="Street 4, Gulberg",
            shipping_city="Lahore",
            shipping_province="Punjab",
            payment_method="cod",
            items=[OrderItemDTO(variant_id=variant.id, quantity=2)],
            cart_session_hash=sess_hash,
        ),
    )
    db_session.flush()

    res = db_session.scalar(
        select(StockReservation).where(StockReservation.supplier_variant_id == sv.id)
    )
    assert res is not None and res.stage == "held"

    # Dispatch: held -> confirmed -> dispatched
    transition_reservation_stage(db_session, reservation_id=res.id, new_stage="confirmed")
    transition_reservation_stage(db_session, reservation_id=res.id, new_stage="dispatched")
    db_session.flush()

    # Physical on_hand drops 4 -> 2, order_held 2 -> 0, available remains 2
    snap = get_inventory_metrics_bulk(db_session, [sv])[sv.id]
    assert snap.physical == 2
    assert snap.order_held == 0
    assert snap.cart_held == 0
    assert snap.held == 0
    assert snap.available == 2

    v_items, _ = get_vendor_stock_list(db_session, supplier.id)
    assert v_items[0]["allocated_on_hand"] == 2
    assert v_items[0]["order_held_quantity"] == 0
    assert v_items[0]["cart_held_quantity"] == 0
    assert v_items[0]["available_quantity"] == 2


def test_vendor_count_update_includes_cart_holds_and_shortage_unbacks_cart_hold(db_session, sample_password_hash):
    from app.services.cart_holds import get_session_cart_holds, upsert_cart_hold
    from app.services.stock_events import compute_stock_event_items
    from app.services.vendor_portal import report_vendor_shortage, update_vendor_counted_quantity

    _, supplier, _, variant, sv, bal = _seed_catalog_and_stock(db_session, on_hand=3)
    vendor_user, _, _ = _make_vendor_principal(db_session, supplier, sample_password_hash)

    # Shopper holds 2 units in cart
    upsert_cart_hold(db_session, "sess_hash_backed_1", variant.id, 2)
    db_session.flush()

    # Vendor updates physical count to 4: held_quantity must include the 2 cart holds, available = 2
    res = update_vendor_counted_quantity(
        db_session,
        vendor_id=supplier.id,
        vendor_user=vendor_user,
        variant_id=variant.id,
        counted_quantity=4,
        expected_version=bal.version,
        reason="manual_count",
    )
    assert res["shortage_detected"] is False
    assert res["allocated_on_hand"] == 4
    assert res["held_quantity"] == 2
    assert res["available_quantity"] == 2

    ev_ok = compute_stock_event_items([variant.id], db_session)[0]
    assert ev_ok["public"]["hold_backed"] is True
    assert get_session_cart_holds(db_session, "sess_hash_backed_1")[0]["backed"] is True

    # Vendor reports a shortage (physical actually 0): hold_backed and backed must flip to False
    report_vendor_shortage(
        db_session,
        vendor_id=supplier.id,
        vendor_user=vendor_user,
        variant_id=variant.id,
        reported_count=0,
        note="Damaged batch",
    )
    db_session.flush()

    ev_short = compute_stock_event_items([variant.id], db_session)[0]
    assert ev_short["public"]["availability"] == "unavailable"
    assert ev_short["public"]["stock_status"] == "out_of_stock"
    assert ev_short["public"]["hold_backed"] is False
    assert get_session_cart_holds(db_session, "sess_hash_backed_1")[0]["backed"] is False


def test_m2m_collection_visibility_in_stock_event_items(db_session):
    from app.models.catalog import ProductCollection
    from app.services.stock_events import compute_stock_event_items

    col, _, prod, variant, _, _ = _seed_catalog_and_stock(db_session, on_hand=2)
    inactive_col = Collection(
        id=f"col-inact-{uuid.uuid4().hex[:6]}",
        slug=f"col-inact-{uuid.uuid4().hex[:6]}",
        name="Inactive Primary",
        is_active=False,
        display_order=2,
    )
    db_session.add(inactive_col)
    db_session.flush()

    # Primary collection_id inactive, but M2M link to active `col` exists -> still publishable
    prod.collection_id = inactive_col.id
    db_session.add(ProductCollection(product_id=prod.id, collection_id=col.id))
    db_session.flush()

    ev = compute_stock_event_items([variant.id], db_session)[0]
    assert ev["public"]["availability"] == "available"
    assert ev["public"]["stock_status"] in ("in_stock", "low_stock")

