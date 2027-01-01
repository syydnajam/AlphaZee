"""
business_expenses.py — Service layer for recording, filtering, and summarizing categorized business expenses.
Guarantees:
- Zero double counting when courier deductions settle recorded courier/delivery expenses.
- Strict tracking of AlphaZee-borne outbound, RTO, and customer-return transport expenses.
"""

from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.business_expenses import BusinessExpense
from app.models.finance import CourierSettlementEntry
from app.models.returns import OrderReturn
from app.models.shipments import Shipment
from app.services.command_fingerprint import command_fingerprint, lock_command_key
from app.schemas.business_expenses import (
    BusinessExpenseCreate,
    BusinessExpenseSummaryResponse,
    BusinessExpenseUpdate,
)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class ExpenseCommandConflict(ValueError):
    """An expense command key already belongs to a different payload."""


def create_business_expense(
    db: Session,
    payload: BusinessExpenseCreate,
    actor_user_id: uuid.UUID | None = None,
) -> BusinessExpense:
    """
    Record an immutable categorized business expense.
    """
    key = payload.idempotency_key
    clean_reference = payload.reference.strip() if payload.reference else None
    if clean_reference == "":
        clean_reference = None
    if payload.invoice_line_ref and not clean_reference:
        raise ValueError("Reference is required when specifying an invoice line reference.")

    fingerprint = command_fingerprint(payload) if key else None
    if key:
        lock_command_key(db, f'expense:{key}')
        existing = db.scalar(select(BusinessExpense).where(BusinessExpense.idempotency_key == key))
        if existing is not None:
            if existing.request_fingerprint != fingerprint:
                raise ExpenseCommandConflict('This expense key belongs to different expense details.')
            return existing

    if payload.invoice_line_ref and clean_reference:
        lock_command_key(
            db,
            f"expense-line:{payload.payee.strip().lower()}:{payload.category}:"
            f"{clean_reference.lower()}:{payload.invoice_line_ref.lower()}",
        )
        existing_line = db.scalar(
            select(BusinessExpense).where(
                func.lower(func.btrim(BusinessExpense.payee)) == payload.payee.strip().lower(),
                BusinessExpense.category == payload.category,
                BusinessExpense.reference.is_not(None),
                func.lower(func.btrim(BusinessExpense.reference)) == clean_reference.lower(),
                BusinessExpense.invoice_line_ref.is_not(None),
                func.lower(func.btrim(BusinessExpense.invoice_line_ref)) == payload.invoice_line_ref.lower(),
            )
        )
        if existing_line is not None:
            same_business = (
                existing_line.amount_minor == payload.amount_minor
                and existing_line.incurred_date == payload.incurred_date
                and existing_line.paid_date == payload.paid_date
                and existing_line.payment_method == payload.payment_method
                and existing_line.linked_shipment_id == payload.linked_shipment_id
                and existing_line.linked_return_id == payload.linked_return_id
                and existing_line.linked_courier_settlement_id == payload.linked_courier_settlement_id
                and (existing_line.notes or None) == (payload.notes or None)
            )
            if same_business:
                return existing_line
            raise ExpenseCommandConflict("This invoice line expense already exists with different details.")
    # Validate linked entities if provided
    if payload.linked_shipment_id:
        shipment = db.scalar(select(Shipment).where(Shipment.id == payload.linked_shipment_id).with_for_update())
        if not shipment:
            raise ValueError(f"Linked shipment {payload.linked_shipment_id} does not exist.")

    if payload.linked_return_id:
        ret = db.get(OrderReturn, payload.linked_return_id)
        if not ret:
            raise ValueError(f"Linked order return {payload.linked_return_id} does not exist.")

    if payload.linked_courier_settlement_id:
        settlement = db.scalar(select(CourierSettlementEntry).where(
            CourierSettlementEntry.id == payload.linked_courier_settlement_id).with_for_update())
        if not settlement:
            raise ValueError(f"Linked courier settlement {payload.linked_courier_settlement_id} does not exist.")
        if settlement.entry_type == 'receipt' or settlement.amount_minor != payload.amount_minor:
            raise ValueError('Link an expense to a matching courier deduction, not a cash receipt or different amount.')
        expected = {'outbound_shipping': 'outbound_delivery', 'rto_shipping': 'rto_transport',
                    'other_deduction': 'other_overhead'}.get(settlement.entry_type)
        if payload.category != expected:
            raise ValueError('Expense category must match the linked deduction.')
        if payload.linked_shipment_id and payload.linked_shipment_id != settlement.shipment_id:
            raise ValueError('The linked deduction belongs to a different shipment.')
        prior = db.scalar(select(BusinessExpense).where(
            BusinessExpense.linked_courier_settlement_id == settlement.id))
        if prior:
            if prior.category == payload.category and prior.amount_minor == payload.amount_minor:
                return prior
            raise ValueError('This courier deduction already has expense evidence.')
    if payload.linked_shipment_id and payload.category in {'outbound_delivery', 'rto_transport'}:
        canonical = shipment.shipping_cost_minor if payload.category == 'outbound_delivery' else shipment.rto_courier_cost_minor
        if canonical != payload.amount_minor:
            raise ValueError('Linked freight evidence must match the recorded shipment cost. Record additional costs separately.')
        prior = db.scalar(select(BusinessExpense).where(BusinessExpense.linked_shipment_id == shipment.id,
            BusinessExpense.category == payload.category))
        if prior:
            raise ValueError('This shipment cost already has expense evidence.')

    expense = BusinessExpense(
        idempotency_key=key,
        request_fingerprint=fingerprint,
        category=payload.category,
        amount_minor=payload.amount_minor,
        incurred_date=payload.incurred_date,
        paid_date=payload.paid_date,
        payee=payload.payee,
        reference=clean_reference,
        invoice_line_ref=payload.invoice_line_ref,
        payment_method=payload.payment_method,
        linked_shipment_id=payload.linked_shipment_id,
        linked_return_id=payload.linked_return_id,
        linked_courier_settlement_id=payload.linked_courier_settlement_id,
        notes=payload.notes,
        recorded_by_user_id=actor_user_id,
        created_at=_utcnow(),
        updated_at=_utcnow(),
    )
    db.add(expense)
    try:
        db.flush()
    except IntegrityError as error:
        raise ExpenseCommandConflict("This invoice line expense or key already exists.") from error
    return expense


def get_business_expenses(
    db: Session,
    *,
    start_date: date | None = None,
    end_date: date | None = None,
    category: str | None = None,
    payment_method: str | None = None,
    is_paid: bool | None = None,
    limit: int = 100,
    offset: int = 0,
) -> tuple[list[BusinessExpense], int]:
    """
    List business expenses with optional filters and pagination.
    """
    stmt = select(BusinessExpense)

    if start_date:
        stmt = stmt.where(BusinessExpense.incurred_date >= start_date)
    if end_date:
        stmt = stmt.where(BusinessExpense.incurred_date <= end_date)
    if category:
        stmt = stmt.where(BusinessExpense.category == category.strip().lower())
    if payment_method:
        stmt = stmt.where(BusinessExpense.payment_method == payment_method.strip().lower())
    if is_paid is True:
        stmt = stmt.where(BusinessExpense.paid_date.is_not(None))
    elif is_paid is False:
        stmt = stmt.where(BusinessExpense.paid_date.is_(None))

    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0

    stmt = stmt.order_by(BusinessExpense.incurred_date.desc(), BusinessExpense.created_at.desc())
    stmt = stmt.offset(offset).limit(limit)

    rows = list(db.scalars(stmt).all())
    return rows, total


def update_business_expense(
    db: Session,
    expense_id: uuid.UUID,
    payload: BusinessExpenseUpdate,
) -> BusinessExpense:
    """Update payment status or editable fields on a business expense without breaking evidence links."""
    expense = db.scalar(
        select(BusinessExpense)
        .where(BusinessExpense.id == expense_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if expense is None:
        raise ValueError("Business expense not found.")

    fields = payload.model_fields_set
    is_linked = bool(expense.linked_shipment_id or expense.linked_courier_settlement_id)
    if is_linked:
        if "amount_minor" in fields and payload.amount_minor is not None and payload.amount_minor != expense.amount_minor:
            raise ValueError("Linked shipment or courier settlement evidence cannot change amount.")
        if "category" in fields and payload.category is not None and payload.category != expense.category:
            raise ValueError("Linked shipment or courier settlement evidence cannot change category.")

    if "category" in fields and payload.category is not None:
        expense.category = payload.category
    if "amount_minor" in fields and payload.amount_minor is not None:
        expense.amount_minor = payload.amount_minor
    if "incurred_date" in fields and payload.incurred_date is not None:
        expense.incurred_date = payload.incurred_date
    if "paid_date" in fields:
        expense.paid_date = payload.paid_date
    if "payee" in fields and payload.payee is not None:
        expense.payee = payload.payee.strip()
    if "reference" in fields:
        clean_ref = payload.reference.strip() if payload.reference else None
        expense.reference = clean_ref or None
    if "payment_method" in fields and payload.payment_method is not None:
        expense.payment_method = payload.payment_method
    if "notes" in fields:
        expense.notes = payload.notes.strip() if payload.notes else None
    expense.updated_at = _utcnow()
    db.flush()
    return expense


def get_expense_summary(
    db: Session,
    *,
    start_date: date | None = None,
    end_date: date | None = None,
) -> BusinessExpenseSummaryResponse:
    """
    Compute aggregate expense statistics for period reports.
    """
    base_filter = []
    if start_date:
        base_filter.append(BusinessExpense.incurred_date >= start_date)
    if end_date:
        base_filter.append(BusinessExpense.incurred_date <= end_date)

    # Total expenses
    total_stmt = select(
        func.coalesce(func.sum(BusinessExpense.amount_minor), 0),
        func.count(BusinessExpense.id),
    ).where(*base_filter)
    total_minor, count = db.execute(total_stmt).one()

    # Paid expenses
    paid_stmt = select(
        func.coalesce(func.sum(BusinessExpense.amount_minor), 0)
    ).where(*base_filter, BusinessExpense.paid_date.is_not(None))
    paid_minor = db.scalar(paid_stmt) or 0

    unpaid_minor = total_minor - paid_minor

    # Category breakdown
    cat_stmt = (
        select(
            BusinessExpense.category,
            func.coalesce(func.sum(BusinessExpense.amount_minor), 0),
        )
        .where(*base_filter)
        .group_by(BusinessExpense.category)
    )
    category_totals = {cat: int(amount) for cat, amount in db.execute(cat_stmt).all()}
    category_totals_pkr = {cat: round(amount / 100.0, 2) for cat, amount in category_totals.items()}

    # P&L mapping breakdown (excludes settlement-linked and shipment-linked duplicates)
    pnl_cat_rows = db.execute(
        select(BusinessExpense.category, func.coalesce(func.sum(BusinessExpense.amount_minor), 0))
        .where(*base_filter, BusinessExpense.linked_courier_settlement_id.is_(None))
        .group_by(BusinessExpense.category)
    ).all()
    pnl_by_cat = {cat: int(amt or 0) for cat, amt in pnl_cat_rows}
    packaging_in_contribution = pnl_by_cat.get("packaging", 0)
    overhead_in_pnl = sum(
        pnl_by_cat.get(c, 0)
        for c in ("advertising", "platform_hosting", "salaries", "office_supplies", "other_overhead", "packaging")
    )
    standalone_freight = int(
        db.scalar(
            select(func.coalesce(func.sum(BusinessExpense.amount_minor), 0)).where(
                *base_filter,
                BusinessExpense.linked_courier_settlement_id.is_(None),
                BusinessExpense.category.in_(("outbound_delivery", "rto_transport", "customer_return_transport")),
                (BusinessExpense.category == "customer_return_transport")
                | BusinessExpense.linked_shipment_id.is_(None),
            )
        )
        or 0
    )
    linked_evidence = int(
        db.scalar(
            select(func.coalesce(func.sum(BusinessExpense.amount_minor), 0)).where(
                *base_filter,
                (BusinessExpense.linked_courier_settlement_id.is_not(None))
                | (
                    BusinessExpense.linked_shipment_id.is_not(None)
                    & BusinessExpense.category.in_(("outbound_delivery", "rto_transport"))
                ),
            )
        )
        or 0
    )
    courier_ded_settled = int(
        db.scalar(
            select(func.coalesce(func.sum(BusinessExpense.amount_minor), 0)).where(
                *base_filter,
                BusinessExpense.payment_method == "courier_deduction",
            )
        )
        or 0
    )

    return BusinessExpenseSummaryResponse(
        total_expenses_minor=total_minor,
        total_expenses_pkr=round(total_minor / 100.0, 2),
        paid_expenses_minor=paid_minor,
        paid_expenses_pkr=round(paid_minor / 100.0, 2),
        unpaid_expenses_minor=unpaid_minor,
        unpaid_expenses_pkr=round(unpaid_minor / 100.0, 2),
        category_totals=category_totals,
        category_totals_pkr=category_totals_pkr,
        count=count,
        overhead_in_pnl_minor=overhead_in_pnl,
        packaging_in_contribution_minor=packaging_in_contribution,
        standalone_freight_in_pnl_minor=standalone_freight,
        linked_evidence_deduplicated_minor=linked_evidence,
        courier_deduction_settled_minor=courier_ded_settled,
    )
