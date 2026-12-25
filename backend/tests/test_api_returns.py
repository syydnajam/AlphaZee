"""
test_api_returns.py — Integration and API tests for customer returns, size exchanges, bank refunds, and restocks.
"""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.finance import RefundExecution
from app.models.inventory import InventoryBalance, StockEvent, SupplierVariant
from app.models.orders import Order, OrderLine
from app.models.returns import OrderReturn
from app.models.suppliers import Supplier, UserAccount
from app.schemas.returns import RefundAdjustmentRequest
from app.services.orders import CreateOrderDTO, OrderItemDTO, place_order, confirm_supplier_acceptance, deliver_order
from app.services.shipments import create_shipment
from app.services.finance import FinanceError, record_refund_execution
from app.services.returns import (
    approve_return_request,
    complete_return_and_restock,
    create_return_request,
    reject_return_request,
    receive_return_items,
    inspect_return_items,
)


@pytest.fixture
def setup_order_with_stock(db_session: Session):
    col_id = f"ret-col-{uuid.uuid4().hex[:6]}"
    col = Collection(id=col_id, name="Returns Collection", slug=col_id)
    db_session.add(col)
    db_session.flush()

    prod = Product(id=f"prod-ret-{uuid.uuid4().hex[:6]}", title="Exchange Hoodie", slug=f"exchange-hoodie-{uuid.uuid4().hex[:6]}", collection_id=col.id)
    db_session.add(prod)
    db_session.flush()

    var_m = Variant(product_id=prod.id, sku=f"SKU-HOODIE-M-{uuid.uuid4().hex[:6]}", size="M", color="Black", price_minor=300000, availability=AvailabilityStatus.AVAILABLE, is_active=True)
    var_l = Variant(product_id=prod.id, sku=f"SKU-HOODIE-L-{uuid.uuid4().hex[:6]}", size="L", color="Black", price_minor=300000, availability=AvailabilityStatus.AVAILABLE, is_active=True)
    db_session.add_all([var_m, var_l])
    db_session.flush()

    supp = Supplier(name=f"Return Vendor {uuid.uuid4().hex[:6]}", slug=f"ret-vendor-{uuid.uuid4().hex[:6]}", status="active")
    db_session.add(supp)
    db_session.flush()

    sv_m = SupplierVariant(supplier_id=supp.id, variant_id=var_m.id, supplier_cost_minor=150000, active=True)
    sv_l = SupplierVariant(supplier_id=supp.id, variant_id=var_l.id, supplier_cost_minor=150000, active=True)
    db_session.add_all([sv_m, sv_l])
    db_session.flush()

    bal_m = InventoryBalance(supplier_variant_id=sv_m.id, on_hand=10, version=1)
    bal_l = InventoryBalance(supplier_variant_id=sv_l.id, on_hand=10, version=1)
    db_session.add_all([bal_m, bal_l])
    db_session.flush()

    order = place_order(
        db_session,
        CreateOrderDTO(
            customer_name="Hamza Khan",
            customer_phone="03001234567",
            shipping_address_line1="Gulberg III",
            shipping_city="Lahore",
            shipping_province="Punjab",
            payment_method="cod",
            items=[OrderItemDTO(variant_id=var_m.id, quantity=2)],
        ),
    )
    db_session.flush()

    confirm_supplier_acceptance(db_session, order_id=order.id)
    create_shipment(db_session, order_id=order.id, courier_code='manual',
                    tracking_number=f'RET-{uuid.uuid4().hex[:8]}')
    deliver_order(db_session, order_id=order.id)

    return {
        "order": order,
        "line": order.lines[0],
        "variant_m": var_m,
        "variant_l": var_l,
        "supplier_variant_m": sv_m,
        "balance_m": bal_m,
    }


@pytest.mark.parametrize('operation', ['execution', 'shipping'])
def test_parallel_refunds_on_different_returns_respect_shared_ceiling(test_engine, operation):
    suffix = uuid.uuid4().hex
    collection_id = f'refund-race-{suffix}'
    product_id = f'refund-race-product-{suffix}'
    with Session(test_engine) as db:
        reviewer = UserAccount(auth_subject=f'sample-refund-{suffix}')
        db.add(reviewer)
        db.add(Collection(id=collection_id, name='SAMPLE Refund Race', slug=collection_id, is_active=False))
        db.flush()
        db.add(Product(id=product_id, title='SAMPLE Refund Race', slug=product_id, collection_id=collection_id))
        db.flush()
        variant = Variant(product_id=product_id, sku=f'SAMPLE-{suffix}', price_minor=300000)
        order = Order(order_number=f'AZ-REFUND-{suffix[:12]}', customer_name='SAMPLE Refund Race',
                      customer_phone='03001112222', shipping_address_line1='SAMPLE Street',
                      shipping_city='Lahore', shipping_province='Punjab', payment_method='cod',
                      payment_status='verified', order_status='delivered', subtotal_minor=600000,
                      total_minor=400000, discount_amount_minor=200000)
        db.add_all([variant, order])
        if operation == 'shipping':
            order.shipping_fee_minor = 20000
            order.total_minor += 20000
            order.shipping_rule_snapshot = {'shipping_discount_minor': 0}
        db.flush()
        reviewer_id = reviewer.id
        order_id = order.id
        line = OrderLine(order_id=order_id, variant_id=variant.id, product_title_snapshot='SAMPLE Refund Race',
                         variant_sku_snapshot=variant.sku, quantity=2, unit_price_minor=300000,
                         line_total_minor=600000)
        db.add(line)
        db.flush()
        returns = [create_return_request(db, order_id=order_id, order_line_id=line.id,
                                        quantity=1, return_type='refund_bank_transfer',
                                        reason='damaged_defective') for _ in range(2)]
        if operation == 'execution':
            for entry in returns:
                # Legacy or imported data may have approved more than the customer paid.
                entry.status = 'completed'
                entry.refund_amount_minor = 300000
        returns_ids = [entry.id for entry in returns]
        db.commit()

    start = Barrier(2)

    def pay(return_id):
        with Session(test_engine) as db:
            start.wait(timeout=10)
            try:
                if operation == 'execution':
                    record_refund_execution(db, return_id=return_id, amount_minor=300000,
                                            reference=f'SAMPLE-{return_id}', channel='bank_transfer')
                else:
                    approve_return_request(db, return_id=return_id, refund_amount_minor=0,
                        refund_adjustment=RefundAdjustmentRequest(kind='shipping', amount_minor=15000,
                                                                  reason='SAMPLE shipping reimbursement'),
                        actor_user_id=reviewer_id)
                db.commit()
                return 'recorded'
            except (FinanceError, ValueError) as error:
                assert ('original order total' if operation == 'execution' else 'shipping paid') in str(error)
                return 'rejected'

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(pay, return_id) for return_id in returns_ids]
            assert sorted(future.result(timeout=20) for future in pending) == ['recorded', 'rejected']
        with Session(test_engine) as db:
            if operation == 'execution':
                amounts = db.scalars(select(RefundExecution.amount_minor)
                                     .where(RefundExecution.return_id.in_(returns_ids))).all()
                assert amounts == [300000]
            else:
                refunds = db.scalars(select(OrderReturn).where(OrderReturn.id.in_(returns_ids))).all()
                assert sorted(refund.status for refund in refunds) == ['approved', 'requested']
                assert [refund.refund_adjustment_minor for refund in refunds if refund.status == 'approved'] == [15000]
    finally:
        with Session(test_engine) as db:
            db.execute(delete(RefundExecution).where(RefundExecution.return_id.in_(returns_ids)))
            db.execute(delete(Order).where(Order.id == order_id))
            db.execute(delete(UserAccount).where(UserAccount.id == reviewer_id))
            db.execute(delete(Variant).where(Variant.product_id == product_id))
            db.execute(delete(Product).where(Product.id == product_id))
            db.execute(delete(Collection).where(Collection.id == collection_id))
            db.commit()


def test_return_lifecycle_and_restock(db_session: Session, setup_order_with_stock):
    data = setup_order_with_stock
    order = data["order"]
    line = data["line"]
    sv_m = data["supplier_variant_m"]
    bal_m = data["balance_m"]

    # 1. Customer creates a return request for delivered goods.
    ret = create_return_request(
        db_session,
        order_id=order.id,
        order_line_id=line.id,
        customer_phone=order.customer_phone,
        return_type="refund_bank_transfer",
        reason="size_too_small",
        customer_notes="Please exchange with size L",
        exchange_variant_id=data["variant_l"].id,
        quantity=2,
    )
    db_session.flush()
    assert ret.status == "requested"
    assert ret.return_type == "refund_bank_transfer"

    # 2. Admin approves return
    app_ret = approve_return_request(db_session, return_id=ret.id)
    assert app_ret.status == "approved"

    # Initial on hand before restock
    initial_on_hand = bal_m.on_hand

    # 3. Receipt is quarantined; only inspection restores sellable units.
    receive_return_items(db_session, return_id=ret.id, received_quantity=2)
    inspect_return_items(db_session, return_id=ret.id, sellable_quantity=2, damaged_quantity=0)
    comp_ret = complete_return_and_restock(
        db_session,
        return_id=ret.id,
        refund_reference="EXCHANGE-SENT-01",
        should_restock=True,
    )
    assert comp_ret.status == "completed"
    assert comp_ret.refund_reference is None
    assert comp_ret.restocked_at is not None

    # Check inventory balance updated
    db_session.refresh(bal_m)
    assert bal_m.on_hand == initial_on_hand + line.quantity


def test_discounted_order_refunds_respect_total_across_returns(db_session, setup_order_with_stock):
    order = setup_order_with_stock['order']
    line = setup_order_with_stock['line']
    order.discount_amount_minor = 200000
    order.total_minor = order.subtotal_minor - order.discount_amount_minor
    db_session.flush()

    returns = []
    for index in range(2):
        ret = create_return_request(db_session, order_id=order.id, order_line_id=line.id,
                                    return_type='refund_bank_transfer', reason='damaged_defective')
        assert ret.refund_amount_minor == 200000
        approve_return_request(db_session, return_id=ret.id)
        receive_return_items(db_session, return_id=ret.id, received_quantity=1)
        inspect_return_items(db_session, return_id=ret.id, sellable_quantity=1, damaged_quantity=0)
        complete_return_and_restock(db_session, return_id=ret.id)
        returns.append(ret)
    # Existing returns may have been approved against gross prices.
    for ret in returns:
        ret.refund_amount_minor = 300000
    db_session.flush()

    record_refund_execution(db_session, return_id=returns[0].id, amount_minor=300000,
                            reference='SAMPLE-DISCOUNT-FIRST', channel='bank_transfer')
    with pytest.raises(FinanceError, match='original order total'):
        record_refund_execution(db_session, return_id=returns[1].id, amount_minor=100001,
                                reference='SAMPLE-DISCOUNT-EXCESS', channel='bank_transfer')
    record_refund_execution(db_session, return_id=returns[1].id, amount_minor=100000,
                            reference='SAMPLE-DISCOUNT-REMAINDER', channel='bank_transfer')


def test_split_refunds_allocate_every_paisa_when_approved_in_reverse_order(db_session, setup_order_with_stock):
    order = setup_order_with_stock['order']
    line = setup_order_with_stock['line']
    order.discount_amount_minor = 200001
    order.total_minor = order.subtotal_minor - order.discount_amount_minor
    db_session.flush()

    first, second = [create_return_request(
        db_session, order_id=order.id, order_line_id=line.id, quantity=1,
        return_type='refund_bank_transfer', reason='damaged_defective',
    ) for _ in range(2)]
    assert approve_return_request(db_session, return_id=second.id).refund_amount_minor == 199999
    assert approve_return_request(db_session, return_id=first.id).refund_amount_minor == 200000
    reject_return_request(db_session, return_id=second.id)
    replacement = create_return_request(db_session, order_id=order.id, order_line_id=line.id,
                                        quantity=1, return_type='refund_bank_transfer',
                                        reason='damaged_defective')
    assert approve_return_request(db_session, return_id=replacement.id).refund_amount_minor == 199999


@pytest.mark.parametrize('shipping_discount,eligible_shipping', [(None, 0), (20000, 0), (0, 20000)])
def test_explicit_shipping_uses_only_collectible_snapshot(
    db_session, setup_order_with_stock, admin_client, shipping_discount, eligible_shipping,
):
    order = setup_order_with_stock['order']
    line = setup_order_with_stock['line']
    order.shipping_fee_minor = 20000
    order.discount_amount_minor = 20000
    order.total_minor = order.subtotal_minor
    order.shipping_rule_snapshot = (None if shipping_discount is None
                                    else {'shipping_discount_minor': shipping_discount})
    ret = create_return_request(db_session, order_id=order.id, order_line_id=line.id,
                                return_type='refund_bank_transfer', reason='damaged_defective')
    endpoint = f'/api/v1/admin/returns/{ret.id}/approve'
    db_session.commit()
    payload = {'refund_amount_minor': 0, 'refund_adjustment': {
        'kind': 'shipping', 'amount_minor': eligible_shipping + 1, 'reason': 'SAMPLE shipping reimbursement',
    }}
    assert 'shipping paid' in admin_client.post(endpoint, json=payload).json()['detail']
    assert db_session.get(OrderReturn, ret.id).status == 'requested'
    if eligible_shipping:
        payload['refund_adjustment']['amount_minor'] = eligible_shipping
        response = admin_client.post(endpoint, json=payload)
        assert response.status_code == 200, response.text
        assert response.json()['refund_amount']['minor'] == eligible_shipping


def test_owner_goodwill_is_audited_private_and_safe_to_retry(db_session, setup_order_with_stock, admin_client, monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "legacy_public_order_tracking_enabled", True)
    from app.services.order_access import issue_access, cookie_name

    order = setup_order_with_stock['order']
    line = setup_order_with_stock['line']
    order.discount_amount_minor = 200000
    order.shipping_fee_minor = 20000
    order.total_minor = 420000
    order.shipping_rule_snapshot = {'shipping_discount_minor': 0}
    ret = create_return_request(db_session, order_id=order.id, order_line_id=line.id,
                                return_type='refund_bank_transfer', reason='damaged_defective')
    endpoint = f'/api/v1/admin/returns/{ret.id}/approve'
    db_session.commit()
    attempt = admin_client.post(endpoint, json={'refund_amount_minor': 200001})
    assert attempt.status_code == 400 and 'eligible amount' in attempt.json()['detail']
    payload = {'refund_adjustment': {'kind': 'goodwill', 'amount_minor': 10000, 'reason': '    '}}
    assert admin_client.post(endpoint, json=payload).status_code == 422
    payload['refund_adjustment']['reason'] = 'SAMPLE service recovery'
    order_number = order.order_number
    ret_id = ret.id
    _, token = issue_access(db_session, order)
    order.payment_status = 'pending'
    db_session.commit()
    assert 'verified' in admin_client.post(endpoint, json=payload).json()['detail']
    order.payment_status = 'verified'
    db_session.commit()
    response = admin_client.post(endpoint, json=payload)
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved['refund_amount']['minor'] == 210000
    assert saved['refund_adjustment'] == payload['refund_adjustment']
    assert saved['refund_adjusted_by_id'] == str(db_session.get(OrderReturn, ret_id).refund_adjusted_by_id)
    assert admin_client.post(endpoint, json=payload).json() == saved
    payload['refund_adjustment']['amount_minor'] += 1
    assert admin_client.post(endpoint, json=payload).status_code == 400
    second = create_return_request(db_session, order_id=order.id, order_line_id=line.id,
                                   return_type='refund_bank_transfer', reason='damaged_defective')
    assert approve_return_request(db_session, return_id=second.id).refund_amount_minor == 200000
    db_session.commit()
    from app.main import app
    with TestClient(app) as customer:
        tracking = customer.get(f'/api/v1/orders/{order_number}', headers={'Cookie': f'{cookie_name()}={token}'})
    assert tracking.status_code == 200, tracking.text
    customer_return = next(row for row in tracking.json()['returns'] if row['id'] == str(ret_id))
    assert customer_return['refund_amount']['minor'] == 210000
    assert 'refund_adjustment' not in customer_return and 'refund_adjusted_by_id' not in customer_return


def test_returns_api_endpoints(admin_client: TestClient, db_session: Session, setup_order_with_stock):
    data = setup_order_with_stock
    order = data["order"]
    line = data["line"]
    from app.services.order_access import issue_access, cookie_name
    _, token = issue_access(db_session, order)
    db_session.commit()
    admin_client.headers['Cookie'] = f"{admin_client.headers.get('Cookie', '')}; {cookie_name()}={token}"

    # 1. Storefront submits return
    sub_res = admin_client.post(
        "/api/v1/returns/request",
        json={
            "order_id": str(order.id),
            "order_line_id": str(line.id),
            "customer_phone": order.customer_phone,
            "return_type": "refund_bank_transfer",
            "reason": "damaged_defective",
            "customer_notes": "Stitching unraveled at collar",
            "quantity": 2,
        },
    )
    assert sub_res.status_code == 201
    ret_id = sub_res.json()["id"]

    # 2. Admin views return list
    list_res = admin_client.get("/api/v1/admin/returns")
    assert list_res.status_code == 200
    assert any(r["id"] == ret_id for r in list_res.json())

    # 3. Admin approves return
    app_res = admin_client.post(f"/api/v1/admin/returns/{ret_id}/approve", json={"refund_amount_minor": 600000})
    assert app_res.status_code == 200
    assert app_res.json()["status"] == "approved"
    assert admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 100000, 'reference': 'BANK-TOO-EARLY', 'channel': 'bank_transfer',
    }).status_code == 422

    # 4. Admin records receipt and inspection, then completes return.
    assert admin_client.post(f"/api/v1/admin/returns/{ret_id}/receive",
                             json={"received_quantity": 2}).status_code == 200
    assert admin_client.post(f"/api/v1/admin/returns/{ret_id}/inspect",
                             json={"sellable_quantity": 2, "damaged_quantity": 0}).status_code == 200
    comp_res = admin_client.post(
        f"/api/v1/admin/returns/{ret_id}/complete",
        json={"refund_reference": "MEZN-REF-9988", "should_restock": True},
    )
    assert comp_res.status_code == 200
    assert comp_res.json()["status"] == "completed"
    assert comp_res.json()["refund_reference"] is None
    assert comp_res.json()['refund_paid']['minor'] == 0
    assert comp_res.json()['refund_outstanding']['minor'] == 600000
    partial = admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 200000, 'reference': 'BANK-REFUND-01', 'channel': 'bank_transfer',
    })
    assert partial.status_code == 200, partial.text
    repeated = admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 200000, 'reference': 'bank-refund-01', 'channel': 'bank_transfer',
    })
    assert repeated.status_code == 200, repeated.text
    assert repeated.json() == partial.json()
    assert admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 10000, 'reference': 'bank-refund-01', 'channel': 'bank_transfer',
    }).status_code == 422
    assert admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 400001, 'reference': 'BANK-REFUND-EXCESS', 'channel': 'bank_transfer',
    }).status_code == 422
    remainder = admin_client.post(f'/api/v1/admin/returns/{ret_id}/refund-executions', json={
        'amount_minor': 400000, 'reference': 'BANK-REFUND-02', 'channel': 'bank_transfer',
    })
    assert remainder.status_code == 200, remainder.text
    fetched = admin_client.get('/api/v1/admin/returns')
    ret_data = next(item for item in fetched.json() if item['id'] == ret_id)
    assert ret_data['refund_paid']['minor'] == 600000
    assert ret_data['refund_outstanding']['minor'] == 0
    assert len(ret_data['refund_executions']) == 2
