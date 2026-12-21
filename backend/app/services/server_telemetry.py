"""Reusable server telemetry service (Disk, RAM, CPU, Uptime, Media Volume & Cache health).

Designed to power both the Media Detail Page / Media Library capacity bar
and the upcoming dedicated Server Monitoring dashboard.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import threading
import time
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.models.media import MediaAsset
from app.services import cache, media_storage as storage
from app.services.decoder_client import decoder_socket

_VARIANTS_SCAN_LOCK = threading.Lock()
_VARIANTS_SCAN_CACHE: dict[str, tuple[float, int, int]] = {}  # root -> (ts, bytes, file_count)
_VARIANTS_SCAN_TTL_SECONDS = 30.0


def _read_proc_meminfo() -> tuple[int, int, int]:
    """Return (total_bytes, used_bytes, available_bytes) from cgroup v2 or /proc/meminfo."""
    total_bytes = 0
    available_bytes = 0
    try:
        info: dict[str, int] = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                parts = line.split(":")
                if len(parts) < 2:
                    continue
                key = parts[0].strip()
                val_tokens = parts[1].strip().split()
                if val_tokens and val_tokens[0].isdigit():
                    info[key] = int(val_tokens[0]) * 1024
        total_bytes = info.get("MemTotal", 0)
        available_bytes = info.get("MemAvailable", info.get("MemFree", 0))
    except OSError:
        pass

    # Container cgroup v2 memory cap takes precedence if smaller than host RAM
    try:
        max_raw = Path("/sys/fs/cgroup/memory.max").read_text(encoding="utf-8").strip()
        cur_raw = Path("/sys/fs/cgroup/memory.current").read_text(encoding="utf-8").strip()
        if max_raw.isdigit() and cur_raw.isdigit():
            cg_max = int(max_raw)
            cg_cur = int(cur_raw)
            if total_bytes == 0 or cg_max < total_bytes:
                total_bytes = cg_max
                available_bytes = max(0, cg_max - cg_cur)
                return total_bytes, cg_cur, available_bytes
    except OSError:
        pass

    used_bytes = max(0, total_bytes - available_bytes) if total_bytes > 0 else 0
    return total_bytes, used_bytes, available_bytes


def _read_process_rss_bytes() -> int:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    tokens = line.split()
                    if len(tokens) >= 2 and tokens[1].isdigit():
                        return int(tokens[1]) * 1024
    except OSError:
        pass
    return 0


def _read_loadavg_and_uptime() -> tuple[float, float, float, float]:
    load_1m = load_5m = load_15m = 0.0
    uptime_sec = 0.0
    try:
        load_1m, load_5m, load_15m = os.getloadavg()
    except OSError:
        pass
    try:
        raw = Path("/proc/uptime").read_text(encoding="utf-8").strip().split()
        if raw:
            uptime_sec = float(raw[0])
    except (OSError, ValueError):
        pass
    return round(load_1m, 2), round(load_5m, 2), round(load_15m, 2), round(uptime_sec, 1)


def _scan_variants_dir(vdir: Path) -> tuple[int, int]:
    """Return (total_bytes, file_count) for generated WebP derivatives, cached for 30s."""
    key = str(vdir)
    now = time.monotonic()
    with _VARIANTS_SCAN_LOCK:
        cached = _VARIANTS_SCAN_CACHE.get(key)
        if cached and (now - cached[0]) < _VARIANTS_SCAN_TTL_SECONDS:
            return cached[1], cached[2]

    total_bytes = 0
    count = 0
    try:
        if vdir.is_dir():
            with os.scandir(vdir) as it:
                for entry in it:
                    try:
                        if entry.is_file(follow_symlinks=False):
                            total_bytes += entry.stat(follow_symlinks=False).st_size
                            count += 1
                    except OSError:
                        continue
    except OSError:
        pass

    with _VARIANTS_SCAN_LOCK:
        _VARIANTS_SCAN_CACHE[key] = (now, total_bytes, count)
    return total_bytes, count


def get_server_telemetry(db: Session, *, include_media_breakdown: bool = True) -> dict[str, Any]:
    """Collect live server disk, RAM, CPU, uptime, and media volume breakdown."""
    media_root = settings.catalog_media_root.expanduser().resolve()
    media_root.mkdir(parents=True, exist_ok=True)
    disk = shutil.disk_usage(media_root)
    disk_total = int(disk.total)
    disk_used = int(disk.used)
    disk_free = int(disk.free)
    disk_used_pct = round((disk_used / disk_total) * 100.0, 1) if disk_total > 0 else 0.0

    ram_total, ram_used, ram_avail = _read_proc_meminfo()
    ram_used_pct = round((ram_used / ram_total) * 100.0, 1) if ram_total > 0 else 0.0
    process_rss = _read_process_rss_bytes()

    load_1m, load_5m, load_15m, uptime_sec = _read_loadavg_and_uptime()
    cpu_cores = os.cpu_count() or 1

    # Health indicators
    volume_writable = os.access(media_root, os.W_OK)
    redis_enabled = bool(cache.cache_enabled())
    decoder_sock = decoder_socket("catalog")
    decoder_status = "ready" if decoder_sock else "native_fallback"

    media_stats = {
        "media_total_assets": 0,
        "media_image_count": 0,
        "media_video_count": 0,
        "media_master_bytes": 0,
        "media_image_bytes": 0,
        "media_video_bytes": 0,
        "media_variants_bytes": 0,
        "media_variants_count": 0,
        "media_total_bytes": 0,
    }
    if include_media_breakdown:
        rows = db.execute(
            select(
                MediaAsset.kind,
                func.count(MediaAsset.id),
                func.coalesce(func.sum(MediaAsset.byte_size), 0),
            )
            .where(MediaAsset.state == "ready")
            .group_by(MediaAsset.kind)
        ).all()
        for kind, cnt, sz in rows:
            c = int(cnt or 0)
            b = int(sz or 0)
            media_stats["media_total_assets"] += c
            media_stats["media_master_bytes"] += b
            if kind == "image":
                media_stats["media_image_count"] = c
                media_stats["media_image_bytes"] = b
            elif kind == "video":
                media_stats["media_video_count"] = c
                media_stats["media_video_bytes"] = b

        v_bytes, v_count = _scan_variants_dir(storage.variants_dir())
        media_stats["media_variants_bytes"] = v_bytes
        media_stats["media_variants_count"] = v_count
        media_stats["media_total_bytes"] = media_stats["media_master_bytes"] + v_bytes

    return {
        "disk_total_bytes": disk_total,
        "disk_used_bytes": disk_used,
        "disk_free_bytes": disk_free,
        "disk_used_pct": disk_used_pct,
        "ram_total_bytes": ram_total,
        "ram_used_bytes": ram_used,
        "ram_available_bytes": ram_avail,
        "ram_used_pct": ram_used_pct,
        "process_rss_bytes": process_rss,
        "cpu_cores": cpu_cores,
        "load_1m": load_1m,
        "load_5m": load_5m,
        "load_15m": load_15m,
        "uptime_seconds": uptime_sec,
        "media_volume_writable": volume_writable,
        "redis_enabled": redis_enabled,
        "decoder_status": decoder_status,
        **media_stats,
    }
