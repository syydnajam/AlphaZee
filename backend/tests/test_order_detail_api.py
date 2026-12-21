"""
test_order_detail_api.py — Integration tests for GET /api/v1/admin/orders/{order_id}.

Tests:
- Owner auth guard (401 without session)
- 404 for unknown order UUID
- Line enrichment: product_id, product_slug, image_url resolution
  (variant-scoped ProductMedia -> primary ProductMedia -> legacy product.image_url)
- Supplier handle (slug), supplier_id, supplier_name
- StockReservation stage, quantity, legacy_stock_hold
- Cost & estimated contribution math (including shipment cost)
- Customer risk & order history summary (total, delivered, rto, reliability_pct, is_vip, is_blacklisted)
- Payment receipt, shipment, shipping_rule_snapshot, payment_instructions_reference, payment_review_note fields
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, StockReservation, SupplierVariant
from app.models.media import MediaAsset, ProductMedia
from app.models.orders import Order, OrderLine, PaymentReceipt
from app.models.shipments import Shipment, ShipmentAllocation
from app.models.suppliers import Supplier, UserAccount


def _make_asset(db: Session, creator_id: uuid.UUID, asset_id: str) -> MediaAsset:
    asset = MediaAsset(
        id=asset_id,
        storage_key=f"media/{asset_id}.jpg",
        original_name=f"{asset_id}.jpg",
        kind="image",
        content_type="image/jpeg",
        byte_size=12345,
        checksum=uuid.uuid4().hex + uuid.uuid4().hex,
        width=800,
        height=1000,
        state="ready",
        creator_id=creator_id,
    )
    db.add(asset)
    db.flush()
    return asset


def test_order_detail_requires_owner_auth(client):
    resp = client.get(f"/api/v1/admin/orders/{uuid.uuid4()}")
    assert resp.status_code == 401


def test_order_detail_not_found(admin_client):
    resp = admin_client.get(f"/api/v1/admin/orders/{uuid.uuid4()}")
    assert resp.status_code == 404


def test_order_detail_enriches_lines_media_supplier_cost_customer_and_shipments(
    admin_client, db_session: Session
):
    suffix = uuid.uuid4().hex[:6]
    owner = UserAccount(
        auth_subject=f"auth0|ord-detail-{suffix}",
        display_name="Detail Tester",
        is_active=True,
    )
    db_session.add(owner)
    db_session.flush()

    col = Collection(
        id=f"col-od-{suffix}",
        slug=f"col-od-{suffix}",
        name="Order Detail Col",
        is_active=True,
        display_order=1,
    )
    db_session.add(col)
    db_session.flush()

    supplier = Supplier(
        name=f"Detail Supplier {suffix}",
        slug=f"detail-supplier-{suffix}",
        status="active",
    )
    db_session.add(supplier)
    db_session.flush()

    # Product A: variant-scoped image + primary image -> should pick variant-scoped
    prod_a = Product(
        id=f"prod-a-{suffix}",
        slug=f"prod-a-{suffix}",
        title="Variant Photo Tee",
        collection_id=col.id,
        is_active=True,
        image_url="https://cdn.example.com/fallback-a.jpg",
    )
    # Product B: primary image + legacy image_url -> should pick primary
    prod_b = Product(
        id=f"prod-b-{suffix}",
        slug=f"prod-b-{suffix}",
        title="Primary Photo Hoodie",
        collection_id=col.id,
        is_active=True,
        image_url="https://cdn.example.com/fallback-b.jpg",
    )
    # Product C: legacy image_url only
    prod_c = Product(
        id=f"prod-c-{suffix}",
        slug=f"prod-c-{suffix}",
        title="Legacy Photo Cap",
        collection_id=col.id,
        is_active=True,
        image_url="https://cdn.example.com/legacy-c.jpg",
        legacy_media=True,
    )
    db_session.add_all([prod_a, prod_b, prod_c])
    db_session.flush()

    var_a = Variant(
        sku=f"SKU-A-{suffix}",
        product_id=prod_a.id,
        size="M",
        color="Black",
        price_minor=200000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    var_b = Variant(
        sku=f"SKU-B-{suffix}",
        product_id=prod_b.id,
        size="L",
        color="Navy",
        price_minor=350000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    var_c = Variant(
        sku=f"SKU-C-{suffix}",
        product_id=prod_c.id,
        size=None,
        color="Sand",
        price_minor=150000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add_all([var_a, var_b, var_c])
    db_session.flush()

    asset_a_primary = _make_asset(db_session, owner.id, f"aprim{suffix}")
    asset_a_variant = _make_asset(db_session, owner.id, f"avar{suffix}")
    asset_b_primary = _make_asset(db_session, owner.id, f"bprim{suffix}")

    db_session.add_all([
        ProductMedia(
            product_id=prod_a.id,
            asset_id=asset_a_primary.id,
            variant_id=None,
            role="primary",
            display_order=0,
        ),
        ProductMedia(
            product_id=prod_a.id,
            asset_id=asset_a_variant.id,
            variant_id=var_a.id,
            role="gallery",
            display_order=1,
        ),
        ProductMedia(
            product_id=prod_b.id,
            asset_id=asset_b_primary.id,
            variant_id=None,
            role="primary",
            display_order=0,
        ),
    ])

    sv_a = SupplierVariant(
        supplier_id=supplier.id, variant_id=var_a.id, supplier_cost_minor=110000, active=True
    )
    sv_b = SupplierVariant(
        supplier_id=supplier.id, variant_id=var_b.id, supplier_cost_minor=200000, active=True
    )
    sv_c = SupplierVariant(
        supplier_id=supplier.id, variant_id=var_c.id, supplier_cost_minor=80000, active=True
    )
    db_session.add_all([sv_a, sv_b, sv_c])
    db_session.flush()

    for sv in (sv_a, sv_b, sv_c):
        db_session.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=10))
    db_session.flush()

    phone_digits = f"0300{int(suffix, 16) % 10_000_000:07d}"
    customer = Customer(
        phone=phone_digits,
        full_name="Ayesha Khan",
        city="Karachi",
        province="Sindh",
        risk_flag="vip",
        cod_blocked=False,
    )
    db_session.add(customer)
    db_session.flush()

    # Historical orders for customer stats: 2 delivered, 1 rto
    for idx, st in enumerate(["delivered", "delivered", "rto"]):
        db_session.add(
            Order(
                order_number=f"AZ-HIST-{suffix}-{idx}",
                customer_id=customer.id,
                customer_name=customer.full_name,
                customer_phone=customer.phone,
                shipping_address_line1="Street 1",
                shipping_city="Karachi",
                shipping_province="Sindh",
                payment_method="cod",
                payment_status="verified" if st == "delivered" else "pending",
                order_status=st,
                subtotal_minor=100000,
                discount_amount_minor=0,
                shipping_fee_minor=0,
                total_minor=100000,
            )
        )
    db_session.flush()

    # Target order: 1x var_a (200000, cost 110000), 2x var_b (350000 each, cost 200000 each), 1x var_c (150000, cost 80000)
    # Subtotal = 1,050,000; shipping_fee = 20,000; total = 1,070,000
    # Acquisition cost = 110,000 + 400,000 + 80,000 = 590,000
    # Shipment outbound courier cost = 25,000
    # Estimated contribution = 1,070,000 - 590,000 - 25,000 = 455,000
    order = Order(
        order_number=f"AZ-DET-{suffix}",
        customer_id=customer.id,
        customer_name="Ayesha Khan",
        customer_phone=customer.phone,
        shipping_address_line1="House 42, Clifton Block 5",
        shipping_city="Karachi",
        shipping_province="Sindh",
        payment_method="bank_transfer",
        payment_status="verified",
        order_status="dispatched",
        subtotal_minor=1050000,
        discount_amount_minor=0,
        shipping_fee_minor=20000,
        total_minor=1070000,
        shipping_rule_snapshot={"zone": "karachi", "flat_fee_minor": 20000},
        payment_instructions_reference="WA-MSG-9981",
        payment_review_note="Verified via Meezan statement",
    )
    db_session.add(order)
    db_session.flush()

    line_a = OrderLine(
        order_id=order.id,
        variant_id=var_a.id,
        product_title_snapshot=prod_a.title,
        variant_sku_snapshot=var_a.sku,
        variant_size_snapshot="M",
        variant_color_snapshot="Black",
        unit_price_minor=200000,
        unit_cost_minor=110000,
        acquisition_cost_minor=110000,
        ownership_source="vendor_consignment",
        quantity=1,
        line_total_minor=200000,
    )
    line_b = OrderLine(
        order_id=order.id,
        variant_id=var_b.id,
        product_title_snapshot=prod_b.title,
        variant_sku_snapshot=var_b.sku,
        variant_size_snapshot="L",
        variant_color_snapshot="Navy",
        unit_price_minor=350000,
        unit_cost_minor=200000,
        acquisition_cost_minor=400000,
        ownership_source="alphazee_owned",
        quantity=2,
        line_total_minor=700000,
    )
    line_c = OrderLine(
        order_id=order.id,
        variant_id=var_c.id,
        product_title_snapshot=prod_c.title,
        variant_sku_snapshot=var_c.sku,
        variant_size_snapshot=None,
        variant_color_snapshot="Sand",
        unit_price_minor=150000,
        unit_cost_minor=80000,
        acquisition_cost_minor=None,  # fallback to unit_cost_minor * quantity
        ownership_source="vendor_consignment",
        quantity=1,
        line_total_minor=150000,
    )
    db_session.add_all([line_a, line_b, line_c])
    db_session.flush()

    res_a = StockReservation(
        supplier_variant_id=sv_a.id,
        order_line_id=line_a.id,
        quantity=1,
        stage="dispatched",
        legacy_stock_hold=False,
    )
    res_b = StockReservation(
        supplier_variant_id=sv_b.id,
        order_line_id=line_b.id,
        quantity=2,
        stage="confirmed",
        legacy_stock_hold=True,
    )
    res_c = StockReservation(
        supplier_variant_id=sv_c.id,
        order_line_id=line_c.id,
        quantity=1,
        stage="held",
        legacy_stock_hold=False,
    )
    db_session.add_all([res_a, res_b, res_c])
    db_session.flush()

    receipt = PaymentReceipt(
        order_id=order.id,
        receipt_image_url=f"/api/v1/orders/{order.order_number}/receipt-file/test",
        bank_reference="MEEZAN-12345",
        verified_at=datetime.now(timezone.utc),
    )
    shipment = Shipment(
        order_id=order.id,
        courier_code="tcs",
        tracking_number=f"TCS-{suffix}",
        status="in_transit",
        shipping_cost_minor=25000,
        cod_amount_minor=0,
    )
    db_session.add_all([receipt, shipment])
    db_session.flush()

    db_session.add(
        ShipmentAllocation(
            shipment_id=shipment.id,
            reservation_id=res_a.id,
            quantity=1,
        )
    )
    db_session.commit()

    resp = admin_client.get(f"/api/v1/admin/orders/{order.id}")
    assert resp.status_code == 200, resp.text
    data = resp.json()

    assert data["id"] == str(order.id)
    assert data["order_number"] == order.order_number
    assert data["shipping_rule_snapshot"] == {"zone": "karachi", "flat_fee_minor": 20000}
    assert data["payment_instructions_reference"] == "WA-MSG-9981"
    assert data["payment_review_note"] == "Verified via Meezan statement"
    assert data["total_acquisition_cost_minor"] == 590000
    assert data["estimated_contribution_minor"] == 455000

    # Receipts & shipments
    assert len(data["receipts"]) == 1
    assert data["receipts"][0]["bank_reference"] == "MEEZAN-12345"
    assert len(data["shipments"]) == 1
    assert data["shipments"][0]["tracking_number"] == f"TCS-{suffix}"

    # Customer summary: 3 historical + 1 current = 4 total, 2 delivered, 1 rto -> 66.7%
    cs = data["customer_summary"]
    assert cs is not None
    assert cs["customer_id"] == str(customer.id)
    assert cs["total_orders"] == 4
    assert cs["delivered_orders"] == 2
    assert cs["rto_orders"] == 1
    assert cs["reliability_pct"] == 66.7
    assert cs["is_vip"] is True
    assert cs["is_blacklisted"] is False

    # Lines enrichment
    lines_by_sku = {ln["variant_sku"]: ln for ln in data["lines"]}
    la = lines_by_sku[var_a.sku]
    assert la["product_id"] == prod_a.id
    assert la["product_slug"] == prod_a.slug
    assert la["image_url"] == f"/api/v1/media/{asset_a_variant.id}/content"
    assert la["supplier_id"] == str(supplier.id)
    assert la["supplier_name"] == supplier.name
    assert la["supplier_handle"] == supplier.slug
    assert la["reservation_stage"] == "dispatched"
    assert la["reservation_quantity"] == 1
    assert la["legacy_stock_hold"] is False
    assert la["ownership_source"] == "vendor_consignment"

    lb = lines_by_sku[var_b.sku]
    assert lb["image_url"] == f"/api/v1/media/{asset_b_primary.id}/content"
    assert lb["reservation_stage"] == "confirmed"
    assert lb["reservation_quantity"] == 2
    assert lb["legacy_stock_hold"] is True
    assert lb["ownership_source"] == "alphazee_owned"
    assert lb["acquisition_cost_minor"] == 400000

    lc = lines_by_sku[var_c.sku]
    assert lc["image_url"] == "https://cdn.example.com/legacy-c.jpg"
    assert lc["reservation_stage"] == "held"
    assert lc["unit_cost_minor"] == 80000


def test_order_detail_cancelled_order_contribution_and_blacklisted_customer(
    admin_client, db_session: Session
):
    suffix = uuid.uuid4().hex[:6]
    phone_digits = f"0311{int(suffix, 16) % 10_000_000:07d}"
    customer = Customer(
        phone=phone_digits,
        full_name="Blocked Buyer",
        city="Lahore",
        province="Punjab",
        risk_flag="normal",
        cod_blocked=True,
    )
    db_session.add(customer)
    db_session.flush()

    order = Order(
        order_number=f"AZ-CANC-{suffix}",
        customer_id=customer.id,
        customer_name="Blocked Buyer",
        customer_phone=customer.phone,
        shipping_address_line1="Mall Road",
        shipping_city="Lahore",
        shipping_province="Punjab",
        payment_method="cod",
        payment_status="pending",
        order_status="cancelled",
        subtotal_minor=100000,
        discount_amount_minor=0,
        shipping_fee_minor=0,
        total_minor=100000,
    )
    db_session.add(order)
    db_session.flush()

    db_session.add(
        Shipment(
            order_id=order.id,
            courier_code="leopards",
            tracking_number=f"LEO-{suffix}",
            status="rto_delivered",
            shipping_cost_minor=25000,
            rto_courier_cost_minor=15000,
            cod_amount_minor=0,
        )
    )
    db_session.commit()

    resp = admin_client.get(f"/api/v1/admin/orders/{order.id}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["estimated_contribution_minor"] == -40000
    assert data["customer_summary"]["is_blacklisted"] is True
    assert data["customer_summary"]["is_vip"] is False
