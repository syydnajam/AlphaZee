"""
AlphaZee FastAPI application factory.

Architecture rules enforced here:
- CORS allows configured origins and explicit methods/headers for the storefront.
- The /docs and /redoc UIs are available only in development (debug=True).
- No database tables are created on startup — Alembic owns schema creation.
- The app is import-safe: all side effects (DB connection, etc.) happen at
  request time via FastAPI dependencies.
"""

from __future__ import annotations

import logging

from fastapi import Depends, FastAPI, Response, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.exc import OperationalError, TimeoutError as DatabaseTimeout
from sqlalchemy.orm import Session

from app.database import get_db

from app.request_context import (
    begin_http_request,
    end_http_request,
    record_transient_db_error,
    request_id_var,
    resolve_request_id,
    route_var,
)

logger = logging.getLogger("alphazee.api")

from app.api.v1 import admin as admin_router
from app.api.v1 import analytics as analytics_router
from app.api.v1 import auth as auth_router
from app.api.v1 import server_monitoring as server_monitoring_router
from app.api.v1 import catalog as catalog_router
from app.api.v1 import cart as cart_router
from app.api.v1 import coupons as coupons_router
from app.api.v1 import health as health_router
from app.api.v1 import orders as orders_router
from app.api.v1 import returns as returns_router
from app.api.v1 import owner_catalog as owner_catalog_router
from app.api.v1 import media as media_router
from app.api.v1 import owner_stock as owner_stock_router
from app.api.v1 import supplier_finance as supplier_finance_router
from app.api.v1 import business_expenses as business_expenses_router
from app.api.v1 import financial_reports as financial_reports_router
from app.api.v1 import vendor_portal as vendor_portal_router
from app.api.v1 import admin_vendor_users as admin_vendor_users_router
from app.api.v1 import store_settings as store_settings_router
from app.api.v1 import customers as customers_router
from app.api.v1 import customer_portal as customer_portal_router
from app.api.v1 import seo as seo_router
from app.api.v1 import stock_stream as stock_stream_router
from app.config import settings
from app.services.maintenance import maintenance_lifespan
from app.upload_intake import UploadIntakeMiddleware

# ── Application instance ──────────────────────────────────────────────────────
# Swagger UI (/docs) and ReDoc (/redoc) are disabled in production to avoid
# exposing schema details. Set DEBUG=true in .env to enable them locally.
app = FastAPI(
    max_body_size=2 * 1024 * 1024,
    lifespan=maintenance_lifespan,
    title=settings.app_title,
    version=settings.app_version,
    description=(
        "AlphaZee Commerce API.\n\n"
        "Endpoints for product catalog, storefront orders, payment verification, "
        "and owner inventory administration."
    ),
    docs_url="/docs" if settings.debug else None,
    redoc_url="/redoc" if settings.debug else None,
    openapi_url="/openapi.json" if settings.debug else None,
)

# ── CORS ──────────────────────────────────────────────────────────────────────
# Allowed origins are configured via ALLOWED_ORIGINS in .env.
app.add_middleware(UploadIntakeMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Accept", "Content-Type", "X-CSRF-Token", "X-Customer-CSRF-Token", "Idempotency-Key", "X-Request-ID"],
    expose_headers=["X-Request-ID", "Retry-After"],
)

# ── Routers ───────────────────────────────────────────────────────────────────
# All public endpoints are versioned under /api/v1.
app.include_router(health_router.router, prefix="/api/v1")
app.include_router(catalog_router.router, prefix="/api/v1")
app.include_router(cart_router.router, prefix="/api/v1")
app.include_router(stock_stream_router.router, prefix="/api/v1")
app.include_router(orders_router.router, prefix="/api/v1")
app.include_router(coupons_router.router, prefix="/api/v1")
app.include_router(returns_router.router, prefix="/api/v1")
app.include_router(admin_router.router, prefix="/api/v1")
app.include_router(auth_router.router, prefix="/api/v1")
app.include_router(owner_catalog_router.router, prefix="/api/v1")
app.include_router(media_router.router, prefix='/api/v1')
app.include_router(media_router.public_router, prefix='/api/v1')
app.include_router(owner_stock_router.router, prefix='/api/v1')
app.include_router(supplier_finance_router.router, prefix="/api/v1")
app.include_router(business_expenses_router.router, prefix="/api/v1")
app.include_router(financial_reports_router.router, prefix="/api/v1")
app.include_router(vendor_portal_router.router, prefix="/api/v1")
app.include_router(admin_vendor_users_router.router, prefix="/api/v1")
app.include_router(store_settings_router.public_router, prefix="/api/v1")
app.include_router(store_settings_router.admin_router, prefix="/api/v1")
app.include_router(customers_router.admin_router, prefix="/api/v1")
app.include_router(customer_portal_router.router, prefix="/api/v1")
app.include_router(analytics_router.router, prefix="/api/v1")
app.include_router(server_monitoring_router.router, prefix="/api/v1")
app.include_router(seo_router.router)


@app.middleware('http')
async def private_owner_responses(request: Request, call_next):
    req_id = resolve_request_id(request.headers.get('x-request-id'))
    request.state.request_id = req_id
    token = request_id_var.set(req_id)
    rt_token = route_var.set(request.url.path)
    is_bg_poll = request.method == 'GET' and request.url.path.startswith(
        ('/api/v1/admin/media/queue', '/api/v1/admin/server/')
    )
    started = begin_http_request(background_poll=is_bg_poll)
    status_code = 500
    err_cls: str | None = None
    try:
        response = await call_next(request)
        status_code = response.status_code
    except Exception as exc:
        err_cls = type(exc).__name__
        raise
    finally:
        route_obj = request.scope.get('route')
        route_tpl = getattr(route_obj, 'path', None) or request.url.path
        end_http_request(
            started,
            method=request.method,
            route=route_tpl,
            status_code=status_code,
            error_class=err_cls,
            background_poll=is_bg_poll,
        )
        route_var.reset(rt_token)
        request_id_var.reset(token)
    response.headers['X-Request-ID'] = req_id
    if (
        not request.url.path.endswith('/stock-stream')
        and request.url.path.startswith(('/api/v1/auth/', '/api/v1/vendor/', '/api/v1/admin/',
                                        '/api/v1/orders', '/api/v1/returns/'))
    ):
        response.headers['Cache-Control'] = 'no-store'
        response.headers['Pragma'] = 'no-cache'
        response.headers['Referrer-Policy'] = 'no-referrer'
    return response


_SENSITIVE_VALIDATION_KEYS = frozenset({
    'password', 'passwd', 'secret', 'token', 'access_code',
    'csrf', 'api_key', 'authorization', 'cookie',
    'card_number', 'cardnumber', 'cvv', 'cvc', 'pan', 'expiry', 'iban', 'cnic',
})


def _sanitize_validation_value(val, *, force_redact: bool = False):
    if force_redact:
        return '[REDACTED]'
    if isinstance(val, dict):
        return {
            k: _sanitize_validation_value(
                v,
                force_redact=any(s in str(k).lower() for s in _SENSITIVE_VALIDATION_KEYS),
            )
            for k, v in val.items()
        }
    if isinstance(val, list):
        return [_sanitize_validation_value(item) for item in val]
    return val


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    if request.url.path.startswith(('/api/v1/auth/', '/api/v1/vendor/auth/')):
        # Do not reflect passwords from invalid request bodies in errors.
        return JSONResponse({'detail': 'Invalid login request'}, status_code=422)
    sanitized_errors = []
    for err in error.errors():
        item = dict(err)
        loc = [str(part).lower() for part in item.get('loc', ())]
        loc_sensitive = any(any(s in part for s in _SENSITIVE_VALIDATION_KEYS) for part in loc)
        if 'input' in item:
            item['input'] = _sanitize_validation_value(item['input'], force_redact=loc_sensitive)
        sanitized_errors.append(item)
    return JSONResponse({'detail': jsonable_encoder(sanitized_errors)}, status_code=422)


@app.exception_handler(OperationalError)
@app.exception_handler(DatabaseTimeout)
async def database_unavailable(request: Request, error):
    req_id = getattr(request.state, 'request_id', None) or resolve_request_id(request.headers.get('x-request-id'))
    orig = getattr(error, 'orig', error)
    pgcode = getattr(orig, 'pgcode', None)
    record_transient_db_error()
    logger.warning(
        "Transient DB unavailability request_id=%s method=%s path=%s error=%s pgcode=%s",
        req_id,
        request.method,
        request.url.path,
        type(orig).__name__,
        pgcode,
    )
    return JSONResponse(
        {'detail': 'The store is busy or temporarily unavailable. Retry your last action.', 'request_id': req_id},
        status_code=503,
        headers={'Retry-After': '2', 'Cache-Control': 'no-store', 'X-Request-ID': req_id},
    )


@app.get("/api/v1/storefront/capabilities")
def storefront_capabilities(response: Response) -> dict:
    import os
    from sqlalchemy.orm import Session as OrmSession
    from app.database import SessionLocal
    from app.services.store_settings import get_or_create_store_settings, is_easypaisa_configured

    response.headers["Cache-Control"] = "no-store"
    methods = list(settings.permitted_payment_methods)

    override = app.dependency_overrides.get(get_db)
    if override is not None:
        gen = override()
        try:
            db = next(gen)
            if isinstance(db, OrmSession) and is_easypaisa_configured(get_or_create_store_settings(db)):
                if "easypaisa" not in methods:
                    methods.append("easypaisa")
        except Exception:
            pass
        finally:
            try:
                next(gen, None)
            except Exception:
                pass
    elif not os.environ.get("PYTEST_CURRENT_TEST"):
        try:
            with SessionLocal() as db:
                if is_easypaisa_configured(get_or_create_store_settings(db)):
                    if "easypaisa" not in methods:
                        methods.append("easypaisa")
        except Exception:
            pass

    return {
        "checkout_enabled": settings.checkout_enabled,
        "test_mode": settings.test_checkout_allowed,
        "payment_methods": methods,
    }



# ── Root ──────────────────────────────────────────────────────────────────────
@app.get("/", include_in_schema=False)
def root() -> dict:
    """Minimal root response — confirms the API is reachable."""
    return {
        "service": settings.app_title,
        "version": settings.app_version,
        "environment": settings.app_env,
        "docs": "/docs" if settings.debug else "disabled",
    }
