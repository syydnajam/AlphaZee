"""Pydantic V2 schemas for the dedicated Admin Server & System Monitoring Page."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel, Field


class ServerTrashItem(BaseModel):
    id: str
    original_name: str
    kind: str
    content_type: str
    byte_size: int
    width: int
    height: int
    trashed_at: Optional[datetime] = None
    purge_after_at: Optional[datetime] = None
    trash_reason: Optional[str] = None
    replaced_by_asset_id: Optional[str] = None
    days_remaining: int = 0


class ServerTrashListResponse(BaseModel):
    items: list[ServerTrashItem] = Field(default_factory=list)
    total: int = 0
    total_bytes: int = 0
    page: int = 1
    page_size: int = 20


class ServerTrashPurgeRequest(BaseModel):
    force_all: bool = False
    backups_only: bool = False


class ServerProbeCheck(BaseModel):
    name: str
    status: str  # ok | warn | error
    latency_ms: float = 0.0
    detail: str = ""


class ServerProbeResponse(BaseModel):
    checked_at: datetime
    overall: str
    checks: list[ServerProbeCheck] = Field(default_factory=list)


class ServerMonitoringDashboardResponse(BaseModel):
    selected_node: str
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    verdict_level: str
    verdict_text: str
    alerts: list[dict[str, str]] = Field(default_factory=list)
    hardware: dict[str, Any]
    traffic: dict[str, Any]
    live_shoppers: dict[str, Any]
    database: dict[str, Any]
    redis: dict[str, Any]
    media_pipeline: dict[str, Any]
    time_series: list[dict[str, Any]] = Field(default_factory=list)
