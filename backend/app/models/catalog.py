"""
catalog.py — SQLAlchemy ORM models for the AlphaZee product catalog.

Schema: Collection → Product → Variant

Design rules enforced via database constraints:
- All prices stored as non-negative integer PKR minor units (paisas).
  1 PKR = 100 paisas, so PKR 3,450 = 345000 paisas.
  Stored correctly as integer minor units for exact calculations and future subdivision.
- Slugs are unique so URLs are stable and conflict-free.
- SKUs are globally unique across all products.
- Variant (product_id, size, color) combination is unique per product (NULLS NOT DISTINCT).
- Foreign keys use RESTRICT to protect collection/product/variant history.
- Order history snapshots prices, titles and variant descriptions; catalog records are retained.
- Hero entries reference the catalog product rather than duplicating data.
- Image / video URLs stored as text; files live outside the database.
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship, validates
from sqlalchemy import event, inspect as sa_inspect, text

from app.database import Base


# ── Enums ─────────────────────────────────────────────────────────────────────


class AvailabilityStatus(str, enum.Enum):
    """
    Manually maintained availability for a variant.

    - AVAILABLE   : the variant can be added to cart and proceeds to checkout.
    - UNAVAILABLE : the variant exists but is out of stock / not offered.
    - UNKNOWN     : availability has not yet been confirmed with the supplier.
    """

    AVAILABLE = "available"
    UNAVAILABLE = "unavailable"
    UNKNOWN = "unknown"


# ── Helpers ───────────────────────────────────────────────────────────────────


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


# ── Collection ────────────────────────────────────────────────────────────────


class Collection(Base):
    """
    A product collection / category (e.g. Essentials, Streetwear).

    Products belong to exactly one collection.
    """

    __tablename__ = "collections"
    edit_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default=text('1'))

    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    """Stable, human-readable identifier (e.g. 'essentials')."""

    slug: Mapped[str] = mapped_column(String(100), unique=True, nullable=False)
    """URL-safe slug — must be unique across all collections."""

    name: Mapped[str] = mapped_column(String(200), nullable=False)
    """Display name shown to customers."""

    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Short marketing description (optional)."""

    image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """URL to the collection hero image; file lives outside the database."""
    image_media_id: Mapped[str | None] = mapped_column(ForeignKey('media_assets.id', ondelete='RESTRICT'))

    hover_image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Secondary / hover collection image URL."""
    hover_image_media_id: Mapped[str | None] = mapped_column(ForeignKey('media_assets.id', ondelete='RESTRICT'), nullable=True)

    focal_x: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default=text('50'))
    focal_y: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default=text('50'))
    zoom_scale: Mapped[float] = mapped_column(Float, nullable=False, default=1.0, server_default=text('1.0'))
    hover_focal_x: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default=text('50'))
    hover_focal_y: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default=text('50'))
    hover_zoom_scale: Mapped[float] = mapped_column(Float, nullable=False, default=1.0, server_default=text('1.0'))

    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    """Inactive collections and their products are excluded from public API responses."""

    is_featured: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text('false'))
    """True if this collection appears in the homepage horizontal featured rail."""

    display_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    """Lower numbers appear first in collection listings."""

    # Relationship
    products: Mapped[list[Product]] = relationship(
        "Product",
        back_populates="collection",
        cascade="save-update, merge",
        passive_deletes='all',
    )
    product_links: Mapped[list['ProductCollection']] = relationship(
        "ProductCollection",
        back_populates="collection",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

    def __repr__(self) -> str:
        return f"<Collection id={self.id!r} slug={self.slug!r}>"


# ── Product ───────────────────────────────────────────────────────────────────


class Product(Base):
    """
    A single catalog product (e.g. Heavyweight Boxy Tee).

    Every purchasable product must have at least one Variant, including
    products that have no visible size/color options.
    """

    __tablename__ = "products"
    __table_args__ = (
        CheckConstraint("status IN ('draft', 'published', 'archived')", name='ck_product_status'),
        CheckConstraint("status != 'published' OR (title IS NOT NULL AND slug IS NOT NULL)", name='ck_product_published_identity'),
        CheckConstraint("stock_management_source IN ('alphazee_managed', 'vendor_managed')", name='ck_product_stock_management_source'),
        CheckConstraint("stock_management_source != 'vendor_managed' OR vendor_id IS NOT NULL", name='ck_product_vendor_managed_requires_vendor'),
        Index('ix_products_vendor_id', 'vendor_id'),
    )
    status: Mapped[str] = mapped_column(String(20), nullable=False, server_default=text("'published'"))
    stock_management_source: Mapped[str] = mapped_column(String(32), nullable=False, default="alphazee_managed", server_default=text("'alphazee_managed'"))
    vendor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=True)
    edit_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default=text('1'))
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    short_description: Mapped[str | None] = mapped_column(Text)
    material: Mapped[str | None] = mapped_column(Text)
    care: Mapped[str | None] = mapped_column(Text)
    sizing: Mapped[str | None] = mapped_column(Text)
    legacy_media: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default=text('true'))

    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    """Stable product identifier (e.g. 'prod-heavyweight-tee')."""

    slug: Mapped[str | None] = mapped_column(String(100), unique=True, nullable=True)
    """URL-safe slug for product detail pages."""

    title: Mapped[str | None] = mapped_column(String(300), nullable=True)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)

    collection_id: Mapped[str | None] = mapped_column(
        String(100), ForeignKey("collections.id", ondelete="RESTRICT"), nullable=True
    )
    """Foreign key to the owning collection. Prevents accidental orphan products."""

    image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Primary product image URL."""

    badge: Mapped[str | None] = mapped_column(String(100), nullable=True)
    """Short badge label shown on product cards (e.g. 'Core Basic')."""

    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    """Inactive products are excluded from public API responses."""

    is_featured: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text('false'))
    """True if this product appears in the homepage horizontal featured rail."""

    # Hero / carousel presentation metadata
    is_hero: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    """True if this product appears in the homepage hero carousel."""

    hero_order: Mapped[int | None] = mapped_column(Integer, nullable=True)
    """Sort order within the hero carousel. Null when is_hero=False."""

    hero_benefit: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Short marketing benefit text shown in the hero slide."""

    hero_image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Hero slide background image (may differ from product card image)."""

    hero_poster_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Video poster image for the hero slide (shown while video loads)."""

    hero_video_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Background video URL for the hero slide."""

    hover_image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    """Card hover / back image shown on desktop fine-pointer hover."""

    # Timestamps
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )

    # Relationships
    collection: Mapped[Collection | None] = relationship("Collection", back_populates="products")
    collection_links: Mapped[list['ProductCollection']] = relationship(
        "ProductCollection", back_populates="product", cascade="all, delete-orphan", passive_deletes=True
    )
    vendor = relationship("Supplier", foreign_keys=[vendor_id])
    media_links: Mapped[list['ProductMedia']] = relationship('ProductMedia', back_populates='product', cascade='save-update, merge', passive_deletes='all', order_by='ProductMedia.display_order')
    variants: Mapped[list[Variant]] = relationship(
        "Variant", back_populates="product", cascade="save-update, merge", passive_deletes='all'
    )

    @property
    def collection_ids(self) -> list[str]:
        ids = [link.collection_id for link in (self.collection_links or [])]
        if self.collection_id and self.collection_id not in ids:
            ids.insert(0, self.collection_id)
        return ids

    def __repr__(self) -> str:
        return f"<Product id={self.id!r} slug={self.slug!r}>"


# ── Variant ───────────────────────────────────────────────────────────────────


class Variant(Base):
    """
    A purchasable variant of a product — a specific (size, color) combination.

    Every purchasable product must have at least one Variant. Products without
    visible options have a single Variant with size=None and color=None.

    Prices are stored as non-negative integer PKR minor units (paisas).
    At the current scale, 1 PKR = 100 paisas, so PKR 3,450 → price=345000.
    The API exposes price_pkr (whole rupees) and price_minor (raw stored value)
    so the frontend can display either without losing precision.
    """

    __tablename__ = "variants"
    __table_args__ = (
        # A product cannot have two variants with the same size+color combination.
        # Uses postgresql_nulls_not_distinct=True (PostgreSQL 16+) so that NULL
        # values are treated as matching (e.g. (prod-1, NULL, NULL) cannot be duplicated).
        Index(
            "uq_variant_product_size_color",
            "product_id",
            "size",
            "color",
            unique=True,
            postgresql_nulls_not_distinct=True,
        ),
        CheckConstraint("price_minor >= 0", name="ck_variant_price_nonnegative"),
        CheckConstraint("NOT is_active OR price_minor IS NOT NULL", name='ck_variant_active_price'),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)

    sku: Mapped[str] = mapped_column(String(100), unique=True, nullable=False)
    """Globally unique stock-keeping unit identifier."""

    product_id: Mapped[str] = mapped_column(
        String(100), ForeignKey("products.id", ondelete="RESTRICT"), nullable=False
    )

    size: Mapped[str | None] = mapped_column(String(50), nullable=True)
    """Size label (e.g. 'S', 'M', '32'). Null for products with no size option."""

    color: Mapped[str | None] = mapped_column(String(100), nullable=True)
    """Color name (e.g. 'Chalk White'). Null for products with no color option."""

    price_minor: Mapped[int | None] = mapped_column(Integer, nullable=True)
    """
    Price in PKR minor units (paisas). Non-negative.
    PKR 3,450 = 345000 paisas.
    Use price_pkr property for display; use price_minor for storage and arithmetic.
    """

    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    """Inactive variants are excluded from public API responses."""

    availability: Mapped[AvailabilityStatus] = mapped_column(
        Enum(AvailabilityStatus, name="availability_status"),
        nullable=False,
        default=AvailabilityStatus.UNKNOWN,
    )
    """
    Owner availability switch. Public eligibility additionally checks supplier/stock.
    - AVAILABLE   : can be purchased.
    - UNAVAILABLE : not currently purchasable.
    - UNKNOWN     : not yet confirmed.
    """

    # Relationship
    product: Mapped[Product] = relationship("Product", back_populates="variants")

    @staticmethod
    def normalize_option(value: str | None) -> str | None:
        """
        Normalize an option string (size or color).
        Strips leading/trailing whitespace and converts empty/whitespace-only strings to None.
        """
        if value is None:
            return None
        stripped = value.strip()
        return stripped if stripped else None

    @validates("size", "color")
    def _validate_options(self, key: str, value: str | None) -> str | None:
        """Automatically normalize size and color on assignment."""
        return self.normalize_option(value)

    @property
    def price_pkr(self) -> int:
        """
        Price in whole PKR (divided by 100 via integer division). Convenience helper for display.
        Note: Any fractional rupee prices (e.g. 345050 minor units = PKR 3,450.50)
        will truncate the fractional part. Use price_minor for exact calculations and storage.
        """
        return self.price_minor // 100 if self.price_minor is not None else None

    def __repr__(self) -> str:
        return (
            f"<Variant id={self.id} sku={self.sku!r} "
            f"size={self.size!r} color={self.color!r} "
            f"price=PKR{self.price_pkr}>"
        )


@event.listens_for(Product, 'before_insert')
@event.listens_for(Product, 'before_update')
def synchronize_product_lifecycle(mapper, connection, product):
    """Compatibility for legacy ORM callers; owner APIs write lifecycle explicitly."""
    state = sa_inspect(product)
    if product.status is None:
        product.status = 'draft' if product.is_active is False else 'published'
    elif state.attrs.is_active.history.has_changes() and not state.attrs.status.history.has_changes():
        if product.status != 'archived':
            product.status = 'published' if product.is_active else 'draft'
    product.is_active = product.status == 'published'


class ProductCollection(Base):
    """
    Many-to-many association linking products to multiple collections.
    """
    __tablename__ = "product_collections"
    __table_args__ = (
        Index("ix_product_collections_collection_id", "collection_id"),
        Index("ix_product_collections_product_id", "product_id"),
    )

    product_id: Mapped[str] = mapped_column(ForeignKey("products.id", ondelete="CASCADE"), primary_key=True)
    collection_id: Mapped[str] = mapped_column(ForeignKey("collections.id", ondelete="CASCADE"), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, server_default=text("now()"))

    product: Mapped["Product"] = relationship("Product", back_populates="collection_links")
    collection: Mapped["Collection"] = relationship("Collection", back_populates="product_links")

