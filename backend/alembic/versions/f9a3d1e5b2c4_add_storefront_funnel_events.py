"""Add storefront_funnel_events table for conversion funnel and ad attribution analytics.

Revision ID: f9a3d1e5b2c4
Revises: e4a8c1d7b3f9
Create Date: 2026-12-21 17:30:00.000000
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "f9a3d1e5b2c4"
down_revision = "e4a8c1d7b3f9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "storefront_funnel_events",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column(
            "occurred_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("session_key", sa.String(length=64), nullable=False),
        sa.Column("event_type", sa.String(length=32), nullable=False),
        sa.Column("product_id", sa.String(length=100), nullable=True),
        sa.Column("variant_id", sa.Integer(), nullable=True),
        sa.Column("order_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("utm_source", sa.String(length=100), nullable=True),
        sa.Column("utm_medium", sa.String(length=100), nullable=True),
        sa.Column("utm_campaign", sa.String(length=100), nullable=True),
        sa.CheckConstraint(
            "event_type IN ('store_visit', 'product_view', 'add_to_cart', 'checkout_start', 'order_placed')",
            name="ck_sfe_event_type",
        ),
        sa.ForeignKeyConstraint(["order_id"], ["orders.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["product_id"], ["products.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["variant_id"], ["variants.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_sfe_occurred_at", "storefront_funnel_events", ["occurred_at"])
    op.create_index("ix_sfe_type_occurred", "storefront_funnel_events", ["event_type", "occurred_at"])
    op.create_index("ix_sfe_product_id", "storefront_funnel_events", ["product_id"])
    op.create_index("ix_sfe_utm_source", "storefront_funnel_events", ["utm_source"])


def downgrade() -> None:
    op.drop_index("ix_sfe_utm_source", table_name="storefront_funnel_events")
    op.drop_index("ix_sfe_product_id", table_name="storefront_funnel_events")
    op.drop_index("ix_sfe_type_occurred", table_name="storefront_funnel_events")
    op.drop_index("ix_sfe_occurred_at", table_name="storefront_funnel_events")
    op.drop_table("storefront_funnel_events")
