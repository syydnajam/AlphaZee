"""Regression tests for product edit save reliability and vendor reassignment locking."""
from __future__ import annotations

from uuid import uuid4

from app.models.suppliers import Supplier


def _seed_vendor(db_session, name: str, status: str = "active") -> Supplier:
    s = Supplier(
        name=name,
        slug=f"{name.lower().replace(' ', '-')}-{uuid4().hex[:6]}",
        status=status,
        supplier_type="external_vendor",
        onboarding_status="active",
    )
    db_session.add(s)
    db_session.flush()
    return s


def test_vendor_lock_on_assigned_and_live_products(admin_client, db_session):
    v1 = _seed_vendor(db_session, "Vendor Alpha")
    v2 = _seed_vendor(db_session, "Vendor Beta")
    db_session.commit()

    # 1. Create a vendor-managed product assigned to Vendor Alpha
    r_create = admin_client.post(
        "/api/v1/admin/products",
        json={
            "title": "Locked Vendor Kurta",
            "stock_management_source": "vendor_managed",
            "vendor_id": str(v1.id),
            "variants": [
                {
                    "sku": f"LVK-{uuid4().hex[:6]}",
                    "color": "Black",
                    "size": "M",
                    "price_minor": 350000,
                    "cost_price_minor": 200000,
                    "is_active": True,
                    "availability": "available",
                }
            ],
        },
    )
    assert r_create.status_code == 201, r_create.text
    prod = r_create.json()
    assert prod["stock_management_source"] == "vendor_managed"
    assert prod["vendor_id"] == str(v1.id)

    # 2. Editing title/price/description while keeping Vendor Alpha succeeds
    r_edit_ok = admin_client.post(
        f"/api/v1/admin/products/{prod['id']}",
        json={
            "expected_version": prod["edit_version"],
            "title": "Locked Vendor Kurta V2",
            "stock_management_source": "vendor_managed",
            "vendor_id": str(v1.id),
        },
    )
    assert r_edit_ok.status_code == 200, r_edit_ok.text
    prod = r_edit_ok.json()
    assert prod["title"] == "Locked Vendor Kurta V2"

    # 3. Attempting to reassign to Vendor Beta returns 409 vendor_locked_assigned
    r_reassign = admin_client.post(
        f"/api/v1/admin/products/{prod['id']}",
        json={
            "expected_version": prod["edit_version"],
            "stock_management_source": "vendor_managed",
            "vendor_id": str(v2.id),
        },
    )
    assert r_reassign.status_code == 409, r_reassign.text
    assert r_reassign.json()["detail"]["code"] == "vendor_locked_assigned"

    # 4. Attempting to switch to AlphaZee Internal returns 409 vendor_locked_assigned
    r_switch_internal = admin_client.post(
        f"/api/v1/admin/products/{prod['id']}",
        json={
            "expected_version": prod["edit_version"],
            "stock_management_source": "alphazee_managed",
            "vendor_id": None,
        },
    )
    assert r_switch_internal.status_code == 409, r_switch_internal.text
    assert r_switch_internal.json()["detail"]["code"] == "vendor_locked_assigned"

    # 5. Even if Vendor Alpha is later paused/inactive, editing product title still works
    v1_row = db_session.get(Supplier, v1.id)
    v1_row.status = "inactive"
    db_session.commit()

    r_edit_paused_vendor = admin_client.post(
        f"/api/v1/admin/products/{prod['id']}",
        json={
            "expected_version": prod["edit_version"],
            "title": "Locked Vendor Kurta V3",
            "stock_management_source": "vendor_managed",
            "vendor_id": str(v1.id),
        },
    )
    assert r_edit_paused_vendor.status_code == 200, r_edit_paused_vendor.text
    prod = r_edit_paused_vendor.json()
    assert prod["title"] == "Locked Vendor Kurta V3"

    # 6. Live (published) vendor-managed product returns vendor_locked_live when trying to change vendor
    from app.models.catalog import Product
    db_prod = db_session.get(Product, prod["id"])
    db_prod.status = "published"
    db_session.commit()

    r_live_lock = admin_client.post(
        f"/api/v1/admin/products/{prod['id']}",
        json={
            "expected_version": prod["edit_version"],
            "stock_management_source": "vendor_managed",
            "vendor_id": str(v2.id),
        },
    )
    assert r_live_lock.status_code == 409, r_live_lock.text
    assert r_live_lock.json()["detail"]["code"] == "vendor_locked_live"
