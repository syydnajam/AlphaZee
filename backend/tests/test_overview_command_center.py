"""
test_overview_command_center.py — Integration tests for Overview Command Center,
storefront funnel events, COD receivables, funnel products, RTO diagnostics, and
order date/attention filtering.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.orders import Order, OrderLine
from app.models.shipments import Shipment
from app.models.suppliers import Supplier


def test_overview_dashboard_requires_owner_auth(client):
    assert client.get("/api/v1/admin/overview/dashboard").status_code == 401
    assert client.get("/api/v1/admin/overview/cod-receivables").status_code == 401
    assert client.get("/api/v1/admin/overview/funnel-products").status_code == 401
    assert client.get("/api/v1/admin/overview/rto-diagnostics").status_code == 401


def test_funnel_events_and_overview_command_center(client, admin_client, db_session: Session):
    col = Collection(id="col-ovw", slug="col-ovw", name="Essential", is_active=True, display_order=1)
    db_session.add(col)

    sup = Supplier(
        slug="ovw-vendor",
        name="Overview Vendor",
        supplier_type="external_vendor",
        status="active",
    )
    db_session.add(sup)
    db_session.flush()

    prod = Product(
        id="prod-ovw",
        slug="ovw-shirt",
        title="Overview Shirt",
        collection_id=col.id,
        status="published",
        is_active=True,
    )
    db_session.add(prod)
    db_session.flush()

    var = Variant(
        sku="OVW-BLK-M",
        product_id=prod.id,
        size="M",
        color="Black",
        price_minor=250000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add(var)
    db_session.flush()

    sv = SupplierVariant(
        supplier_id=sup.id,
        variant_id=var.id,
        active=True,
        supplier_cost_minor=120000,
    )
    db_session.add(sv)
    db_session.flush()

    db_session.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=2, version=1))

    cust = Customer(
        full_name="Zainab Ali",
        phone="03005556677",
        city="Lahore",
        province="Punjab",
        first_order_at=datetime.now(timezone.utc),
    )
    db_session.add(cust)
    db_session.flush()

    order = Order(
        order_number="AZ-OVW-1001",
        customer_id=cust.id,
        customer_name=cust.full_name,
        customer_phone=cust.phone,
        shipping_address_line1="12 Gulberg",
        shipping_city="Lahore",
        shipping_province="Punjab",
        payment_method="cod",
        payment_status="pending",
        order_status="delivered",
        subtotal_minor=250000,
        discount_amount_minor=0,
        shipping_fee_minor=20000,
        total_minor=270000,
        utm_source="meta",
        placed_at=datetime.now(timezone.utc),
    )
    db_session.add(order)
    db_session.flush()

    db_session.add(
        OrderLine(
            order_id=order.id,
            variant_id=var.id,
            product_title_snapshot=prod.title,
            variant_sku_snapshot=var.sku,
            variant_size_snapshot="M",
            variant_color_snapshot="Black",
            quantity=1,
            unit_price_minor=250000,
            unit_cost_minor=120000,
            acquisition_cost_minor=120000,
            line_total_minor=250000,
        )
    )

    db_session.add(
        Shipment(
            order_id=order.id,
            courier_code="postex",
            tracking_number="PX-OVW-1",
            status="delivered",
            cod_amount_minor=270000,
            cod_remitted_amount_minor=0,
            cod_remittance_status="pending_remittance",
            dispatched_at=datetime.now(timezone.utc),
            delivered_at=datetime.now(timezone.utc),
        )
    )
    db_session.commit()

    # Record public storefront funnel beacons
    for ev_type in ("store_visit", "product_view", "add_to_cart", "checkout_start"):
        res = client.post(
            "/api/v1/analytics/events",
            json={
                "session_key": "sess_ovw_123456",
                "event_type": ev_type,
                "product_id": prod.id if ev_type in ("product_view", "add_to_cart") else None,
                "variant_id": var.id if ev_type == "add_to_cart" else None,
                "utm_source": "meta",
            },
        )
        assert res.status_code == 204

    dash = admin_client.get("/api/v1/admin/overview/dashboard?preset=30d")
    assert dash.status_code == 200
    body = dash.json()

    assert body["preset"] == "30d"
    assert body["action_queue"]["unremitted_cod_shipments"] >= 1
    assert body["action_queue"]["unremitted_cod_minor"] >= 270000
    assert body["kpis"]["booked_orders_count"] >= 1
    assert body["kpis"]["booked_gmv_minor"] >= 270000
    assert body["kpis"]["low_stock_skus"] >= 1
    assert body["kpis"]["unique_visitors"] >= 1
    assert len(body["daily_trend"]) == 30
    assert len(body["funnel_steps"]) == 5
    assert len(body["pnl_waterfall"]) == 6
    assert any(r["variant_id"] == var.id for r in body["top_skus"])
    assert any(r["variant_id"] == var.id for r in body["risk_skus"])
    assert any(o["order_number"] == "AZ-OVW-1001" for o in body["recent_orders"])
    assert any(c["courier_code"] == "postex" for c in body["courier_summaries"])

    cod_res = admin_client.get("/api/v1/admin/overview/cod-receivables?courier=postex")
    assert cod_res.status_code == 200
    assert any(s["order_number"] == "AZ-OVW-1001" for s in cod_res.json()["shipments"])

    fn_res = admin_client.get("/api/v1/admin/overview/funnel-products?preset=30d")
    assert fn_res.status_code == 200
    assert any(p["product_id"] == prod.id and p["views"] >= 1 for p in fn_res.json()["products"])

    rto_res = admin_client.get("/api/v1/admin/overview/rto-diagnostics?preset=30d")
    assert rto_res.status_code == 200
    assert rto_res.json()["delivered_shipments"] >= 1

    today_str = body["end_date"]
    ord_res = admin_client.get(f"/api/v1/admin/orders?start_date={today_str}&end_date={today_str}")
    assert ord_res.status_code == 200
    assert any(o["order_number"] == "AZ-OVW-1001" for o in ord_res.json()["orders"])
