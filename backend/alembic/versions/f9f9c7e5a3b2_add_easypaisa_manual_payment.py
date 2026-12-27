"""Add manual EasyPaisa payment settings, order payment_method constraint, and payment receipt proof/retention columns.

Revision ID: f9f9c7e5a3b2
Revises: f9f8b6d4e2c1
Create Date: 2026-12-27 14:40:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "f9f9c7e5a3b2"
down_revision: Union[str, Sequence[str], None] = "f9f8b6d4e2c1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # 1. store_settings: EasyPaisa configuration
    op.add_column(
        "store_settings",
        sa.Column("easypaisa_enabled", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.add_column(
        "store_settings",
        sa.Column("easypaisa_account_title", sa.String(length=120), nullable=True),
    )
    op.add_column(
        "store_settings",
        sa.Column("easypaisa_account_number", sa.String(length=32), nullable=True),
    )
    op.add_column(
        "store_settings",
        sa.Column(
            "easypaisa_verification_eta",
            sa.String(length=64),
            nullable=False,
            server_default=sa.text("'2–3 hours'"),
        ),
    )
    op.add_column(
        "store_settings",
        sa.Column("easypaisa_instructions", sa.Text(), nullable=True),
    )

    # 2. orders: expand payment_method constraint to include 'easypaisa'
    op.drop_constraint("ck_orders_payment_method", "orders", type_="check")
    op.create_check_constraint(
        "ck_orders_payment_method",
        "orders",
        "payment_method IN ('cod', 'bank_transfer', 'easypaisa')",
    )

    # 3. payment_receipts: sender details, rejection feedback, and 5-day retention tracking
    op.add_column("payment_receipts", sa.Column("sender_name", sa.String(length=120), nullable=True))
    op.add_column("payment_receipts", sa.Column("sender_account", sa.String(length=120), nullable=True))
    op.add_column("payment_receipts", sa.Column("sender_note", sa.String(length=300), nullable=True))
    op.add_column("payment_receipts", sa.Column("amount_claimed_minor", sa.Integer(), nullable=True))
    op.add_column("payment_receipts", sa.Column("evidence_expires_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("payment_receipts", sa.Column("evidence_purged_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("payment_receipts", sa.Column("rejection_reason", sa.String(length=300), nullable=True))
    op.add_column("payment_receipts", sa.Column("rejected_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "payment_receipts",
        sa.Column(
            "rejected_by_user_id",
            sa.UUID(),
            sa.ForeignKey("user_accounts.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index(
        "idx_pr_bank_reference",
        "payment_receipts",
        ["bank_reference"],
        postgresql_where=sa.text("bank_reference IS NOT NULL"),
    )
    op.create_index(
        "idx_pr_evidence_expires_at",
        "payment_receipts",
        ["evidence_expires_at"],
        postgresql_where=sa.text("evidence_purged_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("idx_pr_evidence_expires_at", table_name="payment_receipts")
    op.drop_index("idx_pr_bank_reference", table_name="payment_receipts")
    op.drop_column("payment_receipts", "rejected_by_user_id")
    op.drop_column("payment_receipts", "rejected_at")
    op.drop_column("payment_receipts", "rejection_reason")
    op.drop_column("payment_receipts", "evidence_purged_at")
    op.drop_column("payment_receipts", "evidence_expires_at")
    op.drop_column("payment_receipts", "amount_claimed_minor")
    op.drop_column("payment_receipts", "sender_note")
    op.drop_column("payment_receipts", "sender_account")
    op.drop_column("payment_receipts", "sender_name")

    op.drop_constraint("ck_orders_payment_method", "orders", type_="check")
    op.create_check_constraint(
        "ck_orders_payment_method",
        "orders",
        "payment_method IN ('cod', 'bank_transfer')",
    )

    op.drop_column("store_settings", "easypaisa_instructions")
    op.drop_column("store_settings", "easypaisa_verification_eta")
    op.drop_column("store_settings", "easypaisa_account_number")
    op.drop_column("store_settings", "easypaisa_account_title")
    op.drop_column("store_settings", "easypaisa_enabled")
