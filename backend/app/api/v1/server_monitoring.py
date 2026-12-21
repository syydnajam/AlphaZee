"""Owner-authenticated Server, Traffic, DB Bottleneck, and 30-Day Media Trash APIs."""
from __future__ import annotations

from datetime import datetime, timezone
import os
from typing import Optional
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.dependencies.auth import require_owner_session
from app.models.media import MediaAsset
from app.schemas.server_monitoring import (
    ServerMonitoringDashboardResponse,
    ServerProbeCheck,
    ServerProbeResponse,
    ServerTrashItem,
    ServerTrashListResponse,
    ServerTrashPurgeRequest,
)
from app.services import cache, media as media_service, media_storage as storage
from app.services.decoder_client import decoder_socket
from app.services.owner_catalog import CatalogError
from app.services.server_telemetry import build_server_monitoring_dashboard

router = APIRouter(
    prefix="/admin/server",
    tags=["Server Monitoring"],
    dependencies=[Depends(require_owner_session)],
)


@router.get("/dashboard", response_model=ServerMonitoringDashboardResponse)
def get_server_dashboard(
    node_id: Optional[str] = Query(None, max_length=64),
    db: Session = Depends(get_db),
) -> ServerMonitoringDashboardResponse:
    return ServerMonitoringDashboardResponse(**build_server_monitoring_dashboard(db, node_id=node_id))


@router.get("/trash", response_model=ServerTrashListResponse)
def list_media_trash(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: Session = Depends(get_db),
) -> ServerTrashListResponse:
    now = datetime.now(timezone.utc)
    total = int(db.scalar(select(func.count(MediaAsset.id)).where(MediaAsset.state == "trashed")) or 0)
    total_bytes = int(
        db.scalar(select(func.coalesce(func.sum(MediaAsset.byte_size), 0)).where(MediaAsset.state == "trashed")) or 0
    )
    rows = db.scalars(
        select(MediaAsset)
        .where(MediaAsset.state == "trashed")
        .order_by(MediaAsset.trashed_at.desc(), MediaAsset.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    items = []
    for a in rows:
        days_rem = 0
        if a.purge_after_at is not None:
            days_rem = max(0, int((a.purge_after_at - now).total_seconds() // 86400))
        items.append(
            ServerTrashItem(
                id=a.id,
                original_name=a.original_name,
                kind=a.kind,
                content_type=a.content_type,
                byte_size=a.byte_size,
                width=a.width,
                height=a.height,
                trashed_at=a.trashed_at,
                purge_after_at=a.purge_after_at,
                trash_reason=a.trash_reason,
                replaced_by_asset_id=a.replaced_by_asset_id,
                days_remaining=days_rem,
            )
        )
    return ServerTrashListResponse(
        items=items,
        total=total,
        total_bytes=total_bytes,
        page=page,
        page_size=page_size,
    )


@router.post("/trash/{asset_id}/restore")
def restore_from_trash(asset_id: str, db: Session = Depends(get_db)):
    try:
        return media_service.restore_trashed_asset(db, asset_id)
    except CatalogError as err:
        raise HTTPException(err.status, err.detail) from None


@router.post("/trash/{asset_id}/purge")
def purge_single_trash_item(asset_id: str, db: Session = Depends(get_db)):
    try:
        return media_service.purge_trashed_asset(db, asset_id)
    except CatalogError as err:
        raise HTTPException(err.status, err.detail) from None


@router.post("/trash/purge")
def purge_trash_bulk(payload: ServerTrashPurgeRequest, db: Session = Depends(get_db)):
    res = media_service.purge_expired_trash(db, force_all=payload.force_all, backups_only=payload.backups_only)
    return res


@router.post("/probe", response_model=ServerProbeResponse)
def run_deep_probe(db: Session = Depends(get_db)) -> ServerProbeResponse:
    import time

    checks: list[ServerProbeCheck] = []

    # 1. PostgreSQL read probe
    t0 = time.monotonic()
    try:
        db.execute(select(MediaAsset.id).limit(1)).first()
        checks.append(
            ServerProbeCheck(
                name="PostgreSQL Query",
                status="ok",
                latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                detail="Connected & queryable",
            )
        )
    except Exception as exc:
        checks.append(
            ServerProbeCheck(
                name="PostgreSQL Query",
                status="error",
                latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                detail=type(exc).__name__,
            )
        )

    # 2. Redis roundtrip probe
    t0 = time.monotonic()
    if cache.cache_enabled():
        try:
            k = f"az:sys:probe:{uuid.uuid4().hex}"
            cache.set_json(k, {"ok": True}, 10)
            got = cache.get_json(k)
            cache.delete_keys(k)
            checks.append(
                ServerProbeCheck(
                    name="Redis Cache Roundtrip",
                    status="ok" if isinstance(got, dict) and got.get("ok") else "warn",
                    latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                    detail="Read/write verified",
                )
            )
        except Exception as exc:
            checks.append(
                ServerProbeCheck(
                    name="Redis Cache Roundtrip",
                    status="error",
                    latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                    detail=type(exc).__name__,
                )
            )
    else:
        checks.append(
            ServerProbeCheck(name="Redis Cache Roundtrip", status="warn", detail="Redis cache disabled")
        )

    # 3. Media Volume Write/Delete Probe
    t0 = time.monotonic()
    try:
        staging, _ = storage.paths()
        probe_file = staging / f"probe_{uuid.uuid4().hex}.tmp"
        probe_file.write_bytes(b"ok")
        probe_file.unlink(missing_ok=True)
        checks.append(
            ServerProbeCheck(
                name="Media Volume Write/Unlink",
                status="ok",
                latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                detail=str(settings.catalog_media_root),
            )
        )
    except OSError as exc:
        checks.append(
            ServerProbeCheck(
                name="Media Volume Write/Unlink",
                status="error",
                latency_ms=round((time.monotonic() - t0) * 1000.0, 2),
                detail=type(exc).__name__,
            )
        )

    # 4. Media Decoder Socket
    sock = decoder_socket("catalog")
    checks.append(
        ServerProbeCheck(
            name="Media Decoder Worker",
            status="ok" if sock else "warn",
            detail="Dedicated decoder socket ready" if sock else "Using in-process Pillow/FFmpeg fallback",
        )
    )

    overall = "error" if any(c.status == "error" for c in checks) else ("warn" if any(c.status == "warn" for c in checks) else "ok")
    return ServerProbeResponse(
        checked_at=datetime.now(timezone.utc),
        overall=overall,
        checks=checks,
    )


@router.post("/cache/flush")
def flush_public_caches(db: Session = Depends(get_db)):
    if cache.cache_enabled():
        cache.bump_epochs(db, "cat", "adm_sup", "adm_hero", "adm_med", "stock")
        db.commit()
    return {"flushed": True}


@router.get("/metrics.prom")
def prometheus_metrics(db: Session = Depends(get_db)) -> Response:
    d = build_server_monitoring_dashboard(db)
    hw = d["hardware"]
    tr = d["traffic"]
    db_s = d["database"]
    mp = d["media_pipeline"]
    lines = [
        f"alphazee_cpu_used_percent {hw['cpu_pct']}",
        f"alphazee_ram_used_bytes {hw['ram_used_bytes']}",
        f"alphazee_ram_available_bytes {hw['ram_available_bytes']}",
        f"alphazee_disk_used_bytes {hw['disk_used_bytes']}",
        f"alphazee_disk_free_bytes {hw['disk_free_bytes']}",
        f"alphazee_http_requests_total {tr['requests_total']}",
        f"alphazee_http_in_flight_requests {tr['in_flight_requests']}",
        f"alphazee_http_p95_latency_ms {tr['p95_ms']}",
        f"alphazee_db_pool_checked_out {db_s['pool_checked_out']}",
        f"alphazee_db_slow_queries_total {db_s['slow_queries_count']}",
        f"alphazee_media_trash_bytes {mp['trash_bytes']}",
        f"alphazee_media_compression_saved_bytes {mp['compression_saved_bytes']}",
    ]
    return Response(content="\n".join(lines) + "\n", media_type="text/plain; version=0.0.4")
