"""Non-PII request correlation context, traffic/latency histograms, and bottleneck ring buffers."""

from __future__ import annotations

from collections import deque
from contextvars import ContextVar
from datetime import datetime, timezone
import re
import threading
import time
import uuid

_REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{8,64}$")
request_id_var: ContextVar[str | None] = ContextVar("alphazee_request_id", default=None)
route_var: ContextVar[str | None] = ContextVar("alphazee_route", default=None)

_METRICS_LOCK = threading.Lock()
_METRICS = {
    "transient_db_errors": 0,
    "slow_db_queries": 0,
    "cache_fallbacks": 0,
    "requests_total": 0,
    "status_2xx": 0,
    "status_3xx": 0,
    "status_4xx": 0,
    "status_429": 0,
    "status_5xx": 0,
    "in_flight_requests": 0,
    "in_flight_customer_requests": 0,
    "peak_in_flight_requests": 0,
}

_LATENCY_WINDOW: deque[tuple[float, float]] = deque(maxlen=2000)  # (monotonic_ts, elapsed_ms)
_ROUTE_STATS: dict[str, dict] = {}
_RECENT_ERRORS: deque[dict] = deque(maxlen=50)
_RECENT_SLOW_QUERIES: deque[dict] = deque(maxlen=30)


def resolve_request_id(header_value: str | None) -> str:
    if header_value:
        candidate = header_value.strip()
        if _REQUEST_ID_PATTERN.fullmatch(candidate):
            return candidate
    return uuid.uuid4().hex


def record_transient_db_error() -> None:
    with _METRICS_LOCK:
        _METRICS["transient_db_errors"] += 1


def record_slow_db_query(elapsed_ms: float = 0.0, op: str = "SQL") -> None:
    with _METRICS_LOCK:
        _METRICS["slow_db_queries"] += 1
        _RECENT_SLOW_QUERIES.appendleft(
            {
                "occurred_at": datetime.now(timezone.utc).isoformat(),
                "elapsed_ms": round(elapsed_ms, 1),
                "operation": op[:24],
                "route": route_var.get() or "internal",
                "request_id": request_id_var.get() or "",
            }
        )


def record_cache_fallback() -> None:
    with _METRICS_LOCK:
        _METRICS["cache_fallbacks"] += 1


def begin_http_request(*, background_poll: bool = False) -> float:
    with _METRICS_LOCK:
        _METRICS["in_flight_requests"] += 1
        if not background_poll:
            _METRICS["in_flight_customer_requests"] += 1
        if _METRICS["in_flight_requests"] > _METRICS["peak_in_flight_requests"]:
            _METRICS["peak_in_flight_requests"] = _METRICS["in_flight_requests"]
    return time.monotonic()


def get_active_customer_requests() -> int:
    with _METRICS_LOCK:
        return int(_METRICS["in_flight_customer_requests"])


def end_http_request(
    started_at: float,
    *,
    method: str,
    route: str,
    status_code: int,
    error_class: str | None = None,
    background_poll: bool = False,
) -> None:
    elapsed_ms = max(0.0, (time.monotonic() - started_at) * 1000.0)
    now_mono = time.monotonic()
    with _METRICS_LOCK:
        _METRICS["in_flight_requests"] = max(0, _METRICS["in_flight_requests"] - 1)
        if not background_poll:
            _METRICS["in_flight_customer_requests"] = max(0, _METRICS["in_flight_customer_requests"] - 1)
        _METRICS["requests_total"] += 1
        if 200 <= status_code < 300:
            _METRICS["status_2xx"] += 1
        elif 300 <= status_code < 400:
            _METRICS["status_3xx"] += 1
        elif status_code == 429:
            _METRICS["status_429"] += 1
            _METRICS["status_4xx"] += 1
        elif 400 <= status_code < 500:
            _METRICS["status_4xx"] += 1
        elif status_code >= 500:
            _METRICS["status_5xx"] += 1

        _LATENCY_WINDOW.append((now_mono, elapsed_ms))

        key = f"{method} {route}"
        st = _ROUTE_STATS.get(key)
        if st is None:
            if len(_ROUTE_STATS) >= 120:
                # Evict lowest-traffic key to keep memory strictly bounded
                victim = min(_ROUTE_STATS.items(), key=lambda kv: kv[1]["count"])[0]
                _ROUTE_STATS.pop(victim, None)
            st = {
                "method": method,
                "route": route,
                "count": 0,
                "total_ms": 0.0,
                "max_ms": 0.0,
                "errors_5xx": 0,
                "samples": deque(maxlen=200),
            }
            _ROUTE_STATS[key] = st
        st["count"] += 1
        st["total_ms"] += elapsed_ms
        if elapsed_ms > st["max_ms"]:
            st["max_ms"] = elapsed_ms
        if status_code >= 500:
            st["errors_5xx"] += 1
        st["samples"].append(elapsed_ms)

        if status_code >= 500 or error_class:
            _RECENT_ERRORS.appendleft(
                {
                    "occurred_at": datetime.now(timezone.utc).isoformat(),
                    "request_id": request_id_var.get() or "",
                    "method": method,
                    "route": route,
                    "status_code": status_code,
                    "elapsed_ms": round(elapsed_ms, 1),
                    "error_class": error_class or f"HTTP_{status_code}",
                }
            )


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(round((pct / 100.0) * (len(sorted_vals) - 1)))))
    return round(sorted_vals[idx], 1)


def get_runtime_telemetry() -> dict:
    now_mono = time.monotonic()
    with _METRICS_LOCK:
        metrics = dict(_METRICS)
        recent_60s = [ms for ts, ms in _LATENCY_WINDOW if (now_mono - ts) <= 60.0]
        sorted_all = sorted(recent_60s or [ms for _, ms in _LATENCY_WINDOW])
        rps_60s = round(len(recent_60s) / 60.0, 2)

        top_routes = []
        for st in _ROUTE_STATS.values():
            samples = sorted(st["samples"])
            top_routes.append(
                {
                    "method": st["method"],
                    "route": st["route"],
                    "count": st["count"],
                    "avg_ms": round(st["total_ms"] / max(1, st["count"]), 1),
                    "p95_ms": _percentile(samples, 95),
                    "max_ms": round(st["max_ms"], 1),
                    "errors_5xx": st["errors_5xx"],
                }
            )
        top_routes.sort(key=lambda r: (-r["p95_ms"], -r["count"]))

        return {
            **metrics,
            "rps_1m": rps_60s,
            "p50_ms": _percentile(sorted_all, 50),
            "p95_ms": _percentile(sorted_all, 95),
            "p99_ms": _percentile(sorted_all, 99),
            "top_routes": top_routes[:12],
            "recent_errors": list(_RECENT_ERRORS),
            "recent_slow_queries": list(_RECENT_SLOW_QUERIES),
        }
