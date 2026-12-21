"""Bounded, restart-safe maintenance for checkout and order access."""
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import logging
import threading

from sqlalchemy import text
from sqlalchemy.orm import sessionmaker
from starlette.concurrency import run_in_threadpool

from app.config import settings
from app.database import SessionLocal, new_db_engine
from app.services.checkout_attempts import prune_checkout_abandonments
from app.services import media as media_service
from app.services.media_worker import run_media_worker_loop, wake_media_worker
from app.services.order_access import prune_order_access
from app.services.orders import mark_expired_bank_orders_for_review, release_expired_unconfirmed_hold
from app.services.report_exports import run_order_export_once


logger = logging.getLogger(__name__)


def run_maintenance_batch():
    with SessionLocal.begin() as db:
        db.execute(text("SET LOCAL statement_timeout = '5s'"))
        if not db.scalar(text('SELECT pg_try_advisory_xact_lock(1774085315, 2019863597)')):
            return
        now = datetime.now(timezone.utc)
        prune_order_access(db, now)
        prune_checkout_abandonments(db)
        mark_expired_bank_orders_for_review(db, limit=100)
    # Release one order per transaction so checkout never waits on balances
    # from earlier orders in the batch.
    for _ in range(20):
        with SessionLocal.begin() as db:
            db.execute(text("SET LOCAL statement_timeout = '5s'"))
            if release_expired_unconfirmed_hold(db) is None:
                break
    # Auto-purge expired 30-day trash and evict oldest original backups if disk is low.
    try:
        with SessionLocal() as db:
            media_service.purge_expired_trash(db)
            media_service.evict_trash_for_low_disk(db)
    except Exception as error:
        logger.warning('Media trash maintenance failed (%s)', type(error).__name__)


async def _maintenance_loop(stop: asyncio.Event):
    while not stop.is_set():
        try:
            await run_in_threadpool(run_maintenance_batch)
        except Exception as error:
            # Never log customer payloads, SQL parameters or credentials.
            logger.warning('Order maintenance batch failed (%s)', type(error).__name__)
        try:
            await asyncio.wait_for(stop.wait(), timeout=60)
        except TimeoutError:
            pass


async def _report_export_loop(stop: asyncio.Event):
    engine = new_db_engine(pool_size=1, max_overflow=0)
    factory = sessionmaker(bind=engine, autoflush=False)
    try:
        while not stop.is_set():
            try:
                if await asyncio.to_thread(run_order_export_once, factory):
                    continue
            except Exception as error:
                logger.warning('Order export worker failed (%s)', type(error).__name__)
            try:
                await asyncio.wait_for(stop.wait(), timeout=3)
            except TimeoutError:
                pass
    finally:
        await asyncio.to_thread(engine.dispose)


@asynccontextmanager
async def maintenance_lifespan(_app):
    stop = asyncio.Event()
    worker_stop = threading.Event()
    worker_thread: threading.Thread | None = None
    tasks = []
    if settings.is_production and settings.production_maintenance_enabled:
        tasks.append(asyncio.create_task(_maintenance_loop(stop)))
    if settings.report_export_worker_enabled:
        tasks.append(asyncio.create_task(_report_export_loop(stop)))
    if settings.media_background_worker_enabled:
        worker_thread = threading.Thread(
            target=run_media_worker_loop,
            args=(worker_stop,),
            name='alphazee-media-worker',
            daemon=True,
        )
        worker_thread.start()
    try:
        yield
    finally:
        stop.set()
        worker_stop.set()
        wake_media_worker()
        await asyncio.gather(*tasks)
        if worker_thread is not None:
            await asyncio.to_thread(worker_thread.join, 10.0)
