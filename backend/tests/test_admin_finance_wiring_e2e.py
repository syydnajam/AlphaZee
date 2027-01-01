"""End-to-end financial wiring tests across Coupons, Orders, Returns, RTO, Expenses, Overview & Reports."""

from __future__ import annotations

import uuid
from datetime import date

import pytest
from sqlalchemy.orm import Session

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.suppliers import Supplier, UserAccount

pytestmark = pytest.mark.usefixtures("configured_bank")


def _post_checkout(admin_client, payload):
    from app.services.checkout_attempts import checkout_cookie_name

    assert admin_client.get("/api/v1/orders/checkout-session").status_code == 200
    checkout_cookie = admin_client.cookies.get(checkout_cookie_name())
    assert checkout_cookie
    return admin_client.post(
        "/api/v1/orders",
        json=payload,
        headers={
            "Idempotency-Key": f"chk_{uuid.uuid4().hex}",
            "Cookie": f"{admin_client.headers['Cookie']}; {checkout_cookie_name()}={checkout_cookie}",
        },
    )


def _seed_catalog_item(db: Session, *, price_minor: int = 200_000, cost_minor: int = 100_000, on_hand: int = 20):
    suffix = uuid.uuid4().hex[:6]
    owner = UserAccount(auth_subject=f"auth0|fin-{suffix}", display_name="Syed Najam", is_active=True)
    db.add(owner)
    db.flush()

    col = Collection(id=f"col-fin-{suffix}", slug=f"col-fin-{suffix}", name="Fin Collection", is_active=True, display_order=1)
    db.add(col)
    db.flush()

    sup = Supplier(name=f"Fin Supplier {suffix}", slug=f"fin-sup-{suffix}", status="active")
    db.add(sup)
    db.flush()

    prod = Product(
        id=f"prod-fin-{suffix}",
        slug=f"prod-fin-{suffix}",
        title="Fin Test Coat",
        status="published",
        is_active=True,
        collection_id=col.id,
        vendor_id=sup.id,
        stock_management_source="vendor_managed",
    )
    db.add(prod)
    db.flush()

    var = Variant(
        product_id=prod.id,
        sku=f"FIN-{suffix}",
        size="M",
        color="Black",
        price_minor=price_minor,
        availability=AvailabilityStatus.AVAILABLE,
        is_active=True,
    )
    db.add(var)
    db.flush()

    sv = SupplierVariant(supplier_id=sup.id, variant_id=var.id, supplier_cost_minor=cost_minor, active=True)
    db.add(sv)
    db.flush()

    bal = InventoryBalance(supplier_variant_id=sv.id, on_hand=on_hand, version=1)
    db.add(bal)
    db.commit()
    return var, sv


def test_coupon_cancel_release_and_patch(admin_client, db_session: Session):
    var, _ = _seed_catalog_item(db_session, price_minor=200_000, cost_minor=100_000, on_hand=10)
    code = f"SAVE20_{uuid.uuid4().hex[:4].upper()}"

    res_cpn = admin_client.post(
        "/api/v1/admin/coupons",
        json={
            "code": code,
            "discount_type": "percentage",
            "discount_value": 20,
            "min_subtotal_minor": 100_000,
            "max_discount_minor": 50_000,
            "usage_limit": 5,
            "is_active": True,
        },
    )
    assert res_cpn.status_code == 201, res_cpn.text
    cpn_id = res_cpn.json()["id"]

    # Place COD order using coupon (20% of 200,000 = 40,000 discount)
    res_ord = _post_checkout(
        admin_client,
        {
            "customer_name": "Cancel Promo User",
            "customer_phone": "03001112233",
            "shipping_address_line1": "House 1 Street 2",
            "shipping_city": "Lahore",
            "shipping_province": "Punjab",
            "payment_method": "cod",
            "coupon_code": code,
            "items": [{"variant_id": var.id, "quantity": 1}],
        },
    )
    assert res_ord.status_code == 201, res_ord.text
    ord_data = res_ord.json().get("order", res_ord.json())
    ord_id = ord_data["id"]
    assert ord_data["discount_amount"]["minor"] == 40_000

    # Verify times_used == 1 and booked_discount_minor == 40_000
    cpns = admin_client.get("/api/v1/admin/coupons").json()
    target = next(c for c in cpns if c["id"] == cpn_id)
    assert target["times_used"] == 1
    assert target["booked_orders_count"] == 1
    assert target["booked_discount_minor"] == 40_000

    # Cancel order -> releases times_used back to 0, booked_orders_count becomes 0, cancelled_orders_count == 1
    res_cancel = admin_client.post(f"/api/v1/admin/orders/{ord_id}/cancel")
    assert res_cancel.status_code == 200, res_cancel.text

    cpns_after = admin_client.get("/api/v1/admin/coupons").json()
    target_after = next(c for c in cpns_after if c["id"] == cpn_id)
    assert target_after["times_used"] == 0
    assert target_after["booked_orders_count"] == 0
    assert target_after["cancelled_orders_count"] == 1

    # Pause coupon via PATCH
    res_patch = admin_client.patch(f"/api/v1/admin/coupons/{cpn_id}", json={"is_active": False})
    assert res_patch.status_code == 200
    assert res_patch.json()["is_active"] is False


def test_full_wiring_delivery_return_rto_and_expense_patch(admin_client, db_session: Session):
    var, _ = _seed_catalog_item(db_session, price_minor=200_000, cost_minor=100_000, on_hand=20)
    code = f"E2E10_{uuid.uuid4().hex[:4].upper()}"
    assert admin_client.post(
        "/api/v1/admin/coupons",
        json={
            "code": code,
            "discount_type": "percentage",
            "discount_value": 10,
            "min_subtotal_minor": 0,
            "is_active": True,
        },
    ).status_code == 201

    # 1. Delivered order (qty 2 -> subtotal 400,000, discount 40,000, COGS 200,000)
    r1 = _post_checkout(
        admin_client,
        {
            "customer_name": "Delivered Buyer",
            "customer_phone": "03004445566",
            "shipping_address_line1": "Flat 4 Clifton",
            "shipping_city": "Karachi",
            "shipping_province": "Sindh",
            "payment_method": "cod",
            "coupon_code": code,
            "utm_source": "meta_ads",
            "items": [{"variant_id": var.id, "quantity": 2}],
        },
    )
    assert r1.status_code == 201, r1.text
    ord1 = r1.json().get("order", r1.json())
    ord1_id = ord1["id"]
    line1_id = ord1["lines"][0]["id"]
    shipping_fee_1 = ord1["shipping_fee"]["minor"]
    total_1 = ord1["total"]["minor"]
    assert ord1["discount_amount"]["minor"] == 40_000

    assert admin_client.post(f"/api/v1/admin/orders/{ord1_id}/confirm-supplier", json={}).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/orders/{ord1_id}/dispatch",
        json={"courier_code": "trax", "tracking_number": f"TRK1-{uuid.uuid4().hex[:6]}", "shipping_cost_minor": 15_000},
    ).status_code == 201
    assert admin_client.post(f"/api/v1/admin/orders/{ord1_id}/deliver").status_code == 200

    # Partial return of 1 unit (prorated net merchandise = (400,000 - 40,000) / 2 = 180,000)
    from app.services.returns import create_return_request
    ret_obj = create_return_request(
        db_session,
        order_id=uuid.UUID(ord1_id),
        order_line_id=uuid.UUID(line1_id),
        return_type="refund_bank_transfer",
        reason="size_too_small",
        quantity=1,
    )
    db_session.commit()
    ret_id = str(ret_obj.id)
    assert admin_client.post(f"/api/v1/admin/returns/{ret_id}/approve", json={}).status_code == 200
    assert admin_client.post(f"/api/v1/admin/returns/{ret_id}/receive", json={"received_quantity": 1}).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/returns/{ret_id}/inspect",
        json={"sellable_quantity": 1, "damaged_quantity": 0, "notes": "Mint condition"},
    ).status_code == 200
    assert admin_client.post(f"/api/v1/admin/returns/{ret_id}/complete", json={"should_restock": True}).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/returns/{ret_id}/refund-executions",
        json={"amount_minor": 180_000, "reference": f"REF-{uuid.uuid4().hex[:6]}", "channel": "bank_transfer"},
    ).status_code == 200

    # Verify /admin/returns enriched fields
    rets = admin_client.get("/api/v1/admin/returns").json()
    ret_row = next(r for r in rets if r["id"] == ret_id)
    assert ret_row["order_number"] == ord1["order_number"]
    assert ret_row["customer_name"] == "Delivered Buyer"
    assert ret_row["coupon_code_snapshot"] == code
    assert ret_row["line_gross_minor"] == 200_000
    assert ret_row["line_prorated_discount_minor"] == 20_000
    assert ret_row["eligible_merchandise_refund_minor"] == 180_000

    # 2. RTO order (qty 2 -> 1 sellable, 1 damaged write-off = 100,000)
    r2 = _post_checkout(
        admin_client,
        {
            "customer_name": "RTO Buyer",
            "customer_phone": "03007778899",
            "shipping_address_line1": "Street 9 Model Town",
            "shipping_city": "Lahore",
            "shipping_province": "Punjab",
            "payment_method": "cod",
            "coupon_code": code,
            "items": [{"variant_id": var.id, "quantity": 2}],
        },
    )
    assert r2.status_code == 201, r2.text
    ord2 = r2.json().get("order", r2.json())
    ord2_id = ord2["id"]
    line2_id = ord2["lines"][0]["id"]

    assert admin_client.post(f"/api/v1/admin/orders/{ord2_id}/confirm-supplier", json={}).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/orders/{ord2_id}/dispatch",
        json={"courier_code": "leopards", "tracking_number": f"TRK2-{uuid.uuid4().hex[:6]}", "shipping_cost_minor": 20_000},
    ).status_code == 201
    assert admin_client.post(
        f"/api/v1/admin/orders/{ord2_id}/rto",
        json={"reason": "Customer refused", "rto_courier_cost_minor": 18_000},
    ).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/orders/{ord2_id}/rto-received",
        json={"lines": [{"order_line_id": line2_id, "received_quantity": 2}]},
    ).status_code == 200
    assert admin_client.post(
        f"/api/v1/admin/orders/{ord2_id}/rto-inspect",
        json={"lines": [{"order_line_id": line2_id, "sellable_quantity": 1, "damaged_quantity": 1}], "notes": "1 torn"},
    ).status_code == 200

    # Verify OrderDetail == OrderEconomics on RTO order: -(20,000 + 18,000 + 100,000) = -138,000
    det2 = admin_client.get(f"/api/v1/admin/orders/{ord2_id}").json()
    econ2 = admin_client.get(f"/api/v1/admin/reports/orders?order_id={ord2_id}").json()["orders"][0]
    assert det2["estimated_contribution_minor"] == -138_000
    assert econ2["estimated_contribution_minor"] == -138_000
    assert det2["damaged_writeoff_minor"] == 100_000
    assert econ2["damaged_writeoff_minor"] == 100_000

    # 3. Record unpaid advertising expense, then mark paid via PATCH
    today_iso = date.today().isoformat()
    exp_res = admin_client.post(
        "/api/v1/admin/expenses",
        json={
            "idempotency_key": f"exp_{uuid.uuid4().hex[:8]}",
            "category": "advertising",
            "amount_minor": 50_000,
            "incurred_date": today_iso,
            "paid_date": None,
            "payee": "Meta Ads",
            "payment_method": "credit_card",
            "notes": "Launch campaign",
        },
    )
    assert exp_res.status_code == 201, exp_res.text
    exp_id = exp_res.json()["id"]

    exp_patch = admin_client.patch(
        f"/api/v1/admin/expenses/{exp_id}",
        json={"paid_date": today_iso, "payment_method": "bank_transfer", "reference": "META-001"},
    )
    assert exp_patch.status_code == 200
    assert exp_patch.json()["paid_date"] == today_iso

    # 4. Verify Period Report & Overview Dashboard & Orders filter
    rep = admin_client.get("/api/v1/admin/reports/period").json()
    assert rep["revenue"]["gross_sales_minor"] == 400_000
    assert rep["revenue"]["discounts_minor"] == 40_000
    assert rep["revenue"]["shipping_revenue_minor"] == shipping_fee_1
    assert rep["revenue"]["sales_reversals_minor"] == 180_000
    assert rep["revenue"]["net_revenue_minor"] == (400_000 - 40_000 + shipping_fee_1 - 180_000)
    assert rep["cogs"]["inventory_writeoffs_minor"] == 100_000
    assert rep["cogs"]["net_cogs_minor"] == (200_000 + 100_000 - 100_000)
    assert rep["freight"]["outbound_freight_minor"] == 35_000
    assert rep["freight"]["rto_freight_minor"] == 18_000
    assert rep["overhead"]["advertising_minor"] == 50_000
    assert rep["cash_reconciliation"]["business_expenses_paid_cash_or_bank_minor"] == 50_000
    assert rep["cash_reconciliation"]["refunds_paid_minor"] == 180_000
    assert rep["loss_breakdown"]["rto_outbound_freight_lost_minor"] == 20_000
    assert len(rep["coupon_breakdown"]) >= 1
    assert len(rep["daily_series"]) >= 1

    ov = admin_client.get("/api/v1/admin/overview/dashboard?preset=all_time").json()
    assert ov["kpis"]["delivered_net_sales_minor"] == rep["revenue"]["net_revenue_minor"]
    assert ov["kpis"]["delivered_discounts_minor"] == 40_000
    assert ov["kpis"]["operating_expenses_minor"] == rep["overhead"]["total_overhead_minor"]

    # Verify Orders coupon filter & summary
    ord_list = admin_client.get(f"/api/v1/admin/orders?coupon_code={code}").json()
    assert ord_list["total"] == 2
    assert ord_list["filtered_delivered_minor"] == total_1
    assert ord_list["filtered_rto_count"] == 1

    # Verify Marketing analytics date filter
    mkt = admin_client.get(f"/api/v1/admin/analytics/marketing?start_date={today_iso}&end_date={today_iso}").json()
    assert any(c["utm_source"] == "meta_ads" and c["delivered_orders_count"] >= 1 for c in mkt["channels"])
