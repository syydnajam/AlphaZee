"""Regression tests for pre-launch stock sync, cache invalidation, checkout, and catalog freshness fixes."""
from __future__ import annotations

import uuid

from sqlalchemy import select

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, StockEvent, StockReservation, SupplierVariant
from app.models.orders import OrderLine, normalize_pakistan_phone
from app.models.suppliers import Supplier
from app.models.vendor_portal import VendorStockShortage
from app.queries.inventory import adjust_inventory
from app.schemas.orders import OrderCreateRequest
from app.services import cache
from app.services.orders import CreateOrderDTO, OrderItemDTO, place_order


def _create_published_product_with_stock(db, *, slug: str, sku: str, on_hand: int = 10, cost_minor: int = 50000):
    col = Collection(id=f"col-{uuid.uuid4().hex[:8]}", name="Launch Col", slug=f"col-{uuid.uuid4().hex[:8]}", is_active=True)
    db.add(col)
    prod = Product(
        id=f"prod-{uuid.uuid4().hex[:8]}",
        slug=slug,
        title="Launch Tee",
        description="Heavyweight tee",
        collection_id=col.id,
        status="published",
        is_active=True,
        legacy_media=True,
        image_url="/images/test.jpg",
        stock_management_source="alphazee_managed",
        edit_version=1,
    )
    db.add(prod)
    db.flush()
    var = Variant(
        product_id=prod.id,
        sku=sku,
        size="M",
        color="Black",
        price_minor=150000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db.add(var)
    db.flush()
    sup = Supplier(name=f"Sup {uuid.uuid4().hex[:6]}", slug=f"sup-{uuid.uuid4().hex[:6]}", status="active", supplier_type="alphazee_internal")
    db.add(sup)
    db.flush()
    sv = SupplierVariant(supplier_id=sup.id, variant_id=var.id, active=True, supplier_cost_minor=cost_minor)
    db.add(sv)
    db.flush()
    bal = InventoryBalance(supplier_variant_id=sv.id, on_hand=on_hand, version=1)
    db.add(bal)
    db.commit()
    return prod, var, sup, sv, bal


def test_p0_1_product_edit_preserves_concurrent_stock_and_enforces_version_and_holds(admin_client, db_session):
    db = db_session
    prod, var, _sup, sv, bal = _create_published_product_with_stock(
        db, slug=f"tee-{uuid.uuid4().hex[:6]}", sku=f"SKU-{uuid.uuid4().hex[:6]}", on_hand=10
    )

    # Simulate a held order on 3 units
    order = place_order(
        db,
        CreateOrderDTO(
            customer_name="Ayesha Khan",
            customer_phone="03001234567",
            shipping_address_line1="House 10, Block 5",
            shipping_city="Karachi",
            shipping_province="Sindh",
            payment_method="cod",
            items=[OrderItemDTO(variant_id=var.id, quantity=3)],
        ),
    )
    db.commit()

    # Editing product title WITHOUT sending initial_stock must NOT overwrite stock
    res = admin_client.post(
        f"/api/v1/admin/products/{prod.id}",
        json={
            "expected_version": 1,
            "title": "Launch Tee Updated",
            "variants": [{"id": var.id, "sku": var.sku, "color": "Black", "size": "M", "price_minor": 160000, "is_active": True, "availability": "available"}],
        },
    )
    assert res.status_code == 200, res.text
    assert res.json()["variants"][0]["stock_on_hand"] == 10
    assert res.json()["variants"][0]["held_reservations"] == 3
    assert res.json()["variants"][0]["available_to_sell"] == 7

    # Stale expected_inventory_version must return 409 Conflict
    stale_res = admin_client.post(
        f"/api/v1/admin/products/{prod.id}",
        json={
            "expected_version": 2,
            "variants": [{
                "id": var.id,
                "sku": var.sku,
                "color": "Black",
                "size": "M",
                "price_minor": 160000,
                "is_active": True,
                "availability": "available",
                "initial_stock": 12,
                "expected_inventory_version": 999,
            }],
        },
    )
    assert stale_res.status_code == 409

    # Trying to set stock below held reservations (3) must fail with 422, not corrupt DB
    below_holds = admin_client.post(
        f"/api/v1/admin/products/{prod.id}",
        json={
            "expected_version": 2,
            "variants": [{
                "id": var.id,
                "sku": var.sku,
                "color": "Black",
                "size": "M",
                "price_minor": 160000,
                "is_active": True,
                "availability": "available",
                "initial_stock": 2,
                "expected_inventory_version": 1,
            }],
        },
    )
    assert below_holds.status_code == 422

    # Valid stock update records actor_user_id and increments inventory_version
    ok_res = admin_client.post(
        f"/api/v1/admin/products/{prod.id}",
        json={
            "expected_version": 2,
            "variants": [{
                "id": var.id,
                "sku": var.sku,
                "color": "Black",
                "size": "M",
                "price_minor": 160000,
                "is_active": True,
                "availability": "available",
                "initial_stock": 15,
                "expected_inventory_version": 1,
            }],
        },
    )
    assert ok_res.status_code == 200, ok_res.text
    assert ok_res.json()["variants"][0]["stock_on_hand"] == 15
    assert ok_res.json()["variants"][0]["inventory_version"] == 2
    last_ev = db.scalars(select(StockEvent).where(StockEvent.supplier_variant_id == sv.id).order_by(StockEvent.occurred_at.desc())).first()
    assert last_ev is not None
    assert last_ev.actor_user_id is not None


def test_p0_2_adjust_inventory_syncs_orm_and_marks_caches_dirty(db_session, monkeypatch):
    db = db_session
    _prod, _var, _sup, sv, bal = _create_published_product_with_stock(
        db, slug=f"cache-{uuid.uuid4().hex[:6]}", sku=f"CSKU-{uuid.uuid4().hex[:6]}", on_hand=5
    )
    monkeypatch.setattr(cache, "cache_enabled", lambda: True)
    ev = adjust_inventory(
        db,
        supplier_variant_id=sv.id,
        actor_user_id=None,
        new_on_hand=9,
        reason="manual_count",
        expected_version=1,
    )
    assert ev.delta == 4
    # Locked ORM object must reflect new version & on_hand immediately in-session
    assert bal.on_hand == 9
    assert bal.version == 2
    assert "stock" in db.info.get("_redis_epoch_bumps", set())
    assert "adm_sup" in db.info.get("_redis_epoch_bumps", set())
    assert cache.admin_overview_key(cache.db_scope(db)) in db.info.get("_redis_key_deletes", set())


def test_p1_phone_normalization_and_utm_truncation_and_customer_source(db_session):
    db = db_session
    # Phone normalization variants
    assert normalize_pakistan_phone("0300-1234567") == "03001234567"
    assert normalize_pakistan_phone("+92-300-1234567") == "03001234567"
    assert normalize_pakistan_phone("0092 300 1234567") == "03001234567"
    assert normalize_pakistan_phone("3001234567") == "03001234567"
    assert normalize_pakistan_phone("\u200e+92 (300) 123.4567\u200f") == "03001234567"

    # Long UTM (>100 chars) should truncate rather than fail with 422
    long_campaign = "spring_launch_" + ("x" * 150)
    req = OrderCreateRequest(
        customer_name="Zainab Ali",
        customer_phone="\u200e0092-321-7654321",
        shipping_address_line1="Flat 4, Clifton Block 2",
        shipping_city="Karachi",
        shipping_province="Sindh",
        payment_method="cod",
        utm_source="instagram",
        utm_campaign=long_campaign,
        items=[{"variant_id": 1, "quantity": 1}],
    )
    assert req.customer_phone == "03217654321"
    assert len(req.utm_campaign) == 100

    # place_order must forward utm_source to Customer.acquisition_source
    _prod, var, _sup, _sv, _bal = _create_published_product_with_stock(
        db, slug=f"utm-{uuid.uuid4().hex[:6]}", sku=f"USKU-{uuid.uuid4().hex[:6]}", on_hand=5
    )
    order = place_order(
        db,
        CreateOrderDTO(
            customer_name="Zainab Ali",
            customer_phone="03217654321",
            shipping_address_line1="Flat 4, Clifton Block 2",
            shipping_city="Karachi",
            shipping_province="Sindh",
            payment_method="cod",
            utm_source="facebook",
            items=[OrderItemDTO(variant_id=var.id, quantity=1)],
        ),
    )
    db.commit()
    customer = db.get(Customer, order.customer_id)
    assert customer is not None
    assert customer.acquisition_source == "facebook"


def test_p1_checkout_quote_and_409_no_uuid_leak_and_p2_freshness(client, admin_client, db_session, monkeypatch):
    db = db_session
    from app.config import settings
    monkeypatch.setattr(settings, "test_checkout_enabled", True)
    monkeypatch.setattr(settings, "app_env", "test")
    monkeypatch.setattr(settings, "database_url", "postgresql://alphazee:pass@127.0.0.1:5433/alphazee_test")

    prod, var, sup, _sv, _bal = _create_published_product_with_stock(
        db, slug=f"pdp-{uuid.uuid4().hex[:6]}", sku=f"PSKU-{uuid.uuid4().hex[:6]}", on_hand=2
    )

    # P2-2: PDP cache header must be must-revalidate
    pdp = client.get(f"/api/v1/products/{prod.slug}")
    assert pdp.status_code == 200
    assert pdp.headers["cache-control"] == "public, max-age=0, must-revalidate"

    # P1-5: quote rejects quantity > available
    origin_headers = {"Origin": "http://localhost:3000"}
    quote_bad = client.post(
        "/api/v1/orders/quote",
        headers=origin_headers,
        json={"items": [{"variant_id": var.id, "quantity": 5}], "shipping_city": "Karachi", "shipping_province": "Sindh"},
    )
    assert quote_bad.status_code == 400
    assert "stock available" in quote_bad.json()["detail"].lower()

    # P1-5: place order with 5 units returns 409 without leaking supplier_variant_id UUID
    sess = client.get("/api/v1/orders/checkout-session").json()
    order_res = client.post(
        "/api/v1/orders",
        headers={**origin_headers, "Idempotency-Key": sess["attempt_key"]},
        json={
            "customer_name": "Bilal Raza",
            "customer_phone": "03331234567",
            "shipping_address_line1": "Street 5, DHA",
            "shipping_city": "Karachi",
            "shipping_province": "Sindh",
            "payment_method": "cod",
            "items": [{"variant_id": var.id, "quantity": 5}],
        },
    )
    assert order_res.status_code == 409
    detail = order_res.json()["detail"]
    assert detail["code"] == "insufficient_stock"
    assert "Physical:" not in detail["message"]
    assert "Held:" not in detail["message"]

    # P2-1: open shortage zeros out available_to_sell in admin product_response
    db.add(VendorStockShortage(
        variant_id=var.id,
        vendor_id=sup.id,
        reported_count=0,
        held_reservations=0,
        physical_on_hand_snapshot=2,
        status="open",
        notes="Missing units",
    ))
    db.commit()
    adm_prod = admin_client.get(f"/api/v1/admin/products/{prod.id}").json()
    assert adm_prod["variants"][0]["available_to_sell"] == 0
    assert adm_prod["variants"][0]["has_open_shortage"] is True


def test_unassigned_published_product_checkout_allowed_and_inactive_collection_blocked(client, db_session, monkeypatch):
    from app.config import settings
    from app.queries.catalog_stock import variant_stock

    monkeypatch.setattr(settings, "test_checkout_enabled", True)
    monkeypatch.setattr(settings, "app_env", "test")
    monkeypatch.setattr(settings, "database_url", "postgresql://alphazee:pass@127.0.0.1:5433/alphazee_test")

    prod, var, _sup, _sv, _bal = _create_published_product_with_stock(
        db_session, slug=f"cot-{uuid.uuid4().hex[:6]}", sku=f"COT-{uuid.uuid4().hex[:6]}", on_hand=5
    )
    # Unassign collection (like Coat on production)
    prod.collection_id = None
    db_session.commit()

    # Variant readiness must not report a false collection blocker
    readiness = variant_stock(db_session, var.id)
    assert readiness is not None
    assert "Publish in an active collection before selling" not in readiness["readiness_reasons"]

    # Quote & checkout must both succeed when collection_id is None
    origin_headers = {"Origin": "http://localhost:3000"}
    quote_ok = client.post(
        "/api/v1/orders/quote",
        headers=origin_headers,
        json={"items": [{"variant_id": var.id, "quantity": 1}], "shipping_city": "Sargodha", "shipping_province": "Punjab"},
    )
    assert quote_ok.status_code == 200, quote_ok.text

    sess = client.get("/api/v1/orders/checkout-session").json()
    order_ok = client.post(
        "/api/v1/orders",
        headers={**origin_headers, "Idempotency-Key": sess["attempt_key"]},
        json={
            "customer_name": "Hammad Raza",
            "customer_phone": "03007654321",
            "shipping_address_line1": "House 12, Sargodha",
            "shipping_city": "Sargodha",
            "shipping_province": "Punjab",
            "payment_method": "cod",
            "items": [{"variant_id": var.id, "quantity": 1}],
        },
    )
    assert order_ok.status_code == 201, order_ok.text

    # Inactive collection must still be blocked in both quote and place_order
    inactive_col = Collection(
        id=f"col-inact-{uuid.uuid4().hex[:6]}",
        name="Archived Col",
        slug=f"col-inact-{uuid.uuid4().hex[:6]}",
        is_active=False,
    )
    db_session.add(inactive_col)
    db_session.flush()
    prod.collection_id = inactive_col.id
    db_session.commit()

    quote_blocked = client.post(
        "/api/v1/orders/quote",
        headers=origin_headers,
        json={"items": [{"variant_id": var.id, "quantity": 1}], "shipping_city": "Sargodha", "shipping_province": "Punjab"},
    )
    assert quote_blocked.status_code == 400
    assert "no longer available" in quote_blocked.json()["detail"].lower()
