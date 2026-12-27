"""Service layer for store settings, policies, audit history, and owner preferences."""
from __future__ import annotations

from datetime import datetime, timezone
import threading
import uuid
from typing import Any

from sqlalchemy import desc, select, text
from sqlalchemy.orm import Session

from app.models.store_settings import StoreSettings, StoreSettingsAuditLog, OwnerPreference
from app.models.media import MediaAsset
from app.models.orders import normalize_pakistan_phone
from app.services import cache
from app.schemas.store_settings import (
    AdminStoreSettingsResponse,
    PublicStoreSettingsResponse,
    UpdateStoreSettingsRequest,
    UpdateOwnerPreferencesRequest,
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


_PUBLIC_SETTINGS_LOCK = threading.Lock()
_PUBLIC_SETTINGS_CACHE: dict[str, tuple[tuple[Any, ...], PublicStoreSettingsResponse, int]] = {}


def _settings_bind_key(db: Session) -> str:
    bind = db.get_bind()
    url = getattr(bind, 'url', None)
    return str(url.render_as_string(hide_password=True)) if url is not None else str(id(bind))


def invalidate_public_store_settings_cache(db: Session | None = None) -> None:
    with _PUBLIC_SETTINGS_LOCK:
        _PUBLIC_SETTINGS_CACHE.clear()
    if db is not None:
        cache.mark_epoch_dirty(db, 'set')


DEFAULT_FAQS = [
    {
        "id": "faq_del_1",
        "question": "How long does delivery take?",
        "answer": "Standard delivery across Pakistan takes 2 to 4 working days for major cities (Karachi, Lahore, Islamabad). Regional deliveries take 3 to 6 working days.",
        "category": "Delivery",
        "is_enabled": True,
        "display_order": 0,
    },
    {
        "id": "faq_pay_2",
        "question": "How can I pay for my order?",
        "answer": "We accept Cash on Delivery (COD) nationwide and direct bank transfers with verification. Available options appear at checkout.",
        "category": "Payment",
        "is_enabled": True,
        "display_order": 1,
    },
    {
        "id": "faq_ret_3",
        "question": "What is the return & exchange policy?",
        "answer": "We offer a 7-day return and exchange window for unworn items in their original packaging with tags attached.",
        "category": "Returns",
        "is_enabled": True,
        "display_order": 2,
    },
    {
        "id": "faq_siz_4",
        "question": "How do I choose the correct size?",
        "answer": "Refer to the detailed size chart and measurements published on each product page before selecting your size.",
        "category": "Sizing",
        "is_enabled": True,
        "display_order": 3,
    },
]


DEFAULT_REASSURANCE_ITEMS = [
    {
        "id": "delivery",
        "title": "Delivery Information",
        "description": "Delivery coverage, charges and timing will be published before public ordering opens.",
        "icon": "truck",
    },
    {
        "id": "payments",
        "title": "Manual Verification",
        "description": "Enabled payment options appear at checkout. Bank transfers require confirmation of received funds before dispatch.",
        "icon": "shield-check",
    },
    {
        "id": "support",
        "title": "Direct Support",
        "description": "Support contact details will be published before public ordering opens.",
        "icon": "message-circle",
    },
]


def is_easypaisa_configured(settings_obj: StoreSettings) -> bool:
    if not getattr(settings_obj, 'easypaisa_enabled', False):
        return False
    title = (getattr(settings_obj, 'easypaisa_account_title', None) or '').strip()
    number = (getattr(settings_obj, 'easypaisa_account_number', None) or '').strip()
    if not title or not number:
        return False
    if any(marker in title.upper() for marker in ('PENDING', 'PLACEHOLDER', 'SAMPLE', 'TEST_ACCOUNT')):
        return False
    try:
        normalize_pakistan_phone(number)
    except ValueError:
        return False
    return True


def _resolve_logo_url(logo_media_id: str | None, db: Session) -> str | None:
    if not logo_media_id:
        return None
    asset = db.get(MediaAsset, logo_media_id)
    if asset and asset.state == 'ready':
        return f'/api/v1/media/{asset.id}/content'
    return None


def get_or_create_store_settings(db: Session) -> StoreSettings:
    settings = db.scalar(select(StoreSettings).order_by(StoreSettings.version.desc()))
    if settings is None:
        db.execute(text('SELECT pg_advisory_xact_lock(71856292352859)'))
        settings = db.scalar(select(StoreSettings).order_by(StoreSettings.version.desc()))
    if settings is None:
        settings = StoreSettings(
            brand_name='AlphaZee',
            tagline='Modern Apparel & Curated Essentials',
            announcement_banner_enabled=True,
            announcement_banner_text='AlphaZee Concept Preview • Public ordering is not open yet',
            accent_color='#111827',
            font_family='Inter, sans-serif',
            border_radius='md',
            spacing_density='comfortable',
            section_order=['hero', 'collections', 'featured', 'reassurance', 'faq'],
            shipping_coverage_area='All Pakistan',
            karachi_shipping_fee_minor=20000,
            standard_shipping_fee_minor=30000,
            low_stock_threshold=3,
            stock_staleness_threshold_days=7,
            cart_hold_ttl_minutes=15,
            faq_items=list(DEFAULT_FAQS),
            reassurance_items=list(DEFAULT_REASSURANCE_ITEMS),
            footer_quote='A considered selection of clothing and accessories. Find your next piece, and make it your own.',
            whatsapp_prefill_message='Hi AlphaZee, I have a question regarding my order:',
            email_subject_template='AlphaZee Customer Inquiry',
            email_body_template='Hi AlphaZee Team,\n\nI need assistance with:\n\nOrder Number (optional):\n',
            collections_page_title='All Collections',
            collections_page_subtitle='Explore our complete range of curated wardrobe edits.',
            products_page_title='All Products',
            products_page_subtitle='Find a piece that feels like you. Explore our complete catalog.',
            version=1,
            updated_at=utcnow(),
        )
        db.add(settings)
        db.flush()
    return settings


def get_public_store_settings_with_version(db: Session) -> tuple[PublicStoreSettingsResponse, int]:
    """Return cached public store settings plus authoritative version when unchanged."""
    redis_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        set_ep, cat_ep = cache.get_epochs_for_scope(scope, 'set', 'cat')
        redis_key = cache.cust_key(scope, 'settings', set_ep, cat_ep)
        cached_remote = cache.get_json(redis_key)
        if isinstance(cached_remote, dict) and 'version' in cached_remote and 'payload' in cached_remote:
            try:
                return PublicStoreSettingsResponse.model_validate(cached_remote['payload']), int(cached_remote['version'])
            except Exception:
                pass

    bind_key = _settings_bind_key(db)
    probe = db.execute(
        select(
            StoreSettings.id,
            StoreSettings.version,
            StoreSettings.updated_at,
            StoreSettings.logo_media_id,
            MediaAsset.state,
        )
        .outerjoin(MediaAsset, MediaAsset.id == StoreSettings.logo_media_id)
        .order_by(StoreSettings.version.desc())
        .limit(1)
    ).first()
    if probe is not None:
        stamp = (str(probe[0]), probe[1], probe[2].isoformat() if probe[2] else None, probe[3], probe[4])
        with _PUBLIC_SETTINGS_LOCK:
            cached = _PUBLIC_SETTINGS_CACHE.get(bind_key)
            if cached is not None and cached[0] == stamp:
                if redis_key is not None:
                    cache.set_json(redis_key, {'version': cached[2], 'payload': cached[1].model_dump(mode='json')}, 300)
                return cached[1], cached[2]

    settings = get_or_create_store_settings(db)
    logo_url = _resolve_logo_url(settings.logo_media_id, db)
    ep_active = is_easypaisa_configured(settings)
    payload = PublicStoreSettingsResponse(
        brand_name=settings.brand_name,
        tagline=settings.tagline,
        announcement_banner_enabled=settings.announcement_banner_enabled,
        announcement_banner_text=settings.announcement_banner_text,
        announcement_banner_link=settings.announcement_banner_link,
        logo_url=logo_url,
        accent_color=settings.accent_color,
        font_family=settings.font_family,
        border_radius=settings.border_radius,
        spacing_density=settings.spacing_density,
        section_order=list(settings.section_order or []),
        support_email=settings.support_email,
        support_phone=settings.support_phone,
        support_hours=settings.support_hours,
        whatsapp_prefill_message=settings.whatsapp_prefill_message or 'Hi AlphaZee, I have a question regarding my order:',
        email_subject_template=settings.email_subject_template or 'AlphaZee Customer Inquiry',
        email_body_template=settings.email_body_template or 'Hi AlphaZee Team,\n\nI need assistance with:\n\nOrder Number (optional):\n',
        faq_items=[f for f in (settings.faq_items if settings.faq_items is not None else DEFAULT_FAQS) if f.get('is_enabled', True)],
        reassurance_items=list(settings.reassurance_items if settings.reassurance_items else DEFAULT_REASSURANCE_ITEMS),
        footer_quote=settings.footer_quote or 'A considered selection of clothing and accessories. Find your next piece, and make it your own.',
        collections_page_title=settings.collections_page_title or 'All Collections',
        collections_page_subtitle=settings.collections_page_subtitle or 'Explore our complete range of curated wardrobe edits.',
        products_page_title=settings.products_page_title or 'All Products',
        products_page_subtitle=settings.products_page_subtitle or 'Find a piece that feels like you. Explore our complete catalog.',
        homepage_collections_title=settings.homepage_collections_title or 'Shop by collection',
        homepage_collections_subtitle=settings.homepage_collections_subtitle or 'A place for every part of your wardrobe.',
        homepage_products_title=settings.homepage_products_title or 'The current edit',
        homepage_products_subtitle=settings.homepage_products_subtitle or 'A curated selection of our latest pieces.',
        faq_section_title=settings.faq_section_title or 'Before you order',
        faq_section_subtitle=settings.faq_section_subtitle or 'A few useful answers, all in one place.',
        delivery_policy=settings.delivery_policy_content if settings.delivery_policy_status == 'published' else None,
        return_policy=settings.return_policy_content if settings.return_policy_status == 'published' else None,
        terms_policy=settings.terms_policy_content if settings.terms_policy_status == 'published' else None,
        privacy_policy=settings.privacy_policy_content if settings.privacy_policy_status == 'published' else None,
        shipping_coverage_area=settings.shipping_coverage_area,
        karachi_shipping_fee_minor=settings.karachi_shipping_fee_minor,
        standard_shipping_fee_minor=settings.standard_shipping_fee_minor,
        shipping_rules_configured=settings.shipping_rules_configured,
        free_shipping_threshold_minor=settings.free_shipping_threshold_minor,
        cart_hold_ttl_minutes=settings.cart_hold_ttl_minutes,
        easypaisa_enabled=ep_active,
        easypaisa_account_title=settings.easypaisa_account_title.strip() if ep_active and settings.easypaisa_account_title else None,
        easypaisa_account_number=normalize_pakistan_phone(settings.easypaisa_account_number) if ep_active and settings.easypaisa_account_number else None,
        easypaisa_verification_eta=settings.easypaisa_verification_eta or '2–3 hours',
        easypaisa_instructions=settings.easypaisa_instructions if ep_active else None,
    )
    logo_state = 'ready' if logo_url is not None else None
    stamp = (
        str(settings.id),
        settings.version,
        settings.updated_at.isoformat() if settings.updated_at else None,
        settings.logo_media_id,
        logo_state,
    )
    with _PUBLIC_SETTINGS_LOCK:
        _PUBLIC_SETTINGS_CACHE[bind_key] = (stamp, payload, settings.version)
    if redis_key is not None:
        cache.set_json(redis_key, {'version': settings.version, 'payload': payload.model_dump(mode='json')}, 300)
    return payload, settings.version


def get_public_store_settings(db: Session) -> PublicStoreSettingsResponse:
    payload, _version = get_public_store_settings_with_version(db)
    return payload


def get_admin_store_settings(db: Session) -> AdminStoreSettingsResponse:
    redis_key: str | None = None
    if cache.cache_enabled():
        scope = cache.db_scope(db)
        set_ep, cat_ep = cache.get_epochs_for_scope(scope, 'set', 'cat')
        redis_key = cache.admin_key(scope, 'store_settings', set_ep, cat_ep)
        cached_remote = cache.get_json(redis_key)
        if isinstance(cached_remote, dict):
            try:
                return AdminStoreSettingsResponse.model_validate(cached_remote)
            except Exception:
                pass

    settings = get_or_create_store_settings(db)
    logo_url = _resolve_logo_url(settings.logo_media_id, db)
    result = AdminStoreSettingsResponse(
        id=settings.id,
        brand_name=settings.brand_name,
        tagline=settings.tagline,
        announcement_banner_enabled=settings.announcement_banner_enabled,
        announcement_banner_text=settings.announcement_banner_text,
        announcement_banner_link=settings.announcement_banner_link,
        logo_media_id=settings.logo_media_id,
        logo_url=logo_url,
        accent_color=settings.accent_color,
        font_family=settings.font_family,
        border_radius=settings.border_radius,
        spacing_density=settings.spacing_density,
        section_order=list(settings.section_order or []),
        support_email=settings.support_email,
        support_phone=settings.support_phone,
        support_hours=settings.support_hours,
        whatsapp_prefill_message=settings.whatsapp_prefill_message or 'Hi AlphaZee, I have a question regarding my order:',
        email_subject_template=settings.email_subject_template or 'AlphaZee Customer Inquiry',
        email_body_template=settings.email_body_template or 'Hi AlphaZee Team,\n\nI need assistance with:\n\nOrder Number (optional):\n',
        faq_items=list(settings.faq_items if settings.faq_items is not None else DEFAULT_FAQS),
        reassurance_items=list(settings.reassurance_items if settings.reassurance_items else DEFAULT_REASSURANCE_ITEMS),
        footer_quote=settings.footer_quote or 'A considered selection of clothing and accessories. Find your next piece, and make it your own.',
        collections_page_title=settings.collections_page_title or 'All Collections',
        collections_page_subtitle=settings.collections_page_subtitle or 'Explore our complete range of curated wardrobe edits.',
        products_page_title=settings.products_page_title or 'All Products',
        products_page_subtitle=settings.products_page_subtitle or 'Find a piece that feels like you. Explore our complete catalog.',
        homepage_collections_title=settings.homepage_collections_title or 'Shop by collection',
        homepage_collections_subtitle=settings.homepage_collections_subtitle or 'A place for every part of your wardrobe.',
        homepage_products_title=settings.homepage_products_title or 'The current edit',
        homepage_products_subtitle=settings.homepage_products_subtitle or 'A curated selection of our latest pieces.',
        faq_section_title=settings.faq_section_title or 'Before you order',
        faq_section_subtitle=settings.faq_section_subtitle or 'A few useful answers, all in one place.',
        delivery_policy_content=settings.delivery_policy_content,
        delivery_policy_status=settings.delivery_policy_status,
        delivery_policy_published_at=settings.delivery_policy_published_at,
        return_policy_content=settings.return_policy_content,
        return_policy_status=settings.return_policy_status,
        return_policy_published_at=settings.return_policy_published_at,
        terms_policy_content=settings.terms_policy_content,
        terms_policy_status=settings.terms_policy_status,
        terms_policy_published_at=settings.terms_policy_published_at,
        privacy_policy_content=settings.privacy_policy_content,
        privacy_policy_status=settings.privacy_policy_status,
        privacy_policy_published_at=settings.privacy_policy_published_at,
        shipping_coverage_area=settings.shipping_coverage_area,
        karachi_shipping_fee_minor=settings.karachi_shipping_fee_minor,
        standard_shipping_fee_minor=settings.standard_shipping_fee_minor,
        shipping_rules_configured=settings.shipping_rules_configured,
        free_shipping_threshold_minor=settings.free_shipping_threshold_minor,
        low_stock_threshold=settings.low_stock_threshold,
        stock_staleness_threshold_days=settings.stock_staleness_threshold_days,
        cart_hold_ttl_minutes=settings.cart_hold_ttl_minutes,
        easypaisa_enabled=bool(settings.easypaisa_enabled),
        easypaisa_account_title=settings.easypaisa_account_title,
        easypaisa_account_number=settings.easypaisa_account_number,
        easypaisa_verification_eta=settings.easypaisa_verification_eta or '2–3 hours',
        easypaisa_instructions=settings.easypaisa_instructions,
        version=settings.version,
        updated_at=settings.updated_at,
        updated_by_user_id=settings.updated_by_user_id,
    )
    if redis_key:
        cache.set_json(redis_key, result.model_dump(mode='json'), 300)
    return result


def update_store_settings(
    db: Session,
    user_id: uuid.UUID,
    req: UpdateStoreSettingsRequest,
) -> AdminStoreSettingsResponse:
    settings = get_or_create_store_settings(db)
    # Serialize edits; an explicit version prevents stale browser overwrites.
    db.refresh(settings, with_for_update=True)
    req_dict = req.model_dump(exclude_unset=True)
    expected = req_dict.pop('expected_version', None)
    if expected is not None and expected != settings.version:
        raise ValueError('Settings changed in another session. Reload before saving.')
    change_reason = req_dict.pop('change_reason', None)
    if 'shipping_coverage_area' in req_dict:
        coverage = req_dict['shipping_coverage_area']
        if coverage is None or not coverage.strip() or len(coverage.split(',')) > 20:
            raise ValueError('Enter All Pakistan or up to 20 comma-separated cities/provinces.')

    if not req_dict:
        return get_admin_store_settings(db)

    # Validate logo_media_id if provided
    if 'logo_media_id' in req_dict and req_dict['logo_media_id'] is not None:
        asset = db.get(MediaAsset, req_dict['logo_media_id'])
        if asset is None or asset.state != 'ready':
            raise ValueError(f"Media asset '{req_dict['logo_media_id']}' not found or not ready")

    # Normalize and validate EasyPaisa settings
    if 'easypaisa_account_number' in req_dict:
        raw_ep_num = (req_dict['easypaisa_account_number'] or '').strip()
        if raw_ep_num:
            req_dict['easypaisa_account_number'] = normalize_pakistan_phone(raw_ep_num)
        else:
            req_dict['easypaisa_account_number'] = None
    if 'easypaisa_account_title' in req_dict and req_dict['easypaisa_account_title'] is not None:
        req_dict['easypaisa_account_title'] = req_dict['easypaisa_account_title'].strip() or None
    if 'easypaisa_verification_eta' in req_dict:
        req_dict['easypaisa_verification_eta'] = (req_dict['easypaisa_verification_eta'] or '').strip() or '2–3 hours'
    if 'easypaisa_instructions' in req_dict and req_dict['easypaisa_instructions'] is not None:
        req_dict['easypaisa_instructions'] = req_dict['easypaisa_instructions'].strip() or None

    next_ep_enabled = req_dict.get('easypaisa_enabled', settings.easypaisa_enabled)
    next_ep_title = req_dict.get('easypaisa_account_title', settings.easypaisa_account_title)
    next_ep_num = req_dict.get('easypaisa_account_number', settings.easypaisa_account_number)
    if next_ep_enabled:
        if not next_ep_title or any(m in next_ep_title.upper() for m in ('PENDING', 'PLACEHOLDER', 'SAMPLE', 'TEST_ACCOUNT')):
            raise ValueError('Enter a valid EasyPaisa account title before enabling EasyPaisa.')
        if not next_ep_num:
            raise ValueError('Enter a valid 11-digit EasyPaisa mobile number (03XXXXXXXXX) before enabling EasyPaisa.')
        normalize_pakistan_phone(next_ep_num)

    changed_fields: dict[str, Any] = {}
    for key, value in req_dict.items():
        old_val = getattr(settings, key)
        if old_val != value:
            changed_fields[key] = {'old': old_val, 'new': value}
            setattr(settings, key, value)
            if key in ('delivery_policy_content', 'return_policy_content', 'terms_policy_content', 'privacy_policy_content'):
                status_field = key.replace('_content', '_status')
                old_status = getattr(settings, status_field)
                if old_status != 'draft':
                    setattr(settings, status_field, 'draft')
                    changed_fields[status_field] = {'old': old_status, 'new': 'draft'}

    if changed_fields:
        settings.version += 1
        settings.updated_at = utcnow()
        settings.updated_by_user_id = user_id

        # Build snapshot for audit log
        snapshot = {
            'brand_name': settings.brand_name,
            'tagline': settings.tagline,
            'announcement_banner_enabled': settings.announcement_banner_enabled,
            'announcement_banner_text': settings.announcement_banner_text,
            'accent_color': settings.accent_color,
            'font_family': settings.font_family,
            'border_radius': settings.border_radius,
            'spacing_density': settings.spacing_density,
            'shipping_coverage_area': settings.shipping_coverage_area,
            'karachi_shipping_fee_minor': settings.karachi_shipping_fee_minor,
            'standard_shipping_fee_minor': settings.standard_shipping_fee_minor,
            'free_shipping_threshold_minor': settings.free_shipping_threshold_minor,
            'low_stock_threshold': settings.low_stock_threshold,
            'stock_staleness_threshold_days': settings.stock_staleness_threshold_days,
            'cart_hold_ttl_minutes': settings.cart_hold_ttl_minutes,
            'collections_page_title': settings.collections_page_title,
            'collections_page_subtitle': settings.collections_page_subtitle,
            'products_page_title': settings.products_page_title,
            'products_page_subtitle': settings.products_page_subtitle,
            'homepage_collections_title': settings.homepage_collections_title,
            'homepage_collections_subtitle': settings.homepage_collections_subtitle,
            'homepage_products_title': settings.homepage_products_title,
            'homepage_products_subtitle': settings.homepage_products_subtitle,
            'faq_section_title': settings.faq_section_title,
            'faq_section_subtitle': settings.faq_section_subtitle,
            'reassurance_items': settings.reassurance_items,
            'footer_quote': settings.footer_quote,
            'whatsapp_prefill_message': settings.whatsapp_prefill_message,
            'email_subject_template': settings.email_subject_template,
            'email_body_template': settings.email_body_template,
        }
        audit_log = StoreSettingsAuditLog(
            version=settings.version,
            changed_fields=changed_fields,
            full_snapshot=snapshot,
            changed_by_user_id=user_id,
            change_reason=change_reason,
            created_at=utcnow(),
        )
        db.add(audit_log)
        db.flush()
    invalidate_public_store_settings_cache(db)

    return get_admin_store_settings(db)


def publish_policy(
    db: Session,
    user_id: uuid.UUID,
    policy_type: str,
    publish: bool,
) -> AdminStoreSettingsResponse:
    if policy_type not in {'delivery', 'return', 'terms', 'privacy'}:
        raise ValueError(f"Invalid policy type '{policy_type}'. Must be delivery, return, terms, or privacy.")

    settings = get_or_create_store_settings(db)
    status_field = f'{policy_type}_policy_status'
    pub_at_field = f'{policy_type}_policy_published_at'
    content_field = f'{policy_type}_policy_content'

    content = getattr(settings, content_field)
    if publish and not (content and content.strip()):
        raise ValueError(f"Cannot publish empty {policy_type} policy. Content is required.")

    old_status = getattr(settings, status_field)
    new_status = 'published' if publish else 'draft'

    if old_status != new_status:
        setattr(settings, status_field, new_status)
        if publish:
            setattr(settings, pub_at_field, utcnow())
        settings.version += 1
        settings.updated_at = utcnow()
        settings.updated_by_user_id = user_id

        audit_log = StoreSettingsAuditLog(
            version=settings.version,
            changed_fields={
                status_field: {'old': old_status, 'new': new_status},
                pub_at_field: {'published': publish},
            },
            full_snapshot={'action': f'Policy {policy_type} set to {new_status}'},
            changed_by_user_id=user_id,
            change_reason=f'Policy {policy_type} status set to {new_status}',
            created_at=utcnow(),
        )
        db.add(audit_log)
        db.flush()
    invalidate_public_store_settings_cache(db)

    return get_admin_store_settings(db)


def get_audit_logs(db: Session, limit: int = 50) -> list[StoreSettingsAuditLog]:
    return list(db.scalars(
        select(StoreSettingsAuditLog)
        .order_by(desc(StoreSettingsAuditLog.created_at))
        .limit(limit)
    ).all())


DEFAULT_NAV_ORDER = [
    'overview', 'products', 'collections', 'hero', 'media', 'inventory',
    'suppliers', 'orders', 'returns', 'coupons', 'expenses',
    'analytics', 'settings'
]

DEFAULT_DASHBOARD_LAYOUT = {
    'cards': [
        {'id': 'sales', 'visible': True},
        {'id': 'inventory', 'visible': True},
        {'id': 'orders', 'visible': True},
        {'id': 'low_stock', 'visible': True},
    ]
}


def get_or_create_owner_preferences(db: Session, user_id: uuid.UUID) -> OwnerPreference:
    pref = db.get(OwnerPreference, user_id)
    if pref is None:
        pref = OwnerPreference(
            user_id=user_id,
            theme='system',
            table_density='comfortable',
            default_date_range='this_month',
            nav_order=list(DEFAULT_NAV_ORDER),
            dashboard_layout=dict(DEFAULT_DASHBOARD_LAYOUT),
            updated_at=utcnow(),
        )
        db.add(pref)
        db.flush()
    layout = pref.dashboard_layout or {}
    cards = layout.get('cards', [])
    allowed = {'sales', 'orders', 'inventory', 'low_stock'}
    valid = []
    for card in cards:
        if isinstance(card, dict) and card.get('id') in allowed and type(card.get('visible')) is bool and card['id'] not in {item['id'] for item in valid}:
            valid.append({'id': card['id'], 'visible': card['visible']})
    pref.dashboard_layout = {'cards': valid + [card for card in DEFAULT_DASHBOARD_LAYOUT['cards'] if card['id'] not in {item['id'] for item in valid}]}
    pref.nav_order = list(dict.fromkeys([key for key in pref.nav_order if key in DEFAULT_NAV_ORDER] + DEFAULT_NAV_ORDER))
    return pref


def update_owner_preferences(
    db: Session,
    user_id: uuid.UUID,
    req: UpdateOwnerPreferencesRequest,
) -> OwnerPreference:
    pref = get_or_create_owner_preferences(db, user_id)
    req_dict = req.model_dump(exclude_unset=True)
    if 'nav_order' in req_dict:
        nav = req_dict['nav_order']
        if nav is None or len(nav) != len(set(nav)) or any(key not in DEFAULT_NAV_ORDER for key in nav):
            raise ValueError('Choose unique supported navigation sections.')
        req_dict['nav_order'] = nav + [key for key in DEFAULT_NAV_ORDER if key not in nav]
    if 'default_date_range' in req_dict and req_dict['default_date_range'] not in {'today', 'this_month', 'last_month', 'all_time'}:
        raise ValueError('Choose a supported analytics period.')
    if 'dashboard_layout' in req_dict:
        layout = req_dict['dashboard_layout']
        allowed = {'sales', 'inventory', 'orders', 'low_stock'}
        if not isinstance(layout, dict) or set(layout) != {'cards'} or not isinstance(layout['cards'], list):
            raise ValueError('Choose the overview card layout using the supported controls.')
        cards = layout['cards']
        if len(cards) > 4 or any(not isinstance(c, dict) or set(c) != {'id', 'visible'} or
                c['id'] not in allowed or type(c['visible']) is not bool for c in cards) or len({c['id'] for c in cards}) != len(cards):
            raise ValueError('Choose supported overview cards without duplicates.')
        req_dict['dashboard_layout'] = {'cards': cards + [c for c in DEFAULT_DASHBOARD_LAYOUT['cards']
            if c['id'] not in {item['id'] for item in cards}]}
    for key, value in req_dict.items():
        if value is None:
            raise ValueError('Preferences cannot be null.')
        setattr(pref, key, value)
    pref.updated_at = utcnow()
    db.flush()
    return pref


def reset_owner_preferences(db: Session, user_id: uuid.UUID) -> OwnerPreference:
    pref = get_or_create_owner_preferences(db, user_id)
    pref.theme = 'system'
    pref.table_density = 'comfortable'
    pref.default_date_range = 'this_month'
    pref.nav_order = list(DEFAULT_NAV_ORDER)
    pref.dashboard_layout = dict(DEFAULT_DASHBOARD_LAYOUT)
    pref.updated_at = utcnow()
    db.flush()
    return pref
