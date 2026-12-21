"""
test_inventory_detail_api.py — Integration tests for GET /api/v1/admin/inventory/{supplier_variant_id}
and enriched GET /api/v1/admin/inventory/summary.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.customers import Customer
from app.models.inventory import InventoryBalance, StockEvent, StockReservation, SupplierVariant
from app.models.media import MediaAsset, ProductMedia
from app.models.orders import Order, OrderLine
from app.models.owned_stock import OwnedStockLot
from app.models.suppliers import Supplier, UserAccount
from app.models.vendor_portal import VendorStockShortage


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


def test_inventory_detail_requires_owner_auth(client):
    resp = client.get(f"/api/v1/admin/inventory/{uuid.uuid4()}")
    assert resp.status_code == 401


def test_inventory_detail_not_found(admin_client):
    resp = admin_client.get(f"/api/v1/admin/inventory/{uuid.uuid4()}")
    assert resp.status_code == 404


def test_inventory_detail_and_summary_enrichment(admin_client, db_session: Session):
    owner_user = db_session.query(UserAccount).first()
    assert owner_user is not None

    col = Collection(
        id="col-inv-det",
        slug="col-inv-det",
        name="Winter Tailoring",
        is_active=True,
        display_order=1,
    )
    db_session.add(col)

    supplier = Supplier(
        slug="atelier-lahore",
        name="Atelier Lahore",
        supplier_type="external_vendor",
        status="active",
        whatsapp_number="03001112233",
        contact_person="Bilal",
        city="Lahore",
    )
    db_session.add(supplier)
    db_session.flush()

    product = Product(
        id="prod-inv-det",
        slug="wool-coat-inv",
        title="Wool Coat",
        collection_id=col.id,
        status="published",
        is_active=True,
        stock_management_source="vendor_managed",
        vendor_id=supplier.id,
    )
    db_session.add(product)
    db_session.flush()

    v1 = Variant(
        sku="WCT-BLK-M",
        product_id=product.id,
        size="M",
        color="Black",
        price_minor=500000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    v2 = Variant(
        sku="WCT-BLK-L",
        product_id=product.id,
        size="L",
        color="Black",
        price_minor=500000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add_all([v1, v2])
    db_session.flush()

    asset = _make_asset(db_session, owner_user.id, "asset-inv-v1")
    db_session.add(
        ProductMedia(
            product_id=product.id,
            variant_id=v1.id,
            asset_id=asset.id,
            role="gallery",
            display_order=0,
        )
    )

    sv1 = SupplierVariant(
        supplier_id=supplier.id,
        variant_id=v1.id,
        active=True,
        supplier_cost_minor=320000,
    )
    sv2 = SupplierVariant(
        supplier_id=supplier.id,
        variant_id=v2.id,
        active=True,
        supplier_cost_minor=320000,
    )
    db_session.add_all([sv1, sv2])
    db_session.flush()

    bal1 = InventoryBalance(supplier_variant_id=sv1.id, on_hand=10, version=3)
    bal2 = InventoryBalance(supplier_variant_id=sv2.id, on_hand=4, version=1)
    db_session.add_all([bal1, bal2])
    db_session.flush()

    customer = Customer(
        full_name="Sana Tariq",
        phone="03009998877",
        city="Karachi",
        province="Sindh",
    )
    db_session.add(customer)
    db_session.flush()

    order = Order(
        order_number="AZ-INV-9001",
        customer_id=customer.id,
        customer_name=customer.full_name,
        customer_phone=customer.phone,
        shipping_address_line1="Plot 12, Clifton",
        shipping_city="Karachi",
        shipping_province="Sindh",
        payment_method="cod",
        payment_status="pending",
        order_status="confirmed",
        subtotal_minor=500000,
        discount_amount_minor=0,
        shipping_fee_minor=20000,
        total_minor=520000,
        placed_at=datetime.now(timezone.utc),
    )
    db_session.add(order)
    db_session.flush()

    line = OrderLine(
        order_id=order.id,
        variant_id=v1.id,
        product_title_snapshot=product.title,
        variant_sku_snapshot=v1.sku,
        variant_size_snapshot=v1.size,
        variant_color_snapshot=v1.color,
        quantity=2,
        unit_price_minor=500000,
        line_total_minor=1000000,
    )
    db_session.add(line)
    db_session.flush()

    res = StockReservation(
        supplier_variant_id=sv1.id,
        order_line_id=line.id,
        quantity=2,
        stage="confirmed",
    )
    db_session.add(res)

    lot = OwnedStockLot(
        supplier_variant_id=sv1.id,
        source_ref="OWN-LOT-1",
        remaining_quantity=3,
        unit_cost_minor=300000,
    )
    db_session.add(lot)

    ev = StockEvent(
        supplier_variant_id=sv1.id,
        actor_user_id=owner_user.id,
        previous_on_hand=0,
        new_on_hand=10,
        delta=10,
        reason="supplier_receipt",
        notes="Initial batch",
    )
    db_session.add(ev)

    shortage = VendorStockShortage(
        variant_id=v1.id,
        vendor_id=supplier.id,
        reported_count=1,
        held_reservations=2,
        physical_on_hand_snapshot=10,
        status="open",
        notes="Only 1 left on rack",
    )
    db_session.add(shortage)
    db_session.commit()

    # Check summary enrichment
    sum_resp = admin_client.get("/api/v1/admin/inventory/summary")
    assert sum_resp.status_code == 200
    sum_data = sum_resp.json()
    summary_row = next(it for it in sum_data["items"] if it["supplier_variant_id"] == str(sv1.id))
    assert summary_row["image_url"] == f"/api/v1/media/{asset.id}/content"
    assert summary_row["has_open_shortage"] is True
    assert summary_row["supplier_handle"] == "atelier-lahore"

    # Check detail endpoint
    det_resp = admin_client.get(f"/api/v1/admin/inventory/{sv1.id}")
    assert det_resp.status_code == 200
    det = det_resp.json()

    assert det["supplier_variant_id"] == str(sv1.id)
    assert det["sku"] == "WCT-BLK-M"
    assert det["image_url"] == f"/api/v1/media/{asset.id}/content"
    assert det["physical_on_hand"] == 10
    assert det["held_reservations"] == 2
    # Available is 0 while open shortage exists
    assert det["available_to_sell"] == 0
    assert det["unit_margin_minor"] == 180000
    assert det["stock_value_cost_minor"] == 3200000

    assert len(det["active_holds"]) == 1
    hold = det["active_holds"][0]
    assert hold["customer_id"] == str(customer.id)
    assert hold["customer_name"] == "Sana Tariq"
    assert hold["order_id"] == str(order.id)
    assert hold["order_number"] == "AZ-INV-9001"
    assert hold["quantity"] == 2

    assert det["supplier"]["handle"] == "atelier-lahore"
    assert det["owned_units_total"] == 3
    assert len(det["open_shortages"]) == 1
    assert len(det["sibling_variants"]) == 2
    assert len(det["stock_events"]) == 1
    assert det["stock_events"][0]["delta"] == 10
