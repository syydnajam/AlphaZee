"""API endpoints for VF4 Financial Reports, Period P&L, Per-Order Economics, and CSV Exports."""

from contextlib import contextmanager
from datetime import date, datetime
import gzip
import io
from typing import Annotated, Optional, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy import func, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.database import get_db
from app.config import settings
from app.dependencies.auth import OwnerPrincipal, require_owner_session
from app.schemas.financial_report import (
    OrderEconomicsListResponse,
    OrderReportExportRequest,
    OrderReportExportStatus,
    PeriodFinancialReportResponse,
)
from app.services import financial_report as report_service
from app.models.report_exports import OrderReportExport
from app.services.report_exports import ExportQueueFull, enqueue_order_export, list_order_exports

router = APIRouter(
    prefix="/admin/reports",
    tags=["Financial Reports"],
    dependencies=[Depends(require_owner_session)],
)


@contextmanager
def _csv_snapshot(db: Session):
    # Start the report snapshot after the authorization read transaction.
    if not isinstance(db.get_bind(), Engine):
        yield
        return
    db.rollback()
    with db.begin():
        db.connection(execution_options={'isolation_level': 'REPEATABLE READ'})
        yield


@router.get(
    "/period",
    response_model=PeriodFinancialReportResponse,
    summary="Get period financial statement, P&L, operating results, and cash reconciliation",
)
def get_period_report_endpoint(
    start_date: Optional[date] = Query(None, description="Start date (YYYY-MM-DD) inclusive in Asia/Karachi"),
    end_date: Optional[date] = Query(None, description="End date (YYYY-MM-DD) inclusive in Asia/Karachi"),
    timezone: Literal["Asia/Karachi"] = Query("Asia/Karachi", description="Reporting timezone for day boundaries"),
    db: Session = Depends(get_db),
) -> PeriodFinancialReportResponse:
    report_dict = report_service.get_period_financial_report(
        db, start_date=start_date, end_date=end_date, timezone_str=timezone
    )
    return PeriodFinancialReportResponse.model_validate(report_dict)


@router.get(
    "/orders",
    response_model=OrderEconomicsListResponse,
    summary="Get detailed per-order economics, line-item cost attribution, and estimated contribution",
)
def get_order_economics_endpoint(
    start_date: Optional[date] = Query(None, description="Start date (YYYY-MM-DD)"),
    end_date: Optional[date] = Query(None, description="End date (YYYY-MM-DD)"),
    order_id: Optional[str] = Query(None, description="Filter by exact order ID"),
    status: Optional[str] = Query(None, description="Filter by order status"),
    search: Optional[str] = Query(None, description="Search by order number or customer name"),
    coupon_code: Optional[str] = Query(None, description="Filter by applied coupon code"),
    limit: int = Query(50, ge=1, le=500, description="Items per page"),
    offset: int = Query(0, ge=0, description="Offset for pagination"),
    db: Session = Depends(get_db),
) -> OrderEconomicsListResponse:
    items, total = report_service.get_order_economics_list(
        db,
        start_date=start_date,
        end_date=end_date,
        order_id=order_id,
        status=status,
        search=search,
        coupon_code=coupon_code,
        limit=limit,
        offset=offset,
    )
    return OrderEconomicsListResponse(
        orders=items,
        total_orders=total,
        page=(offset // limit) + 1,
        limit=limit,
    )


@router.get(
    "/orders/export",
    summary="Export order economics to CSV with formula injection escaping",
)
def export_order_economics_csv_endpoint(
    start_date: Optional[date] = Query(None), end_date: Optional[date] = Query(None),
    status_filter: Optional[str] = Query(None, alias='status'), search: Optional[str] = Query(None),
    order_id: Optional[str] = Query(None), db: Session = Depends(get_db),
) -> Response:
    try:
        with _csv_snapshot(db):
            csv_data = report_service.export_order_economics_csv(db, start_date=start_date, end_date=end_date,
                status=status_filter, search=search, order_id=order_id)
    except report_service.ReportExportTooLarge as error:
        raise HTTPException(413, str(error)) from error
    filename = f"alphazee_order_economics_{date.today().isoformat()}.csv"
    return Response(
        content=csv_data,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-cache",
        },
    )


@router.post('/orders/exports', response_model=OrderReportExportStatus, status_code=202)
def request_order_report_export(payload: OrderReportExportRequest, response: Response,
                                principal: OwnerPrincipal = Depends(require_owner_session),
                                db: Session = Depends(get_db)):
    if not settings.report_export_worker_enabled:
        raise HTTPException(503, {'code': 'export_worker_disabled', 'message': 'Background exports are unavailable.'})
    try:
        job = enqueue_order_export(db, principal.owner.user_id, payload.model_dump(mode='json'))
    except ExportQueueFull as error:
        raise HTTPException(429, str(error)) from error
    result = OrderReportExportStatus.model_validate(job)
    db.commit()
    response.headers['Cache-Control'] = 'no-store'
    return result


@router.get('/orders/exports', response_model=list[OrderReportExportStatus])
def recent_order_report_exports(response: Response,
                                principal: OwnerPrincipal = Depends(require_owner_session),
                                db: Session = Depends(get_db)):
    response.headers['Cache-Control'] = 'no-store'
    return list_order_exports(db, principal.owner.user_id)


@router.get('/orders/exports/{job_id}/download')
def download_order_report_export(job_id: UUID, principal: OwnerPrincipal = Depends(require_owner_session),
                                 db: Session = Depends(get_db)):
    job = OrderReportExport
    artifact = db.execute(select(job.state, job.snapshot_at, job.csv_gzip, job.csv_size)
        .where(job.id == job_id, job.owner_id == principal.owner.user_id,
               job.expires_at > func.statement_timestamp())).one_or_none()
    if artifact is None:
        raise HTTPException(404, 'Export is unavailable or expired.')
    if artifact.state != 'ready' or artifact.csv_gzip is None:
        raise HTTPException(409, 'The export is not ready to download.')
    if isinstance(db.get_bind(), Engine):
        db.rollback()

    def chunks():
        with gzip.GzipFile(fileobj=io.BytesIO(artifact.csv_gzip), mode='rb') as reader:
            yield from iter(lambda: reader.read(64 * 1024), b'')

    filename = f"alphazee_order_economics_{artifact.snapshot_at.date().isoformat()}.csv"
    return StreamingResponse(chunks(), media_type='text/csv', headers={
        'Content-Disposition': f'attachment; filename="{filename}"',
        'Content-Length': str(artifact.csv_size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    })


@router.get(
    "/period/export",
    summary="Export period financial statement and P&L to CSV with formula injection escaping",
)
def export_period_pnl_csv_endpoint(
    start_date: Optional[date] = Query(None, description="Start date (YYYY-MM-DD)"),
    end_date: Optional[date] = Query(None, description="End date (YYYY-MM-DD)"),
    db: Session = Depends(get_db),
) -> Response:
    with _csv_snapshot(db):
        csv_data = report_service.export_period_pnl_csv(db, start_date=start_date, end_date=end_date)
    filename = f"alphazee_financial_pnl_{date.today().isoformat()}.csv"
    return Response(
        content=csv_data,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-cache",
        },
    )
