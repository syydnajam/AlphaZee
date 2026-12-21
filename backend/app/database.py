from __future__ import annotations

import logging
import time
from typing import Generator

from psycopg2 import OperationalError
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import settings
from app.request_context import record_slow_db_query, request_id_var
from app.runtime_database_role import runtime_role_is_restricted

logger = logging.getLogger("alphazee.db")

# ── Engine ────────────────────────────────────────────────────────────────────
# pool_pre_ping=True revalidates connections before use, avoiding stale
# connection errors after a database restart or idle timeout.
def new_db_engine(*, pool_size: int, max_overflow: int, database_url: str | None = None):
    database_engine = create_engine(
        database_url or settings.database_url,
        pool_size=pool_size,
        max_overflow=max_overflow,
        pool_timeout=settings.database_pool_timeout_seconds,
        pool_recycle=1800,
        connect_args={
            'connect_timeout': settings.database_pool_timeout_seconds,
            'options': (
                f'-c lock_timeout={settings.database_lock_timeout_ms} '
                f'-c statement_timeout={settings.database_statement_timeout_ms} '
                f'-c idle_in_transaction_session_timeout={settings.database_idle_in_transaction_timeout_ms}'
            ),
        },
        pool_pre_ping=True,
        echo=settings.debug,       # logs SQL in development; silent in production
        hide_parameters=True,      # credentials/session hashes must never enter SQL logs
    )
    if settings.is_production:
        event.listen(database_engine, 'connect', require_production_runtime_role)

    @event.listens_for(database_engine, 'before_cursor_execute')
    def _mark_query_start(conn, _cursor, _statement, _parameters, _context, _executemany):
        conn.info['_az_query_started'] = time.monotonic()

    @event.listens_for(database_engine, 'after_cursor_execute')
    def _record_slow_query(conn, _cursor, _statement, _parameters, _context, _executemany):
        started = conn.info.pop('_az_query_started', None)
        if started is None:
            return
        elapsed_ms = (time.monotonic() - started) * 1000.0
        if elapsed_ms >= 500.0:
            op = (_statement or "").lstrip().split(None, 1)[0].upper()[:16] or "SQL"
            record_slow_db_query(elapsed_ms=elapsed_ms, op=op)
            logger.warning(
                "Slow SQL query elapsed_ms=%.1f request_id=%s",
                elapsed_ms,
                request_id_var.get(),
            )

    return database_engine


def require_production_runtime_role(connection, _record):
    try:
        with connection.cursor() as cursor:
            allowed = runtime_role_is_restricted(cursor)
        connection.rollback()
    except Exception:
        connection.close()
        raise
    if not allowed:
        connection.close()
        raise OperationalError('Production database access requires the restricted runtime login.')


engine = new_db_engine(pool_size=settings.database_pool_size, max_overflow=settings.database_pool_overflow)

# ── Session factory ───────────────────────────────────────────────────────────
# autocommit=False — explicit transaction control.
# autoflush=False  — prevents implicit flushes before every query.
SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine,
)


# ── Declarative base ──────────────────────────────────────────────────────────
# All SQLAlchemy models inherit from this.
# Alembic reads Base.metadata for autogenerate — do NOT call
# Base.metadata.create_all() anywhere; migrations own schema creation.
class Base(DeclarativeBase):
    pass


# ── Request-scoped session dependency ────────────────────────────────────────
def get_db() -> Generator[Session, None, None]:
    """
    FastAPI dependency that provides a database session for a single request.

    The session is always closed in the finally block, even if the handler
    raises an exception. Use `db: Session = Depends(get_db)` in route functions.
    """
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def check_db_connection(db: Session) -> bool:
    """
    Execute a trivial query to confirm the database is reachable.

    Returns True if the database responds, False on any error.
    Never raises — callers translate the result to HTTP status codes.
    """
    try:
        db.execute(text("SELECT 1"))
        return True
    except Exception:
        return False
