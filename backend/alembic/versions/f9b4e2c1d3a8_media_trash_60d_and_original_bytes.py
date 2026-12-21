"""Add 60-day media trash lifecycle and original_upload_bytes tracking to media_assets.

Revision ID: f9b4e2c1d3a8
Revises: f9a3d1e5b2c4
Create Date: 2026-12-21 19:50:00.000000
"""

from alembic import op
import sqlalchemy as sa


revision = "f9b4e2c1d3a8"
down_revision = "f9a3d1e5b2c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("media_assets", sa.Column("original_upload_bytes", sa.BigInteger(), nullable=True))
    op.add_column("media_assets", sa.Column("trashed_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("media_assets", sa.Column("purge_after_at", sa.DateTime(timezone=True), nullable=True))
    op.create_index("ix_media_assets_purge_after", "media_assets", ["purge_after_at"])
    op.drop_constraint("ck_media_state", "media_assets", type_="check")
    op.create_check_constraint(
        "ck_media_state",
        "media_assets",
        "state IN ('ready', 'trashed', 'deleted')",
    )


def downgrade() -> None:
    op.drop_constraint("ck_media_state", "media_assets", type_="check")
    op.create_check_constraint(
        "ck_media_state",
        "media_assets",
        "state IN ('ready', 'deleted')",
    )
    op.drop_index("ix_media_assets_purge_after", table_name="media_assets")
    op.drop_column("media_assets", "purge_after_at")
    op.drop_column("media_assets", "trashed_at")
    op.drop_column("media_assets", "original_upload_bytes")
