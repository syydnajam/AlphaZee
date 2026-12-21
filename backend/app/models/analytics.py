"""Storefront conversion funnel event model (anonymous, zero-PII)."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import BigInteger, CheckConstraint, DateTime, ForeignKey, Index, Integer, String, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base

ALLOWED_FUNNEL_EVENT_TYPES = (
    "store_visit",
    "product_view",
    "add_to_cart",
    "checkout_start",
    "order_placed",
)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class StorefrontFunnelEvent(Base):
    """Lightweight append-only storefront funnel event for traffic & ad conversion analytics."""

    __tablename__ = "storefront_funnel_events"
    __table_args__ = (
        CheckConstraint(
            "event_type IN ('store_visit', 'product_view', 'add_to_cart', 'checkout_start', 'order_placed')",
            name="ck_sfe_event_type",
        ),
        Index("ix_sfe_occurred_at", "occurred_at"),
        Index("ix_sfe_type_occurred", "event_type", "occurred_at"),
        Index("ix_sfe_product_id", "product_id"),
        Index("ix_sfe_utm_source", "utm_source"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=_utcnow,
        server_default=text("now()"),
    )
    session_key: Mapped[str] = mapped_column(String(64), nullable=False)
    event_type: Mapped[str] = mapped_column(String(32), nullable=False)
    product_id: Mapped[str | None] = mapped_column(
        String(100),
        ForeignKey("products.id", ondelete="SET NULL"),
        nullable=True,
    )
    variant_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("variants.id", ondelete="SET NULL"),
        nullable=True,
    )
    order_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("orders.id", ondelete="SET NULL"),
        nullable=True,
    )
    utm_source: Mapped[str | None] = mapped_column(String(100), nullable=True)
    utm_medium: Mapped[str | None] = mapped_column(String(100), nullable=True)
    utm_campaign: Mapped[str | None] = mapped_column(String(100), nullable=True)
