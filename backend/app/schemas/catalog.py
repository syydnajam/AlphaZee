"""
Pydantic response schemas for the AlphaZee catalog API (v1).

Design rules:
- Prices are exposed as both `price_pkr` (integer whole rupees) and
  `price_minor` (raw paisas) so callers can use either without ambiguity.
- Currency is always documented — no naked numbers.
- Inactive records are never included in list responses (filtered at query layer).
- Hero fields only present on products where is_hero=True.
- Variant availability is always a string enum value: available / unavailable / unknown.
"""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, ConfigDict, Field


# ── Shared helpers ─────────────────────────────────────────────────────────────


class CurrencyAmount(BaseModel):
    """Structured price value with explicit currency."""

    minor: int = Field(
        description="Price in PKR minor units (paisas). 1 PKR = 100 paisas."
    )
    pkr: int = Field(description="Price in whole PKR (minor // 100).")
    currency: str = Field(default="PKR", description="ISO 4217 currency code.")
    formatted: str = Field(description="Human-readable price string, e.g. 'PKR 3,450'.")

    @classmethod
    def from_minor(cls, minor: int) -> "CurrencyAmount":
        pkr = minor // 100
        if minor % 100 != 0:
            formatted = f"PKR {minor / 100:,.2f}"
        else:
            formatted = f"PKR {pkr:,}"
        return cls(
            minor=minor,
            pkr=pkr,
            currency="PKR",
            formatted=formatted,
        )


# ── Variant ────────────────────────────────────────────────────────────────────


class VariantSchema(BaseModel):
    """A single purchasable variant (size + color combination)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    sku: str
    size: Optional[str] = None
    color: Optional[str] = None
    price: CurrencyAmount
    availability: str = Field(
        description="One of: available, unavailable, unknown."
    )
    stock_status: str = Field(
        default="out_of_stock",
        description="One of: in_stock, low_stock, last_piece, held_in_carts, out_of_stock.",
    )
    low_stock_count: Optional[int] = Field(
        default=None,
        description="Populated only when 1 <= available <= 5; otherwise null.",
    )
    cart_held_any: bool = Field(
        default=False,
        description="True when one or more units are currently held in active shopper carts.",
    )

    @classmethod
    def from_orm_model(cls, variant) -> "VariantSchema":  # type: ignore[override]
        return cls(
            id=variant.id,
            sku=variant.sku,
            size=variant.size,
            color=variant.color,
            price=CurrencyAmount.from_minor(variant.price_minor),
            availability=variant.availability.value,
            stock_status="in_stock" if variant.availability.value == "available" else "out_of_stock",
        )


# ── Collection ─────────────────────────────────────────────────────────────────


class CollectionSchema(BaseModel):
    """A product collection shown in the storefront filter bar."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: str
    name: str
    description: Optional[str] = None
    image_url: Optional[str] = None
    hover_image_url: Optional[str] = None
    focal_x: int = 50
    focal_y: int = 50
    zoom_scale: float = 1.0
    hover_focal_x: int = 50
    hover_focal_y: int = 50
    hover_zoom_scale: float = 1.0
    display_order: int
    is_featured: bool = False
    product_count: Optional[int] = None


class CollectionListResponse(BaseModel):
    collections: list[CollectionSchema]
    total: int


# ── Product (list item) ────────────────────────────────────────────────────────


class PublicMediaSchema(BaseModel):
    """Explicit customer metadata; never includes filenames, storage keys or owners."""
    id: str
    role: str
    variant_id: Optional[int] = None
    display_order: int
    alt_text: str
    kind: str
    content_type: str
    url: str
    width: int
    height: int
    duration_ms: Optional[int] = None
    poster_url: Optional[str] = None
    focal_x: int = 50
    focal_y: int = 50
    zoom_scale: float = 1.0


class ProductSummarySchema(BaseModel):
    """
    Condensed product representation used in listing responses.

    Includes only the lowest active variant price for display — the full
    variant list is available via the product detail endpoint.
    """

    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: str
    title: str
    description: Optional[str] = None
    collection_id: Optional[str] = None
    collection_ids: list[str] = Field(default_factory=list)
    image_url: Optional[str] = None
    hover_image_url: Optional[str] = None
    focal_x: int = 50
    focal_y: int = 50
    zoom_scale: float = 1.0
    hover_focal_x: int = 50
    hover_focal_y: int = 50
    hover_zoom_scale: float = 1.0
    badge: Optional[str] = None
    is_featured: bool = False
    is_hero: bool
    image_alt: str = ''
    availability: str = 'unknown'

    # Lowest active variant price (for card display)
    min_price: Optional[CurrencyAmount] = Field(
        default=None,
        description=(
            "Lowest price across all active variants. "
            "Null if the product has no active variants."
        ),
    )


class ProductListResponse(BaseModel):
    products: list[ProductSummarySchema]
    total: int
    page: int
    page_size: int
    collection_id: Optional[str] = None


# ── Product (detail) ──────────────────────────────────────────────────────────


class HeroMetaSchema(BaseModel):
    """Hero carousel presentation data — only present when is_hero=True."""

    order: Optional[int] = None
    benefit: Optional[str] = None
    image_url: Optional[str] = None
    poster_url: Optional[str] = None
    video_url: Optional[str] = None


class HeroProductSchema(BaseModel):
    """
    Product representation for the homepage hero carousel.
    Contains presentation media, benefit text, and lowest variant price.
    """

    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: Optional[str] = None
    title: str
    description: Optional[str] = None
    collection_id: Optional[str] = None
    image_url: Optional[str] = None
    hover_image_url: Optional[str] = None
    badge: Optional[str] = None
    is_featured: bool = False
    is_hero: bool = True
    image_alt: str = ''
    availability: str = 'unknown'
    hero_order: Optional[int] = None
    hero_benefit: Optional[str] = None
    hero_image_url: Optional[str] = None
    hero_poster_url: Optional[str] = None
    hero_video_url: Optional[str] = None
    slide_id: Optional[str] = None
    min_price: Optional[CurrencyAmount] = Field(
        default=None,
        description="Lowest price across all active variants.",
    )


class HeroSlidePublicSchema(BaseModel):
    """Dedicated homepage hero slide representation."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    title: Optional[str] = None
    benefit: Optional[str] = None
    video_url: Optional[str] = None
    poster_url: Optional[str] = None
    image_url: Optional[str] = None
    display_order: int = 0
    is_enabled: bool = True
    focal_x: int = 50
    focal_y: int = 50
    zoom_scale: float = 1.0
    target_product_id: Optional[str] = None
    target_product_slug: Optional[str] = None
    target_collection_id: Optional[str] = None
    target_collection_slug: Optional[str] = None
    min_price: Optional[CurrencyAmount] = None


class ProductDetailSchema(BaseModel):
    """
    Full product detail including all active variants.

    Hero fields are bundled under `hero` and only present when is_hero=True.
    Variant availability is explicitly stated — never inferred.
    """

    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: str
    title: str
    description: Optional[str] = None
    short_description: Optional[str] = None
    material: Optional[str] = None
    care: Optional[str] = None
    sizing: Optional[str] = None
    collection_id: Optional[str] = None
    collection_ids: list[str] = Field(default_factory=list)
    image_url: Optional[str] = None
    hover_image_url: Optional[str] = None
    badge: Optional[str] = None
    is_featured: bool = False
    is_hero: bool
    hero: Optional[HeroMetaSchema] = None
    variants: list[VariantSchema]
    media: list[PublicMediaSchema] = Field(default_factory=list)

