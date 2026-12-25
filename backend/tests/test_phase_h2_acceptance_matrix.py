"""Phase H2 verification: audit acceptance matrix (cross-vendor isolation, multi-writer races, receipt access, inventory script)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import io
import json
import secrets
import threading
import uuid

from PIL import Image
import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session
from starlette.testclient import TestClient

from app.config import settings
from app.database import get_db
from app.dependencies.checkout import require_checkout_enabled
from app.dependencies.vendor_auth import vendor_cookie_name
from app.main import app
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import InventoryBalance, StockReservation, SupplierVariant
from app.models.orders import Order, OrderLine, PaymentReceipt
from app.models.shipments import Shipment
from app.models.supplier_finance import SupplierLedgerEntry
from app.models.suppliers import Supplier, SupplierMembership, UserAccount
from app.models.vendor_portal import VendorSession, VendorStockShortage, VendorUser
from app.queries.inventory import adjust_inventory
from app.services.orders import (
    CreateOrderDTO,
    OrderItemDTO,
    cancel_order,
    confirm_supplier_acceptance,
    place_order,
    record_payment_instructions_sent,
)
from app.services.shipments import ShipmentError, reconcile_legacy_stock, update_shipment_status
from app.services.vendor_portal import provision_vendor_user, report_vendor_shortage
from scripts.audit_hardening_inventory import collect_hardening_inventory


def _png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (24, 24), "#335577").save(buf, format="PNG")
    return buf.getvalue()


def _create_isolated_vendor(db_session, prefix: str):
    token = secrets.token_hex(4)
    col = db_session.get(Collection, "h2-shared-col")
    if not col:
        col = Collection(
            id="h2-shared-col",
            slug="h2-shared-col",
            name="H2 Col",
            is_active=True,
            display_order=1,
        )
        db_session.add(col)
        db_session.flush()

    sup = Supplier(
        id=uuid.uuid4(),
        name=f"{prefix} Shop {token}",
        slug=f"{prefix}-shop-{token}",
        status="active",
        supplier_type="external_vendor",
    )
    prod = Product(
        id=f"prod-{prefix}-{token}",
        slug=f"prod-{prefix}-{token}",
        title=f"{prefix} Kurta {token}",
        collection_id=col.id,
        vendor_id=sup.id,
        stock_management_source="vendor_managed",
        status="published",
        is_active=True,
    )
    db_session.add_all([sup, prod])
    db_session.flush()

    var = Variant(
        product_id=prod.id,
        sku=f"SKU-{prefix}-{token}",
        size="M",
        color="Blue",
        price_minor=150_000,
        is_active=True,
        availability=AvailabilityStatus.AVAILABLE,
    )
    db_session.add(var)
    db_session.flush()

    sv = SupplierVariant(
        supplier_id=sup.id,
        variant_id=var.id,
        supplier_cost_minor=90_000,
        active=True,
    )
    db_session.add(sv)
    db_session.flush()
    db_session.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=0, version=1))
    db_session.flush()
    adjust_inventory(
        db_session,
        supplier_variant_id=sv.id,
        actor_user_id=None,
        new_on_hand=12,
        reason="manual_count",
        expected_version=1,
    )

    uname = f"{prefix}_user_{token}"
    pwd = f"VendorPass_{token}_99"
    provision_vendor_user(db_session, sup.id, uname, pwd, allow_short_local=True)
    db_session.commit()
    return sup, var, sv, uname, pwd


def test_cross_vendor_portal_isolation(db_session):
    sup_a, var_a, _sv_a, user_a, pass_a = _create_isolated_vendor(db_session, "va")
    sup_b, var_b, sv_b, user_b, pass_b = _create_isolated_vendor(db_session, "vb")

    app.dependency_overrides[get_db] = lambda: db_session
    app.dependency_overrides[require_checkout_enabled] = lambda: None
    try:
        with TestClient(app, base_url="http://localhost:3000") as client_a, TestClient(
            app, base_url="http://localhost:3000"
        ) as client_b:
            login_a = client_a.post(
                "/api/v1/vendor/auth/login",
                json={"username": user_a, "password": pass_a},
                headers={"Origin": "http://localhost:3000"},
            )
            assert login_a.status_code == 200
            csrf_a = login_a.json()["csrf_token"]

            login_b = client_b.post(
                "/api/v1/vendor/auth/login",
                json={"username": user_b, "password": pass_b},
                headers={"Origin": "http://localhost:3000"},
            )
            assert login_b.status_code == 200

            # Vendor A stock list only contains Vendor A's variant
            stock_a = client_a.get("/api/v1/vendor/stock")
            assert stock_a.status_code == 200
            returned_ids_a = {item["variant_id"] for item in stock_a.json()["items"]}
            assert var_a.id in returned_ids_a
            assert var_b.id not in returned_ids_a

            # Vendor A cannot update count or report shortage on Vendor B's variant
            bad_count = client_a.post(
                f"/api/v1/vendor/stock/{var_b.id}/count",
                json={"counted_quantity": 0, "expected_version": 1, "reason": "inventory_count_correction"},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": csrf_a},
            )
            assert bad_count.status_code == 400

            bad_short = client_a.post(
                f"/api/v1/vendor/stock/{var_b.id}/shortage",
                json={"variant_id": var_b.id, "reported_count": 0, "note": "cross vendor attempt"},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": csrf_a},
            )
            assert bad_short.status_code == 400

            # Confirm Vendor B balance & shortages remain untouched
            bal_b = db_session.get(InventoryBalance, sv_b.id)
            assert bal_b.on_hand == 12
            assert db_session.scalar(
                select(VendorStockShortage.id).where(VendorStockShortage.vendor_id == sup_b.id)
            ) is None
    finally:
        app.dependency_overrides.clear()


def test_race_reconcile_legacy_shipment_vs_cancel_order(test_engine):
    token = secrets.token_hex(4)
    col_id = f"col-r1-{token}"
    prod_id = f"prod-r1-{token}"
    sup_id = uuid.uuid4()
    with Session(test_engine) as db:
        col = Collection(id=col_id, slug=col_id, name="R1", is_active=True, display_order=1)
        sup = Supplier(id=sup_id, name=f"R1 Sup {token}", slug=f"r1-sup-{token}", status="active", supplier_type="external_vendor")
        prod = Product(id=prod_id, slug=prod_id, title="R1 Item", collection_id=col_id, status="published", is_active=True)
        db.add_all([col, sup, prod])
        db.flush()
        var = Variant(product_id=prod.id, sku=f"SKU-R1-{token}", price_minor=100_000, is_active=True, availability=AvailabilityStatus.AVAILABLE)
        db.add(var)
        db.flush()
        sv = SupplierVariant(supplier_id=sup.id, variant_id=var.id, supplier_cost_minor=60_000, active=True)
        db.add(sv)
        db.flush()
        db.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=5, version=1))
        order = Order(
            order_number=f"AZ-H2R1-{token}",
            customer_name="SAMPLE Customer",
            customer_phone="03001112233",
            shipping_address_line1="Street 1",
            shipping_city="Lahore",
            shipping_province="Punjab",
            payment_method="cod",
            payment_status="pending",
            order_status="dispatched",
            subtotal_minor=100_000,
            shipping_fee_minor=0,
            discount_amount_minor=0,
            total_minor=100_000,
        )
        db.add(order)
        db.flush()
        line = OrderLine(
            order_id=order.id,
            variant_id=var.id,
            product_title_snapshot="R1 Item",
            variant_sku_snapshot=var.sku,
            unit_price_minor=100_000,
            unit_cost_minor=60_000,
            quantity=1,
            line_total_minor=100_000,
        )
        db.add(line)
        db.flush()
        res = StockReservation(
            supplier_variant_id=sv.id,
            order_line_id=line.id,
            quantity=1,
            stage="dispatched",
            legacy_stock_hold=True,
        )
        db.add(res)
        db.flush()
        shipment = Shipment(
            order_id=order.id,
            courier_code="manual",
            tracking_number=f"TRK-{token}",
            status="dispatched",
            cod_amount_minor=100_000,
            cod_remittance_status="pending_remittance",
            stock_reconciliation_status="legacy_review",
        )
        db.add(shipment)
        db.commit()
        order_id, shipment_id, res_id, sv_id = order.id, shipment.id, res.id, sv.id

    try:
        barrier = threading.Barrier(2)

        def do_reconcile():
            with Session(test_engine) as db:
                barrier.wait(timeout=10)
                try:
                    reconcile_legacy_stock(
                        db,
                        shipment_id=shipment_id,
                        decisions={res_id: (True, None)},
                        note="SAMPLE legacy verified",
                        actor_user_id=None,
                    )
                    db.commit()
                    return "reconciled"
                except ShipmentError:
                    db.rollback()
                    return "reconcile_rejected"

        def do_cancel():
            with Session(test_engine) as db:
                barrier.wait(timeout=10)
                try:
                    cancel_order(db, order_id=order_id)
                    db.commit()
                    return "cancelled"
                except ValueError:
                    db.rollback()
                    return "cancel_rejected"

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(do_reconcile)
            f2 = pool.submit(do_cancel)
            o1, o2 = f1.result(timeout=15), f2.result(timeout=15)

        assert {o1, o2} <= {"reconciled", "reconcile_rejected", "cancelled", "cancel_rejected"}
        with Session(test_engine) as verify_db:
            final_ship = verify_db.get(Shipment, shipment_id)
            final_res = verify_db.get(StockReservation, res_id)
            final_order = verify_db.get(Order, order_id)
            if final_order.order_status == "cancelled":
                assert final_res.stage == "cancelled"
            if final_ship.stock_reconciliation_status == "resolved":
                assert final_res.legacy_stock_hold is False
    finally:
        with Session(test_engine) as cleanup_db:
            cleanup_db.execute(text("DELETE FROM shipment_allocations WHERE shipment_id = :sid"), {"sid": shipment_id})
            cleanup_db.execute(text("DELETE FROM shipments WHERE id = :sid"), {"sid": shipment_id})
            cleanup_db.execute(text("DELETE FROM stock_reservations WHERE id = :rid"), {"rid": res_id})
            cleanup_db.execute(text("DELETE FROM order_lines WHERE order_id = :oid"), {"oid": order_id})
            cleanup_db.execute(text("DELETE FROM orders WHERE id = :oid"), {"oid": order_id})
            cleanup_db.execute(text("DELETE FROM inventory_balances WHERE supplier_variant_id = :svid"), {"svid": sv_id})
            cleanup_db.execute(text("DELETE FROM supplier_variants WHERE id = :svid"), {"svid": sv_id})
            cleanup_db.execute(text("DELETE FROM variants WHERE product_id = :pid"), {"pid": prod_id})
            cleanup_db.execute(text("DELETE FROM products WHERE id = :pid"), {"pid": prod_id})
            cleanup_db.execute(text("DELETE FROM collections WHERE id = :cid"), {"cid": col_id})
            cleanup_db.execute(text("DELETE FROM suppliers WHERE id = :supid"), {"supid": sup_id})
            cleanup_db.commit()


def test_race_vendor_shortage_vs_checkout_order_placement(test_engine):
    token = secrets.token_hex(4)
    col_id = f"col-r2-{token}"
    prod_id = f"prod-r2-{token}"
    sup_id = uuid.uuid4()
    with Session(test_engine) as db:
        col = Collection(id=col_id, slug=col_id, name="R2", is_active=True, display_order=1)
        sup = Supplier(id=sup_id, name=f"R2 Sup {token}", slug=f"r2-sup-{token}", status="active", supplier_type="external_vendor")
        prod = Product(
            id=prod_id,
            slug=prod_id,
            title="R2 Item",
            collection_id=col_id,
            vendor_id=sup.id,
            stock_management_source="vendor_managed",
            status="published",
            is_active=True,
        )
        db.add_all([col, sup, prod])
        db.flush()
        var = Variant(product_id=prod.id, sku=f"SKU-R2-{token}", price_minor=120_000, is_active=True, availability=AvailabilityStatus.AVAILABLE)
        db.add(var)
        db.flush()
        sv = SupplierVariant(supplier_id=sup.id, variant_id=var.id, supplier_cost_minor=70_000, active=True)
        db.add(sv)
        db.flush()
        db.add(InventoryBalance(supplier_variant_id=sv.id, on_hand=1, version=1))
        vu = provision_vendor_user(db, sup.id, f"r2_vendor_{token}", f"PassR2_{token}", allow_short_local=True)
        db.commit()
        var_id, sv_id, vu_id, u_id = var.id, sv.id, vu.id, vu.user_id

    placed_order_ids: list[uuid.UUID] = []
    try:
        barrier = threading.Barrier(2)

        def run_shortage():
            with Session(test_engine) as db:
                vendor_user = db.get(VendorUser, vu_id)
                barrier.wait(timeout=10)
                report_vendor_shortage(
                    db,
                    vendor_id=sup_id,
                    vendor_user=vendor_user,
                    variant_id=var_id,
                    reported_count=0,
                    note="Item damaged in rack",
                )
                db.commit()
                return "shortage_reported"

        def run_checkout():
            with Session(test_engine) as db:
                barrier.wait(timeout=10)
                try:
                    order = place_order(
                        db,
                        CreateOrderDTO(
                            customer_name="SAMPLE Buyer",
                            customer_phone="03005556677",
                            shipping_address_line1="Street 2",
                            shipping_city="Lahore",
                            shipping_province="Punjab",
                            payment_method="cod",
                            items=[OrderItemDTO(variant_id=var_id, quantity=1)],
                        ),
                    )
                    placed_order_ids.append(order.id)
                    db.commit()
                    return "ordered"
                except Exception as err:
                    db.rollback()
                    return f"rejected:{type(err).__name__}"

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(run_shortage)
            f2 = pool.submit(run_checkout)
            res1, res2 = f1.result(timeout=15), f2.result(timeout=15)

        assert res1 == "shortage_reported"
        assert res2 in ("ordered", "rejected:InsufficientStockError")

        # Subsequent checkout after shortage is committed MUST always be blocked
        with Session(test_engine) as db2:
            with pytest.raises(Exception, match="shortage"):
                place_order(
                    db2,
                    CreateOrderDTO(
                        customer_name="SAMPLE Buyer 2",
                        customer_phone="03005556678",
                        shipping_address_line1="Street 2",
                        shipping_city="Lahore",
                        shipping_province="Punjab",
                        payment_method="cod",
                        items=[OrderItemDTO(variant_id=var_id, quantity=1)],
                    ),
                )
    finally:
        with Session(test_engine) as cleanup_db:
            for oid in placed_order_ids:
                cleanup_db.execute(
                    text("DELETE FROM stock_reservations WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id = :oid)"),
                    {"oid": oid},
                )
                cleanup_db.execute(text("DELETE FROM order_lines WHERE order_id = :oid"), {"oid": oid})
                cleanup_db.execute(text("DELETE FROM orders WHERE id = :oid"), {"oid": oid})
            cleanup_db.execute(text("DELETE FROM vendor_stock_shortages WHERE vendor_id = :supid"), {"supid": sup_id})
            cleanup_db.execute(text("DELETE FROM supplier_memberships WHERE supplier_id = :supid"), {"supid": sup_id})
            cleanup_db.execute(text("DELETE FROM vendor_users WHERE id = :vuid"), {"vuid": vu_id})
            cleanup_db.execute(text("DELETE FROM inventory_balances WHERE supplier_variant_id = :svid"), {"svid": sv_id})
            cleanup_db.execute(text("DELETE FROM supplier_variants WHERE id = :svid"), {"svid": sv_id})
            cleanup_db.execute(text("DELETE FROM variants WHERE product_id = :pid"), {"pid": prod_id})
            cleanup_db.execute(text("DELETE FROM products WHERE id = :pid"), {"pid": prod_id})
            cleanup_db.execute(text("DELETE FROM collections WHERE id = :cid"), {"cid": col_id})
            cleanup_db.execute(text("DELETE FROM suppliers WHERE id = :supid"), {"supid": sup_id})
            cleanup_db.execute(text("DELETE FROM user_accounts WHERE id = :uid"), {"uid": u_id})
            cleanup_db.commit()


def test_unauthorized_customer_cannot_read_other_customers_private_receipt(
    client, db_session, admin_client, configured_bank, monkeypatch
):
    from app.config import settings
    monkeypatch.setattr(settings, "legacy_public_order_tracking_enabled", True)
    from tests.test_api_orders import _create_catalog_item

    item = _create_catalog_item(db_session, on_hand=5)
    base_payload = {
        "customer_phone": "03001234567",
        "shipping_address_line1": "Street 1",
        "shipping_city": "Lahore",
        "shipping_province": "Punjab",
        "payment_method": "bank_transfer",
        "items": [{"variant_id": item["variant"].id, "quantity": 1}],
    }

    with TestClient(app, base_url="http://localhost:3000") as buyer_a, TestClient(
        app, base_url="http://localhost:3000"
    ) as buyer_b:
        assert buyer_a.get("/api/v1/orders/checkout-session").status_code == 200
        res_a = buyer_a.post(
            "/api/v1/orders",
            json={**base_payload, "customer_name": "Buyer A"},
            headers={"Origin": "http://localhost:3000", "Idempotency-Key": f"chk_{uuid.uuid4().hex}"},
        )
        assert res_a.status_code == 201
        order_a = res_a.json()
        order_a_num = order_a["order_number"]

        owner = UserAccount(auth_subject=f"h2-owner-{uuid.uuid4().hex}", display_name="H2 Owner")
        db_session.add(owner)
        db_session.flush()
        confirm_supplier_acceptance(db_session, order_id=uuid.UUID(order_a["id"]))
        record_payment_instructions_sent(
            db_session,
            order_id=uuid.UUID(order_a["id"]),
            actor_user_id=owner.id,
            channel="whatsapp",
            reference="WA-H2-1",
        )
        db_session.commit()

        proof = buyer_a.post(
            f"/api/v1/orders/{order_a_num}/receipt-file",
            files={"file": ("proof.png", _png_bytes(), "image/png")},
            data={"bank_reference": "H2-PROOF-A"},
            headers={"Origin": "http://localhost:3000"},
        )
        assert proof.status_code == 200
        evidence_url = proof.json()["receipts"][0]["receipt_image_url"]

        # Buyer B creates their own separate order session
        assert buyer_b.get("/api/v1/orders/checkout-session").status_code == 200
        res_b = buyer_b.post(
            "/api/v1/orders",
            json={**base_payload, "customer_name": "Buyer B"},
            headers={"Origin": "http://localhost:3000", "Idempotency-Key": f"chk_{uuid.uuid4().hex}"},
        )
        assert res_b.status_code == 201

        # Buyer A can read their own evidence; Buyer B gets 404 (denied)
        assert buyer_a.get(evidence_url).status_code == 200
        assert buyer_b.get(evidence_url).status_code == 404
        assert buyer_b.get(f"/api/v1/orders/{order_a_num}").status_code == 404


def test_hardening_inventory_audit_reports_counts_without_pii(db_session):
    old_ts = datetime.now(timezone.utc) - timedelta(days=10)
    sup = Supplier(
        id=uuid.uuid4(),
        name="Audit Sup",
        slug=f"audit-sup-{secrets.token_hex(4)}",
        status="active",
        supplier_type="external_vendor",
    )
    order = Order(
        order_number=f"AZ-AUDIT-{secrets.token_hex(4)}",
        customer_name="SECRET PII NAME",
        customer_phone="03009998877",
        shipping_address_line1="Secret Address 123",
        shipping_city="Lahore",
        shipping_province="Punjab",
        payment_method="bank_transfer",
        payment_status="pending",
        order_status="placed",
        placed_at=old_ts,
        subtotal_minor=50_000,
        discount_amount_minor=5_000,
        shipping_fee_minor=20_000,
        shipping_rule_snapshot={"flat_fee_minor": 20_000},
        total_minor=65_000,
    )
    db_session.add_all([sup, order])
    db_session.flush()

    db_session.add(
        PaymentReceipt(
            order_id=order.id,
            receipt_image_url="https://legacy.cdn.example.com/private/img.jpg?token=SUPERSECRET",
            bank_reference="LEGACY-1",
        )
    )
    db_session.add(
        SupplierLedgerEntry(
            supplier_id=sup.id,
            entry_type="payment",
            amount_minor=10_000,
            direction="debit",
            reference="DUP-REF",
            effective_date=date(2026, 11, 1),
            status="posted",
            legacy_duplicate_reference=True,
        )
    )
    db_session.flush()

    report = collect_hardening_inventory(db_session, stale_days=3)
    serialized = json.dumps(report)
    assert report["receipts"]["external_legacy_count"] >= 1
    assert report["receipts"]["external_host_counts"].get("legacy.cdn.example.com", 0) >= 1
    assert report["finance"]["legacy_duplicate_cash_entries"] >= 1
    assert report["finance"]["unclassified_shipping_discount_orders"] >= 1
    assert report["orders_and_stock"]["stale_unconfirmed_bank_orders"] >= 1
    assert "SUPERSECRET" not in serialized
    assert "03009998877" not in serialized
    assert "SECRET PII NAME" not in serialized

