"""Resilient fail-open Redis cache and atomic coordination primitives.

Design invariants:
- Never raises on Redis connectivity, timeout, auth, or decode failures; falls
  back cleanly so PostgreSQL remains the authoritative system of record.
- Never logs Redis URLs, passwords, or cached payload contents.
- Uses tight socket connect/read timeouts and single-attempt commands so a stalled
  cache never turns into a 5s/30s request stall.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import logging
import threading
from typing import Any

import redis
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.config import settings
from app.request_context import record_cache_fallback

logger = logging.getLogger("alphazee.cache")

_CLIENT_LOCK = threading.Lock()
_CLIENT: redis.Redis | None = None
_CLIENT_CONFIG: tuple[str, float] | None = None

_INCR_WITH_TTL_LUA = """
local current = redis.call('INCR', KEYS[1])
if current == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return current
"""


def _normalized_url() -> str | None:
    raw = (settings.redis_url or "").strip()
    return raw or None


def cache_enabled() -> bool:
    """Return True when a Redis URL is configured."""
    return _normalized_url() is not None


def reset_cache_client() -> None:
    """Drop the cached Redis client and pool (primarily for test isolation)."""
    global _CLIENT, _CLIENT_CONFIG
    with _CLIENT_LOCK:
        client = _CLIENT
        _CLIENT = None
        _CLIENT_CONFIG = None
    if client is not None:
        try:
            client.close()
        except Exception:
            pass


def _get_client() -> redis.Redis | None:
    url = _normalized_url()
    if not url:
        return None
    timeout = float(settings.redis_socket_timeout_seconds)
    desired = (url, timeout)

    global _CLIENT, _CLIENT_CONFIG
    stale_client: redis.Redis | None = None
    with _CLIENT_LOCK:
        if _CLIENT is not None and _CLIENT_CONFIG == desired:
            return _CLIENT
        if _CLIENT is not None:
            stale_client = _CLIENT
        _CLIENT = redis.Redis.from_url(
            url,
            decode_responses=False,
            socket_connect_timeout=timeout,
            socket_timeout=timeout,
            retry_on_timeout=False,
            health_check_interval=30,
        )
        _CLIENT_CONFIG = desired
        client = _CLIENT

    if stale_client is not None:
        try:
            stale_client.close()
        except Exception:
            pass
    return client


def _record_failure(op: str, exc: Exception) -> None:
    record_cache_fallback()
    logger.warning("Redis cache %s failed (%s); falling back", op, type(exc).__name__)


def get_bytes(key: str) -> bytes | None:
    client = _get_client()
    if client is None:
        return None
    try:
        value = client.get(key)
        return bytes(value) if value is not None else None
    except Exception as exc:
        _record_failure("get_bytes", exc)
        return None


def set_bytes(key: str, raw: bytes, ttl_seconds: int) -> bool:
    if ttl_seconds <= 0:
        return False
    client = _get_client()
    if client is None:
        return False
    try:
        return bool(client.set(key, raw, ex=int(ttl_seconds)))
    except Exception as exc:
        _record_failure("set_bytes", exc)
        return False


def get_json(key: str) -> Any | None:
    raw = get_bytes(key)
    if raw is None:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception as exc:
        _record_failure("get_json_decode", exc)
        return None


def set_json(key: str, payload: Any, ttl_seconds: int) -> bool:
    try:
        encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    except Exception as exc:
        _record_failure("set_json_encode", exc)
        return False
    return set_bytes(key, encoded, ttl_seconds)


def mget_str(keys: list[str]) -> list[str | None]:
    if not keys:
        return []
    client = _get_client()
    if client is None:
        return [None] * len(keys)
    try:
        values = client.mget(keys)
    except Exception as exc:
        _record_failure("mget_str", exc)
        return [None] * len(keys)

    result: list[str | None] = []
    for item in values:
        if item is None:
            result.append(None)
        elif isinstance(item, bytes):
            result.append(item.decode("utf-8", errors="replace"))
        else:
            result.append(str(item))
    return result


def delete_keys(*keys: str) -> int:
    filtered = [key for key in keys if key]
    if not filtered:
        return 0
    client = _get_client()
    if client is None:
        return 0
    try:
        return int(client.delete(*filtered))
    except Exception as exc:
        _record_failure("delete_keys", exc)
        return 0


def incr_with_ttl(key: str, ttl_seconds: int) -> int | None:
    if ttl_seconds <= 0:
        return None
    client = _get_client()
    if client is None:
        return None
    try:
        value = client.eval(_INCR_WITH_TTL_LUA, 1, key, int(ttl_seconds))
        return int(value)
    except Exception as exc:
        _record_failure("incr_with_ttl", exc)
        return None


def get_epoch(key: str) -> str:
    raw = get_bytes(key)
    if raw is None:
        return "0"
    decoded = raw.decode("ascii", errors="ignore").strip()
    return decoded if decoded.isdigit() else "0"


def bump_epoch(key: str) -> int | None:
    client = _get_client()
    if client is None:
        return None
    try:
        return int(client.incr(key))
    except Exception as exc:
        _record_failure("bump_epoch", exc)
        return None


def redis_health() -> str:
    """Return 'disabled', 'connected', or 'fallback' without leaking credentials."""
    client = _get_client()
    if client is None:
        return "disabled"
    try:
        return "connected" if client.ping() else "fallback"
    except Exception as exc:
        _record_failure("ping", exc)
        return "fallback"


# ── Multi-worker Epoch Versioning & Session Commit Hooks ─────────────────────

_CATALOG_TABLES = frozenset({
    "collections",
    "products",
    "variants",
    "product_collections",
    "media_assets",
    "product_media",
    "hero_slides",
})
_ADMIN_MEDIA_TABLES = frozenset({"media_assets", "product_media", "hero_slides"})
_ADMIN_COLLECTION_TABLES = frozenset({"collections", "product_collections"})
_ADMIN_SUPPLIER_TABLES = frozenset({
    "suppliers",
    "supplier_variants",
    "inventory_balances",
    "vendor_users",
    "stock_events",
    "stock_reservations",
})
_ADMIN_HERO_TABLES = frozenset({"hero_slides", "media_assets", "products", "collections"})
_STOCK_TABLES = frozenset({
    "variants",
    "supplier_variants",
    "inventory_balances",
    "stock_reservations",
    "cart_holds",
    "stock_events",
    "suppliers",
    "vendor_stock_shortages",
})
_SETTINGS_TABLES = frozenset({"store_settings"})
_OVERVIEW_TABLES = frozenset({
    "orders",
    "order_lines",
    "order_returns",
    "shipments",
    "refund_executions",
    "courier_settlement_entries",
    "inventory_balances",
    "stock_reservations",
    "stock_events",
    "supplier_variants",
    "business_expenses",
    "coupons",
    "supplier_ledger_entries",
    "supplier_payment_allocations",
    "vendor_stock_shortages",
    "customers",
    "storefront_funnel_events",
})


def db_scope(db: Session) -> str:
    """Return a short non-secret digest identifying the target database bind."""
    bind = db.get_bind()
    url = getattr(bind, "url", None)
    raw = str(url.render_as_string(hide_password=True)) if url is not None else str(id(bind))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def epoch_key(scope: str, name: str) -> str:
    return f"az:ep:{scope}:{name}"


def owner_session_key(scope: str, token_h: str) -> str:
    return f"az:v1:{scope}:osess:{token_h}"


def admin_overview_key(scope: str) -> str:
    return f"az:v1:{scope}:admin:overview"


def cust_key(scope: str, *parts: str) -> str:
    suffix = ":".join(str(p) for p in parts if p is not None and str(p) != "")
    return f"az:v1:{scope}:cust:{suffix}" if suffix else f"az:v1:{scope}:cust"


def admin_key(scope: str, *parts: str) -> str:
    suffix = ":".join(str(p) for p in parts if p is not None and str(p) != "")
    return f"az:v1:{scope}:admin:{suffix}" if suffix else f"az:v1:{scope}:admin"


def get_epochs_for_scope(scope: str, *names: str) -> tuple[str, ...]:
    if not names:
        return ()
    values = mget_str([epoch_key(scope, name) for name in names])
    return tuple(val if val and val.isdigit() else "0" for val in values)


def bump_epochs_for_scope(scope: str, *names: str, media_ids: list[str] | set[str] | None = None,
                          media_root_digest: str | None = None,
                          delete_raw_keys: list[str] | set[str] | None = None) -> None:
    if not names and not media_ids and not delete_raw_keys:
        return
    client = _get_client()
    if client is None:
        return
    try:
        pipe = client.pipeline(transaction=False)
        for name in sorted(set(names)):
            pipe.incr(epoch_key(scope, name))
        keys_to_delete: list[str] = []
        if media_ids and media_root_digest:
            keys_to_delete.extend(
                f"az:v1:{scope}:media:{media_root_digest}:{mid}" for mid in sorted(set(media_ids)) if mid
            )
        if delete_raw_keys:
            keys_to_delete.extend(sorted(set(k for k in delete_raw_keys if k)))
        if keys_to_delete:
            pipe.delete(*keys_to_delete)
        pipe.execute()
    except Exception as exc:
        _record_failure("bump_epochs", exc)


def mark_epoch_dirty(db: Session, *names: str, media_ids: list[str] | set[str] | None = None) -> None:
    """Queue Redis epoch bumps to execute cleanly after this SQLAlchemy session commits."""
    if not cache_enabled():
        return
    bumps: set[str] = db.info.setdefault("_redis_epoch_bumps", set())
    bumps.update(names)
    if media_ids:
        evicts: set[str] = db.info.setdefault("_redis_media_evicts", set())
        evicts.update(str(mid) for mid in media_ids if mid)
    if "_redis_cache_scope" not in db.info:
        try:
            db.info["_redis_cache_scope"] = db_scope(db)
        except Exception:
            pass


def mark_key_delete_after_commit(db: Session, *keys: str) -> None:
    """Queue explicit Redis key deletions to execute after this SQLAlchemy session commits."""
    if not cache_enabled():
        return
    filtered = [k for k in keys if k]
    if not filtered:
        return
    deletes: set[str] = db.info.setdefault("_redis_key_deletes", set())
    deletes.update(filtered)
    if "_redis_cache_scope" not in db.info:
        try:
            db.info["_redis_cache_scope"] = db_scope(db)
        except Exception:
            pass


def _media_root_digest() -> str:
    root = str(settings.catalog_media_root.expanduser().resolve())
    return hashlib.sha256(root.encode("utf-8")).hexdigest()[:8]


@event.listens_for(Session, "after_flush")
def _track_epoch_tables_on_flush(session: Session, flush_context: Any) -> None:
    if not cache_enabled():
        return
    bumps: set[str] | None = None
    media_ids: set[str] | None = None
    key_deletes: set[str] | None = None
    scope: str | None = session.info.get("_redis_cache_scope")

    def ensure_scope() -> str | None:
        nonlocal scope
        if scope is None:
            try:
                scope = db_scope(session)
                session.info["_redis_cache_scope"] = scope
            except Exception:
                return None
        return scope

    for obj in (*session.new, *session.dirty, *session.deleted):
        table = getattr(obj, "__tablename__", None)
        if not table:
            continue
        if table in _CATALOG_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("cat")
            if table == "media_assets" and getattr(obj, "id", None):
                if media_ids is None:
                    media_ids = session.info.setdefault("_redis_media_evicts", set())
                media_ids.add(str(obj.id))
        if table in _ADMIN_MEDIA_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("adm_media")
        if table in _ADMIN_COLLECTION_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("adm_col")
        if table in _ADMIN_SUPPLIER_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("adm_sup")
        if table in _ADMIN_HERO_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("adm_hero")
        if table in _STOCK_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("stock")
        if table in _SETTINGS_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("set")
        if table in _OVERVIEW_TABLES:
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add("adm_ov")
            sc = ensure_scope()
            if sc is not None:
                if key_deletes is None:
                    key_deletes = session.info.setdefault("_redis_key_deletes", set())
                key_deletes.add(admin_overview_key(sc))
        if table == "owner_sessions" and obj not in session.new and getattr(obj, "token_hash", None):
            sc = ensure_scope()
            if sc is not None:
                if key_deletes is None:
                    key_deletes = session.info.setdefault("_redis_key_deletes", set())
                key_deletes.add(owner_session_key(sc, str(obj.token_hash)))
        if table == "owner_credentials" and obj not in session.new and getattr(obj, "user_id", None):
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add(f"owner_rev:{obj.user_id}")
        if table == "user_accounts" and obj not in session.new and getattr(obj, "id", None):
            if bumps is None:
                bumps = session.info.setdefault("_redis_epoch_bumps", set())
            bumps.add(f"owner_rev:{obj.id}")

    if (bumps or media_ids or key_deletes) and "_redis_cache_scope" not in session.info:
        ensure_scope()


@event.listens_for(Session, "after_commit")
def _bump_epochs_after_commit(session: Session) -> None:
    bumps: set[str] | None = session.info.pop("_redis_epoch_bumps", None)
    media_ids: set[str] | None = session.info.pop("_redis_media_evicts", None)
    key_deletes: set[str] | None = session.info.pop("_redis_key_deletes", None)
    scope = session.info.pop("_redis_cache_scope", None)
    if not bumps and not media_ids and not key_deletes:
        return
    if not cache_enabled():
        return
    if scope is None:
        try:
            scope = db_scope(session)
        except Exception:
            return
    bump_epochs_for_scope(
        scope,
        *(bumps or ()),
        media_ids=media_ids,
        media_root_digest=_media_root_digest() if media_ids else None,
        delete_raw_keys=key_deletes,
    )


@event.listens_for(Session, "after_rollback")
def _discard_epochs_after_rollback(session: Session) -> None:
    session.info.pop("_redis_epoch_bumps", None)
    session.info.pop("_redis_media_evicts", None)
    session.info.pop("_redis_key_deletes", None)
    session.info.pop("_redis_cache_scope", None)


_FUNNEL_EVENTS = (
    "checkout_started",
    "cart_quote_requested",
    "checkout_succeeded",
    "checkout_validation_failed",
)


def increment_funnel_counter(event_name: str) -> None:
    """Record a non-PII daily aggregate storefront funnel count in Redis."""
    if event_name not in _FUNNEL_EVENTS or not cache_enabled():
        return
    day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    incr_with_ttl(f"az:metrics:day:{day}:{event_name}", 7 * 86400)


def get_funnel_counters_today() -> dict[str, int]:
    """Return today's non-PII storefront funnel counts (all zeros if unavailable)."""
    if not cache_enabled():
        return {name: 0 for name in _FUNNEL_EVENTS}
    day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    keys = [f"az:metrics:day:{day}:{name}" for name in _FUNNEL_EVENTS]
    values = mget_str(keys)
    result: dict[str, int] = {}
    for name, raw in zip(_FUNNEL_EVENTS, values):
        try:
            result[name] = int(raw) if raw is not None else 0
        except ValueError:
            result[name] = 0
    return result

