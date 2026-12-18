"""Focused tests for Dedicated Supplier Detail Page backend endpoints."""
from datetime import datetime, timedelta, timezone
import hashlib
import secrets
import uuid

import pytest
from starlette.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.suppliers import Supplier
from app.models.vendor_portal import VendorSession, VendorStockShortage, VendorUser
from app.services.owners import provision_owner
from app.services.vendor_portal import provision_vendor_user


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
    username = f"owner_sd_{token}"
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


def _seed_collection(db_session) -> Collection:
    col_id = f"col-sd-{secrets.token_hex(4)}"
    col = Collection(
        id=col_id,
        slug=col_id,
        name="Supplier Detail Collection",
        is_active=True,
        display_order=1,
    )
    db_session.add(col)
    db_session.flush()
    return col


def _seed_supplier_with_catalog(db_session):
    token = secrets.token_hex(4)
    col = _seed_collection(db_session)

    sup = Supplier(
        id=uuid.uuid4(),
        name=f"Detail Vendor {token}",
        slug=f"detail-vendor-{token}",
        status="active",
        supplier_type="external_vendor",
        whatsapp_number="03001234567",
        city="Lahore",
        notes="Initial note",
    )
    other_sup = Supplier(
        id=uuid.uuid4(),
        name=f"Other Vendor {token}",
        slug=f"other-vendor-{token}",
        status="active",
        supplier_type="external_vendor",
    )
    db_session.add_all([sup, other_sup])
    db_session.flush()

    # 1. Published product linked via vendor_id + active SupplierVariant
    p_pub = Product(
        id=f"prod-pub-{token}",
        slug=f"prod-pub-{token}",
        title="Published Tee",
        collection_id=col.id,
        status="published",
        stock_management_source="vendor_managed",
        vendor_id=sup.id,
        is_active=True,
    )
    # 2. Draft product linked only via active SupplierVariant (alphazee_managed)
    p_draft = Product(
        id=f"prod-draft-{token}",
        slug=f"prod-draft-{token}",
        title="Draft Tee",
        collection_id=col.id,
        status="draft",
        stock_management_source="alphazee_managed",
        vendor_id=None,
        is_active=True,
    )
    # 3. Other supplier product (and inactive link to sup)
    p_other = Product(
        id=f"prod-other-{token}",
        slug=f"prod-other-{token}",
        title="Other Vendor Tee",
        collection_id=col.id,
        status="published",
        stock_management_source="vendor_managed",
        vendor_id=other_sup.id,
        is_active=True,
    )
    db_session.add_all([p_pub, p_draft, p_other])
    db_session.flush()

    v_pub = Variant(
        sku=f"SKU-PUB-{token}",
        product_id=p_pub.id,
        size="M",
        color="Black",
        price_minor=250000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    v_draft = Variant(
        sku=f"SKU-DFT-{token}",
        product_id=p_draft.id,
        size="L",
        color="White",
        price_minor=200000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    v_other = Variant(
        sku=f"SKU-OTH-{token}",
        product_id=p_other.id,
        size="S",
        color="Blue",
        price_minor=180000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add_all([v_pub, v_draft, v_other])
    db_session.flush()

    sv_pub = SupplierVariant(
        supplier_id=sup.id,
        variant_id=v_pub.id,
        supplier_cost_minor=150000,
        active=True,
    )
    sv_draft = SupplierVariant(
        supplier_id=sup.id,
        variant_id=v_draft.id,
        supplier_cost_minor=120000,
        active=True,
    )
    sv_inactive = SupplierVariant(
        supplier_id=sup.id,
        variant_id=v_other.id,
        supplier_cost_minor=100000,
        active=False,
    )
    sv_other = SupplierVariant(
        supplier_id=other_sup.id,
        variant_id=v_other.id,
        supplier_cost_minor=100000,
        active=True,
    )
    db_session.add_all([sv_pub, sv_draft, sv_inactive, sv_other])
    db_session.flush()

    db_session.add_all([
        InventoryBalance(supplier_variant_id=sv_pub.id, on_hand=12, version=1),
        InventoryBalance(supplier_variant_id=sv_draft.id, on_hand=8, version=1),
        InventoryBalance(supplier_variant_id=sv_inactive.id, on_hand=99, version=1),
    ])

    vu_active = provision_vendor_user(
        db_session,
        vendor_id=sup.id,
        username=f"vendor_act_{token}",
        password="VendorPass123!",
        allow_short_local=True,
    )
    vu_inactive = provision_vendor_user(
        db_session,
        vendor_id=sup.id,
        username=f"vendor_inact_{token}",
        password="VendorPass123!",
        allow_short_local=True,
    )
    vu_inactive.is_active = False

    # Open shortage + resolved shortage
    db_session.add_all([
        VendorStockShortage(
            variant_id=v_pub.id,
            vendor_id=sup.id,
            vendor_user_id=vu_active.id,
            reported_count=1,
            held_reservations=3,
            physical_on_hand_snapshot=5,
            status="open",
        ),
        VendorStockShortage(
            variant_id=v_pub.id,
            vendor_id=sup.id,
            vendor_user_id=vu_active.id,
            reported_count=2,
            held_reservations=2,
            physical_on_hand_snapshot=4,
            status="resolved",
        ),
    ])
    db_session.commit()
    return {
        "supplier": sup,
        "other_supplier": other_sup,
        "p_pub": p_pub,
        "p_draft": p_draft,
        "p_other": p_other,
        "vu_active": vu_active,
        "vu_inactive": vu_inactive,
    }


def test_get_supplier_by_handle_and_inactive_login_fallback(client, db_session):
    headers = _owner_headers(client, db_session)
    data = _seed_supplier_with_catalog(db_session)
    sup = data["supplier"]
    vu_active = data["vu_active"]
    vu_inactive = data["vu_inactive"]

    # Resolve by slug
    res = client.get(f"/api/v1/admin/suppliers/by-handle/{sup.slug}", headers=headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["id"] == str(sup.id)
    assert body["published_products_count"] == 1
    assert body["draft_products_count"] == 1
    assert body["main_products_count"] == 2
    assert body["total_stock_count"] == 20
    assert body["active_logins_count"] == 1
    assert body["total_logins_count"] == 2
    assert body["open_shortages_count"] == 1
    assert body["created_at"] is not None
    assert body["updated_at"] is not None
    assert body["portal_username"] == vu_active.username

    # Resolve by inactive VendorUser username (must not 404)
    res_inact = client.get(f"/api/v1/admin/suppliers/by-handle/{vu_inactive.username}", headers=headers)
    assert res_inact.status_code == 200, res_inact.text
    assert res_inact.json()["id"] == str(sup.id)
    assert res_inact.json()["portal_username"] == vu_inactive.username

    # Ledger endpoint also resolves inactive VendorUser username without 404
    res_ledger = client.get(f"/api/v1/admin/suppliers/by-handle/{vu_inactive.username}/ledger", headers=headers)
    assert res_ledger.status_code == 200, res_ledger.text
    assert res_ledger.json()["summary"]["supplier_id"] == str(sup.id)


def test_patch_supplier_partial_trim_and_internal_guard(client, db_session):
    headers = _owner_headers(client, db_session)
    data = _seed_supplier_with_catalog(db_session)
    sup = data["supplier"]

    # Partial update: trim strings, empty string -> None for nullable fields, preserve untouched fields
    res = client.patch(
        f"/api/v1/admin/suppliers/{sup.id}",
        json={
            "name": "  Updated Vendor Name  ",
            "city": "  Karachi ",
            "notes": "   ",
            "lead_time_days": 5,
        },
        headers=headers,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["name"] == "Updated Vendor Name"
    assert body["city"] == "Karachi"
    assert body["notes"] is None
    assert body["lead_time_days"] == 5
    assert body["whatsapp_number"] == "03001234567"

    # Extra field rejected
    res_extra = client.patch(
        f"/api/v1/admin/suppliers/{sup.id}",
        json={"unknown_field": "nope"},
        headers=headers,
    )
    assert res_extra.status_code == 422

    # Internal supplier cannot be deactivated or suspended
    internal = Supplier(
        id=uuid.uuid4(),
        name="AlphaZee Internal",
        slug=f"alphazee-int-{secrets.token_hex(4)}",
        status="active",
        supplier_type="alphazee_internal",
    )
    db_session.add(internal)
    db_session.commit()

    res_int = client.patch(
        f"/api/v1/admin/suppliers/{internal.id}",
        json={"status": "suspended"},
        headers=headers,
    )
    assert res_int.status_code == 400


def test_admin_products_filter_by_supplier_id(client, db_session):
    headers = _owner_headers(client, db_session)
    data = _seed_supplier_with_catalog(db_session)
    sup = data["supplier"]

    res = client.get(f"/api/v1/admin/products?supplier_id={sup.id}", headers=headers)
    assert res.status_code == 200, res.text
    returned_ids = {p["id"] for p in res.json()["products"]}
    assert data["p_pub"].id in returned_ids
    assert data["p_draft"].id in returned_ids
    assert data["p_other"].id not in returned_ids


def test_vendor_user_session_counts_and_revoke_sessions(client, db_session):
    headers = _owner_headers(client, db_session)
    data = _seed_supplier_with_catalog(db_session)
    sup = data["supplier"]
    vu = data["vu_active"]
    original_hash = vu.password_hash

    now = datetime.now(timezone.utc)
    # 2 active sessions, 1 expired, 1 already revoked
    db_session.add_all([
        VendorSession(
            token_hash=hashlib.sha256(b"tok1").hexdigest(),
            vendor_user_id=vu.id,
            created_at=now,
            expires_at=now + timedelta(hours=2),
        ),
        VendorSession(
            token_hash=hashlib.sha256(b"tok2").hexdigest(),
            vendor_user_id=vu.id,
            created_at=now,
            expires_at=now + timedelta(hours=2),
        ),
        VendorSession(
            token_hash=hashlib.sha256(b"tok_exp").hexdigest(),
            vendor_user_id=vu.id,
            created_at=now - timedelta(days=2),
            expires_at=now - timedelta(hours=1),
        ),
        VendorSession(
            token_hash=hashlib.sha256(b"tok_rev").hexdigest(),
            vendor_user_id=vu.id,
            created_at=now,
            expires_at=now + timedelta(hours=2),
            revoked_at=now,
        ),
    ])
    db_session.commit()

    list_res = client.get(f"/api/v1/admin/suppliers/{sup.id}/users", headers=headers)
    assert list_res.status_code == 200, list_res.text
    users_by_id = {u["id"]: u for u in list_res.json()}
    assert users_by_id[str(vu.id)]["active_sessions_count"] == 2
    assert users_by_id[str(vu.id)]["updated_at"] is not None

    revoke_res = client.post(f"/api/v1/admin/vendor-users/{vu.id}/revoke-sessions", headers=headers)
    assert revoke_res.status_code == 200, revoke_res.text
    revoked_body = revoke_res.json()
    assert revoked_body["active_sessions_count"] == 0
    assert revoked_body["is_active"] is True

    db_session.refresh(vu)
    assert vu.password_hash == original_hash
    assert vu.is_active is True

    list_after = client.get(f"/api/v1/admin/suppliers/{sup.id}/users", headers=headers)
    assert list_after.status_code == 200
    assert {u["id"]: u for u in list_after.json()}[str(vu.id)]["active_sessions_count"] == 0
