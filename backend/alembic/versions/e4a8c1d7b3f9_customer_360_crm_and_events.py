"""Add Customer 360 CRM columns, customer_events, and customer_addresses tables.

Revision ID: e4a8c1d7b3f9
Revises: d9e4f2a1b6c3
Create Date: 2026-12-18 16:00:00.000000
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "e4a8c1d7b3f9"
down_revision = "d9e4f2a1b6c3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 1. Additive CRM columns on customers
    op.add_column("customers", sa.Column("alternate_phone", sa.String(length=50), nullable=True))
    op.add_column(
        "customers",
        sa.Column(
            "cod_blocked",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
    )
    op.add_column("customers", sa.Column("preferred_payment_method", sa.String(length=20), nullable=True))
    op.add_column("customers", sa.Column("preferred_channel", sa.String(length=24), nullable=True))
    op.add_column("customers", sa.Column("preferred_size", sa.String(length=32), nullable=True))
    op.add_column("customers", sa.Column("acquisition_source", sa.String(length=100), nullable=True))
    op.add_column(
        "customers",
        sa.Column(
            "marketing_opt_in",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
    )
    op.add_column("customers", sa.Column("marketing_opt_in_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "customers",
        sa.Column(
            "tags",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
    )
    op.create_index(
        "ix_customers_tags_gin",
        "customers",
        ["tags"],
        unique=False,
        postgresql_using="gin",
    )

    # 2. customer_events table
    op.create_table(
        "customer_events",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("customer_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("order_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("event_type", sa.String(length=32), nullable=False),
        sa.Column("summary", sa.String(length=280), nullable=False),
        sa.Column("body", sa.Text(), nullable=True),
        sa.Column("created_by_user_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["order_id"], ["orders.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["created_by_user_id"], ["user_accounts.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_customer_events_customer_created",
        "customer_events",
        ["customer_id", "created_at"],
        unique=False,
    )

    # 3. customer_addresses table
    op.create_table(
        "customer_addresses",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("customer_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("label", sa.String(length=64), nullable=True),
        sa.Column("address_line1", sa.String(length=300), nullable=False),
        sa.Column("address_line2", sa.String(length=300), nullable=True),
        sa.Column("city", sa.String(length=100), nullable=False),
        sa.Column("province", sa.String(length=100), nullable=False),
        sa.Column("postal_code", sa.String(length=20), nullable=True),
        sa.Column("delivery_instructions", sa.String(length=300), nullable=True),
        sa.Column("address_hash", sa.String(length=64), nullable=False),
        sa.Column(
            "is_default",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column(
            "use_count",
            sa.Integer(),
            server_default=sa.text("1"),
            nullable=False,
        ),
        sa.Column(
            "last_used_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["customer_id"], ["customers.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("customer_id", "address_hash", name="uq_customer_addresses_customer_hash"),
    )
    op.create_index("ix_customer_addresses_customer_id", "customer_addresses", ["customer_id"], unique=False)

    # 4. Backfill any legacy orders with customer_id IS NULL
    op.execute(
        """
        INSERT INTO customers (
            phone,
            full_name,
            email,
            last_address_line1,
            last_address_line2,
            city,
            province,
            postal_code,
            first_order_at,
            last_order_at
        )
        SELECT DISTINCT ON (o.customer_phone)
            o.customer_phone,
            o.customer_name,
            o.customer_email,
            o.shipping_address_line1,
            o.shipping_address_line2,
            o.shipping_city,
            o.shipping_province,
            o.shipping_postal_code,
            agg.first_order_at,
            agg.last_order_at
        FROM orders o
        JOIN (
            SELECT
                customer_phone,
                MIN(placed_at) AS first_order_at,
                MAX(placed_at) AS last_order_at
            FROM orders
            WHERE customer_id IS NULL
            GROUP BY customer_phone
        ) agg ON agg.customer_phone = o.customer_phone
        WHERE o.customer_id IS NULL
        ORDER BY o.customer_phone, o.placed_at DESC, o.id DESC
        ON CONFLICT (phone) DO NOTHING
        """
    )
    op.execute(
        """
        UPDATE orders o
        SET customer_id = c.id
        FROM customers c
        WHERE o.customer_phone = c.phone
          AND o.customer_id IS NULL
        """
    )

    # 5. Backfill acquisition_source from earliest order utm_source
    op.execute(
        """
        UPDATE customers c
        SET acquisition_source = sub.utm_source
        FROM (
            SELECT DISTINCT ON (customer_id)
                customer_id,
                btrim(utm_source) AS utm_source
            FROM orders
            WHERE customer_id IS NOT NULL
              AND utm_source IS NOT NULL
              AND btrim(utm_source) <> ''
            ORDER BY customer_id, placed_at ASC, id ASC
        ) sub
        WHERE c.id = sub.customer_id
          AND c.acquisition_source IS NULL
        """
    )

    # 6. Backfill customer_addresses from orders
    op.execute(
        """
        WITH hashed_orders AS (
            SELECT
                o.id,
                o.customer_id,
                btrim(o.shipping_address_line1) AS address_line1,
                NULLIF(btrim(coalesce(o.shipping_address_line2, '')), '') AS address_line2,
                btrim(o.shipping_city) AS city,
                btrim(o.shipping_province) AS province,
                NULLIF(btrim(coalesce(o.shipping_postal_code, '')), '') AS postal_code,
                o.placed_at,
                encode(
                    sha256(
                        convert_to(
                            lower(regexp_replace(btrim(coalesce(o.shipping_address_line1, '')), '\\s+', ' ', 'g')) || '|' ||
                            lower(regexp_replace(btrim(coalesce(o.shipping_address_line2, '')), '\\s+', ' ', 'g')) || '|' ||
                            lower(regexp_replace(btrim(coalesce(o.shipping_city, '')), '\\s+', ' ', 'g')) || '|' ||
                            lower(regexp_replace(btrim(coalesce(o.shipping_province, '')), '\\s+', ' ', 'g')) || '|' ||
                            lower(regexp_replace(btrim(coalesce(o.shipping_postal_code, '')), '\\s+', ' ', 'g')),
                            'UTF8'
                        )
                    ),
                    'hex'
                ) AS address_hash
            FROM orders o
            WHERE o.customer_id IS NOT NULL
        ),
        grouped AS (
            SELECT DISTINCT ON (customer_id, address_hash)
                customer_id,
                address_hash,
                address_line1,
                address_line2,
                city,
                province,
                postal_code,
                COUNT(*) OVER (PARTITION BY customer_id, address_hash) AS use_count,
                MIN(placed_at) OVER (PARTITION BY customer_id, address_hash) AS first_used_at,
                MAX(placed_at) OVER (PARTITION BY customer_id, address_hash) AS last_used_at
            FROM hashed_orders
            ORDER BY customer_id, address_hash, placed_at DESC, id DESC
        ),
        ranked AS (
            SELECT
                *,
                ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY last_used_at DESC, address_hash ASC) AS rn
            FROM grouped
        )
        INSERT INTO customer_addresses (
            customer_id,
            address_line1,
            address_line2,
            city,
            province,
            postal_code,
            address_hash,
            is_default,
            use_count,
            last_used_at,
            created_at,
            updated_at
        )
        SELECT
            customer_id,
            address_line1,
            address_line2,
            city,
            province,
            postal_code,
            address_hash,
            (rn = 1),
            use_count,
            last_used_at,
            first_used_at,
            last_used_at
        FROM ranked
        ON CONFLICT (customer_id, address_hash) DO NOTHING
        """
    )


def downgrade() -> None:
    op.drop_index("ix_customer_addresses_customer_id", table_name="customer_addresses")
    op.drop_table("customer_addresses")

    op.drop_index("ix_customer_events_customer_created", table_name="customer_events")
    op.drop_table("customer_events")

    op.drop_index("ix_customers_tags_gin", table_name="customers")
    op.drop_column("customers", "tags")
    op.drop_column("customers", "marketing_opt_in_at")
    op.drop_column("customers", "marketing_opt_in")
    op.drop_column("customers", "acquisition_source")
    op.drop_column("customers", "preferred_size")
    op.drop_column("customers", "preferred_channel")
    op.drop_column("customers", "preferred_payment_method")
    op.drop_column("customers", "cod_blocked")
    op.drop_column("customers", "alternate_phone")
