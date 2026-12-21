"""Multi-node Server Telemetry, DB Bottleneck, Traffic & Heavy Media Observability Service.

Designed to run with <5 MB RAM overhead on a single VM today and automatically
aggregate multiple nodes via Redis heartbeats (az:sys:nodes:*) when scaled out.
"""
from __future__ import annotations

from collections import deque
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import shutil
import socket
import threading
import time
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.config import settings
from app.database import engine
from app.models.analytics import StorefrontFunnelEvent
from app.models.inventory import StockReservation
from app.models.media import CatalogUpload, MediaAsset
from app.queries.stock_rules import holding_predicate
from app.request_context import get_runtime_telemetry
from app.services import cache, media_storage as storage
from app.services.decoder_client import decoder_socket

_VARIANTS_SCAN_LOCK = threading.Lock()
_VARIANTS_SCAN_CACHE: dict[str, tuple[float, int, int]] = {}  # root -> (ts, bytes, file_count)
_VARIANTS_SCAN_TTL_SECONDS = 30.0

_CPU_SAMPLE_LOCK = threading.Lock()
_LAST_CPU_TICKS: tuple[int, int, int] | None = None  # (total, idle, iowait)
_LAST_NET_BYTES: tuple[float, int, int] | None = None  # (ts, rx_bytes, tx_bytes)
_LAST_DISK_BYTES: tuple[float, int, int] | None = None  # (ts, read_bytes, write_bytes)
_LOCAL_TS_RING: deque[dict] = deque(maxlen=120)
_LAST_TS_PUSH = 0.0


def current_node_id() -> str:
    return (os.environ.get("SERVER_NODE_ID") or socket.gethostname() or "alphazee-node-1")[:64]


def _read_proc_meminfo() -> dict[str, int]:
    """Return memory & swap breakdown in bytes from /proc/meminfo + cgroup v2."""
    total = available = cached = swap_total = swap_free = 0
    try:
        info: dict[str, int] = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                parts = line.split(":")
                if len(parts) < 2:
                    continue
                key = parts[0].strip()
                vals = parts[1].strip().split()
                if vals and vals[0].isdigit():
                    info[key] = int(vals[0]) * 1024
        total = info.get("MemTotal", 0)
        available = info.get("MemAvailable", info.get("MemFree", 0))
        cached = info.get("Cached", 0) + info.get("Buffers", 0)
        swap_total = info.get("SwapTotal", 0)
        swap_free = info.get("SwapFree", 0)
    except OSError:
        pass

    try:
        max_raw = Path("/sys/fs/cgroup/memory.max").read_text(encoding="utf-8").strip()
        cur_raw = Path("/sys/fs/cgroup/memory.current").read_text(encoding="utf-8").strip()
        if max_raw.isdigit() and cur_raw.isdigit():
            cg_max = int(max_raw)
            cg_cur = int(cur_raw)
            if total == 0 or cg_max < total:
                total = cg_max
                available = max(0, cg_max - cg_cur)
                return {
                    "total": total,
                    "used": cg_cur,
                    "available": available,
                    "cached": min(cached, available),
                    "swap_total": swap_total,
                    "swap_used": max(0, swap_total - swap_free),
                }
    except OSError:
        pass

    used = max(0, total - available) if total > 0 else 0
    return {
        "total": total,
        "used": used,
        "available": available,
        "cached": cached,
        "swap_total": swap_total,
        "swap_used": max(0, swap_total - swap_free),
    }


def _read_cpu_pct() -> tuple[float, float]:
    """Return (cpu_used_pct, iowait_pct) from /proc/stat delta."""
    global _LAST_CPU_TICKS
    try:
        with open("/proc/stat", "r", encoding="utf-8") as fh:
            line = fh.readline().strip()
        parts = line.split()
        if len(parts) < 6 or parts[0] != "cpu":
            return 0.0, 0.0
        nums = [int(x) for x in parts[1:]]
        idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
        iowait = nums[4] if len(nums) > 4 else 0
        total = sum(nums)
        with _CPU_SAMPLE_LOCK:
            prev = _LAST_CPU_TICKS
            _LAST_CPU_TICKS = (total, idle, iowait)
        if prev is None:
            busy = total - idle
            return (round((busy / total) * 100.0, 1) if total > 0 else 0.0), (
                round((iowait / total) * 100.0, 1) if total > 0 else 0.0
            )
        dt = max(1, total - prev[0])
        didle = max(0, idle - prev[1])
        diowait = max(0, iowait - prev[2])
        cpu_pct = round(max(0.0, min(100.0, ((dt - didle) / dt) * 100.0)), 1)
        io_pct = round(max(0.0, min(100.0, (diowait / dt) * 100.0)), 1)
        return cpu_pct, io_pct
    except (OSError, ValueError):
        return 0.0, 0.0


def _read_net_rates_kbps() -> tuple[float, float]:
    """Return (rx_kbps, tx_kbps) across non-loopback interfaces from /proc/net/dev."""
    global _LAST_NET_BYTES
    rx = tx = 0
    try:
        with open("/proc/net/dev", "r", encoding="utf-8") as fh:
            for line in fh.readlines()[2:]:
                if ":" not in line:
                    continue
                iface, rest = line.split(":", 1)
                if iface.strip() == "lo":
                    continue
                cols = rest.split()
                if len(cols) >= 10:
                    rx += int(cols[0])
                    tx += int(cols[8])
    except (OSError, ValueError):
        return 0.0, 0.0
    now = time.monotonic()
    with _CPU_SAMPLE_LOCK:
        prev = _LAST_NET_BYTES
        _LAST_NET_BYTES = (now, rx, tx)
    if prev is None or now <= prev[0]:
        return 0.0, 0.0
    dt = now - prev[0]
    return round(max(0.0, (rx - prev[1]) * 8 / dt / 1000.0), 1), round(
        max(0.0, (tx - prev[2]) * 8 / dt / 1000.0), 1
    )


def _read_disk_io_mbps() -> tuple[float, float]:
    """Return (read_mb_s, write_mb_s) from /proc/diskstats."""
    global _LAST_DISK_BYTES
    r_sec = w_sec = 0
    try:
        with open("/proc/diskstats", "r", encoding="utf-8") as fh:
            for line in fh:
                cols = line.split()
                if len(cols) < 10:
                    continue
                dev = cols[2]
                if dev.startswith(("loop", "ram", "dm-")):
                    continue
                if dev[-1].isdigit() and not dev.startswith("nvme"):
                    continue
                r_sec += int(cols[5])
                w_sec += int(cols[9])
    except (OSError, ValueError):
        return 0.0, 0.0
    now = time.monotonic()
    with _CPU_SAMPLE_LOCK:
        prev = _LAST_DISK_BYTES
        _LAST_DISK_BYTES = (now, r_sec, w_sec)
    if prev is None or now <= prev[0]:
        return 0.0, 0.0
    dt = now - prev[0]
    r_mb = max(0.0, (r_sec - prev[1]) * 512 / dt / (1024 * 1024))
    w_mb = max(0.0, (w_sec - prev[2]) * 512 / dt / (1024 * 1024))
    return round(r_mb, 2), round(w_mb, 2)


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
    load_1m = load_5m = load_15m = uptime_sec = 0.0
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


def _scan_dir_bytes(target_dir: Path) -> tuple[int, int]:
    key = str(target_dir)
    now = time.monotonic()
    with _VARIANTS_SCAN_LOCK:
        cached = _VARIANTS_SCAN_CACHE.get(key)
        if cached and (now - cached[0]) < _VARIANTS_SCAN_TTL_SECONDS:
            return cached[1], cached[2]

    total_bytes = 0
    count = 0
    try:
        if target_dir.is_dir():
            with os.scandir(target_dir) as it:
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

    mem = _read_proc_meminfo()
    ram_total = mem["total"]
    ram_used = mem["used"]
    ram_avail = mem["available"]
    ram_used_pct = round((ram_used / ram_total) * 100.0, 1) if ram_total > 0 else 0.0
    process_rss = _read_process_rss_bytes()

    load_1m, load_5m, load_15m, uptime_sec = _read_loadavg_and_uptime()
    cpu_cores = os.cpu_count() or 1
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

        v_bytes, v_count = _scan_dir_bytes(storage.variants_dir())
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


def _db_pool_and_pg_stats(db: Session) -> dict[str, Any]:
    pool = engine.pool
    pool_size = getattr(pool, "size", lambda: settings.database_pool_size)()
    checked_out = getattr(pool, "checkedout", lambda: 0)()
    checked_in = getattr(pool, "checkedin", lambda: 0)()
    overflow = getattr(pool, "overflow", lambda: 0)()
    max_cap = pool_size + settings.database_pool_overflow

    t0 = time.monotonic()
    db.execute(text("SELECT 1"))
    ping_ms = round((time.monotonic() - t0) * 1000.0, 2)

    active_conns = idle_in_tx = waiting_locks = 0
    cache_hit_ratio = 0.0
    db_size_bytes = 0
    try:
        act = db.execute(
            text(
                "SELECT "
                "count(*) FILTER (WHERE state = 'active'), "
                "count(*) FILTER (WHERE state = 'idle in transaction'), "
                "count(*) FILTER (WHERE wait_event_type = 'Lock') "
                "FROM pg_stat_activity WHERE datname = current_database()"
            )
        ).first()
        if act:
            active_conns = int(act[0] or 0)
            idle_in_tx = int(act[1] or 0)
            waiting_locks = int(act[2] or 0)
    except Exception:
        db.rollback()

    try:
        stat = db.execute(
            text(
                "SELECT blks_hit, blks_read, pg_database_size(current_database()) "
                "FROM pg_stat_database WHERE datname = current_database()"
            )
        ).first()
        if stat:
            hits, reads, sz = int(stat[0] or 0), int(stat[1] or 0), int(stat[2] or 0)
            cache_hit_ratio = round((hits / (hits + reads)) * 100.0, 2) if (hits + reads) > 0 else 100.0
            db_size_bytes = sz
    except Exception:
        db.rollback()

    return {
        "ping_ms": ping_ms,
        "pool_size": pool_size,
        "pool_checked_out": checked_out,
        "pool_checked_in": checked_in,
        "pool_overflow": overflow,
        "pool_max_capacity": max_cap,
        "pool_utilization_pct": round((checked_out / max(1, max_cap)) * 100.0, 1),
        "pg_active_queries": active_conns,
        "pg_idle_in_transaction": idle_in_tx,
        "pg_waiting_locks": waiting_locks,
        "pg_cache_hit_ratio_pct": cache_hit_ratio,
        "pg_database_size_bytes": db_size_bytes,
    }


def _redis_stats() -> dict[str, Any]:
    if not cache.cache_enabled():
        return {"enabled": False, "ping_ms": 0.0, "used_memory_bytes": 0, "hit_rate_pct": 0.0, "total_keys": 0, "evicted_keys": 0}
    client = cache.get_client() if hasattr(cache, "get_client") else None
    if client is None:
        return {"enabled": True, "ping_ms": 0.0, "used_memory_bytes": 0, "hit_rate_pct": 0.0, "total_keys": 0, "evicted_keys": 0}
    try:
        t0 = time.monotonic()
        info = client.info()
        ping_ms = round((time.monotonic() - t0) * 1000.0, 2)
        hits = int(info.get("keyspace_hits", 0))
        misses = int(info.get("keyspace_misses", 0))
        hit_rate = round((hits / (hits + misses)) * 100.0, 1) if (hits + misses) > 0 else 100.0
        total_keys = 0
        for k, v in info.items():
            if k.startswith("db") and isinstance(v, dict):
                total_keys += int(v.get("keys", 0))
        return {
            "enabled": True,
            "ping_ms": ping_ms,
            "used_memory_bytes": int(info.get("used_memory", 0)),
            "hit_rate_pct": hit_rate,
            "total_keys": total_keys,
            "evicted_keys": int(info.get("evicted_keys", 0)),
        }
    except Exception:
        return {"enabled": True, "ping_ms": 0.0, "used_memory_bytes": 0, "hit_rate_pct": 0.0, "total_keys": 0, "evicted_keys": 0}


def build_server_monitoring_dashboard(db: Session, *, node_id: str | None = None) -> dict[str, Any]:
    """Assemble full graphical monitoring payload (single-server lean + multi-node ready)."""
    global _LAST_TS_PUSH
    local_id = current_node_id()
    base = get_server_telemetry(db, include_media_breakdown=True)
    mem = _read_proc_meminfo()
    cpu_pct, iowait_pct = _read_cpu_pct()
    net_rx_kbps, net_tx_kbps = _read_net_rates_kbps()
    disk_r_mb, disk_w_mb = _read_disk_io_mbps()
    rt = get_runtime_telemetry()
    db_stats = _db_pool_and_pg_stats(db)
    redis_stats = _redis_stats()

    # Media savings, upload queue & 60-day Trash stats
    savings_row = db.execute(
        select(
            func.coalesce(func.sum(func.coalesce(MediaAsset.original_upload_bytes, MediaAsset.byte_size)), 0),
            func.coalesce(func.sum(MediaAsset.byte_size), 0),
        ).where(MediaAsset.state == "ready")
    ).one()
    raw_uploaded_bytes = int(savings_row[0] or 0)
    working_master_bytes = int(savings_row[1] or 0)
    compression_saved_bytes = max(0, raw_uploaded_bytes - working_master_bytes)
    compression_saved_pct = (
        round((compression_saved_bytes / raw_uploaded_bytes) * 100.0, 1) if raw_uploaded_bytes > 0 else 0.0
    )

    now = datetime.now(timezone.utc)
    trash_row = db.execute(
        select(
            func.count(MediaAsset.id),
            func.coalesce(func.sum(MediaAsset.byte_size), 0),
            func.count(MediaAsset.id).filter(
                MediaAsset.purge_after_at.is_not(None),
                MediaAsset.purge_after_at <= now + timedelta(days=7),
            ),
        ).where(MediaAsset.state == "trashed")
    ).one()
    trash_count = int(trash_row[0] or 0)
    trash_db_bytes = int(trash_row[1] or 0)
    trash_expiring_soon = int(trash_row[2] or 0)
    trash_disk_bytes, _ = _scan_dir_bytes(storage.trash_dir())
    staging_dir, _ = storage.paths()
    staging_bytes, _ = _scan_dir_bytes(staging_dir)

    # Upload pipeline counts
    up_rows = db.execute(
        select(CatalogUpload.state, func.count(CatalogUpload.id)).group_by(CatalogUpload.state)
    ).all()
    up_counts = {st: int(cnt or 0) for st, cnt in up_rows}
    failed_uploads = db.scalars(
        select(CatalogUpload)
        .where(CatalogUpload.state == "failed")
        .order_by(CatalogUpload.created_at.desc())
        .limit(8)
    ).all()

    # Live Shoppers (5m & 15m) + active reservations
    cutoff_5m = now - timedelta(minutes=5)
    cutoff_15m = now - timedelta(minutes=15)
    live_5m = int(
        db.scalar(
            select(func.count(func.distinct(StorefrontFunnelEvent.session_key))).where(
                StorefrontFunnelEvent.occurred_at >= cutoff_5m
            )
        )
        or 0
    )
    funnel_15m_rows = db.execute(
        select(
            StorefrontFunnelEvent.event_type,
            func.count(func.distinct(StorefrontFunnelEvent.session_key)),
        )
        .where(StorefrontFunnelEvent.occurred_at >= cutoff_15m)
        .group_by(StorefrontFunnelEvent.event_type)
    ).all()
    f15 = {t: int(c or 0) for t, c in funnel_15m_rows}
    active_holds = int(
        db.scalar(select(func.coalesce(func.sum(StockReservation.quantity), 0)).where(holding_predicate())) or 0
    )

    # Record time-series sample (every >= 5s)
    now_mono = time.monotonic()
    if (now_mono - _LAST_TS_PUSH) >= 4.0 or not _LOCAL_TS_RING:
        _LAST_TS_PUSH = now_mono
        sample = {
            "ts": now.strftime("%H:%M:%S"),
            "cpu_pct": cpu_pct,
            "ram_pct": base["ram_used_pct"],
            "rps": rt["rps_1m"],
            "p95_ms": rt["p95_ms"],
            "db_pool_pct": db_stats["pool_utilization_pct"],
        }
        _LOCAL_TS_RING.append(sample)
        if cache.cache_enabled():
            try:
                node_payload = {
                    "node_id": local_id,
                    "updated_at": now.isoformat(),
                    "cpu_pct": cpu_pct,
                    "ram_used_pct": base["ram_used_pct"],
                    "disk_used_pct": base["disk_used_pct"],
                    "rps_1m": rt["rps_1m"],
                    "p95_ms": rt["p95_ms"],
                    "in_flight": rt["in_flight_requests"],
                }
                cache.set_json(f"az:sys:node:{local_id}", node_payload, 35)
                cache.set_json(f"az:sys:ts:{local_id}", list(_LOCAL_TS_RING), 3600)
            except Exception:
                pass

    # Discover cluster nodes from Redis (1 server today, N servers tomorrow)
    nodes = [
        {
            "node_id": local_id,
            "is_current": True,
            "online": True,
            "cpu_pct": cpu_pct,
            "ram_used_pct": base["ram_used_pct"],
            "disk_used_pct": base["disk_used_pct"],
            "rps_1m": rt["rps_1m"],
            "p95_ms": rt["p95_ms"],
            "in_flight": rt["in_flight_requests"],
        }
    ]
    selected_node = node_id or local_id
    series = list(_LOCAL_TS_RING)
    if cache.cache_enabled():
        try:
            client = cache.get_client() if hasattr(cache, "get_client") else None
            if client is not None:
                for raw_key in client.keys("az:sys:node:*"):
                    k_str = raw_key.decode() if isinstance(raw_key, bytes) else str(raw_key)
                    nid = k_str.split("az:sys:node:", 1)[-1]
                    if nid == local_id:
                        continue
                    peer = cache.get_json(k_str)
                    if isinstance(peer, dict):
                        nodes.append({**peer, "is_current": False, "online": True})
                if selected_node != local_id:
                    peer_ts = cache.get_json(f"az:sys:ts:{selected_node}")
                    if isinstance(peer_ts, list):
                        series = peer_ts
        except Exception:
            pass

    # Automated Engineering Verdict
    alerts: list[dict[str, str]] = []
    if base["disk_used_pct"] >= 85.0:
        alerts.append({"level": "danger", "message": f"Disk usage is {base['disk_used_pct']}% — empty 30-day Trash or expand volume."})
    elif base["disk_used_pct"] >= 70.0:
        alerts.append({"level": "warn", "message": f"Disk usage is {base['disk_used_pct']}% ({trash_count} files in Trash)."})
    if base["ram_used_pct"] >= 85.0:
        alerts.append({"level": "danger", "message": f"RAM usage is {base['ram_used_pct']}% — risk of OOM under traffic spikes."})
    if mem["swap_used"] > 64 * 1024 * 1024:
        alerts.append({"level": "warn", "message": "Swap memory is active; monitor database latency."})
    if db_stats["pool_utilization_pct"] >= 80.0:
        alerts.append({"level": "danger", "message": f"DB Connection Pool at {db_stats['pool_utilization_pct']}% capacity."})
    if rt["slow_db_queries"] > 0:
        alerts.append({"level": "warn", "message": f"{rt['slow_db_queries']} slow SQL queries (>=500ms) recorded since boot."})
    if up_counts.get("failed", 0) > 0:
        alerts.append({"level": "warn", "message": f"{up_counts['failed']} failed heavy media upload job(s) need attention."})

    verdict_level = "danger" if any(a["level"] == "danger" for a in alerts) else ("warn" if alerts else "healthy")
    verdict_text = (
        alerts[0]["message"]
        if alerts
        else f"All systems healthy — {rt['rps_1m']} req/s at {rt['p95_ms']}ms p95 · DB Pool {db_stats['pool_utilization_pct']}% · Disk {round(100 - base['disk_used_pct'], 1)}% free"
    )

    return {
        "selected_node": selected_node,
        "nodes": nodes,
        "verdict_level": verdict_level,
        "verdict_text": verdict_text,
        "alerts": alerts,
        "hardware": {
            **base,
            "cpu_pct": cpu_pct,
            "iowait_pct": iowait_pct,
            "ram_cached_bytes": mem["cached"],
            "swap_total_bytes": mem["swap_total"],
            "swap_used_bytes": mem["swap_used"],
            "net_rx_kbps": net_rx_kbps,
            "net_tx_kbps": net_tx_kbps,
            "disk_read_mb_s": disk_r_mb,
            "disk_write_mb_s": disk_w_mb,
        },
        "traffic": {
            "rps_1m": rt["rps_1m"],
            "in_flight_requests": rt["in_flight_requests"],
            "peak_in_flight_requests": rt["peak_in_flight_requests"],
            "requests_total": rt["requests_total"],
            "status_2xx": rt["status_2xx"],
            "status_3xx": rt["status_3xx"],
            "status_4xx": rt["status_4xx"],
            "status_429": rt["status_429"],
            "status_5xx": rt["status_5xx"],
            "p50_ms": rt["p50_ms"],
            "p95_ms": rt["p95_ms"],
            "p99_ms": rt["p99_ms"],
            "top_routes": rt["top_routes"],
            "recent_errors": rt["recent_errors"],
        },
        "live_shoppers": {
            "active_sessions_5m": live_5m,
            "views_15m": f15.get("product_view", 0),
            "cart_adds_15m": f15.get("add_to_cart", 0),
            "checkout_starts_15m": f15.get("checkout_start", 0),
            "orders_placed_15m": f15.get("order_placed", 0),
            "active_reserved_units": active_holds,
        },
        "database": {
            **db_stats,
            "slow_queries_count": rt["slow_db_queries"],
            "transient_db_errors": rt["transient_db_errors"],
            "recent_slow_queries": rt["recent_slow_queries"],
        },
        "redis": {
            **redis_stats,
            "cache_fallbacks": rt["cache_fallbacks"],
        },
        "media_pipeline": {
            "raw_uploaded_bytes": raw_uploaded_bytes,
            "working_master_bytes": working_master_bytes,
            "compression_saved_bytes": compression_saved_bytes,
            "compression_saved_pct": compression_saved_pct,
            "variants_bytes": base["media_variants_bytes"],
            "variants_count": base["media_variants_count"],
            "staging_bytes": staging_bytes,
            "trash_count": trash_count,
            "trash_bytes": max(trash_disk_bytes, trash_db_bytes),
            "trash_expiring_soon": trash_expiring_soon,
            "upload_uploading": up_counts.get("uploading", 0),
            "upload_queued": up_counts.get("queued", 0),
            "upload_processing": up_counts.get("processing", 0),
            "upload_ready": up_counts.get("ready", 0),
            "upload_failed": up_counts.get("failed", 0),
            "failed_jobs": [
                {
                    "id": j.id,
                    "original_name": j.original_name,
                    "kind": j.kind,
                    "byte_size": j.byte_size,
                    "failure_reason": j.failure_reason,
                    "created_at": j.created_at.isoformat() if j.created_at else None,
                }
                for j in failed_uploads
            ],
        },
        "time_series": series,
    }
