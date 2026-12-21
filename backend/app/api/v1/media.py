"""Authenticated uploads/associations and controlled public immutable bytes."""
from datetime import datetime, timedelta, timezone
from typing import Annotated
from azure.core.exceptions import AzureError
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from pydantic import BaseModel, ConfigDict, Field
from app.config import settings
from app.database import get_db
from app.dependencies.auth import require_owner_session, require_session_token, OwnerPrincipal
import math
from app.models.catalog import Collection, Product, Variant
from app.models.media import CatalogUpload, HeroSlide, MediaAsset, ProductMedia
from app.models.store_settings import StoreSettings
from app.models.suppliers import UserAccount
from app.schemas.media import (
    AdminMediaDetailResponse, MediaDerivativeInfo, MediaDuplicateItem,
    MediaUsageCollectionItem, MediaUsageHeroSlideItem, MediaUsagePosterVideoItem,
    MediaUsageProductItem, ServerTelemetrySnapshot,
    ProductMediaCommand, CollectionMediaCommand, PosterCommand, StrictCommand,
    AttachMediaCommand, DetachMediaCommand, ReorderMediaCommand, SetRolesCommand,
    HeroSlideCreateCommand, HeroSlideUpdateCommand, HeroSlideReorderCommand,
    MediaRenameCommand, MediaFramingCommand
)
from app.services import media as service
from app.services import media_storage as storage
from app.services import media_worker
from app.services import cache
from app.services.server_telemetry import get_server_telemetry
from app.services.http_cache import etag_matches
from app.services.catalog_blob import BLOCK_SIZE, CatalogOriginals, managed_blob_service
from app.services.owner_catalog import CatalogError, product_response, collection_response
from app.api.v1.owner_catalog import persist

router = APIRouter(prefix='/admin/media', tags=['Owner media'], dependencies=[Depends(require_owner_session)])
public_router = APIRouter(tags=['Public catalog media'])

UploadId = Annotated[str, Field(pattern=r'^[a-f0-9]{32}$')]


class UploadSessionCommand(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    upload_id: UploadId
    filename: str = Field(min_length=1, max_length=200)
    size: int = Field(gt=0)


def originals_store():
    if not (settings.catalog_upload_account and settings.catalog_upload_enabled):
        raise HTTPException(404, 'Direct catalog uploads are unavailable')
    return CatalogOriginals(managed_blob_service(settings.catalog_upload_account), settings.catalog_upload_container)


def upload_status(row, db):
    result = {'id': row.id, 'state': row.state, 'failure_reason': row.failure_reason}
    if row.state == 'ready':
        asset = db.get(MediaAsset, row.id)
        if asset is None or asset.state != 'ready':
            return {**result, 'state': 'failed', 'failure_reason': 'This library asset has been removed'}
        result['asset'] = service.owner_asset(asset, db)
    return result


def find_upload(db, upload_id, owner_id, *, lock=False):
    statement = select(CatalogUpload).where(CatalogUpload.id == upload_id, CatalogUpload.owner_id == owner_id)
    row = db.scalar(statement.with_for_update() if lock else statement)
    if row is None:
        raise HTTPException(404, 'Upload session not found')
    return row


@router.post('/uploads')
def begin_upload(payload: UploadSessionCommand, principal: OwnerPrincipal = Depends(require_owner_session),
                 db: Session = Depends(get_db), originals: CatalogOriginals = Depends(originals_store)):
    try:
        kind, _, _ = storage.upload_type(payload.filename, None)
    except CatalogError as error:
        raise HTTPException(error.status, error.detail) from None
    size_limit = settings.catalog_upload_photo_limit if kind == 'image' else settings.catalog_upload_video_limit
    if payload.size > size_limit:
        raise HTTPException(413, f'{kind.title()} exceeds the {size_limit // 1024**2} MiB upload limit')

    now = datetime.now(timezone.utc)
    owner_id = principal.owner.user_id
    # Serialize quotas across separate sessions for the same owner.
    db.execute(select(UserAccount.id).where(UserAccount.id == owner_id).with_for_update())
    row = db.get(CatalogUpload, payload.upload_id)
    if row is None:
        recent = db.scalar(select(func.count()).select_from(CatalogUpload).where(
            CatalogUpload.owner_id == owner_id, CatalogUpload.created_at > now - timedelta(hours=24)))
        active = db.scalar(select(func.count()).select_from(CatalogUpload).where(
            CatalogUpload.owner_id == owner_id, CatalogUpload.expires_at > now,
            CatalogUpload.state.in_(['uploading', 'queued', 'processing'])))
        if recent >= 60 or active >= 5:
            raise HTTPException(429, 'Upload limit reached. Wait for current uploads to finish.')
        row = CatalogUpload(id=payload.upload_id, owner_id=owner_id, original_name=payload.filename,
                            kind=kind, byte_size=payload.size, state='uploading', created_at=now,
                            expires_at=now + timedelta(hours=24))
        db.add(row)
        db.commit()
    elif row.owner_id != owner_id or row.original_name != payload.filename or row.byte_size != payload.size:
        raise HTTPException(409, 'Upload session does not match this file')

    result = upload_status(row, db)
    if row.state != 'uploading':
        return result
    if row.expires_at <= now:
        raise HTTPException(410, 'Upload session expired. Start a new upload.')
    try:
        return {**result, 'url': originals.authorize(row.id, row.expires_at), 'block_size': BLOCK_SIZE,
                'staged_blocks': originals.staged_blocks(row.id, row.byte_size)}
    except AzureError:
        raise HTTPException(503, 'Storage is temporarily unavailable. Retry this upload.') from None


@router.get('/uploads/{upload_id}')
def direct_upload_status(upload_id: UploadId, principal: OwnerPrincipal = Depends(require_owner_session),
                         db: Session = Depends(get_db), _originals: CatalogOriginals = Depends(originals_store)):
    return upload_status(find_upload(db, upload_id, principal.owner.user_id), db)


@router.post('/uploads/{upload_id}/complete')
def complete_upload(upload_id: UploadId, principal: OwnerPrincipal = Depends(require_owner_session),
                    db: Session = Depends(get_db), originals: CatalogOriginals = Depends(originals_store)):
    row = find_upload(db, upload_id, principal.owner.user_id, lock=True)
    if row.state == 'uploading':
        if row.expires_at <= datetime.now(timezone.utc):
            raise HTTPException(410, 'Upload session expired. Start a new upload.')
        try:
            row.original_etag = originals.commit(row.id, row.byte_size)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except AzureError:
            raise HTTPException(503, 'Storage is temporarily unavailable. Retry this upload.') from None
        row.state = 'queued'
        db.commit()
    return upload_status(row, db)


@router.post('/queue', status_code=202, max_body_size=storage.BODY_LIMIT)
async def enqueue_media_upload(
    request: Request,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    try:
        async with request.form(max_files=1, max_fields=0) as form:
            file = form.get('file')
            if len(form) != 1 or not isinstance(file, UploadFile):
                raise HTTPException(422, 'Choose exactly one file using the file form field')
            row = await run_in_threadpool(
                media_worker.enqueue_local_upload,
                db,
                file,
                principal.owner.user_id,
            )
            return {
                'id': row.id,
                'state': row.state,
                'kind': row.kind,
                'original_name': row.original_name,
                'byte_size': row.byte_size,
            }
    except CatalogError as error:
        raise HTTPException(error.status, error.detail) from None


@router.get('/queue')
def list_media_queue(principal: OwnerPrincipal = Depends(require_owner_session), db: Session = Depends(get_db)):
    rows = db.scalars(
        select(CatalogUpload)
        .where(CatalogUpload.owner_id == principal.owner.user_id)
        .order_by(CatalogUpload.created_at.desc())
        .limit(20)
    ).all()
    busy, busy_reason = media_worker.server_is_busy()
    return {
        'server_busy': busy,
        'busy_reason': busy_reason,
        'jobs': [
            {
                'id': r.id,
                'original_name': r.original_name,
                'kind': r.kind,
                'byte_size': r.byte_size,
                'state': r.state,
                'failure_reason': r.failure_reason,
                'created_at': r.created_at.isoformat() if r.created_at else None,
                'finished_at': r.finished_at.isoformat() if r.finished_at else None,
            }
            for r in rows
        ],
    }


@router.get('/queue/{upload_id}')
def get_media_queue_status(
    upload_id: UploadId,
    principal: OwnerPrincipal = Depends(require_owner_session),
    db: Session = Depends(get_db),
):
    row = find_upload(db, upload_id, principal.owner.user_id)
    res = upload_status(row, db)
    busy, busy_reason = media_worker.server_is_busy()
    res['server_busy'] = busy
    res['busy_reason'] = busy_reason
    return res


@router.post('', status_code=201, max_body_size=storage.BODY_LIMIT)
async def upload(request: Request, token: str = Depends(require_session_token), db: Session = Depends(get_db)):
    # Router authentication already checked the owner. Do not keep that session
    # locked while the client streams the file or waits for a processing slot.
    await run_in_threadpool(db.rollback)
    try:
        async with request.form(max_files=1, max_fields=0) as form:
            file = form.get('file')
            if len(form) != 1 or not isinstance(file, UploadFile):
                raise HTTPException(422, 'Choose exactly one file using the file form field')
            def authorize_publication():
                return require_owner_session(request, token, db)

            return await run_in_threadpool(service.ingest, db, file, authorize_publication=authorize_publication)
    except CatalogError as error:
        raise HTTPException(error.status, error.detail) from None


@router.get('')
def library(
    db: Session = Depends(get_db),
    page: int = Query(1, ge=1),
    page_size: int = Query(10, ge=1, le=100),
    q: str | None = Query(None),
    kind: str | None = Query(None),
):
    return service.get_cached_admin_media_page(db, page=page, page_size=page_size, q=q, kind=kind)


@router.get('/hero/slides')
def get_hero_slides(db: Session = Depends(get_db)):
    cache_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        adm_hero_ep, cat_ep = cache.get_epochs_for_scope(scope, 'adm_hero', 'cat')
        cache_key = cache.admin_key(scope, 'hero_slides', adm_hero_ep, cat_ep)
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict) and 'slides' in cached:
            return cached
    payload = {'slides': service.list_hero_slides(db, include_disabled=True)}
    if cache_key:
        cache.set_json(cache_key, payload, 600)
    return payload


@router.post('/hero/slides', status_code=201)
def create_hero_slide(payload: HeroSlideCreateCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.create_hero_slide(db, payload), service.hero_slide_response)


@router.post('/hero/slides/reorder')
def reorder_hero_slides(payload: HeroSlideReorderCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.reorder_hero_slides(db, payload), lambda res: {'slides': res})


@router.post('/hero/slides/{slide_id}')
def update_hero_slide(slide_id: str, payload: HeroSlideUpdateCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.update_hero_slide(db, slide_id, payload), service.hero_slide_response)


@router.post('/hero/slides/{slide_id}/delete')
def delete_hero_slide(slide_id: str, payload: StrictCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.delete_hero_slide(db, slide_id, payload), lambda res: res)


@router.post('/products/{product_id}')
def product_media(product_id: str, payload: ProductMediaCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.replace_product_media(db, product_id, payload), product_response)


@router.post('/products/{product_id}/attach')
def attach_product_media(product_id: str, payload: AttachMediaCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.attach_product_media(db, product_id, payload), product_response)


@router.post('/products/{product_id}/detach')
def detach_product_media(product_id: str, payload: DetachMediaCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.detach_product_media(db, product_id, payload), product_response)


@router.post('/products/{product_id}/reorder')
def reorder_product_media(product_id: str, payload: ReorderMediaCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.reorder_product_media(db, product_id, payload), product_response)


@router.post('/products/{product_id}/roles')
def set_product_roles(product_id: str, payload: SetRolesCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.set_product_roles(db, product_id, payload), product_response)


@router.post('/collections/{collection_id}')
def collection_media(collection_id: str, payload: CollectionMediaCommand, db: Session = Depends(get_db)):
    return persist(db, lambda: service.set_collection_media(db, collection_id, payload), collection_response)


@router.post('/{asset_id}/poster')
def poster(asset_id: str, payload: PosterCommand, db: Session = Depends(get_db)):
    result = persist(db, lambda: service.set_poster(db, asset_id, payload), service.owner_asset)
    service.warm_admin_recent_media_cache(db, kinds=(None, result.get('kind')))
    return result


@router.post('/{asset_id}/rename')
def rename(asset_id: str, payload: MediaRenameCommand, db: Session = Depends(get_db)):
    result = persist(db, lambda: service.rename_asset(db, asset_id, payload), lambda a: service.owner_asset(a, db))
    service.warm_admin_recent_media_cache(db, kinds=(None, result.get('kind')))
    return result


@router.post('/{asset_id}/framing')
def framing(asset_id: str, payload: MediaFramingCommand, db: Session = Depends(get_db)):
    result = persist(db, lambda: service.update_media_framing(db, asset_id, payload), lambda a: service.owner_asset(a, db))
    service.warm_admin_recent_media_cache(db, kinds=(None, result.get('kind')))
    return result


@router.post('/{asset_id}/delete')
def remove(asset_id: str, payload: StrictCommand, db: Session = Depends(get_db)):
    result = persist(db, lambda: service.delete_asset(db, asset_id, payload), lambda res: res)
    service.warm_admin_recent_media_cache(db)
    return result


@router.get('/storage-summary', response_model=ServerTelemetrySnapshot)
def storage_summary(db: Session = Depends(get_db)):
    return ServerTelemetrySnapshot(**get_server_telemetry(db, include_media_breakdown=True))


def _format_aspect_ratio(w: int, h: int) -> str:
    if w <= 0 or h <= 0:
        return '—'
    g = math.gcd(w, h)
    rw, rh = w // g, h // g
    if rw > 40 or rh > 40:
        ratio = round(w / h, 2)
        return f'{ratio}:1'
    return f'{rw}:{rh}'


@router.get('/{asset_id}/detail', response_model=AdminMediaDetailResponse)
def media_detail(asset_id: str, db: Session = Depends(get_db)):
    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.state != 'ready':
        raise HTTPException(404, 'Media not found')

    pub = service.public_asset(asset)
    telemetry = get_server_telemetry(db, include_media_breakdown=True)

    # Master file & WebP derivatives disk inspection
    master_exists = False
    master_disk_bytes = asset.byte_size
    try:
        mpath = storage.object_path(asset.storage_key)
        if mpath.is_file():
            master_exists = True
            master_disk_bytes = int(mpath.stat().st_size)
    except CatalogError:
        pass

    variant_key = asset.storage_key if asset.kind == 'image' else None
    if not variant_key and asset.poster_id:
        poster_asset = db.get(MediaAsset, asset.poster_id)
        if poster_asset and poster_asset.state == 'ready':
            variant_key = poster_asset.storage_key

    derivatives: list[MediaDerivativeInfo] = []
    derivatives_total = 0
    for vname, spec in storage.VARIANT_SPECS.items():
        exists = False
        vbytes: int | None = None
        savings_pct: float | None = None
        if variant_key:
            try:
                vpath = storage.variant_path(variant_key, vname)
                if vpath.is_file():
                    exists = True
                    vbytes = int(vpath.stat().st_size)
                    derivatives_total += vbytes
                    if master_disk_bytes > 0:
                        savings_pct = round((1.0 - (vbytes / master_disk_bytes)) * 100.0, 1)
            except CatalogError:
                pass
        derivatives.append(
            MediaDerivativeInfo(
                variant=vname,
                max_dim=spec['max_dim'],
                quality=spec['quality'],
                exists=exists,
                byte_size=vbytes,
                savings_pct=savings_pct,
                url=f'/api/v1/media/{asset.id}/content?variant={vname}',
            )
        )

    total_footprint = master_disk_bytes + derivatives_total
    media_total_bytes = telemetry.get('media_total_bytes') or 0
    disk_total_bytes = telemetry.get('disk_total_bytes') or 0
    share_media = round((total_footprint / media_total_bytes) * 100.0, 2) if media_total_bytes > 0 else 0.0
    share_disk = round((total_footprint / disk_total_bytes) * 100.0, 4) if disk_total_bytes > 0 else 0.0

    # Uploader & CatalogUpload provenance
    uploader = db.get(UserAccount, asset.creator_id)
    uploaded_by_name = (uploader.display_name or uploader.auth_subject) if uploader else None
    upload_row = db.get(CatalogUpload, asset.id)

    # Product usages
    pm_rows = db.execute(
        select(ProductMedia, Product, Variant)
        .join(Product, Product.id == ProductMedia.product_id)
        .outerjoin(Variant, Variant.id == ProductMedia.variant_id)
        .where(ProductMedia.asset_id == asset.id)
        .order_by(Product.title.asc(), ProductMedia.display_order.asc())
    ).all()
    product_usages = [
        MediaUsageProductItem(
            link_id=pm.id,
            product_id=prod.id,
            product_title=prod.title or 'Untitled draft',
            product_slug=prod.slug,
            product_status=prod.status,
            role=pm.role,
            variant_id=pm.variant_id,
            variant_sku=var.sku if var else None,
            variant_label=' / '.join(v for v in (var.color, var.size) if v) if var else None,
            alt_text=pm.alt_text or '',
            display_order=pm.display_order,
        )
        for pm, prod, var in pm_rows
    ]

    # Collection usages
    col_rows = db.scalars(
        select(Collection).where(
            (Collection.image_media_id == asset.id) | (Collection.hover_image_media_id == asset.id)
        )
    ).all()
    collection_usages: list[MediaUsageCollectionItem] = []
    for col in col_rows:
        if col.image_media_id == asset.id:
            collection_usages.append(
                MediaUsageCollectionItem(
                    collection_id=col.id,
                    collection_name=col.name,
                    collection_slug=col.slug,
                    is_active=col.is_active,
                    role='primary',
                )
            )
        if col.hover_image_media_id == asset.id:
            collection_usages.append(
                MediaUsageCollectionItem(
                    collection_id=col.id,
                    collection_name=col.name,
                    collection_slug=col.slug,
                    is_active=col.is_active,
                    role='hover_image',
                )
            )

    # Hero Slide usages
    hero_rows = db.scalars(
        select(HeroSlide).where(
            (HeroSlide.image_asset_id == asset.id)
            | (HeroSlide.video_asset_id == asset.id)
            | (HeroSlide.poster_asset_id == asset.id)
        )
    ).all()
    hero_usages: list[MediaUsageHeroSlideItem] = []
    for hs in hero_rows:
        for attr, role_name in (('image_asset_id', 'hero_image'), ('video_asset_id', 'hero_video'), ('poster_asset_id', 'hero_poster')):
            if getattr(hs, attr) == asset.id:
                hero_usages.append(
                    MediaUsageHeroSlideItem(
                        slide_id=hs.id,
                        title=hs.title,
                        display_order=hs.display_order,
                        is_enabled=hs.is_enabled,
                        role=role_name,
                    )
                )

    # Videos using this image as poster
    poster_videos = db.scalars(
        select(MediaAsset).where(MediaAsset.poster_id == asset.id, MediaAsset.state == 'ready')
    ).all()
    poster_video_usages = [
        MediaUsagePosterVideoItem(
            asset_id=pv.id,
            original_name=pv.original_name,
            thumb_url=service.public_asset(pv).get('thumb_url'),
        )
        for pv in poster_videos
    ]

    # Store Logo check
    used_as_store_logo = bool(
        db.scalar(select(StoreSettings.id).where(StoreSettings.logo_media_id == asset.id))
    )

    # Duplicate checksum matches
    dup_rows = db.scalars(
        select(MediaAsset)
        .where(
            MediaAsset.checksum == asset.checksum,
            MediaAsset.id != asset.id,
            MediaAsset.state == 'ready',
        )
        .order_by(MediaAsset.created_at.desc())
        .limit(10)
    ).all()
    duplicates = [
        MediaDuplicateItem(
            asset_id=d.id,
            original_name=d.original_name,
            byte_size=d.byte_size,
            created_at=d.created_at,
            thumb_url=service.public_asset(d).get('thumb_url'),
        )
        for d in dup_rows
    ]

    total_refs = (
        len(product_usages)
        + len(collection_usages)
        + len(hero_usages)
        + len(poster_video_usages)
        + (1 if used_as_store_logo else 0)
    )

    megapixels = round((asset.width * asset.height) / 1_000_000, 2) if asset.kind == 'image' else None
    est_bitrate = (
        int(round((asset.byte_size * 8) / asset.duration_ms))
        if asset.kind == 'video' and asset.duration_ms and asset.duration_ms > 0
        else None
    )
    orig_bytes = int(asset.original_upload_bytes or asset.byte_size or 0)
    saved_bytes = max(0, orig_bytes - int(asset.byte_size or 0))
    saved_pct = round((saved_bytes / orig_bytes) * 100.0, 1) if orig_bytes > 0 and saved_bytes > 0 else 0.0
    backup_row = db.scalar(
        select(MediaAsset)
        .where(
            MediaAsset.replaced_by_asset_id == asset.id,
            MediaAsset.state == 'trashed',
            MediaAsset.trash_reason == 'original_backup',
        )
        .limit(1)
    )

    return AdminMediaDetailResponse(
        id=asset.id,
        original_name=asset.original_name,
        kind=asset.kind,
        content_type=asset.content_type,
        byte_size=asset.byte_size,
        original_upload_bytes=asset.original_upload_bytes,
        compression_saved_bytes=saved_bytes,
        compression_saved_pct=saved_pct,
        original_backup_id=backup_row.id if backup_row else None,
        original_backup_purge_after_at=backup_row.purge_after_at if backup_row else None,
        checksum=asset.checksum,
        width=asset.width,
        height=asset.height,
        aspect_ratio=_format_aspect_ratio(asset.width, asset.height),
        megapixels=megapixels,
        duration_ms=asset.duration_ms,
        estimated_bitrate_kbps=est_bitrate,
        state=asset.state,
        edit_version=asset.edit_version,
        focal_x=pub['focal_x'],
        focal_y=pub['focal_y'],
        zoom_scale=pub['zoom_scale'],
        poster_id=asset.poster_id,
        url=pub['url'],
        thumb_url=pub.get('thumb_url'),
        card_url=pub.get('card_url'),
        stage_url=pub.get('stage_url'),
        full_url=pub.get('full_url'),
        zoom_url=pub.get('zoom_url'),
        storage_key=asset.storage_key,
        master_file_exists=master_exists,
        master_disk_bytes=master_disk_bytes,
        derivatives_total_bytes=derivatives_total,
        total_footprint_bytes=total_footprint,
        share_of_media_pct=share_media,
        share_of_disk_pct=share_disk,
        derivatives=derivatives,
        created_at=asset.created_at,
        uploaded_by_name=uploaded_by_name,
        upload_attempts=upload_row.attempts if upload_row else None,
        upload_finished_at=upload_row.finished_at if upload_row else None,
        total_references=total_refs,
        used_as_store_logo=used_as_store_logo,
        product_usages=product_usages,
        collection_usages=collection_usages,
        hero_usages=hero_usages,
        poster_video_usages=poster_video_usages,
        duplicates=duplicates,
        server_telemetry=ServerTelemetrySnapshot(**telemetry),
    )


@router.post('/{asset_id}/rebuild-variants', response_model=AdminMediaDetailResponse)
def rebuild_variants(asset_id: str, db: Session = Depends(get_db)):
    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.state != 'ready':
        raise HTTPException(404, 'Media not found')
    key = asset.storage_key if asset.kind == 'image' else None
    if not key and asset.poster_id:
        poster_asset = db.get(MediaAsset, asset.poster_id)
        if poster_asset and poster_asset.state == 'ready':
            key = poster_asset.storage_key
    if not key:
        raise HTTPException(400, 'No image or video poster available to generate WebP derivatives')
    try:
        storage.delete_variants(key)
        for vname in storage.VARIANT_SPECS:
            storage.ensure_image_variant(key, vname)
    except CatalogError as err:
        raise HTTPException(err.status, err.detail) from None
    service.evict_media_metadata_cache(asset.id, db=db)
    return media_detail(asset_id, db=db)


@router.get('/{asset_id}/original-download')
def download_original_backup(asset_id: str, db: Session = Depends(get_db)):
    backup = db.scalar(
        select(MediaAsset)
        .where(
            MediaAsset.replaced_by_asset_id == asset_id,
            MediaAsset.state == 'trashed',
            MediaAsset.trash_reason == 'original_backup',
        )
        .limit(1)
    )
    if backup is None:
        raise HTTPException(404, 'Original backup is no longer in 30-day Trash')
    try:
        tpath = storage.trash_path(backup.storage_key)
    except CatalogError:
        raise HTTPException(404, 'Original backup not found') from None
    if not tpath.is_file():
        raise HTTPException(404, 'Original backup file missing from disk')
    return FileResponse(tpath, media_type=backup.content_type, filename=backup.original_name)


@router.get('/{asset_id}')
def detail(asset_id: str, db: Session = Depends(get_db)):
    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.state != 'ready': raise HTTPException(404, 'Media not found')
    return service.owner_asset(asset, db)


@public_router.api_route('/media/{asset_id}/content', methods=['GET', 'HEAD'])
def content(request: Request, asset_id: str, variant: str | None = Query(None), db: Session = Depends(get_db)):
    if variant and variant not in storage.VARIANT_SPECS:
        raise HTTPException(400, 'Invalid variant requested')
    meta = service.get_ready_media_metadata(db, asset_id)
    if meta is None:
        raise HTTPException(404, 'Media not found')
    if getattr(db, 'in_transaction', lambda: False)():
        db.rollback()
    kind, storage_key, content_type, checksum, poster_key, poster_checksum = meta
    if variant:
        if kind == 'image':
            key, variant_checksum = storage_key, checksum
        elif poster_key and poster_checksum:
            key, variant_checksum = poster_key, poster_checksum
        else:
            raise HTTPException(400, 'No image or video poster is available for this variant')
        etag = f'"{variant_checksum}_{variant}"'
        headers = {
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Content-Disposition': 'inline',
            'ETag': etag,
        }
        if etag_matches(request.headers.get('if-none-match'), etag):
            return Response(status_code=304, headers=headers)
        try:
            vpath = storage.ensure_image_variant(key, variant)
            return FileResponse(vpath, media_type='image/webp', headers=headers)
        except CatalogError as e:
            raise HTTPException(e.status, e.detail) from None
    etag = f'"{checksum}"'
    headers = {
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Content-Disposition': 'inline',
        'ETag': etag,
    }
    if etag_matches(request.headers.get('if-none-match'), etag):
        return Response(status_code=304, headers=headers)
    try:
        path = storage.object_path(storage_key)
    except CatalogError:
        raise HTTPException(404, 'Media not found') from None
    if not path.is_file():
        service.evict_media_metadata_cache(asset_id, db=db)
        raise HTTPException(404, 'Media file not found')
    return FileResponse(path, media_type=content_type, headers=headers)
