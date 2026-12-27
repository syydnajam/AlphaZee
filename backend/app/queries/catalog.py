"""
Catalog query functions for AlphaZee.

All functions accept a SQLAlchemy Session and return ORM objects or None.
They never raise HTTP exceptions — that is the route layer's responsibility.

Rules:
- Public queries always filter is_active=True on collections, products,
  and variants. Inactive records are invisible to API consumers.
- Pagination uses LIMIT/OFFSET with a capped maximum page size.
- Hero products are selected by is_hero=True, ordered by hero_order ASC.
- The catalog is the single source of truth for prices; no price logic
  belongs in route handlers.
"""

from __future__ import annotations

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, selectinload

from app.models.catalog import Collection, Product, ProductCollection, Variant
from app.models.media import MediaAsset, ProductMedia


def public_loads():
    return (selectinload(Product.variants.and_(Variant.is_active.is_(True))),
            selectinload(Product.collection_links),
            selectinload(Product.media_links).selectinload(ProductMedia.asset).selectinload(MediaAsset.poster))

# ── Constants ──────────────────────────────────────────────────────────────────

MAX_PAGE_SIZE = 100
DEFAULT_PAGE_SIZE = 20


# ── Collections ────────────────────────────────────────────────────────────────


def get_active_collections(db: Session, *, featured_only: bool = False) -> list[Collection]:
    """Return active collections (optionally filtered to is_featured) ordered by display_order ASC, then name."""
    stmt = select(Collection).where(Collection.is_active.is_(True))
    if featured_only:
        stmt = stmt.where(Collection.is_featured.is_(True))
    stmt = stmt.order_by(Collection.display_order.asc(), Collection.name.asc())
    return list(db.scalars(stmt).all())


# ── Products ───────────────────────────────────────────────────────────────────


def get_active_products(
    db: Session,
    *,
    collection_id: str | None = None,
    featured_only: bool = False,
    page: int = 1,
    page_size: int = DEFAULT_PAGE_SIZE,
) -> tuple[list[Product], int]:
    """
    Return a paginated list of active products with their active variants
    eager-loaded.

    Products whose parent collection is inactive are excluded.
    Returns (products, total_count) where total_count is the un-paginated count
    for the given filter (used to build pagination metadata).
    """
    page_size = min(page_size, MAX_PAGE_SIZE)
    offset = (page - 1) * page_size

    # Base filter — outer join Collection to support products with or without collections
    base_stmt = (
        select(Product)
        .outerjoin(Collection, Product.collection_id == Collection.id)
        .where(
            Product.is_active.is_(True),
            Product.status == 'published',
            or_(Product.collection_id.is_(None), Collection.is_active.is_(True)),
        )
    )
    if featured_only:
        base_stmt = base_stmt.where(Product.is_featured.is_(True))
    if collection_id:
        target_col_ids = select(Collection.id).where(
            Collection.is_active.is_(True),
            or_(Collection.id == collection_id, Collection.slug == collection_id)
        )
        base_stmt = base_stmt.where(
            or_(
                Product.collection_id == collection_id,
                Collection.id == collection_id,
                Collection.slug == collection_id,
                Product.id.in_(
                    select(ProductCollection.product_id).where(
                        ProductCollection.collection_id.in_(target_col_ids)
                    )
                ),
            )
        )

    # Data query — eager-load only active variants, with stable secondary sort
    data_stmt = (
        base_stmt
        .options(
            *public_loads()
        )
        .order_by(Product.created_at.desc(), Product.id.asc())
        .limit(page_size)
        .offset(offset)
    )
    products = list(db.scalars(data_stmt).all())

    # Skip COUNT(*) on the common last/only page when row count already proves total.
    if (page == 1 or len(products) > 0) and len(products) < page_size:
        total = offset + len(products)
    else:
        count_stmt = select(func.count()).select_from(base_stmt.subquery())
        total = db.scalar(count_stmt) or 0

    return products, total


def get_product_by_slug(db: Session, slug: str) -> Product | None:
    return get_public_product(db, Product.slug == slug)


def get_product_by_id(db: Session, product_id: str) -> Product | None:
    return get_public_product(db, Product.id == product_id)


def get_public_product(db: Session, identity) -> Product | None:
    """
    Return a single active product by slug with active variants eager-loaded.

    Returns None if the product does not exist, is inactive, or belongs to
    an inactive collection — the route layer translates None to a 404 response.
    """
    stmt = (
        select(Product)
        .outerjoin(Collection, Product.collection_id == Collection.id)
        .where(
            identity,
            Product.is_active.is_(True),
            Product.status == 'published',
            or_(Product.collection_id.is_(None), Collection.is_active.is_(True)),
        )
        .options(
            *public_loads()
        )
    )
    return db.scalars(stmt).first()


def get_hero_products(db: Session) -> list[Product]:
    """
    Return active hero products ordered by hero_order ASC, then id ASC.

    Hero products belonging to inactive collections are excluded.
    Used by the homepage hero carousel. Returns an empty list if no hero
    products exist — the frontend must handle this case gracefully.
    """
    stmt = (
        select(Product)
        .outerjoin(Collection, Product.collection_id == Collection.id)
        .where(
            Product.is_active.is_(True),
            Product.status == 'published',
            Product.is_hero.is_(True),
            or_(Product.collection_id.is_(None), Collection.is_active.is_(True)),
        )
        .options(
            *public_loads()
        )
        .order_by(Product.hero_order.asc().nullslast(), Product.id.asc())
    )
    return list(db.scalars(stmt).all())


def get_active_hero_slides(db: Session):
    """
    Return active enabled hero slides ordered by display_order ASC, then id ASC.
    """
    from app.models.media import HeroSlide
    from sqlalchemy.orm import selectinload
    stmt = (
        select(HeroSlide)
        .where(HeroSlide.is_enabled.is_(True))
        .options(
            selectinload(HeroSlide.video).selectinload(MediaAsset.poster),
            selectinload(HeroSlide.poster),
            selectinload(HeroSlide.image),
            selectinload(HeroSlide.product).selectinload(Product.variants),
            selectinload(HeroSlide.product).selectinload(Product.media_links).selectinload(ProductMedia.asset),
            selectinload(HeroSlide.collection),
        )
        .order_by(HeroSlide.display_order.asc(), HeroSlide.created_at.asc(), HeroSlide.id.asc())
    )
    return list(db.scalars(stmt).all())


# ── Price helpers ─────────────────────────────────────────────────────────────


def get_min_price_minor(product: Product) -> int | None:
    """
    Return the lowest price_minor across all active variants, or None.

    Used to populate the `min_price` field on list responses.
    """
    active_prices = [v.price_minor for v in product.variants if v.is_active and v.price_minor is not None]
    return min(active_prices) if active_prices else None
