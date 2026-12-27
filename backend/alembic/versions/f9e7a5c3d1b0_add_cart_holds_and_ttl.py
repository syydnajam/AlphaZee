"""Add cart_holds table and store_settings.cart_hold_ttl_minutes.

Revision ID: f9e7a5c3d1b0
Revises: f9d6e4b2c8a1
Create Date: 2026-12-27 05:05:00.000000
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "f9e7a5c3d1b0"
down_revision = "f9d6e4b2c8a1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "cart_holds",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("session_hash", sa.String(length=64), nullable=False),
        sa.Column(
            "customer_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("customers.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "supplier_variant_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("supplier_variants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "variant_id",
            sa.Integer(),
            sa.ForeignKey("variants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("extended_once", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.CheckConstraint("quantity > 0", name="ck_cart_holds_quantity_positive"),
        sa.UniqueConstraint("session_hash", "supplier_variant_id", name="uq_cart_holds_session_sv"),
    )
    op.create_index("idx_cart_holds_session_hash", "cart_holds", ["session_hash"])
    op.create_index("idx_cart_holds_sv_id", "cart_holds", ["supplier_variant_id"])
    op.create_index("idx_cart_holds_variant_id", "cart_holds", ["variant_id"])
    op.create_index("idx_cart_holds_expires_at", "cart_holds", ["expires_at"])

    op.add_column(
        "store_settings",
        sa.Column("cart_hold_ttl_minutes", sa.Integer(), nullable=False, server_default=sa.text("15")),
    )
    op.create_check_constraint(
        "ck_store_settings_cart_hold_ttl_range",
        "store_settings",
        "cart_hold_ttl_minutes >= 5 AND cart_hold_ttl_minutes <= 30",
    )


def downgrade() -> None:
    op.drop_constraint("ck_store_settings_cart_hold_ttl_range", "store_settings", type_="check")
    op.drop_column("store_settings", "cart_hold_ttl_minutes")
    op.drop_index("idx_cart_holds_expires_at", table_name="cart_holds")
    op.drop_index("idx_cart_holds_variant_id", table_name="cart_holds")
    op.drop_index("idx_cart_holds_sv_id", table_name="cart_holds")
    op.drop_index("idx_cart_holds_session_hash", table_name="cart_holds")
    op.drop_table("cart_holds")
