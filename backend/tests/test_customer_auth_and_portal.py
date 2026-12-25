"""Tests for customer authentication, isolated customer portal, checkout account creation, and legacy tracking gate."""
from __future__ import annotations

from uuid import uuid4

from app.config import settings
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.suppliers import Supplier
from app.queries.inventory import adjust_inventory


ORIGIN_HDR = {"Origin": "http://localhost:3000"}


def _seed_publishable_variant(db_session, *, sku="AUTH-TST-M", price_minor=350000, qty=5):
    col = Collection(id=f"col-{uuid4().hex[:8]}", name="Auth Col", slug=f"auth-col-{uuid4().hex[:8]}", is_active=True)
    db_session.add(col)
    sup = Supplier(name=f"Auth Supplier {uuid4().hex[:6]}", slug=f"auth-sup-{uuid4().hex[:6]}")
    db_session.add(sup)
    db_session.flush()
    prod = Product(
        id=f"prod-{uuid4().hex[:8]}",
        slug=f"auth-prod-{uuid4().hex[:8]}",
        title="Auth Kurta",
        description="Test product",
        collection_id=col.id,
        status="published",
        is_active=True,
    )
    db_session.add(prod)
    var = Variant(
        product_id=prod.id,
        sku=sku,
        size="M",
        color="Olive",
        price_minor=price_minor,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add(var)
    db_session.flush()
    sv = SupplierVariant(
        supplier_id=sup.id,
        variant_id=var.id,
        supplier_cost_minor=200000,
        active=True,
    )
    db_session.add(sv)
    db_session.flush()
    bal = InventoryBalance(supplier_variant_id=sv.id, on_hand=0, version=1)
    db_session.add(bal)
    db_session.flush()
    adjust_inventory(
        db_session,
        supplier_variant_id=sv.id,
        actor_user_id=None,
        new_on_hand=qty,
        reason="manual_count",
        expected_version=1,
    )
    db_session.flush()
    return var


def test_customer_signup_profile_addresses_and_password_change(client):
    anon = client.get("/api/v1/customer/auth/session")
    assert anon.status_code == 200
    assert anon.json()["authenticated"] is False

    signup_res = client.post(
        "/api/v1/customer/auth/signup",
        headers=ORIGIN_HDR,
        json={
            "full_name": "Ayesha Khan",
            "phone": "03001234567",
            "email": "ayesha@example.com",
            "password": "Password123!",
            "marketing_opt_in": True,
        },
    )
    assert signup_res.status_code == 201, signup_res.text
    csrf_token = signup_res.json()["csrf_token"]
    assert signup_res.json()["authenticated"] is True
    assert signup_res.json()["customer"]["email"] == "ayesha@example.com"

    # Update profile without CSRF fails
    no_csrf = client.patch(
        "/api/v1/customer/profile",
        headers=ORIGIN_HDR,
        json={"preferred_size": "M", "preferred_payment_method": "cod"},
    )
    assert no_csrf.status_code == 403

    # Update profile with CSRF succeeds
    prof_res = client.patch(
        "/api/v1/customer/profile",
        headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": csrf_token},
        json={"preferred_size": "M", "preferred_payment_method": "cod"},
    )
    assert prof_res.status_code == 200, prof_res.text
    assert prof_res.json()["preferred_size"] == "M"

    # Address CRUD
    addr_res = client.post(
        "/api/v1/customer/addresses",
        headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": csrf_token},
        json={
            "label": "Home",
            "address_line1": "House 12, Street 4, DHA",
            "city": "Lahore",
            "province": "Punjab",
            "is_default": True,
        },
    )
    assert addr_res.status_code == 201, addr_res.text
    addr_id = addr_res.json()["id"]

    list_res = client.get("/api/v1/customer/addresses")
    assert list_res.status_code == 200
    assert len(list_res.json()) == 1

    del_res = client.delete(
        f"/api/v1/customer/addresses/{addr_id}",
        headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": csrf_token},
    )
    assert del_res.status_code == 204

    # Change password
    pwd_res = client.post(
        "/api/v1/customer/auth/password",
        headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": csrf_token},
        json={"current_password": "Password123!", "new_password": "NewPassword456!"},
    )
    assert pwd_res.status_code == 200, pwd_res.text


def test_checkout_creates_account_isolates_orders_and_gates_legacy_tracking(client, admin_client, db_session, monkeypatch):
    monkeypatch.setattr(settings, "legacy_public_order_tracking_enabled", False)

    var = _seed_publishable_variant(db_session)
    db_session.commit()
    assert client.get("/api/v1/orders/checkout-session").status_code == 200

    # 1. Guest checkout with account_password creates order + customer credential
    order_res = client.post(
        "/api/v1/orders",
        headers={**ORIGIN_HDR, "Idempotency-Key": f"chk-{uuid4().hex}"},
        json={
            "customer_name": "Bilal Raza",
            "customer_phone": "03019876543",
            "customer_email": "bilal@example.com",
            "account_password": "BilalPass123",
            "shipping_address_line1": "Flat 5, Gulshan Block 2",
            "shipping_city": "Karachi",
            "shipping_province": "Sindh",
            "payment_method": "cod",
            "items": [{"variant_id": var.id, "quantity": 1}],
        },
    )
    assert order_res.status_code == 201, order_res.text
    order_data = order_res.json()
    order_number = order_data["order_number"]

    # 2. Legacy public tracking is disabled (410 Gone)
    legacy_access = client.post(
        "/api/v1/orders/access",
        headers=ORIGIN_HDR,
        json={"order_number": order_number, "access_code": "A" * 43},
    )
    assert legacy_access.status_code == 410
    legacy_get = client.get(f"/api/v1/orders/{order_number}")
    assert legacy_get.status_code == 410

    # 3. Attempting another unauthenticated checkout with same email + wrong password returns 409
    dup_res = client.post(
        "/api/v1/orders",
        headers={**ORIGIN_HDR, "Idempotency-Key": f"chk-{uuid4().hex}"},
        json={
            "customer_name": "Bilal Raza",
            "customer_phone": "03019876543",
            "customer_email": "bilal@example.com",
            "account_password": "WrongPassword99",
            "shipping_address_line1": "Flat 5, Gulshan Block 2",
            "shipping_city": "Karachi",
            "shipping_province": "Sindh",
            "payment_method": "cod",
            "items": [{"variant_id": var.id, "quantity": 1}],
        },
    )
    assert dup_res.status_code == 409
    assert dup_res.json()["detail"]["code"] == "customer_account_exists"

    # 4. Login as Bilal and fetch isolated orders
    login_res = client.post(
        "/api/v1/customer/auth/login",
        headers=ORIGIN_HDR,
        json={"email": "bilal@example.com", "password": "BilalPass123"},
    )
    assert login_res.status_code == 200, login_res.text
    bilal_csrf = login_res.json()["csrf_token"]
    customer_id = login_res.json()["customer"]["id"]

    orders_list = client.get("/api/v1/customer/orders")
    assert orders_list.status_code == 200
    assert orders_list.json()["total"] == 1
    assert orders_list.json()["orders"][0]["order_number"] == order_number

    order_detail = client.get(f"/api/v1/customer/orders/{order_number}")
    assert order_detail.status_code == 200
    assert order_detail.json()["order_number"] == order_number

    # 5. Logout Bilal, signup Customer B, verify Customer B cannot see Bilal's order
    logout_res = client.post("/api/v1/customer/auth/logout", headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": bilal_csrf})
    assert logout_res.status_code == 200

    b_signup = client.post(
        "/api/v1/customer/auth/signup",
        headers=ORIGIN_HDR,
        json={
            "full_name": "Zara Ali",
            "phone": "03215554433",
            "email": "zara@example.com",
            "password": "ZaraPassword1",
        },
    )
    assert b_signup.status_code == 201
    assert client.get("/api/v1/customer/orders").json()["total"] == 0
    assert client.get(f"/api/v1/customer/orders/{order_number}").status_code == 404

    # 6. Admin can suspend Bilal's login and reset password
    susp_res = admin_client.patch(
        f"/api/v1/admin/customers/{customer_id}/account-status",
        json={"is_active": False},
    )
    assert susp_res.status_code == 200, susp_res.text
    assert susp_res.json()["is_active"] is False

    # Suspended login fails with 403
    client.post("/api/v1/customer/auth/logout", headers={**ORIGIN_HDR, "X-Customer-CSRF-Token": b_signup.json()["csrf_token"]})
    blocked_login = client.post(
        "/api/v1/customer/auth/login",
        headers=ORIGIN_HDR,
        json={"email": "bilal@example.com", "password": "BilalPass123"},
    )
    assert blocked_login.status_code == 401

    # Reactivate & reset password
    act_res = admin_client.patch(
        f"/api/v1/admin/customers/{customer_id}/account-status",
        json={"is_active": True},
    )
    assert act_res.status_code == 200
    reset_res = admin_client.post(
        f"/api/v1/admin/customers/{customer_id}/reset-password",
        json={"new_password": "ResetPass789"},
    )
    assert reset_res.status_code == 200

    new_login = client.post(
        "/api/v1/customer/auth/login",
        headers=ORIGIN_HDR,
        json={"email": "bilal@example.com", "password": "ResetPass789"},
    )
    assert new_login.status_code == 200
