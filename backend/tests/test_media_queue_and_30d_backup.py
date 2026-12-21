"""Tests for CPU/traffic-aware background media queue, lossless optimization, and 30-day original backup trash."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from io import BytesIO
import threading

from PIL import Image
from sqlalchemy import select

from app.models.media import CatalogUpload, MediaAsset
from app.request_context import begin_http_request, end_http_request
from app.services import media as media_service
from app.services import media_storage as storage
from app.services import media_worker
from app.database import SessionLocal


def _large_png_bytes(width: int = 600, height: int = 600) -> bytes:
    """Create a realistic photographic-like PNG (hundreds of KB) that shrinks in WebP."""
    import random
    rng = random.Random(42)
    raw = bytes(rng.randrange(0, 256) for _ in range(width * height * 3))
    img = Image.frombytes("RGB", (width, height), raw)
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_server_is_busy_ignores_background_polls_and_defers_for_customer_traffic():
    t_bg = begin_http_request(background_poll=True)
    try:
        busy, _ = media_worker.server_is_busy(cpu_threshold_pct=99.9)
        assert busy is False
    finally:
        end_http_request(t_bg, method="GET", route="/api/v1/admin/media/queue/abc", status_code=200, background_poll=True)

    t_cust = begin_http_request(background_poll=False)
    try:
        busy, reason = media_worker.server_is_busy(cpu_threshold_pct=99.9)
        assert busy is True
        assert reason == "customer_traffic"
    finally:
        end_http_request(t_cust, method="GET", route="/api/v1/products", status_code=200, background_poll=False)


def test_queue_upload_optimizes_in_background_and_stores_30d_original_backup(admin_client, db_session):
    assert media_service.TRASH_RETENTION_DAYS == 30
    png_bytes = _large_png_bytes(700, 700)

    # 1. Enqueue upload -> 202 Accepted immediately
    res = admin_client.post(
        "/api/v1/admin/media/queue",
        files={"file": ("heavy-shoot.png", png_bytes, "image/png")},
    )
    assert res.status_code == 202, res.text
    job_data = res.json()
    job_id = job_data["id"]
    assert job_data["state"] == "queued"

    # 2. Status poll while queued
    q_res = admin_client.get(f"/api/v1/admin/media/queue/{job_id}")
    assert q_res.status_code == 200
    assert q_res.json()["state"] == "queued"

    # 3. Run one background worker pass using the test's isolated session
    @contextmanager
    def _test_factory():
        yield db_session

    stop = threading.Event()
    handled = media_worker.process_one_local_job(_test_factory, stop)
    assert handled is True

    # 4. Status poll now returns ready + optimized WebP asset
    done_res = admin_client.get(f"/api/v1/admin/media/queue/{job_id}")
    assert done_res.status_code == 200
    done_payload = done_res.json()
    assert done_payload["state"] == "ready"
    asset_payload = done_payload["asset"]
    assert asset_payload["content_type"] == "image/webp"
    assert asset_payload["byte_size"] < len(png_bytes)

    # 5. Verify 30-day original backup exists in Trash & DB
    db_session.expire_all()
    backup = db_session.scalar(
        select(MediaAsset).where(
            MediaAsset.replaced_by_asset_id == job_id,
            MediaAsset.state == "trashed",
            MediaAsset.trash_reason == "original_backup",
        )
    )
    assert backup is not None
    assert backup.byte_size == len(png_bytes)
    assert storage.trash_path(backup.storage_key).is_file()
    delta_days = (backup.purge_after_at - datetime.now(timezone.utc)).total_seconds() / 86400.0
    assert 29.0 <= delta_days <= 30.1

    # 6. Media detail & original-download endpoints work
    detail_res = admin_client.get(f"/api/v1/admin/media/{job_id}/detail")
    assert detail_res.status_code == 200
    detail = detail_res.json()
    assert detail["compression_saved_bytes"] > 0
    assert detail["compression_saved_pct"] > 0
    assert detail["original_backup_id"] == backup.id

    dl_res = admin_client.get(f"/api/v1/admin/media/{job_id}/original-download")
    assert dl_res.status_code == 200
    assert dl_res.content == png_bytes

    # 7. Purge original backups only
    purge_res = admin_client.post("/api/v1/admin/server/trash/purge", json={"force_all": False, "backups_only": True})
    assert purge_res.status_code == 200
    assert purge_res.json()["purged_count"] >= 1
    assert not storage.trash_path(backup.storage_key).exists()
