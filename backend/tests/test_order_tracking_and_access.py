"""Tests for case-insensitive order tracking access, product thumbnails, and Admin access summary."""
from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from app.config import settings
from app.models.catalog import Collection, Product, Variant
from app.models.customers import Customer
from app.models.orders import Order, OrderLine


def test_order_tracking_case_insensitive_thumbnails_and_admin_access_summary(admin_client, client, db_session, monkeypatch):
    monkeypatch.setattr(settings, "legacy_public_order_tracking_enabled", True)
    col = Collection(id="col-track", name="Trackables", slug="trackables", is_active=True)
    db_session.add(col)
    prod = Product(
        id="prod-track",
        slug="track-jacket",
        title="Track Jacket",
        description="Test",
        collection_id=col.id,
        status="published",
        is_active=True,
        image_url="/api/v1/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/content",
    )
    db_session.add(prod)
    var = Variant(
        product_id=prod.id,
        sku="TRK-BLK-M",
        size="M",
        color="Black",
        price_minor=450000,
        is_active=True,
    )
    db_session.add(var)
    db_session.flush()

    cust = Customer(id=uuid4(), full_name="Sara Tariq", phone="03001119988")
    db_session.add(cust)
    db_session.flush()

    order = Order(
        id=uuid4(),
        order_number="AZ-20261221-TRK001",
        customer_id=cust.id,
        customer_name="Sara Tariq",
        customer_phone="03001119988",
        customer_email="sara@example.com",
        shipping_address_line1="House 10, Block B",
        shipping_city="Lahore",
        shipping_province="Punjab",
        payment_method="cod",
        payment_status="pending",
        order_status="placed",
        subtotal_minor=450000,
        shipping_fee_minor=20000,
        discount_amount_minor=0,
        total_minor=470000,
    )
    db_session.add(order)
    db_session.flush()

    line = OrderLine(
        id=uuid4(),
        order_id=order.id,
        variant_id=var.id,
        product_title_snapshot="Track Jacket",
        variant_sku_snapshot="TRK-BLK-M",
        variant_size_snapshot="M",
        variant_color_snapshot="Black",
        unit_price_minor=450000,
        quantity=1,
        line_total_minor=450000,
    )
    db_session.add(line)
    db_session.flush()

    # 1. Admin issues a fresh access code
    rec_res = admin_client.post(
        f"/api/v1/admin/orders/{order.id}/access-recovery",
        json={"verification_note": "Verified customer via WhatsApp"},
    )
    assert rec_res.status_code == 200, rec_res.text
    code = rec_res.json()["access_code"]
    assert len(code) == 43

    # 2. Admin order detail includes access_summary without exposing raw code
    det_res = admin_client.get(f"/api/v1/admin/orders/{order.id}")
    assert det_res.status_code == 200, det_res.text
    det_data = det_res.json()
    assert det_data["access_summary"]["active_grant_count"] == 1
    assert det_data["access_summary"]["revoked_grant_count"] == 0
    assert det_data["access_summary"]["recent_grants"][0]["issue_note"] == "Verified customer via WhatsApp"
    assert code not in det_res.text

    # 3. Customer looks up with lowercase order number + padded code
    acc_res = client.post(
        "/api/v1/orders/access",
        json={"order_number": "  az-20261221-trk001  ", "access_code": f" {code} "},
        headers={"Origin": "http://localhost:3000"},
    )
    assert acc_res.status_code == 200, acc_res.text
    acc_data = acc_res.json()
    assert acc_data["order_number"] == "AZ-20261221-TRK001"
    assert acc_data["lines"][0]["image_url"] == "/api/v1/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/content"
    assert acc_data["lines"][0]["product_slug"] == "track-jacket"

    # 4. Same-device cookie lookup works with lowercase order number
    get_res = client.get("/api/v1/orders/az-20261221-trk001")
    assert get_res.status_code == 200
    assert get_res.json()["order_status"] == "placed"

    # 5. Admin revokes access -> customer lookup blocked
    rev_res = admin_client.post(f"/api/v1/admin/orders/{order.id}/access-revoke")
    assert rev_res.status_code == 200
    assert rev_res.json()["revoked_grants"] == 1
    assert client.get("/api/v1/orders/AZ-20261221-TRK001").status_code == 404
