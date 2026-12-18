"""Tests for Dedicated Customer 360 Page backend endpoints, services, and CRM workflows."""
from __future__ import annotations

import secrets
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from starlette.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.orders import Order, OrderLine, PaymentReceipt
from app.models.returns import OrderReturn
from app.models.shipments import Shipment
from app.services.customers import upsert_customer_from_order
from app.services.owners import provision_owner


@pytest.fixture
def client(db_session):
    app.dependency_overrides[get_db] = lambda: db_session
    try:
        with TestClient(app, base_url="http://localhost:3000") as test_client:
            yield test_client
    finally:
        app.dependency_overrides.clear()


def _owner_headers(client: TestClient, db_session) -> dict[str, str]:
    token = secrets.token_hex(4)
    username = f"owner_c360_{token}"
    password = f"OwnerPass123_{token}"
    provision_owner(db_session, username, password, allow_short_local=True)
    db_session.commit()
    res = client.post(
        "/api/v1/auth/login",
        json={"username": username, "password": password},
        headers={"Origin": "http://localhost:3000"},
    )
    assert res.status_code == 200, res.text
    return {
        "Origin": "http://localhost:3000",
        "X-CSRF-Token": res.json()["csrf_token"],
    }


def _seed_variant(db_session, *, sku: str, title: str, size: str, color: str) -> Variant:
    col_id = f"col-c360-{secrets.token_hex(4)}"
    col = Collection(
        id=col_id,
        slug=col_id,
        name="C360 Collection",
        is_active=True,
        display_order=1,
    )
    db_session.add(col)
    db_session.flush()

    prod_id = f"prod-{secrets.token_hex(4)}"
    prod = Product(
        id=prod_id,
        collection_id=col.id,
        slug=prod_id,
        title=title,
        status="published",
    )
    db_session.add(prod)
    db_session.flush()

    var = Variant(
        product_id=prod.id,
        sku=sku,
        size=size,
        color=color,
        price_minor=250000,
        is_active=True,
    )
    db_session.add(var)
    db_session.flush()
    return var


def test_customer_360_auth_required(client: TestClient):
    assert client.get("/api/v1/admin/customers").status_code == 401
    assert client.get("/api/v1/admin/customers/tags").status_code == 401
    assert client.get("/api/v1/admin/customers/export.csv").status_code == 401
    cid = uuid.uuid4()
    assert client.get(f"/api/v1/admin/customers/{cid}").status_code == 401
    assert client.get(f"/api/v1/admin/customers/{cid}/events").status_code == 401


def test_customer_360_detail_metrics_orders_items_returns_addresses_and_events(
    client: TestClient,
    db_session,
):
    headers = _owner_headers(client, db_session)
    v1 = _seed_variant(db_session, sku="C360-KURTA-M-BLK", title="Classic Kurta", size="M", color="Black")
    v2 = _seed_variant(db_session, sku="C360-SHAWL-OS-NVY", title="Wool Shawl", size="OS", color="Navy")

    t1 = datetime.now(timezone.utc) - timedelta(days=10)
    t2 = datetime.now(timezone.utc) - timedelta(days=3)
    t3 = datetime.now(timezone.utc) - timedelta(days=1)

    cid = upsert_customer_from_order(
        db_session,
        phone="03005551234",
        full_name="Ayesha Tariq",
        email="ayesha@example.com",
        address_line1="House 10, Clifton Block 5",
        address_line2="Near Park",
        city="Karachi",
        province="Sindh",
        postal_code="75600",
        placed_at=t1,
        utm_source="instagram",
    )
    # Second order at same address increments use_count, preserves acquisition_source
    upsert_customer_from_order(
        db_session,
        phone="03005551234",
        full_name="Ayesha Tariq",
        email="ayesha@example.com",
        address_line1="House 10, Clifton Block 5",
        address_line2="Near Park",
        city="Karachi",
        province="Sindh",
        postal_code="75600",
        placed_at=t2,
        utm_source="google",
    )
    # Third order at different address creates second CustomerAddress
    upsert_customer_from_order(
        db_session,
        phone="03005551234",
        full_name="Ayesha Tariq",
        email="ayesha@example.com",
        address_line1="Office 22, Shahrah-e-Faisal",
        address_line2=None,
        city="Karachi",
        province="Sindh",
        postal_code="75400",
        placed_at=t3,
        utm_source="whatsapp",
    )

    o1 = Order(
        order_number="AZ-C360-001",
        customer_id=cid,
        customer_name="Ayesha Tariq",
        customer_phone="03005551234",
        customer_email="ayesha@example.com",
        shipping_address_line1="House 10, Clifton Block 5",
        shipping_address_line2="Near Park",
        shipping_city="Karachi",
        shipping_province="Sindh",
        shipping_postal_code="75600",
        payment_method="bank_transfer",
        payment_status="verified",
        payment_review_status="resolved_paid",
        order_status="delivered",
        subtotal_minor=500000,
        discount_amount_minor=50000,
        coupon_code_snapshot="WELCOME10",
        shipping_fee_minor=20000,
        total_minor=470000,
        utm_source="instagram",
        utm_medium="paid_social",
        utm_campaign="winter_drop",
        customer_notes="Call before delivery",
        placed_at=t1,
    )
    o2 = Order(
        order_number="AZ-C360-002",
        customer_id=cid,
        customer_name="Ayesha Tariq",
        customer_phone="03005551234",
        customer_email="ayesha@example.com",
        shipping_address_line1="House 10, Clifton Block 5",
        shipping_address_line2="Near Park",
        shipping_city="Karachi",
        shipping_province="Sindh",
        shipping_postal_code="75600",
        payment_method="cod",
        payment_status="pending",
        order_status="delivered",
        subtotal_minor=250000,
        discount_amount_minor=0,
        shipping_fee_minor=20000,
        total_minor=270000,
        utm_source="google",
        utm_medium="cpc",
        placed_at=t2,
    )
    o3 = Order(
        order_number="AZ-C360-003",
        customer_id=cid,
        customer_name="Ayesha Tariq",
        customer_phone="03005551234",
        customer_email="ayesha@example.com",
        shipping_address_line1="Office 22, Shahrah-e-Faisal",
        shipping_address_line2=None,
        shipping_city="Karachi",
        shipping_province="Sindh",
        shipping_postal_code="75400",
        payment_method="cod",
        payment_status="pending",
        order_status="rto",
        subtotal_minor=250000,
        discount_amount_minor=0,
        shipping_fee_minor=20000,
        total_minor=270000,
        utm_source="whatsapp",
        placed_at=t3,
    )
    db_session.add_all([o1, o2, o3])
    db_session.flush()

    ol1 = OrderLine(
        order_id=o1.id,
        variant_id=v1.id,
        product_title_snapshot="Classic Kurta",
        variant_sku_snapshot="C360-KURTA-M-BLK",
        variant_size_snapshot="M",
        variant_color_snapshot="Black",
        unit_price_minor=250000,
        unit_cost_minor=120000,
        quantity=2,
        line_total_minor=500000,
    )
    ol2 = OrderLine(
        order_id=o2.id,
        variant_id=v2.id,
        product_title_snapshot="Wool Shawl",
        variant_sku_snapshot="C360-SHAWL-OS-NVY",
        variant_size_snapshot="OS",
        variant_color_snapshot="Navy",
        unit_price_minor=250000,
        unit_cost_minor=100000,
        quantity=1,
        line_total_minor=250000,
    )
    ol3 = OrderLine(
        order_id=o3.id,
        variant_id=v1.id,
        product_title_snapshot="Classic Kurta",
        variant_sku_snapshot="C360-KURTA-M-BLK",
        variant_size_snapshot="M",
        variant_color_snapshot="Black",
        unit_price_minor=250000,
        unit_cost_minor=120000,
        quantity=1,
        line_total_minor=250000,
    )
    db_session.add_all([ol1, ol2, ol3])
    db_session.flush()

    # Payment receipt on o1 (count only, no binary evidence exposed)
    db_session.add(
        PaymentReceipt(
            order_id=o1.id,
            receipt_image_url="receipts/test.png",
            bank_reference="BNK-123",
        )
    )
    # Shipments
    db_session.add_all([
        Shipment(
            order_id=o1.id,
            courier_code="trax",
            tracking_number="TRX-1001",
            status="delivered",
            shipping_cost_minor=18000,
            cod_amount_minor=0,
            cod_remittance_status="not_applicable",
        ),
        Shipment(
            order_id=o3.id,
            courier_code="leopards",
            tracking_number="LEO-3003",
            status="rto_delivered",
            shipping_cost_minor=20000,
            rto_courier_cost_minor=15000,
            rto_reason="Consignee unavailable",
        ),
    ])
    # Return on o1 line 1
    db_session.add(
        OrderReturn(
            order_id=o1.id,
            order_line_id=ol1.id,
            return_type="refund_bank_transfer",
            reason="size_too_small",
            status="completed",
            quantity=1,
            received_quantity=1,
            sellable_quantity=1,
            damaged_quantity=0,
            refund_amount_minor=200000,
            refund_reference="REF-991",
        )
    )
    db_session.commit()

    res = client.get(f"/api/v1/admin/customers/{cid}", headers=headers)
    assert res.status_code == 200, res.text
    d = res.json()

    assert d["acquisition_source"] == "instagram"
    assert d["order_count"] == 3
    assert d["delivered_count"] == 2
    assert d["rto_count"] == 1
    assert d["delivery_reliability_pct"] == 66.7
    assert d["total_spent_minor"] == 740000  # 470000 + 270000 (excludes RTO)
    assert d["aov_minor"] == 370000
    assert d["total_discount_minor"] == 50000
    assert d["total_refunded_minor"] == 200000
    assert d["total_rto_cost_minor"] == 15000
    # Contribution: 740000 - (2*120000 + 1*100000) - (18000 + 20000) - 15000 - 200000 = 147000
    assert d["estimated_contribution_minor"] == 147000
    assert d["payment_mix"] == {"bank_transfer": 1, "cod": 2}
    assert d["top_sizes"] == ["M", "OS"]
    assert d["top_colors"] == ["Black", "Navy"]
    assert d["coupons_used"] == ["WELCOME10"]
    assert d["utm_first"]["utm_source"] == "instagram"
    assert d["utm_last"]["utm_source"] == "whatsapp"
    assert d["days_since_last_order"] is not None

    # Orders include lines, shipments, and payment_receipts_count
    assert len(d["orders"]) == 3
    o1_data = next(o for o in d["orders"] if o["order_number"] == "AZ-C360-001")
    assert o1_data["payment_receipts_count"] == 1
    assert len(o1_data["lines"]) == 1
    assert len(o1_data["shipments"]) == 1

    # Items summary
    assert len(d["items_summary"]) == 2
    kurta_item = next(i for i in d["items_summary"] if i["variant_sku"] == "C360-KURTA-M-BLK")
    assert kurta_item["total_quantity"] == 2
    assert kurta_item["returned_quantity"] == 1

    # Returns
    assert len(d["returns"]) == 1
    assert d["returns"][0]["order_number"] == "AZ-C360-001"
    assert d["returns"][0]["refund_amount_minor"] == 200000

    # Addresses (2 deduplicated addresses with per-address delivered/rto counts)
    assert len(d["addresses"]) == 2
    clifton = next(a for a in d["addresses"] if "Clifton" in a["address_line1"])
    assert clifton["use_count"] == 2
    assert clifton["delivered_count"] == 2
    assert clifton["rto_count"] == 0
    assert clifton["is_default"] is True
    office = next(a for a in d["addresses"] if "Shahrah" in a["address_line1"])
    assert office["use_count"] == 1
    assert office["rto_count"] == 1
    assert office["is_default"] is False

    # Update address: set office as default + label + instructions
    patch_res = client.patch(
        f"/api/v1/admin/customers/{cid}/addresses/{office['id']}",
        json={
            "label": "Office",
            "delivery_instructions": "Leave with reception",
            "is_default": True,
        },
        headers=headers,
    )
    assert patch_res.status_code == 200, patch_res.text
    assert patch_res.json()["label"] == "Office"
    assert patch_res.json()["is_default"] is True

    # Update customer CRM fields -> auto-logs risk_change, cod_block_change, profile_edit
    put_res = client.put(
        f"/api/v1/admin/customers/{cid}",
        json={
            "alternate_phone": "03215559999",
            "risk_flag": "watchlist",
            "cod_blocked": True,
            "preferred_payment_method": "bank_transfer",
            "preferred_channel": "whatsapp",
            "preferred_size": "M",
            "marketing_opt_in": True,
            "tags": ["repeat-buyer", "rto-risk", "repeat-buyer"],
            "admin_notes": "Require advance payment",
        },
        headers=headers,
    )
    assert put_res.status_code == 200, put_res.text
    updated = put_res.json()
    assert updated["cod_blocked"] is True
    assert updated["risk_flag"] == "watchlist"
    assert updated["marketing_opt_in"] is True
    assert updated["marketing_opt_in_at"] is not None
    assert updated["tags"] == ["repeat-buyer", "rto-risk"]

    # Create manual interaction event
    ev_res = client.post(
        f"/api/v1/admin/customers/{cid}/events",
        json={
            "event_type": "whatsapp",
            "order_id": str(o3.id),
            "summary": "Confirmed advance bank transfer for next order",
            "body": "Customer agreed on WhatsApp.",
        },
        headers=headers,
    )
    assert ev_res.status_code == 201, ev_res.text
    assert ev_res.json()["order_number"] == "AZ-C360-003"

    # List events
    ev_list = client.get(f"/api/v1/admin/customers/{cid}/events", headers=headers)
    assert ev_list.status_code == 200
    ev_types = {e["event_type"] for e in ev_list.json()["items"]}
    assert {"whatsapp", "risk_change", "cod_block_change", "profile_edit"}.issubset(ev_types)


def test_customers_directory_filters_sorting_tags_and_csv_injection(
    client: TestClient,
    db_session,
):
    headers = _owner_headers(client, db_session)
    now = datetime.now(timezone.utc)

    # Customer with formula-like name to test CSV injection neutralization
    cid_formula = upsert_customer_from_order(
        db_session,
        phone="03001112233",
        full_name="=CMD('calc')",
        email="+evil@example.com",
        address_line1="Street 1",
        address_line2=None,
        city="Lahore",
        province="Punjab",
        postal_code=None,
        placed_at=now - timedelta(days=2),
    )
    cid_vip = upsert_customer_from_order(
        db_session,
        phone="03009998877",
        full_name="Sana Malik",
        email="sana@example.com",
        address_line1="Street 9, DHA",
        address_line2=None,
        city="Karachi",
        province="Sindh",
        postal_code="75500",
        placed_at=now,
    )
    db_session.add(
        Order(
            order_number="AZ-SORT-1",
            customer_id=cid_vip,
            customer_name="Sana Malik",
            customer_phone="03009998877",
            shipping_address_line1="Street 9, DHA",
            shipping_city="Karachi",
            shipping_province="Sindh",
            payment_method="cod",
            payment_status="pending",
            order_status="delivered",
            subtotal_minor=900000,
            shipping_fee_minor=0,
            total_minor=900000,
            placed_at=now,
        )
    )
    db_session.commit()

    client.put(
        f"/api/v1/admin/customers/{cid_vip}",
        json={"risk_flag": "vip", "marketing_opt_in": True, "tags": ["high-ltv", "karachi-vip"]},
        headers=headers,
    )
    client.put(
        f"/api/v1/admin/customers/{cid_formula}",
        json={"cod_blocked": True, "tags": ["flagged"]},
        headers=headers,
    )

    # Tags endpoint (must not be shadowed by /{customer_id})
    tags_res = client.get("/api/v1/admin/customers/tags", headers=headers)
    assert tags_res.status_code == 200
    assert tags_res.json() == ["flagged", "high-ltv", "karachi-vip"]

    # Filter by tag, cod_blocked, marketing_opt_in, sort=total_spent
    res_tag = client.get("/api/v1/admin/customers?tag=high-ltv&marketing_opt_in=true&sort=total_spent", headers=headers)
    assert res_tag.status_code == 200
    assert res_tag.json()["total"] == 1
    assert res_tag.json()["items"][0]["id"] == str(cid_vip)
    assert res_tag.json()["items"][0]["delivery_reliability_pct"] == 100.0

    res_blocked = client.get("/api/v1/admin/customers?cod_blocked=true", headers=headers)
    assert res_blocked.status_code == 200
    assert res_blocked.json()["total"] == 1
    assert res_blocked.json()["items"][0]["id"] == str(cid_formula)

    # CSV export with formula injection neutralization
    csv_res = client.get("/api/v1/admin/customers/export.csv", headers=headers)
    assert csv_res.status_code == 200
    assert "text/csv" in csv_res.headers["content-type"]
    csv_body = csv_res.text
    assert "'=CMD('calc')" in csv_body
    assert "'+evil@example.com" in csv_body
