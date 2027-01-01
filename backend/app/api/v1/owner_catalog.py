"""Owner-protected catalog API. No stock writes or public authoring endpoints."""
from typing import Literal
import uuid
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload
from app.database import get_db
from app.dependencies.auth import OwnerPrincipal, require_owner_session
from app.models.catalog import Product, Collection, Variant
from app.models.inventory import SupplierVariant
from app.schemas.owner_catalog import ProductCreate, ProductUpdate, VersionCommand, CollectionCreate, CollectionUpdate, CollectionReorder
from app.services import owner_catalog as service
from app.services import cache
from app.services.stock_events import publish_stock_update

router = APIRouter(prefix='/admin', tags=['Owner catalog'], dependencies=[Depends(require_owner_session)])


def persist(db, operation, serializer):
    try:
        obj = operation()
        db.flush()
        response = serializer(obj)
        db.commit()
        return response
    except service.CatalogError as error:
        db.rollback()
        raise HTTPException(error.status, error.detail) from None
    except IntegrityError as error:
        db.rollback()
        name = getattr(getattr(error.orig, 'diag', None), 'constraint_name', '') or ''
        if 'sku' in name: field, code = 'variants.sku', 'duplicate_sku'
        elif 'slug' in name: field, code = 'slug', 'duplicate_slug'
        elif 'size_color' in name: field, code = 'variants', 'duplicate_variant_options'
        else: field, code = 'catalog', 'catalog_constraint'
        status = 409 if code.startswith('duplicate') else 422
        raise HTTPException(status, {'code': code, 'message': 'This value conflicts with a catalog rule.',
            'fields': [{'field': field, 'code': code, 'message': 'Use a unique, valid value.'}]}) from None


@router.get('/products')
def list_products(db: Session = Depends(get_db), search: str = Query(default='', max_length=200),
                  status: Literal['draft', 'published', 'archived'] | None = None,
                  collection_id: str | None = Query(default=None, max_length=100),
                  supplier_id: uuid.UUID | None = Query(default=None),
                  page: int = Query(default=1, ge=1), page_size: int = Query(default=20, ge=1, le=100)):
    query = select(Product)
    if search.strip():
        term = search.strip()
        query = query.where(or_(Product.title.icontains(term, autoescape=True), Product.slug.icontains(term, autoescape=True),
                               Product.variants.any(Variant.sku.icontains(term, autoescape=True))))
    if status: query = query.where(Product.status == status)
    if collection_id == 'unassigned': query = query.where(Product.collection_id.is_(None))
    elif collection_id:
        from app.models.catalog import ProductCollection
        query = query.where(
            or_(
                Product.collection_id == collection_id,
                Product.id.in_(
                    select(ProductCollection.product_id).where(ProductCollection.collection_id == collection_id)
                )
            )
        )
    if supplier_id is not None:
        query = query.where(
            or_(
                Product.vendor_id == supplier_id,
                Product.id.in_(
                    select(Variant.product_id)
                    .join(SupplierVariant, SupplierVariant.variant_id == Variant.id)
                    .where(
                        SupplierVariant.supplier_id == supplier_id,
                        SupplierVariant.active.is_(True),
                    )
                ),
            )
        )
    total = db.scalar(select(func.count()).select_from(query.subquery()))
    products = db.scalars(query.options(selectinload(Product.variants), selectinload(Product.collection), selectinload(Product.collection_links), selectinload(Product.media_links))
                         .order_by(Product.created_at.desc(), Product.id).offset((page-1)*page_size).limit(page_size)).all()
    return {'products': [service.product_response(p) for p in products], 'total': total, 'page': page, 'page_size': page_size}


@router.post('/products', status_code=201)
def create_product(
    payload: ProductCreate,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
):
    res = persist(db, lambda: service.create_product(db, payload, actor_user_id=principal.owner.user_id), service.product_response)
    vids = [v['id'] for v in (res.get('variants') or []) if v.get('id') is not None]
    if vids:
        publish_stock_update(vids, db)
    return res


@router.get('/products/{product_id}')
def product_detail(product_id: str, db: Session = Depends(get_db)):
    product = db.get(Product, product_id)
    if product is None: raise HTTPException(404, 'Product not found')
    return service.product_response(product)


@router.post('/products/{product_id}')
def update_product(
    product_id: str,
    payload: ProductUpdate,
    db: Session = Depends(get_db),
    principal: OwnerPrincipal = Depends(require_owner_session),
):
    res = persist(db, lambda: service.edit_product(db, product_id, payload, actor_user_id=principal.owner.user_id), service.product_response)
    vids = [v['id'] for v in (res.get('variants') or []) if v.get('id') is not None]
    if vids:
        publish_stock_update(vids, db)
    return res


@router.post('/products/{product_id}/{action}')
def product_transition(product_id: str, action: Literal['publish', 'unpublish', 'archive', 'restore'],
                       payload: VersionCommand, db: Session = Depends(get_db)):
    res = persist(db, lambda: service.transition(db, product_id, payload, action), service.product_response)
    vids = [v['id'] for v in (res.get('variants') or []) if v.get('id') is not None]
    if vids:
        publish_stock_update(vids, db)
    return res


@router.delete('/products/{product_id}', status_code=200)
def delete_product(product_id: str, db: Session = Depends(get_db)):
    return persist(db, lambda: service.delete_product(db, product_id), lambda p: {'deleted': True, 'id': product_id})


@router.get('/collections')
def collections(db: Session = Depends(get_db)):
    from sqlalchemy import func
    from app.models.catalog import ProductCollection
    cache_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        adm_col_ep = cache.get_epochs_for_scope(scope, 'adm_col')[0]
        cache_key = cache.admin_key(scope, 'collections', adm_col_ep)
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict) and 'collections' in cached:
            return cached
    rows = db.scalars(select(Collection).order_by(Collection.display_order, Collection.id)).all()
    counts = dict(db.execute(
        select(ProductCollection.collection_id, func.count(ProductCollection.product_id))
        .group_by(ProductCollection.collection_id)
    ).all())
    cols = []
    for c in rows:
        d = service.collection_response(c)
        d['product_count'] = counts.get(c.id, 0)
        cols.append(d)
    payload = {'collections': cols, 'total': len(rows)}
    if cache_key:
        cache.set_json(cache_key, payload, 600)
    return payload


@router.post('/collections', status_code=201)
def create_collection(payload: CollectionCreate, db: Session = Depends(get_db)):
    return persist(db, lambda: service.create_collection(db, payload), service.collection_response)


@router.post('/collections/reorder')
def reorder_collections(payload: CollectionReorder, db: Session = Depends(get_db)):
    return persist(db, lambda: service.reorder_collections(db, payload),
                   lambda rows: {'collections': [service.collection_response(c) for c in sorted(rows, key=lambda c: c.display_order)]})


@router.post('/collections/{collection_id}')
def update_collection(collection_id: str, payload: CollectionUpdate, db: Session = Depends(get_db)):
    res = persist(db, lambda: service.edit_collection(db, collection_id, payload), service.collection_response)
    from app.models.catalog import ProductCollection
    col_vids = list(db.scalars(
        select(Variant.id)
        .join(Product, Product.id == Variant.product_id)
        .where(
            or_(
                Product.collection_id == collection_id,
                Product.id.in_(
                    select(ProductCollection.product_id).where(ProductCollection.collection_id == collection_id)
                ),
            )
        )
    ).all())
    if col_vids:
        publish_stock_update(col_vids, db)
    return res


@router.delete('/collections/{collection_id}', status_code=200)
def delete_collection(collection_id: str, db: Session = Depends(get_db)):
    return persist(db, lambda: service.delete_collection(db, collection_id), lambda c: {'deleted': True, 'id': collection_id})

