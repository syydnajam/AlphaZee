"""Add 30-day original backup trash reason and replaced_by_asset_id to media_assets.

Revision ID: f9c5d3a2e1b7
Revises: f9b4e2c1d3a8
Create Date: 2026-12-21 20:46:00.000000
"""

from alembic import op
import sqlalchemy as sa


revision = "f9c5d3a2e1b7"
down_revision = "f9b4e2c1d3a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("media_assets", sa.Column("trash_reason", sa.String(length=30), nullable=True))
    op.add_column(
        "media_assets",
        sa.Column(
            "replaced_by_asset_id",
            sa.String(length=32),
            sa.ForeignKey("media_assets.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index("ix_media_assets_replaced_by", "media_assets", ["replaced_by_asset_id"])
    op.create_check_constraint(
        "ck_media_trash_reason",
        "media_assets",
        "trash_reason IS NULL OR trash_reason IN ('manual_delete', 'original_backup')",
    )


def downgrade() -> None:
    op.drop_constraint("ck_media_trash_reason", "media_assets", type_="check")
    op.drop_index("ix_media_assets_replaced_by", table_name="media_assets")
    op.drop_column("media_assets", "replaced_by_asset_id")
    op.drop_column("media_assets", "trash_reason")
