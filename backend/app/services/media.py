"""Media transactions serialize reference edits/deletion; files precede ready rows."""
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import os
import shutil
from stat import S_ISREG
import threading
import uuid
from sqlalchemy import delete, func, select, text
from app.config import settings
from app.models.catalog import Collection, Product
from app.models.media import CatalogUpload, MediaAsset, ProductMedia, HeroSlide
from app.services.owner_catalog import CatalogError, locked, publication_requirements
from app.services import cache, media_storage as storage

REFERENCE_LOCK = 7814620193981
_MEDIA_META_CACHE_MAX = 2048
_MEDIA_META_LOCK = threading.Lock()
# Maps (media_root, asset_id) -> (kind, storage_key, content_type, checksum, poster_key, poster_checksum)
_MEDIA_META_CACHE: OrderedDict[tuple[str, str], tuple[str, str, str, str, str | None, str | None]] = OrderedDict()


def reference_lock(db):
    db.execute(text('SELECT pg_advisory_xact_lock(:key)'), {'key': REFERENCE_LOCK})


def staging_lock_key(identifier):
    return int.from_bytes(hashlib.sha256(('media-stage:' + identifier).encode()).digest()[:8], 'big', signed=True)


def public_asset(asset):
    res = {field: getattr(asset, field) for field in ('id', 'kind', 'content_type', 'byte_size', 'width', 'height', 'duration_ms', 'poster_id')} | {'url': f'/api/v1/media/{asset.id}/content'}
    res['focal_x'] = getattr(asset, 'focal_x', 50) if getattr(asset, 'focal_x', None) is not None else 50
    res['focal_y'] = getattr(asset, 'focal_y', 50) if getattr(asset, 'focal_y', None) is not None else 50
    res['zoom_scale'] = getattr(asset, 'zoom_scale', 1.0) if getattr(asset, 'zoom_scale', None) is not None else 1.0
    if getattr(asset, 'kind', None) == 'image':
        res['thumb_url'] = f'/api/v1/media/{asset.id}/content?variant=thumb'
        res['card_url'] = f'/api/v1/media/{asset.id}/content?variant=card'
        res['stage_url'] = f'/api/v1/media/{asset.id}/content?variant=stage'
        res['full_url'] = f'/api/v1/media/{asset.id}/content?variant=full'
        res['zoom_url'] = f'/api/v1/media/{asset.id}/content?variant=zoom'
    elif getattr(asset, 'poster_id', None):
        res['thumb_url'] = f'/api/v1/media/{asset.id}/content?variant=thumb'
        res['card_url'] = f'/api/v1/media/{asset.id}/content?variant=card'
        res['stage_url'] = f'/api/v1/media/{asset.id}/content?variant=stage'
        res['full_url'] = f'/api/v1/media/{asset.id}/content?variant=full'
        res['zoom_url'] = f'/api/v1/media/{asset.id}/content?variant=zoom'
    return res


def owner_asset(asset, db=None, *, usage_data=None):
    result = public_asset(asset) | {field: getattr(asset, field) for field in ('original_name', 'checksum', 'state', 'edit_version', 'created_at')}
    if usage_data is not None:
        result['usage'] = usage_data
    elif db is not None:
        result['usage'] = usage(db, asset.id)
    return result


def links_response(product):
    return [{'id': link.id, 'asset': public_asset(link.asset), 'role': link.role, 'variant_id': link.variant_id,
             'display_order': link.display_order, 'alt_text': link.alt_text,
             'focal_x': link.focal_x if getattr(link, 'focal_x', None) is not None else 50,
             'focal_y': link.focal_y if getattr(link, 'focal_y', None) is not None else 50,
             'zoom_scale': link.zoom_scale if getattr(link, 'zoom_scale', None) is not None else 1.0}
            for link in sorted(product.media_links, key=lambda l: (l.display_order, l.id or 0))]


def ready(db, identifier, kind=None):
    asset = db.get(MediaAsset, identifier)
    if asset is None or asset.state != 'ready' or not storage.object_path(asset.storage_key).is_file():
        raise CatalogError('media_not_ready', 'Choose an existing ready media asset')
    if kind and asset.kind != kind:
        raise CatalogError('wrong_media_kind', f'This role requires an {kind}')
    return asset


def _media_root_key() -> str:
    return str(settings.catalog_media_root.expanduser().resolve())


def _media_redis_key(db, asset_id: str) -> str:
    root_digest = hashlib.sha256(_media_root_key().encode('utf-8')).hexdigest()[:8]
    return f'az:v1:{cache.db_scope(db)}:media:{root_digest}:{asset_id}'


def _media_files_present(entry: tuple[str, str, str, str, str | None, str | None]) -> bool:
    try:
        if storage.object_path(entry[1]).is_file():
            return entry[4] is None or storage.object_path(entry[4]).is_file()
    except CatalogError:
        pass
    return False


def evict_media_metadata_cache(asset_id: str, db=None) -> None:
    root = _media_root_key()
    with _MEDIA_META_LOCK:
        _MEDIA_META_CACHE.pop((root, asset_id), None)
    if db is not None and cache.cache_enabled():
        cache.delete_keys(_media_redis_key(db, asset_id))


def get_ready_media_metadata(db, asset_id: str) -> tuple[str, str, str, str, str | None, str | None] | None:
    """Return immutable ready metadata (with optional video poster) from cache or DB."""
    root = _media_root_key()
    cache_key = (root, asset_id)
    with _MEDIA_META_LOCK:
        cached = _MEDIA_META_CACHE.get(cache_key)
        if cached is not None:
            _MEDIA_META_CACHE.move_to_end(cache_key)
    if cached is not None:
        if _media_files_present(cached):
            return cached
        evict_media_metadata_cache(asset_id, db=db)

    redis_key: str | None = None
    if cache.cache_enabled():
        redis_key = _media_redis_key(db, asset_id)
        remote = cache.get_json(redis_key)
        if isinstance(remote, list) and len(remote) == 6:
            entry = (
                str(remote[0]),
                str(remote[1]),
                str(remote[2]),
                str(remote[3]),
                str(remote[4]) if remote[4] is not None else None,
                str(remote[5]) if remote[5] is not None else None,
            )
            if _media_files_present(entry):
                with _MEDIA_META_LOCK:
                    _MEDIA_META_CACHE[cache_key] = entry
                    _MEDIA_META_CACHE.move_to_end(cache_key)
                    while len(_MEDIA_META_CACHE) > _MEDIA_META_CACHE_MAX:
                        _MEDIA_META_CACHE.popitem(last=False)
                return entry
            cache.delete_keys(redis_key)

    asset = db.get(MediaAsset, asset_id)
    if asset is None or asset.state != 'ready':
        return None
    poster_key = None
    poster_checksum = None
    if asset.poster_id:
        poster = db.get(MediaAsset, asset.poster_id)
        if poster is not None and poster.state == 'ready':
            poster_key = poster.storage_key
            poster_checksum = poster.checksum
    entry = (asset.kind, asset.storage_key, asset.content_type, asset.checksum, poster_key, poster_checksum)
    try:
        master_exists = storage.object_path(asset.storage_key).is_file()
    except CatalogError:
        master_exists = False
    if master_exists:
        with _MEDIA_META_LOCK:
            _MEDIA_META_CACHE[cache_key] = entry
            _MEDIA_META_CACHE.move_to_end(cache_key)
            while len(_MEDIA_META_CACHE) > _MEDIA_META_CACHE_MAX:
                _MEDIA_META_CACHE.popitem(last=False)
        if redis_key is not None:
            cache.set_json(redis_key, list(entry), 3600)
    return entry


def prepare_variants(source, key, staging, temporary, *, required):
    outputs = []
    # Group variants sharing identical encoding parameters so identical sizes (e.g. stage & full) encode once.
    groups: list[tuple[dict, list[str]]] = []
    for variant, spec in storage.VARIANT_SPECS.items():
        matched = next((names for existing_spec, names in groups if existing_spec == spec), None)
        if matched is not None:
            matched.append(variant)
        else:
            groups.append((spec, [variant]))

    def _render_group(group_variants: list[str]) -> list[tuple[object, object]]:
        primary = group_variants[0]
        primary_path = staging / (uuid.uuid4().hex + '.upload')
        temporary.append(primary_path)
        rendered: list[tuple[object, object]] = []
        try:
            storage.prepare_image_variant(source, primary_path, primary)
            rendered.append((primary_path, storage.variant_path(key, primary)))
            for alias in group_variants[1:]:
                alias_path = staging / (uuid.uuid4().hex + '.upload')
                temporary.append(alias_path)
                shutil.copy2(primary_path, alias_path)
                rendered.append((alias_path, storage.variant_path(key, alias)))
        except CatalogError:
            if required:
                raise
        return rendered

    # Parallelize CPU-bound libwebp renders across threads only when running native Pillow;
    # the external catalog-decoder socket enforces BoundedSemaphore(1) per container.
    if storage.decoder_socket('catalog') or len(groups) <= 1:
        for _spec, group_variants in groups:
            outputs.extend(_render_group(group_variants))
    else:
        with ThreadPoolExecutor(max_workers=min(4, len(groups))) as pool:
            for rendered in pool.map(_render_group, [g for _spec, g in groups]):
                outputs.extend(rendered)
    return outputs


def ingest(
    db,
    upload,
    owner=None,
    *,
    authorize_publication=None,
    job=None,
    optimize_media=None,
    backup_original=None,
    yield_fn=None,
):
    if optimize_media is None:
        optimize_media = job is not None
    if backup_original is None:
        backup_original = job is not None
    kind, extension, limit = storage.upload_type(upload.filename, upload.content_type)
    orig_ext = extension
    orig_content_type = storage.TYPES[orig_ext][0]
    if isinstance(orig_content_type, tuple):
        orig_content_type = orig_content_type[0]
    identifier = job.id if job is not None else uuid.uuid4().hex
    if job is not None:
        limit = job.byte_size
    staging, _ = storage.paths()
    path = staging / (uuid.uuid4().hex + '.upload')
    temporary = [path]
    published = []
    commit_started = False
    try:
        count = 0
        raw_digest = hashlib.sha256()
        with path.open('xb') as target:
            while chunk := upload.file.read(1024 * 1024):
                count += len(chunk)
                if count > limit:
                    raise CatalogError('media_too_large', f'{kind.title()} exceeds its byte limit', 413)
                raw_digest.update(chunk)
                target.write(chunk)
        if not count:
            raise CatalogError('empty_media', 'Choose a nonempty media file')
        raw_checksum = raw_digest.hexdigest()
        backup_staging_path = None
        if backup_original:
            backup_staging_path = staging / (uuid.uuid4().hex + '.origbackup')
            temporary.append(backup_staging_path)
            shutil.copy2(path, backup_staging_path)
        if yield_fn:
            yield_fn()
        metadata, extension = storage.validate(path, kind, extension, optimize=optimize_media)
        if yield_fn:
            yield_fn()
        key = identifier + extension
        outputs = [(path, storage.object_path(key))]
        poster = None
        if kind == 'image':
            outputs.extend(prepare_variants(path, key, staging, temporary, required=job is not None))
        else:
            poster_id = uuid.uuid4().hex
            poster_path = staging / (poster_id + '.upload')
            temporary.append(poster_path)
            try:
                if storage.extract_video_poster(path, poster_path):
                    p_metadata, p_extension = storage.validate(poster_path, 'image', '.jpg')
                    p_key = poster_id + p_extension
                    poster_output = storage.object_path(p_key)
                    variants = prepare_variants(poster_path, p_key, staging, temporary, required=job is not None)
                    poster = (poster_id, p_key, p_metadata)
                    outputs.extend([(poster_path, poster_output), *variants])
            except CatalogError:
                if job is not None:
                    raise
            if job is not None and poster is None:
                raise CatalogError('missing_poster', 'A video poster could not be created')

        backup_info = None
        if backup_staging_path is not None and metadata['byte_size'] < count:
            backup_id = uuid.uuid4().hex
            backup_key = backup_id + orig_ext
            outputs.append((backup_staging_path, storage.trash_path(backup_key)))
            backup_info = (backup_id, backup_key)

        for source, _ in outputs:
            with source.open('r+b') as durable:
                os.fsync(durable.fileno())
        if authorize_publication:
            owner = authorize_publication()
        current_job = None
        if job is not None:
            current_job = db.get(CatalogUpload, job.id, with_for_update=True, populate_existing=True)
            if (current_job is None or current_job.state != 'processing' or current_job.attempts != job.attempts
                    or current_job.next_attempt_at is None
                    or current_job.next_attempt_at <= db.scalar(select(func.statement_timestamp()))):
                raise CatalogError('stale_media_claim', 'The media job was reclaimed.', 409)
        # Preparation uses unique staging names and finishes before taking database locks.
        db.execute(text('SELECT pg_advisory_xact_lock(:key)'), {'key': staging_lock_key(path.stem)})
        reference_lock(db)
        # A crash after rename leaves unreferenced files for age-based cleanup.
        for source, output in outputs:
            os.replace(source, output)
            published.append(output)
        if os.name != 'nt':
            for directory in {output.parent for output in published}:
                descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        creator_id = owner.owner.user_id if hasattr(owner, 'owner') and hasattr(owner.owner, 'user_id') else (getattr(owner, 'user_id', None) or getattr(owner, 'id', None))
        poster_id = None
        if poster:
            poster_id, p_key, p_metadata = poster
            db.add(MediaAsset(id=poster_id, storage_key=p_key, original_name=f'{upload.filename} poster',
                              creator_id=creator_id, state='ready', **p_metadata))
            db.flush()
        asset = MediaAsset(id=identifier, storage_key=key, original_name=upload.filename,
                           creator_id=creator_id, state='ready', poster_id=poster_id,
                           original_upload_bytes=job.byte_size if job is not None else count, **metadata)
        db.add(asset)
        db.flush()
        if backup_info is not None:
            backup_id, backup_key = backup_info
            now = datetime.now(timezone.utc)
            db.add(MediaAsset(
                id=backup_id,
                storage_key=backup_key,
                original_name=f'{upload.filename} (Original)'[:200],
                kind=kind,
                content_type=orig_content_type,
                byte_size=count,
                original_upload_bytes=count,
                checksum=raw_checksum,
                width=metadata['width'],
                height=metadata['height'],
                duration_ms=metadata['duration_ms'],
                state='trashed',
                trashed_at=now,
                purge_after_at=now + timedelta(days=TRASH_RETENTION_DAYS),
                trash_reason='original_backup',
                replaced_by_asset_id=asset.id,
                creator_id=creator_id,
            ))
            db.flush()
        if current_job is not None:
            current_job.state = 'ready'
            current_job.finished_at = datetime.now(timezone.utc)
            current_job.failure_reason = None
            current_job.next_attempt_at = None
        result = owner_asset(asset)
        commit_started = True
        db.commit()
        warm_admin_recent_media_cache(db, kinds=(None, asset.kind))
        return result
    except Exception:
        db.rollback()
        # A lost commit acknowledgment may still mean PostgreSQL committed.
        if not commit_started:
            for output in published:
                output.unlink(missing_ok=True)
        raise
    finally:
        for source in temporary:
            source.unlink(missing_ok=True)


def usages_bulk(db, asset_ids):
    """Fetch usage references for many media assets in 4 constant queries."""
    ids = list(dict.fromkeys(asset_ids))
    result = {
        asset_id: {'products': [], 'collections': [], 'posters_for': [], 'hero_slides': []}
        for asset_id in ids
    }
    if not ids:
        return result

    for asset_id, p_id, title, role, v_id in db.execute(
        select(ProductMedia.asset_id, ProductMedia.product_id, Product.title, ProductMedia.role, ProductMedia.variant_id)
        .join(Product)
        .where(ProductMedia.asset_id.in_(ids))
    ):
        result[asset_id]['products'].append(
            {'product_id': p_id, 'product_title': title or 'Untitled draft', 'role': role, 'variant_id': v_id}
        )

    for col_id, media_id in db.execute(
        select(Collection.id, Collection.image_media_id).where(Collection.image_media_id.in_(ids))
    ):
        result[media_id]['collections'].append(col_id)

    for vid_id, poster_id in db.execute(
        select(MediaAsset.id, MediaAsset.poster_id).where(
            MediaAsset.poster_id.in_(ids), MediaAsset.state == 'ready'
        )
    ):
        result[poster_id]['posters_for'].append(vid_id)

    id_set = set(ids)
    for slide_id, v_id, p_id, i_id in db.execute(
        select(HeroSlide.id, HeroSlide.video_asset_id, HeroSlide.poster_asset_id, HeroSlide.image_asset_id).where(
            (HeroSlide.video_asset_id.in_(ids))
            | (HeroSlide.poster_asset_id.in_(ids))
            | (HeroSlide.image_asset_id.in_(ids))
        )
    ):
        for ref_id in {v_id, p_id, i_id} & id_set:
            result[ref_id]['hero_slides'].append(slide_id)

    return result


def usage(db, identifier):
    return usages_bulk(db, [identifier])[identifier]


def sync_product_roles(product):
    roles = {m.role: m.asset for m in product.media_links if m.role != 'gallery'}
    for role, field in (('primary', 'image_url'), ('hover_image', 'hover_image_url'),
                        ('hero_image', 'hero_image_url'), ('hero_video', 'hero_video_url'), ('hero_poster', 'hero_poster_url')):
        if hasattr(product, field):
            setattr(product, field, public_asset(roles[role])['url'] if role in roles else None)


def replace_product_media(db, identifier, command):
    reference_lock(db)
    product = locked(db, Product, identifier, command.expected_version)
    if product.status == 'archived': raise CatalogError('archived_read_only', 'Restore to draft before editing', 409)
    variants = {v.id for v in product.variants}
    seen, singles = set(), set()
    rows = []
    for item in command.items:
        key = (item.asset_id, item.role, item.variant_id)
        if key in seen or (item.role != 'gallery' and item.role in singles):
            raise CatalogError('duplicate_media_role', 'Each primary/hero/hover role must have one asset; gallery links must be unique')
        seen.add(key)
        if item.role != 'gallery': singles.add(item.role)
        if item.variant_id is not None and (item.variant_id not in variants or item.role != 'gallery'):
            raise CatalogError('invalid_media_variant', 'Variant gallery media must belong to this product')
        kind = 'video' if item.role == 'hero_video' else ('image' if item.role != 'gallery' else None)
        asset = ready(db, item.asset_id, kind)
        if product.status == 'published' and item.role == 'gallery' and asset.kind == 'video' and not asset.poster_id:
            raise CatalogError('poster_required', 'Choose a poster before attaching a gallery video to a published product')
        rows.append(ProductMedia(product_id=product.id, asset_id=asset.id, asset=asset, **item.model_dump(exclude={'asset_id'})))
    roles = {r.role: r.asset for r in rows if r.role != 'gallery'}
    if 'hero_video' in roles and 'hero_poster' not in roles:
        if not roles['hero_video'].poster_id: raise CatalogError('poster_required', 'Choose a poster before attaching a featured video')
        poster = ready(db, roles['hero_video'].poster_id, 'image')
        roles['hero_poster'] = poster
        rows.append(ProductMedia(product_id=product.id, asset_id=poster.id, asset=poster, role='hero_poster', display_order=0, alt_text=''))
    if product.status == 'published' and 'primary' not in roles:
        raise CatalogError('primary_required', 'Choose a replacement primary image or unpublish first')
    db.execute(delete(ProductMedia).where(ProductMedia.product_id == product.id))
    cache.mark_epoch_dirty(db, 'cat')
    db.flush()
    # expire avoids stale ORM links from the bulk delete.
    db.expire(product, ['media_links'])
    product.media_links = rows
    product.legacy_media = False
    sync_product_roles(product)
    product.edit_version += 1
    db.flush()
    return product


def attach_product_media(db, identifier, command):
    reference_lock(db)
    product = locked(db, Product, identifier, command.expected_version)
    if product.status == 'archived': raise CatalogError('archived_read_only', 'Restore to draft before editing', 409)

    kind = 'video' if command.role == 'hero_video' else ('image' if command.role != 'gallery' else None)
    asset = ready(db, command.asset_id, kind)

    if product.status == 'published' and command.role == 'gallery' and asset.kind == 'video' and not asset.poster_id:
        raise CatalogError('poster_required', 'Choose a poster before attaching a gallery video to a published product')

    if command.variant_id is not None:
        variants = {v.id for v in product.variants}
        if command.variant_id not in variants or command.role != 'gallery':
            raise CatalogError('invalid_media_variant', 'Variant gallery media must belong to this product')

    # If attaching a single role (primary, hover_image, etc.), replace any existing link with that role
    if command.role != 'gallery':
        for existing in list(product.media_links):
            if existing.role == command.role:
                db.delete(existing)
        db.flush()
        db.expire(product, ['media_links'])

    order = command.display_order if command.display_order is not None else len(product.media_links)
    link = ProductMedia(
        product_id=product.id,
        asset_id=asset.id,
        asset=asset,
        role=command.role,
        variant_id=command.variant_id,
        display_order=order,
        alt_text=command.alt_text,
        focal_x=command.focal_x if getattr(command, 'focal_x', None) is not None else getattr(asset, 'focal_x', 50),
        focal_y=command.focal_y if getattr(command, 'focal_y', None) is not None else getattr(asset, 'focal_y', 50),
        zoom_scale=command.zoom_scale if getattr(command, 'zoom_scale', None) is not None else getattr(asset, 'zoom_scale', 1.0),
    )
    product.media_links.append(link)
    product.legacy_media = False
    sync_product_roles(product)
    product.edit_version += 1
    db.flush()
    return product


def detach_product_media(db, identifier, command):
    reference_lock(db)
    product = locked(db, Product, identifier, command.expected_version)
    if product.status == 'archived': raise CatalogError('archived_read_only', 'Restore to draft before editing', 409)

    target_link = None
    if command.link_id is not None:
        target_link = next((l for l in product.media_links if l.id == command.link_id), None)
    elif command.asset_id and command.role:
        target_link = next((l for l in product.media_links if l.asset_id == command.asset_id and l.role == command.role), None)
    elif command.asset_id:
        target_link = next((l for l in product.media_links if l.asset_id == command.asset_id), None)

    if not target_link:
        raise CatalogError('link_not_found', 'Media attachment not found', 404)

    if target_link.role == 'primary' and product.status == 'published':
        raise CatalogError('primary_required', 'Choose a replacement primary image or unpublish first', 409)

    db.delete(target_link)
    db.flush()
    db.expire(product, ['media_links'])
    sync_product_roles(product)
    product.edit_version += 1
    db.flush()
    return product


def reorder_product_media(db, identifier, command):
    reference_lock(db)
    product = locked(db, Product, identifier, command.expected_version)
    if product.status == 'archived': raise CatalogError('archived_read_only', 'Restore to draft before editing', 409)

    links_by_id = {l.id: l for l in product.media_links}
    for order, link_id in enumerate(command.link_ids):
        if link_id in links_by_id:
            links_by_id[link_id].display_order = order

    product.edit_version += 1
    db.flush()
    return product


def set_product_roles(db, identifier, command):
    reference_lock(db)
    product = locked(db, Product, identifier, command.expected_version)
    if product.status == 'archived': raise CatalogError('archived_read_only', 'Restore to draft before editing', 409)

    if 'primary_asset_id' in command.model_fields_set:
        if command.primary_asset_id:
            primary_asset = ready(db, command.primary_asset_id, 'image')
            for l in list(product.media_links):
                if l.role == 'primary': db.delete(l)
            db.flush()
            db.expire(product, ['media_links'])
            fx = command.primary_focal_x if command.primary_focal_x is not None else getattr(primary_asset, 'focal_x', 50)
            fy = command.primary_focal_y if command.primary_focal_y is not None else getattr(primary_asset, 'focal_y', 50)
            zm = command.primary_zoom_scale if command.primary_zoom_scale is not None else getattr(primary_asset, 'zoom_scale', 1.0)
            product.media_links.append(ProductMedia(
                product_id=product.id, asset_id=primary_asset.id, asset=primary_asset,
                role='primary', display_order=0, alt_text='',
                focal_x=fx, focal_y=fy, zoom_scale=zm
            ))
        elif product.status == 'published':
            raise CatalogError('primary_required', 'Published products require a primary image', 409)
    else:
        primary_link = next((l for l in product.media_links if l.role == 'primary'), None)
        if primary_link:
            if command.primary_focal_x is not None: primary_link.focal_x = command.primary_focal_x
            if command.primary_focal_y is not None: primary_link.focal_y = command.primary_focal_y
            if command.primary_zoom_scale is not None: primary_link.zoom_scale = command.primary_zoom_scale

    if 'hover_asset_id' in command.model_fields_set:
        if command.hover_asset_id:
            hover_asset = ready(db, command.hover_asset_id, 'image')
            for l in list(product.media_links):
                if l.role == 'hover_image': db.delete(l)
            db.flush()
            db.expire(product, ['media_links'])
            h_fx = command.hover_focal_x if command.hover_focal_x is not None else getattr(hover_asset, 'focal_x', 50)
            h_fy = command.hover_focal_y if command.hover_focal_y is not None else getattr(hover_asset, 'focal_y', 50)
            h_zm = command.hover_zoom_scale if command.hover_zoom_scale is not None else getattr(hover_asset, 'zoom_scale', 1.0)
            product.media_links.append(ProductMedia(
                product_id=product.id, asset_id=hover_asset.id, asset=hover_asset,
                role='hover_image', display_order=0, alt_text='',
                focal_x=h_fx, focal_y=h_fy, zoom_scale=h_zm
            ))
        else:
            for l in list(product.media_links):
                if l.role == 'hover_image': db.delete(l)
            db.flush()
            db.expire(product, ['media_links'])
    else:
        hover_link = next((l for l in product.media_links if l.role == 'hover_image'), None)
        if hover_link:
            if command.hover_focal_x is not None: hover_link.focal_x = command.hover_focal_x
            if command.hover_focal_y is not None: hover_link.focal_y = command.hover_focal_y
            if command.hover_zoom_scale is not None: hover_link.zoom_scale = command.hover_zoom_scale

    sync_product_roles(product)
    product.edit_version += 1
    db.flush()
    return product


def hero_slide_response(slide):
    from app.services.owner_catalog import collection_response
    video = public_asset(slide.video) if slide.video else None
    poster = public_asset(slide.poster) if slide.poster else None
    image = public_asset(slide.image) if slide.image else None
    product_dict = None
    if slide.product:
        product_dict = {
            'id': slide.product.id,
            'title': slide.product.title,
            'slug': slide.product.slug,
            'status': slide.product.status,
            'is_active': slide.product.is_active,
        }
    collection_dict = None
    if slide.collection:
        collection_dict = collection_response(slide.collection)
    return {
        'id': slide.id,
        'title': slide.title,
        'benefit': slide.benefit,
        'video_asset_id': slide.video_asset_id,
        'poster_asset_id': slide.poster_asset_id,
        'image_asset_id': slide.image_asset_id,
        'video': video,
        'poster': poster,
        'image': image,
        'video_url': video['url'] if video else None,
        'poster_url': poster['url'] if poster else None,
        'image_url': image['url'] if image else None,
        'display_order': slide.display_order,
        'is_enabled': slide.is_enabled,
        'focal_x': slide.focal_x if getattr(slide, 'focal_x', None) is not None else 50,
        'focal_y': slide.focal_y if getattr(slide, 'focal_y', None) is not None else 50,
        'zoom_scale': slide.zoom_scale if getattr(slide, 'zoom_scale', None) is not None else 1.0,
        'target_product_id': slide.target_product_id,
        'target_collection_id': slide.target_collection_id,
        'product': product_dict,
        'collection': collection_dict,
        'edit_version': slide.edit_version,
        'created_at': slide.created_at.isoformat() if slide.created_at else None,
        'updated_at': slide.updated_at.isoformat() if slide.updated_at else None,
    }


def list_hero_slides(db, include_disabled=True):
    from sqlalchemy.orm import selectinload
    stmt = select(HeroSlide).options(
        selectinload(HeroSlide.video).selectinload(MediaAsset.poster),
        selectinload(HeroSlide.poster),
        selectinload(HeroSlide.image),
        selectinload(HeroSlide.product),
        selectinload(HeroSlide.collection),
    )
    if not include_disabled:
        stmt = stmt.where(HeroSlide.is_enabled.is_(True))
    slides = list(db.scalars(stmt.order_by(HeroSlide.display_order.asc(), HeroSlide.created_at.asc(), HeroSlide.id.asc())))
    return [hero_slide_response(s) for s in slides]


def create_hero_slide(db, command):
    reference_lock(db)
    video = ready(db, command.video_asset_id, 'video') if command.video_asset_id else None
    poster = ready(db, command.poster_asset_id, 'image') if command.poster_asset_id else None
    image = ready(db, command.image_asset_id, 'image') if command.image_asset_id else None

    if not video and not poster and not image:
        raise CatalogError('media_required', 'Hero slide requires at least a video, poster or image asset')

    product = None
    if command.target_product_id:
        product = db.get(Product, command.target_product_id)
        if not product:
            raise CatalogError('product_not_found', 'Target product does not exist')

    collection = None
    if command.target_collection_id:
        collection = db.get(Collection, command.target_collection_id)
        if not collection:
            raise CatalogError('collection_not_found', 'Target collection does not exist')

    current_max = db.scalar(select(func.coalesce(func.max(HeroSlide.display_order), -1)))
    order = command.display_order if command.display_order is not None else current_max + 1

    primary_media = video or poster or image
    f_x = getattr(command, 'focal_x', None)
    if f_x is None and primary_media: f_x = getattr(primary_media, 'focal_x', 50)
    f_y = getattr(command, 'focal_y', None)
    if f_y is None and primary_media: f_y = getattr(primary_media, 'focal_y', 50)
    z_m = getattr(command, 'zoom_scale', None)
    if z_m is None and primary_media: z_m = getattr(primary_media, 'zoom_scale', 1.0)

    slide = HeroSlide(
        id=uuid.uuid4().hex,
        title=command.title,
        benefit=command.benefit,
        video_asset_id=video.id if video else None,
        poster_asset_id=poster.id if poster else None,
        image_asset_id=image.id if image else None,
        display_order=order,
        is_enabled=command.is_enabled,
        focal_x=f_x if f_x is not None else 50,
        focal_y=f_y if f_y is not None else 50,
        zoom_scale=z_m if z_m is not None else 1.0,
        target_product_id=product.id if product else None,
        target_collection_id=collection.id if collection else None,
        edit_version=1,
    )
    db.add(slide)
    db.flush()
    return slide


def update_hero_slide(db, identifier, command):
    reference_lock(db)
    slide = locked(db, HeroSlide, identifier, command.expected_version)

    if 'video_asset_id' in command.model_fields_set:
        video = ready(db, command.video_asset_id, 'video') if command.video_asset_id else None
        slide.video_asset_id = video.id if video else None
    if 'poster_asset_id' in command.model_fields_set:
        poster = ready(db, command.poster_asset_id, 'image') if command.poster_asset_id else None
        slide.poster_asset_id = poster.id if poster else None
    if 'image_asset_id' in command.model_fields_set:
        image = ready(db, command.image_asset_id, 'image') if command.image_asset_id else None
        slide.image_asset_id = image.id if image else None

    if not slide.video_asset_id and not slide.poster_asset_id and not slide.image_asset_id:
        raise CatalogError('media_required', 'Hero slide requires at least a video, poster or image asset')

    if 'title' in command.model_fields_set: slide.title = command.title
    if 'benefit' in command.model_fields_set: slide.benefit = command.benefit
    if 'display_order' in command.model_fields_set and command.display_order is not None:
        slide.display_order = command.display_order
    if 'is_enabled' in command.model_fields_set and command.is_enabled is not None:
        slide.is_enabled = command.is_enabled
    if 'focal_x' in command.model_fields_set and command.focal_x is not None:
        slide.focal_x = command.focal_x
    if 'focal_y' in command.model_fields_set and command.focal_y is not None:
        slide.focal_y = command.focal_y
    if 'zoom_scale' in command.model_fields_set and command.zoom_scale is not None:
        slide.zoom_scale = command.zoom_scale
    if 'target_product_id' in command.model_fields_set:
        slide.target_product_id = command.target_product_id
    if 'target_collection_id' in command.model_fields_set:
        slide.target_collection_id = command.target_collection_id

    slide.edit_version += 1
    db.flush()
    return slide


def reorder_hero_slides(db, command):
    reference_lock(db)
    slides = list(db.scalars(select(HeroSlide).where(HeroSlide.id.in_(command.slide_ids)).with_for_update()))
    slides_by_id = {s.id: s for s in slides}
    for index, s_id in enumerate(command.slide_ids):
        if s_id in slides_by_id:
            slides_by_id[s_id].display_order = index
            slides_by_id[s_id].edit_version += 1
    db.flush()
    return list_hero_slides(db)


def delete_hero_slide(db, identifier, command):
    reference_lock(db)
    slide = locked(db, HeroSlide, identifier, command.expected_version)
    db.delete(slide)
    db.flush()
    return {'id': identifier, 'deleted': True}


def set_collection_media(db, identifier, command):
    reference_lock(db)
    collection = locked(db, Collection, identifier, command.expected_version)
    asset = ready(db, command.asset_id, 'image') if command.asset_id else None
    collection.image_media_id = asset.id if asset else None
    collection.image_url = public_asset(asset)['url'] if asset else None
    if command.focal_x is not None:
        collection.focal_x = command.focal_x
    elif asset and getattr(asset, 'focal_x', None) is not None:
        collection.focal_x = asset.focal_x
    if command.focal_y is not None:
        collection.focal_y = command.focal_y
    elif asset and getattr(asset, 'focal_y', None) is not None:
        collection.focal_y = asset.focal_y
    if command.zoom_scale is not None:
        collection.zoom_scale = command.zoom_scale
    elif asset and getattr(asset, 'zoom_scale', None) is not None:
        collection.zoom_scale = asset.zoom_scale
    collection.edit_version += 1
    return collection


def update_media_framing(db, identifier, command):
    reference_lock(db)
    asset = locked(db, MediaAsset, identifier, command.expected_version)
    if asset.state != 'ready':
        raise CatalogError('media_not_ready', 'Media asset is not available')
    asset.focal_x = command.focal_x
    asset.focal_y = command.focal_y
    asset.zoom_scale = command.zoom_scale
    asset.edit_version += 1
    db.flush()
    return asset


def set_poster(db, identifier, command):
    reference_lock(db)
    asset = locked(db, MediaAsset, identifier, command.expected_version)
    if asset.state != 'ready' or asset.kind != 'video':
        raise CatalogError('wrong_media_kind', 'Choose a ready video')
    poster = ready(db, command.poster_id, 'image') if command.poster_id else None
    if poster is None and db.scalar(select(ProductMedia.id).join(Product).where(
            ProductMedia.asset_id == asset.id, ProductMedia.role == 'gallery', Product.status == 'published').limit(1)):
        raise CatalogError('poster_required', 'Unpublish or detach gallery videos before clearing their posters', 409)
    asset.poster_id = poster.id if poster else None
    asset.edit_version += 1
    evict_media_metadata_cache(identifier)
    return asset


def rename_asset(db, identifier, command):
    reference_lock(db)
    asset = locked(db, MediaAsset, identifier, command.expected_version)
    if asset.state != 'ready':
        raise CatalogError('media_not_ready', 'Media asset is not available')
    new_name = command.name.strip()
    if not new_name:
        raise CatalogError('invalid_name', 'File name cannot be blank', 422)
    asset.original_name = new_name[:200]
    asset.edit_version += 1
    db.flush()
    return asset


TRASH_RETENTION_DAYS = 30


def delete_asset(db, identifier, command):
    reference_lock(db)
    asset = locked(db, MediaAsset, identifier, command.expected_version)
    references = usage(db, identifier)
    if any(references.values()):
        raise CatalogError('media_in_use', 'Detach this asset from all products, collections and video posters first', 409,
                           fields=[{'field': 'usage', 'message': references}])
    now = datetime.now(timezone.utc)
    asset.state = 'trashed'
    asset.trashed_at = now
    asset.purge_after_at = now + timedelta(days=TRASH_RETENTION_DAYS)
    asset.trash_reason = 'manual_delete'
    asset.poster_id = None
    asset.edit_version += 1
    src_path = storage.object_path(asset.storage_key)
    dst_path = storage.trash_path(asset.storage_key)
    db.commit()
    evict_media_metadata_cache(identifier, db=db)
    # Move master to 30-day trash and delete WebP derivatives immediately to free space.
    try:
        if src_path.is_file():
            os.replace(src_path, dst_path)
        storage.delete_variants(asset.storage_key)
    except OSError:
        pass
    return {'id': identifier, 'state': 'trashed', 'deleted': True, 'purge_after_at': asset.purge_after_at.isoformat()}


def restore_trashed_asset(db, identifier: str):
    reference_lock(db)
    asset = db.get(MediaAsset, identifier)
    if asset is None or asset.state != 'trashed':
        raise CatalogError('not_in_trash', 'Media asset is not in 30-day trash', 404)
    src_trash = storage.trash_path(asset.storage_key)
    dst_obj = storage.object_path(asset.storage_key)
    if not src_trash.is_file() and not dst_obj.is_file():
        raise CatalogError('media_missing', 'Master file no longer exists on disk', 404)
    if src_trash.is_file():
        os.replace(src_trash, dst_obj)
    asset.state = 'ready'
    asset.trashed_at = None
    asset.purge_after_at = None
    asset.trash_reason = None
    asset.replaced_by_asset_id = None
    asset.edit_version += 1
    db.commit()
    evict_media_metadata_cache(identifier, db=db)
    if asset.kind == 'image':
        for vname in storage.VARIANT_SPECS:
            try:
                storage.ensure_image_variant(asset.storage_key, vname)
            except CatalogError:
                pass
    warm_admin_recent_media_cache(db, kinds=(None, asset.kind))
    return owner_asset(asset, db)


def purge_trashed_asset(db, identifier: str):
    reference_lock(db)
    asset = db.get(MediaAsset, identifier)
    if asset is None or asset.state != 'trashed':
        raise CatalogError('not_in_trash', 'Media asset is not in 60-day trash', 404)
    freed = 0
    for p in (storage.trash_path(asset.storage_key), storage.object_path(asset.storage_key)):
        try:
            if p.is_file():
                freed += p.stat().st_size
                p.unlink(missing_ok=True)
        except OSError:
            pass
    storage.delete_variants(asset.storage_key)
    asset.state = 'deleted'
    asset.purge_after_at = None
    asset.edit_version += 1
    db.commit()
    evict_media_metadata_cache(identifier, db=db)
    return {'id': identifier, 'state': 'deleted', 'freed_bytes': freed}


def purge_expired_trash(db, *, force_all: bool = False, backups_only: bool = False):
    reference_lock(db)
    now = datetime.now(timezone.utc)
    stmt = select(MediaAsset).where(MediaAsset.state == 'trashed')
    if backups_only:
        stmt = stmt.where(MediaAsset.trash_reason == 'original_backup')
    elif not force_all:
        stmt = stmt.where(MediaAsset.purge_after_at.is_not(None), MediaAsset.purge_after_at <= now)
    rows = db.scalars(stmt).all()
    purged_count = 0
    freed_bytes = 0
    for asset in rows:
        for p in (storage.trash_path(asset.storage_key),):
            try:
                if p.is_file():
                    freed_bytes += p.stat().st_size
                    p.unlink(missing_ok=True)
            except OSError:
                pass
        try:
            obj_p = storage.object_path(asset.storage_key)
            if obj_p.is_file():
                freed_bytes += obj_p.stat().st_size
                obj_p.unlink(missing_ok=True)
        except (CatalogError, OSError):
            pass
        storage.delete_variants(asset.storage_key)
        asset.state = 'deleted'
        asset.purge_after_at = None
        asset.edit_version += 1
        purged_count += 1
        evict_media_metadata_cache(asset.id, db=db)
    db.commit()
    return {'purged_count': purged_count, 'freed_bytes': freed_bytes}


def evict_trash_for_low_disk(db, *, min_free_bytes: int = 1_500_000_000, max_used_pct: float = 88.0):
    """When server disk runs low, evict oldest 30-day original backups first."""
    root = settings.catalog_media_root.expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    usage = shutil.disk_usage(root)
    used_pct = (usage.used / usage.total * 100.0) if usage.total else 0.0
    if usage.free >= min_free_bytes and used_pct < max_used_pct:
        return {'purged_count': 0, 'freed_bytes': 0, 'triggered': False}
    reference_lock(db)
    rows = db.scalars(
        select(MediaAsset)
        .where(MediaAsset.state == 'trashed')
        .order_by((MediaAsset.trash_reason != 'original_backup').asc(), MediaAsset.trashed_at.asc(), MediaAsset.id.asc())
    ).all()
    purged_count = 0
    freed_bytes = 0
    for asset in rows:
        try:
            tp = storage.trash_path(asset.storage_key)
            if tp.is_file():
                freed_bytes += tp.stat().st_size
                tp.unlink(missing_ok=True)
        except (CatalogError, OSError):
            pass
        asset.state = 'deleted'
        asset.purge_after_at = None
        asset.edit_version += 1
        purged_count += 1
        evict_media_metadata_cache(asset.id, db=db)
        usage = shutil.disk_usage(root)
        used_pct = (usage.used / usage.total * 100.0) if usage.total else 0.0
        if usage.free >= min_free_bytes and used_pct < max_used_pct:
            break
    db.commit()
    return {'purged_count': purged_count, 'freed_bytes': freed_bytes, 'triggered': True}


def cleanup(db, minimum_age_hours=24, dry_run=True):
    if minimum_age_hours < 24: raise ValueError('Cleanup requires at least a 24-hour grace period')
    reference_lock(db)
    staging, objects = storage.paths()
    cutoff = datetime.now(timezone.utc).timestamp() - minimum_age_hours * 3600
    candidates = []
    import re
    variants = storage.variants_dir()
    patterns = {
        staging: r'[a-f0-9]{32}\.(upload|clean|transcoded\.mp4)',
        objects: r'[a-f0-9]{32}\.(jpg|png|webp|mp4|webm)',
        variants: r'([a-f0-9]{32})_(?:thumb|card|stage|full|zoom)(?:\.webp|_[a-f0-9]{32}\.tmp)',
    }
    for directory, pattern in patterns.items():
        for path in directory.iterdir():
            match = re.fullmatch(pattern, path.name)
            if not match:
                continue
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not S_ISREG(info.st_mode) or info.st_mtime >= cutoff:
                continue
            if directory == staging and not db.scalar(text('SELECT pg_try_advisory_xact_lock(:key)'), {'key': staging_lock_key(path.stem)}): continue
            asset = None
            if directory == objects:
                asset = db.scalar(select(MediaAsset).where(MediaAsset.storage_key == path.name))
            elif directory == variants and path.suffix == '.webp':
                asset = db.get(MediaAsset, match[1])
            if asset is not None and asset.state == 'ready': continue
            candidates.append(str(path.relative_to(directory.parent)))
            if not dry_run: path.unlink(missing_ok=True)
    db.commit()
    return {'dry_run': dry_run, 'minimum_age_hours': minimum_age_hours, 'files': candidates}


ADMIN_RECENT_MEDIA_LIMIT = 20
ADMIN_RECENT_MEDIA_TTL_SECONDS = 600


def query_admin_media_page(
    db,
    *,
    page: int = 1,
    page_size: int = 10,
    q: str | None = None,
    kind: str | None = None,
) -> dict:
    statement = select(MediaAsset).where(MediaAsset.state == 'ready')
    if q and q.strip():
        statement = statement.where(MediaAsset.original_name.ilike(f'%{q.strip()}%'))
    if kind and kind in ('image', 'video'):
        statement = statement.where(MediaAsset.kind == kind)
    total = db.scalar(select(func.count()).select_from(statement.subquery()))
    rows = list(
        db.scalars(
            statement.order_by(MediaAsset.created_at.desc(), MediaAsset.id)
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    )
    usages = usages_bulk(db, [a.id for a in rows])
    return {
        'assets': [owner_asset(a, usage_data=usages[a.id]) for a in rows],
        'total': total,
        'page': page,
        'page_size': page_size,
    }


def get_cached_admin_media_page(
    db,
    *,
    page: int = 1,
    page_size: int = 10,
    q: str | None = None,
    kind: str | None = None,
) -> dict:
    normalized_kind = kind if kind in ('image', 'video') else None
    is_default_recent = page == 1 and page_size <= ADMIN_RECENT_MEDIA_LIMIT and not (q and q.strip())
    cache_key: str | None = None
    if is_default_recent and cache.cache_enabled():
        scope = cache.db_scope(db)
        adm_media_ep = cache.get_epochs_for_scope(scope, 'adm_media')[0]
        cache_key = cache.admin_key(scope, 'media_recent', adm_media_ep, normalized_kind or 'all', str(page_size))
        cached = cache.get_json(cache_key)
        if isinstance(cached, dict) and 'assets' in cached:
            return cached
    payload = query_admin_media_page(db, page=page, page_size=page_size, q=q, kind=normalized_kind)
    if cache_key:
        cache.set_json(cache_key, payload, ADMIN_RECENT_MEDIA_TTL_SECONDS)
    return payload


def warm_admin_recent_media_cache(
    db,
    *,
    kinds: tuple[str | None, ...] = (None, 'image', 'video'),
    page_size: int = ADMIN_RECENT_MEDIA_LIMIT,
) -> None:
    if not cache.cache_enabled():
        return
    try:
        scope = cache.db_scope(db)
        adm_media_ep = cache.get_epochs_for_scope(scope, 'adm_media')[0]
        for kind in dict.fromkeys(kinds):
            normalized_kind = kind if kind in ('image', 'video') else None
            payload = query_admin_media_page(db, page=1, page_size=page_size, kind=normalized_kind)
            key = cache.admin_key(scope, 'media_recent', adm_media_ep, normalized_kind or 'all', str(page_size))
            cache.set_json(key, payload, ADMIN_RECENT_MEDIA_TTL_SECONDS)
    except Exception:
        pass
