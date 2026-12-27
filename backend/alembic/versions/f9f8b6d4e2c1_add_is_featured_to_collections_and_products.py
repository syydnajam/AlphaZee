"""add is_featured to collections and products

Revision ID: f9f8b6d4e2c1
Revises: f9e7a5c3d1b0
Create Date: 2026-12-27 13:40:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'f9f8b6d4e2c1'
down_revision: Union[str, Sequence[str], None] = 'f9e7a5c3d1b0'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'collections',
        sa.Column('is_featured', sa.Boolean(), nullable=False, server_default=sa.text('false')),
    )
    op.create_index('ix_collections_is_featured', 'collections', ['is_featured'])

    op.add_column(
        'products',
        sa.Column('is_featured', sa.Boolean(), nullable=False, server_default=sa.text('false')),
    )
    op.create_index('ix_products_is_featured', 'products', ['is_featured'])


def downgrade() -> None:
    op.drop_index('ix_products_is_featured', table_name='products')
    op.drop_column('products', 'is_featured')
    op.drop_index('ix_collections_is_featured', table_name='collections')
    op.drop_column('collections', 'is_featured')
