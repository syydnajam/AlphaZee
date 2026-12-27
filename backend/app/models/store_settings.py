"""Store settings, policy publication, audit history, and per-owner preferences."""
from __future__ import annotations

from datetime import datetime
import uuid
from typing import Any

from sqlalchemy import Boolean, CheckConstraint, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class StoreSettings(Base):
    __tablename__ = 'store_settings'
    __table_args__ = (
        CheckConstraint("delivery_policy_status IN ('draft', 'published')", name='ck_store_settings_delivery_status'),
        CheckConstraint("return_policy_status IN ('draft', 'published')", name='ck_store_settings_return_status'),
        CheckConstraint("terms_policy_status IN ('draft', 'published')", name='ck_store_settings_terms_status'),
        CheckConstraint("privacy_policy_status IN ('draft', 'published')", name='ck_store_settings_privacy_status'),
        CheckConstraint('standard_shipping_fee_minor >= 0', name='ck_store_settings_standard_shipping_non_neg'),
        CheckConstraint('karachi_shipping_fee_minor >= 0', name='ck_store_settings_karachi_shipping_non_neg'),
        CheckConstraint('low_stock_threshold >= 0', name='ck_store_settings_low_stock_pos'),
        CheckConstraint('stock_staleness_threshold_days >= 1', name='ck_store_settings_staleness_pos'),
        CheckConstraint(
            'cart_hold_ttl_minutes >= 5 AND cart_hold_ttl_minutes <= 30',
            name='ck_store_settings_cart_hold_ttl_range',
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    # Branding & Copy
    brand_name: Mapped[str] = mapped_column(String(100), default='AlphaZee', nullable=False)
    tagline: Mapped[str] = mapped_column(String(255), default='Modern Apparel & Curated Essentials', nullable=False)
    announcement_banner_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    announcement_banner_text: Mapped[str] = mapped_column(
        String(255),
        default='AlphaZee Concept Preview • Public ordering is not open yet',
        nullable=False,
    )
    announcement_banner_link: Mapped[str | None] = mapped_column(String(255), nullable=True)
    logo_media_id: Mapped[str | None] = mapped_column(
        String(32),
        ForeignKey('media_assets.id', ondelete='SET NULL'),
        nullable=True,
    )

    # Theme & Curated Presentation Tokens
    accent_color: Mapped[str] = mapped_column(String(32), default='#111827', nullable=False)
    font_family: Mapped[str] = mapped_column(String(64), default='Inter, sans-serif', nullable=False)
    border_radius: Mapped[str] = mapped_column(String(32), default='md', nullable=False)
    spacing_density: Mapped[str] = mapped_column(String(32), default='comfortable', nullable=False)
    section_order: Mapped[list[str]] = mapped_column(
        JSONB,
        default=lambda: ['hero', 'collections', 'featured', 'reassurance', 'faq'],
        nullable=False,
    )

    # Support Contacts & FAQ Knowledge Base
    support_email: Mapped[str | None] = mapped_column(String(120), nullable=True)
    support_phone: Mapped[str | None] = mapped_column(String(50), nullable=True)
    support_hours: Mapped[str | None] = mapped_column(String(120), nullable=True)
    whatsapp_prefill_message: Mapped[str | None] = mapped_column(
        String(255),
        default='Hi AlphaZee, I have a question regarding my order:',
        server_default='Hi AlphaZee, I have a question regarding my order:',
        nullable=True,
    )
    email_subject_template: Mapped[str | None] = mapped_column(
        String(150),
        default='AlphaZee Customer Inquiry',
        server_default='AlphaZee Customer Inquiry',
        nullable=True,
    )
    email_body_template: Mapped[str | None] = mapped_column(
        Text,
        default='Hi AlphaZee Team,\n\nI need assistance with:\n\nOrder Number (optional):\n',
        server_default='Hi AlphaZee Team,\n\nI need assistance with:\n\nOrder Number (optional):\n',
        nullable=True,
    )
    faq_items: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB,
        default=list,
        server_default='[]',
        nullable=False,
    )
    reassurance_items: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB,
        default=list,
        server_default='[]',
        nullable=False,
    )

    # Storefront Footer Brand Quote
    footer_quote: Mapped[str] = mapped_column(
        String(300),
        default='A considered selection of clothing and accessories. Find your next piece, and make it your own.',
        server_default='A considered selection of clothing and accessories. Find your next piece, and make it your own.',
        nullable=False,
    )

    # Storefront Collections Page Copy
    collections_page_title: Mapped[str] = mapped_column(
        String(100),
        default='All Collections',
        server_default='All Collections',
        nullable=False,
    )
    collections_page_subtitle: Mapped[str] = mapped_column(
        String(255),
        default='Explore our complete range of curated wardrobe edits.',
        server_default='Explore our complete range of curated wardrobe edits.',
        nullable=False,
    )

    # Storefront Products Page Copy
    products_page_title: Mapped[str] = mapped_column(
        String(100),
        default='All Products',
        server_default='All Products',
        nullable=False,
    )
    products_page_subtitle: Mapped[str] = mapped_column(
        String(255),
        default='Find a piece that feels like you. Explore our complete catalog.',
        server_default='Find a piece that feels like you. Explore our complete catalog.',
        nullable=False,
    )

    # Storefront Homepage Sections & FAQ Copy
    homepage_collections_title: Mapped[str] = mapped_column(
        String(100),
        default='Shop by collection',
        server_default='Shop by collection',
        nullable=False,
    )
    homepage_collections_subtitle: Mapped[str] = mapped_column(
        String(255),
        default='A place for every part of your wardrobe.',
        server_default='A place for every part of your wardrobe.',
        nullable=False,
    )
    homepage_products_title: Mapped[str] = mapped_column(
        String(100),
        default='The current edit',
        server_default='The current edit',
        nullable=False,
    )
    homepage_products_subtitle: Mapped[str] = mapped_column(
        String(255),
        default='A curated selection of our latest pieces.',
        server_default='A curated selection of our latest pieces.',
        nullable=False,
    )
    faq_section_title: Mapped[str] = mapped_column(
        String(100),
        default='Before you order',
        server_default='Before you order',
        nullable=False,
    )
    faq_section_subtitle: Mapped[str] = mapped_column(
        String(255),
        default='A few useful answers, all in one place.',
        server_default='A few useful answers, all in one place.',
        nullable=False,
    )

    # Legal & Policies (Draft vs Published)
    delivery_policy_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    delivery_policy_status: Mapped[str] = mapped_column(String(20), default='draft', nullable=False)
    delivery_policy_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    return_policy_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    return_policy_status: Mapped[str] = mapped_column(String(20), default='draft', nullable=False)
    return_policy_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    terms_policy_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    terms_policy_status: Mapped[str] = mapped_column(String(20), default='draft', nullable=False)
    terms_policy_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    privacy_policy_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    privacy_policy_status: Mapped[str] = mapped_column(String(20), default='draft', nullable=False)
    privacy_policy_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # Shipping & Operations Rules
    shipping_coverage_area: Mapped[str] = mapped_column(String(100), default='All Pakistan', nullable=False)
    karachi_shipping_fee_minor: Mapped[int] = mapped_column(
        Integer, default=20000, server_default='20000', nullable=False
    )  # PKR 200
    standard_shipping_fee_minor: Mapped[int] = mapped_column(
        Integer, default=30000, server_default='30000', nullable=False
    )  # PKR 300 (Other Cities)
    shipping_rules_configured: Mapped[bool] = mapped_column(Boolean, default=False, server_default='false', nullable=False)
    free_shipping_threshold_minor: Mapped[int | None] = mapped_column(Integer, nullable=True)  # e.g. PKR 5,000 = 500000
    low_stock_threshold: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    stock_staleness_threshold_days: Mapped[int] = mapped_column(Integer, default=7, nullable=False)
    cart_hold_ttl_minutes: Mapped[int] = mapped_column(Integer, default=15, server_default='15', nullable=False)

    # Manual EasyPaisa Payment Settings
    easypaisa_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default='false', nullable=False)
    easypaisa_account_title: Mapped[str | None] = mapped_column(String(120), nullable=True)
    easypaisa_account_number: Mapped[str | None] = mapped_column(String(32), nullable=True)
    easypaisa_verification_eta: Mapped[str] = mapped_column(
        String(64), default='2–3 hours', server_default='2–3 hours', nullable=False
    )
    easypaisa_instructions: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Versioning & Audit
    version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow, nullable=False)
    updated_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey('user_accounts.id', ondelete='SET NULL'),
        nullable=True,
    )


class StoreSettingsAuditLog(Base):
    __tablename__ = 'store_settings_audit_logs'

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    changed_fields: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    full_snapshot: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    changed_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey('user_accounts.id', ondelete='SET NULL'),
        nullable=True,
    )
    change_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow, nullable=False, index=True)


class OwnerPreference(Base):
    __tablename__ = 'owner_preferences'
    __table_args__ = (
        CheckConstraint("theme IN ('system', 'light', 'dark')", name='ck_owner_preferences_theme'),
        CheckConstraint("table_density IN ('comfortable', 'compact')", name='ck_owner_preferences_density'),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey('user_accounts.id', ondelete='CASCADE'),
        primary_key=True,
    )
    theme: Mapped[str] = mapped_column(String(20), default='system', nullable=False)
    table_density: Mapped[str] = mapped_column(String(20), default='comfortable', nullable=False)
    default_date_range: Mapped[str] = mapped_column(String(32), default='this_month', nullable=False)
    nav_order: Mapped[list[str]] = mapped_column(
        JSONB,
        default=lambda: [
            'products', 'collections', 'hero', 'media', 'inventory',
            'suppliers', 'orders', 'customers', 'returns', 'coupons', 'expenses',
            'analytics', 'settings'
        ],
        nullable=False,
    )
    dashboard_layout: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        default=lambda: {
            'cards': [
                {'id': 'sales', 'visible': True},
                {'id': 'inventory', 'visible': True},
                {'id': 'liabilities', 'visible': True},
                {'id': 'expenses', 'visible': True},
            ]
        },
        nullable=False,
    )
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow, nullable=False)
