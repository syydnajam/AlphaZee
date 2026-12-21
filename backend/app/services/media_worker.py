"""Traffic- and CPU-aware background media optimization worker on a dedicated thread."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
import os
from pathlib import Path
import threading
import time
from types import SimpleNamespace
import uuid

from sqlalchemy import func, or_, select
from sqlalchemy.orm import sessionmaker

from app.database import new_db_engine
from app.models.media import CatalogUpload
from app.request_context import get_active_customer_requests
from app.services import media as media_service
from app.services import media_storage as storage
from app.services.catalog_errors import CatalogError

try:
    import psutil  # type: ignore
except ImportError:
    psutil = None

log = logging.getLogger('alphazee.media_worker')

_WAKE_EVENT = threading.Event()
_MAX_ATTEMPTS = 3
_CLAIM_LEASE = timedelta(minutes=5)


def wake_media_worker() -> None:
    _WAKE_EVENT.set()


def server_is_busy(cpu_threshold_pct: float = 70.0) -> tuple[bool, str]:
    """Return True if live customer requests or high CPU should defer background encoding."""
    if get_active_customer_requests() > 0:
        return True, 'customer_traffic'
    if psutil is not None:
        try:
            if float(psutil.cpu_percent(interval=None)) > cpu_threshold_pct:
                return True, 'high_cpu'
        except Exception:
            pass
    else:
        try:
            load_1m = os.getloadavg()[0]
            cores = max(1, os.cpu_count() or 1)
            if (load_1m / cores) * 100.0 > cpu_threshold_pct:
                return True, 'high_cpu'
        except Exception:
            pass
    return False, 'idle'


def wait_until_server_free(stop: threading.Event, *, max_defer_seconds: float = 30.0) -> bool:
    """Pause background media encoding while customer requests or high CPU are active."""
    started = time.monotonic()
    while not stop.is_set():
        busy, _reason = server_is_busy()
        if not busy:
            return True
        if (time.monotonic() - started) >= max_defer_seconds:
            return True
        stop.wait(1.5)
    return False


def enqueue_local_upload(db, upload, owner_id) -> CatalogUpload:
    """Persist upload to queue/ quickly and return a queued CatalogUpload job."""
    kind, extension, limit = storage.upload_type(upload.filename, upload.content_type)
    job_id = uuid.uuid4().hex
    qpath = storage.queue_path(job_id, extension)
    count = 0
    try:
        with qpath.open('xb') as target:
            while chunk := upload.file.read(1024 * 1024):
                count += len(chunk)
                if count > limit:
                    raise CatalogError('media_too_large', f'{kind.title()} exceeds its byte limit', 413)
                target.write(chunk)
        if not count:
            raise CatalogError('empty_media', 'Choose a nonempty media file')
    except Exception:
        qpath.unlink(missing_ok=True)
        raise

    now = datetime.now(timezone.utc)
    row = CatalogUpload(
        id=job_id,
        owner_id=owner_id,
        original_name=(upload.filename or 'upload')[:200],
        kind=kind,
        byte_size=count,
        state='queued',
        original_etag='local-queue',
        created_at=now,
        expires_at=now + timedelta(hours=24),
    )
    db.add(row)
    db.commit()
    wake_media_worker()
    return row


def _find_queued_file(job_id: str) -> Path | None:
    qdir = storage.queue_dir()
    for candidate in qdir.glob(f'{job_id}.*'):
        if candidate.is_file() and not candidate.is_symlink():
            return candidate
    return None


def process_one_local_job(factory, stop: threading.Event) -> bool:
    """Claim and process a single local queued upload job. Returns True if a job was handled."""
    claim_token = None
    with factory() as db:
        now = db.scalar(select(func.statement_timestamp()))
        job = db.scalar(
            select(CatalogUpload)
            .where(
                CatalogUpload.original_etag == 'local-queue',
                CatalogUpload.state.in_(['queued', 'processing']),
                or_(CatalogUpload.next_attempt_at.is_(None), CatalogUpload.next_attempt_at <= now),
            )
            .order_by(CatalogUpload.created_at.asc())
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if job is None:
            return False
        if job.attempts >= _MAX_ATTEMPTS:
            job.state = 'failed'
            job.failure_reason = 'Media optimization was interrupted repeatedly. Try uploading again.'
            job.finished_at = now
            job.next_attempt_at = None
            db.commit()
            qfile = _find_queued_file(job.id)
            if qfile:
                qfile.unlink(missing_ok=True)
            return True
        job.state = 'processing'
        job.attempts += 1
        job.next_attempt_at = now + _CLAIM_LEASE
        claim_token = (job.id, job.attempts, job.owner_id, job.byte_size, job.original_name)
        db.commit()

    job_id, attempt, owner_id, byte_size, original_name = claim_token
    qfile = _find_queued_file(job_id)
    with factory() as db:
        if qfile is None or not qfile.is_file():
            row = db.get(CatalogUpload, job_id)
            if row:
                row.state = 'failed'
                row.failure_reason = 'Queued source file missing from disk.'
                row.finished_at = datetime.now(timezone.utc)
                row.next_attempt_at = None
                db.commit()
            return True

        job_ns = SimpleNamespace(
            id=job_id,
            attempts=attempt,
            owner_id=owner_id,
            byte_size=byte_size,
            original_name=original_name,
        )
        try:
            with qfile.open('rb') as stream:
                media_service.ingest(
                    db,
                    SimpleNamespace(file=stream, filename=original_name, content_type=None),
                    SimpleNamespace(user_id=owner_id),
                    job=job_ns,
                    optimize_media=True,
                    backup_original=True,
                    yield_fn=lambda: wait_until_server_free(stop, max_defer_seconds=10.0),
                )
            qfile.unlink(missing_ok=True)
            row = db.get(CatalogUpload, job_id)
            if row and row.original_etag == 'local-queue':
                row.original_etag = None
                db.commit()
            log.info('Background media optimized id=%s', job_id)
        except CatalogError as err:
            db.rollback()
            if err.detail.get('code') == 'stale_media_claim':
                return True
            row = db.get(CatalogUpload, job_id)
            if row:
                row.state = 'failed'
                row.failure_reason = err.detail.get('message', str(err))
                row.finished_at = datetime.now(timezone.utc)
                row.next_attempt_at = None
                db.commit()
            qfile.unlink(missing_ok=True)
        except Exception as err:
            db.rollback()
            log.warning('Background media worker error id=%s type=%s', job_id, type(err).__name__)
            row = db.get(CatalogUpload, job_id)
            if row:
                if attempt < _MAX_ATTEMPTS:
                    row.state = 'queued'
                    row.next_attempt_at = datetime.now(timezone.utc) + timedelta(seconds=10 * 2 ** (attempt - 1))
                else:
                    row.state = 'failed'
                    row.failure_reason = 'Media optimization did not finish. Try uploading again.'
                    row.finished_at = datetime.now(timezone.utc)
                    row.next_attempt_at = None
                    qfile.unlink(missing_ok=True)
                db.commit()
    return True


def run_media_worker_loop(stop: threading.Event) -> None:
    """Dedicated background thread loop that processes media when server is free."""
    engine = new_db_engine(pool_size=1, max_overflow=0)
    factory = sessionmaker(bind=engine, autoflush=False)
    try:
        while not stop.is_set():
            _WAKE_EVENT.clear()
            if not wait_until_server_free(stop, max_defer_seconds=30.0):
                break
            try:
                if process_one_local_job(factory, stop):
                    continue
            except Exception as exc:
                log.warning('Media worker loop error (%s)', type(exc).__name__)
            _WAKE_EVENT.wait(timeout=3.0)
    finally:
        engine.dispose()
