"""Comprehensive tests for Manual EasyPaisa Payment: config gate, checkout, proof upload, anti-fraud, dispatch lock, reject/cancel, and 5-day retention."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from io import BytesIO
from uuid import uuid4

from PIL import Image

from app.models.catalog import AvailabilityStatus, Product, Variant
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.orders import Order, PaymentReceipt, PrivatePaymentEvidence
from app.models.suppliers import Supplier
from app.services.financial_report import get_financial_summary
from app.services.payment_evidence import purge_expired_payment_evidence


def _make_image_bytes(fmt: str = "PNG", color: tuple[int, int, int] = (20, 140, 90)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (32, 32), color).save(buf, format=fmt)
    return buf.getvalue()


def _seed_sellable_variant(db_session, physical: int = 5) -> Variant:
    sup = Supplier(
        name=f"EP Supplier {uuid4().hex[:6]}",
        slug=f"ep-sup-{uuid4().hex[:6]}",
        status="active",
        onboarding_status="active",
    )
    prod = Product(
        id=f"ep-prod-{uuid4().hex[:6]}",
        slug=f"ep-kurta-{uuid4().hex[:6]}",
        title="EasyPaisa Test Kurta",
        description="Test item",
        status="published",
        is_active=True,
    )
    db_session.add_all([sup, prod])
    db_session.flush()
    var = Variant(
        product_id=prod.id,
        sku=f"EP-{uuid4().hex[:6]}",
        size="M",
        color="Emerald",
        price_minor=250000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add(var)
    db_session.flush()
    sv = SupplierVariant(
        supplier_id=sup.id,
        variant_id=var.id,
        supplier_cost_minor=150000,
        active=True,
    )
    db_session.add(sv)
    db_session.flush()
    db_session.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=physical, version=1))
    db_session.commit()
    return var


def _checkout_headers(client) -> dict[str, str]:
    sess = client.get("/api/v1/orders/checkout-session", headers={"Origin": "http://localhost:3000"})
    assert sess.status_code == 200, sess.text
    return {"Origin": "http://localhost:3000", "Idempotency-Key": f"ep-{uuid4().hex[:20]}"}


def _place_easypaisa_order(client, variant_id: int, email: str | None = None, phone: str = "03001234567"):
    hdrs = _checkout_headers(client)
    payload = {
        "customer_name": "Ayesha Khan",
        "customer_phone": phone,
        "customer_email": email or f"ayesha-{uuid4().hex[:6]}@example.com",
        "account_password": "Password123!",
        "shipping_address_line1": "House 12, Street 4, Gulberg",
        "shipping_city": "Lahore",
        "shipping_province": "Punjab",
        "payment_method": "easypaisa",
        "items": [{"variant_id": variant_id, "quantity": 1}],
    }
    return client.post("/api/v1/orders", json=payload, headers=hdrs)


def test_easypaisa_end_to_end_verification_antifraud_and_retention(admin_client, client, db_session):
    var = _seed_sellable_variant(db_session, physical=5)

    # 1. Disabled by default in capabilities
    cap_off = client.get("/api/v1/storefront/capabilities")
    assert cap_off.status_code == 200
    assert "easypaisa" not in cap_off.json()["payment_methods"]

    # Rejects EasyPaisa order while disabled
    r_disabled = _place_easypaisa_order(client, var.id)
    assert r_disabled.status_code == 400
    assert "unavailable" in r_disabled.text.lower()

    # 2. Admin cannot enable EasyPaisa with invalid phone
    cur_settings = admin_client.get("/api/v1/admin/settings").json()
    bad_upd = admin_client.put(
        "/api/v1/admin/settings",
        json={
            "expected_version": cur_settings["version"],
            "easypaisa_enabled": True,
            "easypaisa_account_title": "Syed Najam",
            "easypaisa_account_number": "12345",
        },
    )
    assert bad_upd.status_code == 400

    # Enable EasyPaisa with valid 03XXXXXXXXX number
    good_upd = admin_client.put(
        "/api/v1/admin/settings",
        json={
            "expected_version": cur_settings["version"],
            "easypaisa_enabled": True,
            "easypaisa_account_title": "Syed Najam",
            "easypaisa_account_number": "0301-9876543",
            "easypaisa_verification_eta": "2–3 hours",
        },
    )
    assert good_upd.status_code == 200, good_upd.text
    assert good_upd.json()["easypaisa_account_number"] == "03019876543"

    cap_on = client.get("/api/v1/storefront/capabilities")
    assert "easypaisa" in cap_on.json()["payment_methods"]
    pub_settings = client.get("/api/v1/store/settings").json()
    assert pub_settings["easypaisa_enabled"] is True
    assert pub_settings["easypaisa_account_title"] == "Syed Najam"
    assert pub_settings["easypaisa_account_number"] == "03019876543"

    # 3. Place EasyPaisa order & upload WebP screenshot + TID + sender details
    r_ord1 = _place_easypaisa_order(client, var.id)
    assert r_ord1.status_code == 201, r_ord1.text
    ord1 = r_ord1.json()
    assert ord1["payment_method"] == "easypaisa"
    assert ord1["payment_status"] == "pending"
    assert ord1["order_status"] == "placed"
    assert ord1["payment_account_title_snapshot"] == "Syed Najam"
    assert ord1["payment_account_number_snapshot"] == "03019876543"

    webp_bytes = _make_image_bytes("WEBP", (12, 99, 66))
    r_up1 = client.post(
        f"/api/v1/orders/{ord1['order_number']}/receipt-file",
        headers={"Origin": "http://localhost:3000"},
        files={"file": ("ep-proof.webp", webp_bytes, "image/webp")},
        data={
            "bank_reference": "TID-88776655",
            "sender_name": "Ayesha Khan",
            "sender_account": "03001234567",
            "sender_note": "Paid in full",
        },
    )
    assert r_up1.status_code == 200, r_up1.text
    rec1 = r_up1.json()["receipts"][0]
    assert rec1["bank_reference"] == "TID-88776655"
    assert rec1["sender_name"] == "Ayesha Khan"
    assert rec1["sender_account"] == "03001234567"
    assert rec1["evidence_expires_at"] is not None

    # 4. Dispatch is strictly blocked before payment verification
    r_disp_early = admin_client.post(
        f"/api/v1/admin/orders/{ord1['id']}/dispatch",
        json={"courier_code": "manual", "tracking_number": "TRK-EARLY-1"},
    )
    assert r_disp_early.status_code in (400, 409)

    # 5. Anti-fraud: second order reusing same TID & screenshot triggers alerts
    r_ord2 = _place_easypaisa_order(client, var.id, phone="03007654321")
    assert r_ord2.status_code == 201
    ord2 = r_ord2.json()
    r_up2 = client.post(
        f"/api/v1/orders/{ord2['order_number']}/receipt-file",
        headers={"Origin": "http://localhost:3000"},
        files={"file": ("ep-proof.webp", webp_bytes, "image/webp")},
        data={
            "bank_reference": "tid-88776655",
            "sender_name": "Test Reuse",
            "sender_account": "03009998887",
        },
    )
    assert r_up2.status_code == 200

    detail2 = admin_client.get(f"/api/v1/admin/orders/{ord2['id']}")
    assert detail2.status_code == 200
    alert_kinds = {a["kind"] for a in detail2.json()["payment_fraud_alerts"]}
    assert "duplicate_tid" in alert_kinds
    assert "duplicate_screenshot" in alert_kinds

    # 6. Admin verifies Order 1 & confirms order atomically -> ready to dispatch with COD=0
    r_ver = admin_client.post(f"/api/v1/admin/orders/{ord1['id']}/verify-payment?confirm_order=true")
    assert r_ver.status_code == 200, r_ver.text
    assert r_ver.json()["payment_status"] == "verified"
    assert r_ver.json()["order_status"] == "confirmed"

    r_disp = admin_client.post(
        f"/api/v1/admin/orders/{ord1['id']}/dispatch",
        json={"courier_code": "manual", "tracking_number": "TRK-EP-1001"},
    )
    assert r_disp.status_code in (200, 201), r_disp.text
    assert r_disp.json()["cod_amount_minor"] == 0

    # Financial report includes verified EasyPaisa in bank_customer_payments_minor
    fin = get_financial_summary(db_session)
    assert fin["bank_customer_payments_minor"] >= ord1["total"]["minor"]

    # 7. Admin rejects Order 2: first request_reupload, then cancel_order (releases stock)
    r_reup = admin_client.post(
        f"/api/v1/admin/orders/{ord2['id']}/reject-payment",
        json={"action": "request_reupload", "reason": "Duplicate screenshot, upload original."},
    )
    assert r_reup.status_code == 200
    assert r_reup.json()["payment_review_status"] == "required"
    assert r_reup.json()["order_status"] == "placed"

    r_cancel = admin_client.post(
        f"/api/v1/admin/orders/{ord2['id']}/reject-payment",
        json={"action": "cancel_order", "reason": "Unpaid duplicate TID."},
    )
    assert r_cancel.status_code == 200
    assert r_cancel.json()["payment_status"] == "failed"
    assert r_cancel.json()["order_status"] == "cancelled"

    # 8. 5-day retention worker purges expired binary & scrubs sender PII, keeps TID
    rec_row = db_session.get(PaymentReceipt, rec1["id"])
    rec_row.evidence_expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    db_session.commit()

    purged = purge_expired_payment_evidence(db_session)
    db_session.commit()
    assert purged == 1

    db_session.refresh(rec_row)
    assert rec_row.evidence_purged_at is not None
    assert rec_row.sender_name is None
    assert rec_row.sender_account is None
    assert rec_row.bank_reference == "TID-88776655"
    assert db_session.get(PrivatePaymentEvidence, rec_row.id) is None
