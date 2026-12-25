"""Add customer_credentials, customer_sessions, and customer_login_buckets tables.

Revision ID: f9d6e4b2c8a1
Revises: f9c5d3a2e1b7
Create Date: 2026-12-25 23:20:00.000000
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "f9d6e4b2c8a1"
down_revision = "f9c5d3a2e1b7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "customer_credentials",
        sa.Column(
            "customer_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("customers.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("email_normalized", sa.String(length=255), nullable=False),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("last_login_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("password_changed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
    )
    op.create_index(
        "ix_customer_credentials_email_normalized",
        "customer_credentials",
        ["email_normalized"],
        unique=True,
    )

    op.create_table(
        "customer_sessions",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column(
            "customer_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("customers.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("user_agent", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_customer_sessions_token_hash", "customer_sessions", ["token_hash"], unique=True)
    op.create_index("ix_customer_sessions_customer_id", "customer_sessions", ["customer_id"])

    op.create_table(
        "customer_login_buckets",
        sa.Column("key_hash", sa.String(length=64), primary_key=True),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("window_started_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("customer_login_buckets")
    op.drop_index("ix_customer_sessions_customer_id", table_name="customer_sessions")
    op.drop_index("ix_customer_sessions_token_hash", table_name="customer_sessions")
    op.drop_table("customer_sessions")
    op.drop_index("ix_customer_credentials_email_normalized", table_name="customer_credentials")
    op.drop_table("customer_credentials")
