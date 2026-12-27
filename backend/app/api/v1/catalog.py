"""
Read-only catalog API endpoints — GET /api/v1/collections and /api/v1/products.

Rules:
- All responses exclude inactive collections, products, and variants.
- Product listing supports optional collection_id filter and bounded pagination.
- Hero products are a sub-set of products (is_hero=True) returned on demand.
- Prices are always structured with explicit PKR currency.
- Unknown or inactive slugs return 404 — no details about why are leaked.
- No write endpoints are defined in this file.
"""

from __future__ import annotations

import hashlib
from typing import Callable, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import TypeAdapter
from sqlalchemy.orm import Session

from app.database import get_db
from app.services import cache
from app.services.http_cache import etag_matches
from app.queries.catalog import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    get_active_collections,
    get_active_products,
    get_hero_products,
    get_active_hero_slides,
    get_min_price_minor,
    get_product_by_slug,
    get_product_by_id,
)
from app.schemas.catalog import (
    CollectionListResponse,
    CollectionSchema,
    CurrencyAmount,
    HeroMetaSchema,
    HeroProductSchema,
    HeroSlidePublicSchema,
    ProductDetailSchema,
    ProductListResponse,
    ProductSummarySchema,
    VariantSchema,
)

from app.queries.public_media import product_media, primary_alt, storefront_urls, storefront_framing
from app.queries.catalog_stock import public_availability


def uncached_catalog(response: Response):
    response.headers['Cache-Control'] = 'no-store'


router = APIRouter(tags=["catalog"])

_COLLECTIONS_CACHE_TTL = 60
_PRODUCTS_CACHE_TTL = 45
_HERO_CACHE_TTL = 60
_PRODUCT_DETAIL_CACHE_TTL = 45

_HERO_PRODUCTS_ADAPTER = TypeAdapter(list[HeroProductSchema])
_HERO_SLIDES_ADAPTER = TypeAdapter(list[HeroSlidePublicSchema])


def _public_json_http_response(
    request: Request,
    raw: bytes,
    *,
    max_age: int = 15,
    stale_while_revalidate: int = 60,
    must_revalidate: bool = False,
) -> Response:
    etag = f'"{hashlib.sha256(raw).hexdigest()[:20]}"'
    cache_control = (
        f"public, max-age={max_age}, must-revalidate"
        if must_revalidate
        else f"public, max-age={max_age}, stale-while-revalidate={stale_while_revalidate}"
    )
    headers = {
        "Cache-Control": cache_control,
        "ETag": etag,
    }
    if etag_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers=headers)
    return Response(content=raw, media_type="application/json", headers=headers)


def _cached_public_json(
    *,
    request: Request,
    db: Session,
    key_fn: Callable[[str], str],
    ttl_seconds: int,
    compute_fn: Callable[[], object],
    dump_fn: Callable[[object], bytes],
    max_age: int = 15,
    stale_while_revalidate: int = 60,
    must_revalidate: bool = False,
):
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        key = key_fn(scope)
        raw = cache.get_bytes(key)
        if raw is None:
            result = compute_fn()
            raw = dump_fn(result)
            cache.set_bytes(key, raw, ttl_seconds)
    else:
        raw = dump_fn(compute_fn())
    return _public_json_http_response(
        request,
        raw,
        max_age=max_age,
        stale_while_revalidate=stale_while_revalidate,
        must_revalidate=must_revalidate,
    )


def purchase_state(product, availability):
    states = [availability.get(v.id, 'unknown') for v in product.variants if v.is_active]
    return 'available' if 'available' in states else ('unknown' if 'unknown' in states else 'unavailable')


# ── Helpers ────────────────────────────────────────────────────────────────────


def _slide_media_url(asset):
    return f'/api/v1/media/{asset.id}/content' if asset and asset.state == 'ready' else None


def _build_product_summary(product, availability=None) -> ProductSummarySchema:
    min_minor = get_min_price_minor(product)
    urls = storefront_urls(product)
    framing = storefront_framing(product)
    return ProductSummarySchema(
        id=product.id,
        slug=product.slug,
        title=product.title,
        description=product.description,
        collection_id=product.collection_id,
        collection_ids=product.collection_ids,
        image_url=urls['image_url'],
        hover_image_url=urls.get('hover_image_url'),
        focal_x=framing['focal_x'],
        focal_y=framing['focal_y'],
        zoom_scale=framing['zoom_scale'],
        hover_focal_x=framing['hover_focal_x'],
        hover_focal_y=framing['hover_focal_y'],
        hover_zoom_scale=framing['hover_zoom_scale'],
        badge=product.badge,
        is_featured=bool(getattr(product, 'is_featured', False)),
        is_hero=product.is_hero,
        min_price=CurrencyAmount.from_minor(min_minor) if min_minor is not None else None,
        image_alt=primary_alt(product),
        availability=purchase_state(product, availability or {}),
    )


def _build_hero_product(product, availability=None) -> HeroProductSchema:
    min_minor = get_min_price_minor(product)
    urls = storefront_urls(product)
    return HeroProductSchema(
        id=product.id,
        slug=product.slug,
        title=product.title,
        description=product.description,
        collection_id=product.collection_id,
        collection_ids=product.collection_ids,
        image_url=urls['image_url'],
        hover_image_url=urls.get('hover_image_url'),
        badge=product.badge,
        is_featured=bool(getattr(product, 'is_featured', False)),
        is_hero=product.is_hero,
        hero_order=product.hero_order,
        hero_benefit=product.hero_benefit,
        hero_image_url=urls['hero_image_url'],
        hero_poster_url=urls['hero_poster_url'],
        hero_video_url=urls['hero_video_url'],
        min_price=CurrencyAmount.from_minor(min_minor) if min_minor is not None else None,
        image_alt=primary_alt(product),
        availability=purchase_state(product, availability or {}),
    )


def _build_product_detail(product, db=None) -> ProductDetailSchema:
    urls = storefront_urls(product)
    hero = None
    if product.is_hero:
        hero = HeroMetaSchema(
            order=product.hero_order,
            benefit=product.hero_benefit,
            image_url=urls['hero_image_url'],
            poster_url=urls['hero_poster_url'],
            video_url=urls['hero_video_url'],
        )

    variants = [VariantSchema.from_orm_model(v) for v in sorted(product.variants, key=lambda row: row.id) if v.is_active]
    if db is not None:
        from app.queries.catalog_stock import public_variant_stock_details
        stock_details = public_variant_stock_details(db, product.variants)
        for variant in variants:
            info = stock_details.get(variant.id)
            if info:
                variant.availability = info['availability']
                variant.stock_status = info['stock_status']
                variant.low_stock_count = info['low_stock_count']
                variant.cart_held_any = info['cart_held_any']

    return ProductDetailSchema(
        id=product.id,
        slug=product.slug,
        title=product.title,
        description=product.description,
        collection_id=product.collection_id,
        collection_ids=product.collection_ids,
        image_url=urls['image_url'],
        hover_image_url=urls.get('hover_image_url'),
        badge=product.badge,
        is_featured=bool(getattr(product, 'is_featured', False)),
        is_hero=product.is_hero,
        hero=hero,
        short_description=product.short_description,
        material=product.material,
        care=product.care,
        sizing=product.sizing,
        variants=variants,
        media=product_media(product),
    )


# ── Collections ────────────────────────────────────────────────────────────────


@router.get(
    "/collections",
    response_model=CollectionListResponse,
    summary="List active collections",
    description=(
        "Returns all active collections ordered by display_order. "
        "Inactive collections are excluded."
    ),
)
def list_collections(
    request: Request,
    db: Session = Depends(get_db),
    featured_only: bool = Query(default=False, description="When true, return only collections featured on the homepage."),
):
    def compute() -> CollectionListResponse:
        from sqlalchemy import func, select
        from app.models.catalog import ProductCollection, Product
        collections = get_active_collections(db, featured_only=featured_only)
        counts = dict(db.execute(
            select(ProductCollection.collection_id, func.count(ProductCollection.product_id))
            .join(Product, Product.id == ProductCollection.product_id)
            .where(Product.is_active.is_(True))
            .group_by(ProductCollection.collection_id)
        ).all())
        return CollectionListResponse(
            collections=[
                CollectionSchema(
                    id=c.id,
                    slug=c.slug,
                    name=c.name,
                    description=c.description,
                    image_url=c.image_url,
                    hover_image_url=c.hover_image_url,
                    focal_x=c.focal_x if getattr(c, 'focal_x', None) is not None else 50,
                    focal_y=c.focal_y if getattr(c, 'focal_y', None) is not None else 50,
                    zoom_scale=c.zoom_scale if getattr(c, 'zoom_scale', None) is not None else 1.0,
                    hover_focal_x=c.hover_focal_x if getattr(c, 'hover_focal_x', None) is not None else 50,
                    hover_focal_y=c.hover_focal_y if getattr(c, 'hover_focal_y', None) is not None else 50,
                    hover_zoom_scale=c.hover_zoom_scale if getattr(c, 'hover_zoom_scale', None) is not None else 1.0,
                    display_order=c.display_order,
                    is_featured=bool(getattr(c, 'is_featured', False)),
                    product_count=counts.get(c.id, 0),
                )
                for c in collections
            ],
            total=len(collections),
        )

    feat_flag = "feat" if featured_only else "all"
    return _cached_public_json(
        request=request,
        db=db,
        key_fn=lambda scope: cache.cust_key(scope, "cols", cache.get_epochs_for_scope(scope, "cat")[0], feat_flag),
        ttl_seconds=_COLLECTIONS_CACHE_TTL,
        compute_fn=compute,
        dump_fn=lambda m: m.model_dump_json().encode("utf-8"),
    )


# ── Products ───────────────────────────────────────────────────────────────────


@router.get(
    "/products",
    response_model=ProductListResponse,
    summary="List active products",
    description=(
        "Returns paginated active products. "
        "Filter by collection_id to get products for a specific collection. "
        "Inactive products and variants are excluded. "
        "Prices reflect the lowest active variant price."
    ),
)
def list_products(
    request: Request,
    db: Session = Depends(get_db),
    collection_id: Optional[str] = Query(
        default=None,
        description="Filter by collection ID (e.g. 'essentials').",
    ),
    featured_only: bool = Query(
        default=False,
        description="When true, return only products featured on the homepage.",
    ),
    page: int = Query(default=1, ge=1, description="Page number, 1-indexed."),
    page_size: int = Query(
        default=DEFAULT_PAGE_SIZE,
        ge=1,
        le=MAX_PAGE_SIZE,
        description=f"Results per page. Maximum {MAX_PAGE_SIZE}.",
    ),
):
    col_digest = hashlib.sha256((collection_id or "*").encode("utf-8")).hexdigest()[:16]
    feat_flag = "feat" if featured_only else "all"

    def compute() -> ProductListResponse:
        products, total = get_active_products(
            db, collection_id=collection_id, featured_only=featured_only, page=page, page_size=page_size
        )
        availability = public_availability(db, [v for p in products for v in p.variants if v.is_active])
        return ProductListResponse(
            products=[_build_product_summary(p, availability) for p in products],
            total=total,
            page=page,
            page_size=page_size,
            collection_id=collection_id,
        )

    def key_fn(scope: str) -> str:
        cat_ep, stock_ep = cache.get_epochs_for_scope(scope, "cat", "stock")
        return cache.cust_key(scope, "prods", cat_ep, stock_ep, col_digest, feat_flag, str(page), str(page_size))

    return _cached_public_json(
        request=request,
        db=db,
        key_fn=key_fn,
        ttl_seconds=_PRODUCTS_CACHE_TTL,
        compute_fn=compute,
        dump_fn=lambda m: m.model_dump_json().encode("utf-8"),
    )


@router.get(
    "/products/hero",
    response_model=list[HeroProductSchema],
    summary="List hero products",
    description=(
        "Returns active products flagged for the homepage hero carousel, "
        "ordered by hero_order. Returns an empty list if none are configured. "
        "The frontend must handle the empty-hero case gracefully."
    ),
)
def list_hero_products(request: Request, db: Session = Depends(get_db)):
    def compute() -> list[HeroProductSchema]:
        slides = get_active_hero_slides(db)
        if slides:
            slide_products = [s.product for s in slides if s.product is not None]
            slide_availability = public_availability(
                db, [v for p in slide_products for v in p.variants if v.is_active]
            )
            result = []
            for s in slides:
                p = s.product
                v_url = _slide_media_url(s.video)
                p_url = _slide_media_url(s.poster) or (_slide_media_url(s.video.poster) if s.video and s.video.poster else None)
                img_url = _slide_media_url(s.image)
                min_minor = get_min_price_minor(p) if p else None
                p_urls = storefront_urls(p) if p else {}
                result.append(HeroProductSchema(
                    id=p.id if p else s.id,
                    slide_id=s.id,
                    slug=p.slug if p else None,
                    title=s.title or (p.title if p else 'AlphaZee'),
                    description=p.description if p else None,
                    collection_id=p.collection_id if p else s.target_collection_id,
                    image_url=p_urls.get('image_url') or img_url or p_url,
                    hover_image_url=p_urls.get('hover_image_url'),
                    badge=p.badge if p else None,
                    is_hero=True,
                    hero_order=s.display_order,
                    hero_benefit=s.benefit or (p.hero_benefit if p else None),
                    hero_image_url=img_url or p_urls.get('hero_image_url'),
                    hero_poster_url=p_url or p_urls.get('hero_poster_url'),
                    hero_video_url=v_url or p_urls.get('hero_video_url'),
                    min_price=CurrencyAmount.from_minor(min_minor) if min_minor is not None else None,
                    image_alt=primary_alt(p) if p else (s.title or ''),
                    availability=purchase_state(p, slide_availability) if p else 'unknown',
                ))
            return result

        products = get_hero_products(db)
        availability = public_availability(db, [v for p in products for v in p.variants if v.is_active])
        return [_build_hero_product(p, availability) for p in products]

    def key_fn(scope: str) -> str:
        cat_ep, stock_ep = cache.get_epochs_for_scope(scope, "cat", "stock")
        return cache.cust_key(scope, "hero_prods", cat_ep, stock_ep)

    return _cached_public_json(
        request=request,
        db=db,
        key_fn=key_fn,
        ttl_seconds=_HERO_CACHE_TTL,
        compute_fn=compute,
        dump_fn=lambda m: _HERO_PRODUCTS_ADAPTER.dump_json(m),
    )


def list_hero_slides(db: Session = Depends(get_db)) -> list[HeroSlidePublicSchema]:
    slides = get_active_hero_slides(db)
    result = []
    for s in slides:
        p = s.product
        c = s.collection or (p.collection if p else None)
        min_minor = get_min_price_minor(p) if p else None
        v_url = _slide_media_url(s.video)
        p_url = _slide_media_url(s.poster) or (_slide_media_url(s.video.poster) if s.video and s.video.poster else None)
        img_url = _slide_media_url(s.image)
        result.append(HeroSlidePublicSchema(
            id=s.id,
            title=s.title or (p.title if p else None),
            benefit=s.benefit or (p.hero_benefit if p else None),
            video_url=v_url,
            poster_url=p_url,
            image_url=img_url,
            display_order=s.display_order,
            is_enabled=s.is_enabled,
            focal_x=s.focal_x if getattr(s, 'focal_x', None) is not None else 50,
            focal_y=s.focal_y if getattr(s, 'focal_y', None) is not None else 50,
            zoom_scale=s.zoom_scale if getattr(s, 'zoom_scale', None) is not None else 1.0,
            target_product_id=p.id if p else None,
            target_product_slug=p.slug if p else None,
            target_collection_id=c.id if c else None,
            target_collection_slug=c.slug if c else None,
            min_price=CurrencyAmount.from_minor(min_minor) if min_minor is not None else None,
        ))
    return result


@router.get(
    "/hero/slides",
    response_model=list[HeroSlidePublicSchema],
    summary="List active hero slides",
    description="Returns active homepage hero playlist slides ordered by display_order.",
)
def hero_slides_endpoint(request: Request, db: Session = Depends(get_db)):
    return _cached_public_json(
        request=request,
        db=db,
        key_fn=lambda scope: cache.cust_key(scope, "hero_slides", cache.get_epochs_for_scope(scope, "cat")[0]),
        ttl_seconds=_HERO_CACHE_TTL,
        compute_fn=lambda: list_hero_slides(db),
        dump_fn=lambda m: _HERO_SLIDES_ADAPTER.dump_json(m),
    )


@router.get('/catalog/products/{product_id}', response_model=ProductDetailSchema, dependencies=[Depends(uncached_catalog)])
def product_by_identity(product_id: str, db: Session = Depends(get_db)):
    product = get_product_by_id(db, product_id)
    if product is None:
        raise HTTPException(404, 'Product not found')
    return _build_product_detail(product, db)


@router.get(
    "/products/{slug}",
    response_model=ProductDetailSchema,
    summary="Get product detail",
    description=(
        "Returns full product detail including all active variants with "
        "availability and price. "
        "Returns 404 for unknown or inactive slugs."
    ),
    responses={
        404: {"description": "Product not found or inactive."},
    },
)
def get_product(slug: str, request: Request, db: Session = Depends(get_db)):
    slug_digest = hashlib.sha256(slug.encode("utf-8")).hexdigest()[:24]

    def compute() -> ProductDetailSchema:
        product = get_product_by_slug(db, slug)
        if product is None:
            raise HTTPException(status_code=404, detail="Product not found")
        return _build_product_detail(product, db)

    def key_fn(scope: str) -> str:
        cat_ep, stock_ep = cache.get_epochs_for_scope(scope, "cat", "stock")
        return cache.cust_key(scope, "prod", cat_ep, stock_ep, slug_digest)

    return _cached_public_json(
        request=request,
        db=db,
        key_fn=key_fn,
        ttl_seconds=_PRODUCT_DETAIL_CACHE_TTL,
        compute_fn=compute,
        dump_fn=lambda m: m.model_dump_json().encode("utf-8"),
        max_age=0,
        must_revalidate=True,
    )
