from datetime import datetime
from typing import Literal, Optional
from pydantic import BaseModel, ConfigDict, Field


class StrictCommand(BaseModel):
    model_config = ConfigDict(extra='forbid')
    expected_version: int = Field(strict=True, ge=1)


class MediaLink(BaseModel):
    model_config = ConfigDict(extra='forbid')
    asset_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    role: Literal['primary', 'gallery', 'hero_image', 'hero_video', 'hero_poster', 'hover_image'] = 'gallery'
    variant_id: int | None = Field(default=None, strict=True, ge=1)
    display_order: int = Field(default=0, strict=True, ge=0, le=10000)
    alt_text: str = Field(default='', max_length=1000)
    focal_x: int = Field(default=50, ge=0, le=100)
    focal_y: int = Field(default=50, ge=0, le=100)
    zoom_scale: float = Field(default=1.0, ge=1.0, le=2.5)


class ProductMediaCommand(StrictCommand):
    items: list[MediaLink] = Field(max_length=500)


class CollectionMediaCommand(StrictCommand):
    asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    focal_x: int | None = Field(default=None, ge=0, le=100)
    focal_y: int | None = Field(default=None, ge=0, le=100)
    zoom_scale: float | None = Field(default=None, ge=1.0, le=2.5)


class PosterCommand(StrictCommand):
    poster_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')


class AttachMediaCommand(StrictCommand):
    asset_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    role: Literal['primary', 'gallery', 'hero_image', 'hero_video', 'hero_poster', 'hover_image'] = 'gallery'
    variant_id: int | None = Field(default=None, strict=True, ge=1)
    display_order: int | None = Field(default=None, strict=True, ge=0)
    alt_text: str = Field(default='', max_length=1000)
    focal_x: int = Field(default=50, ge=0, le=100)
    focal_y: int = Field(default=50, ge=0, le=100)
    zoom_scale: float = Field(default=1.0, ge=1.0, le=2.5)


class DetachMediaCommand(StrictCommand):
    link_id: int | None = Field(default=None, strict=True, ge=1)
    asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    role: str | None = None


class ReorderMediaCommand(StrictCommand):
    link_ids: list[int] = Field(min_length=1)


class SetRolesCommand(StrictCommand):
    primary_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    hover_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    primary_focal_x: int | None = Field(default=None, ge=0, le=100)
    primary_focal_y: int | None = Field(default=None, ge=0, le=100)
    primary_zoom_scale: float | None = Field(default=None, ge=1.0, le=2.5)
    hover_focal_x: int | None = Field(default=None, ge=0, le=100)
    hover_focal_y: int | None = Field(default=None, ge=0, le=100)
    hover_zoom_scale: float | None = Field(default=None, ge=1.0, le=2.5)


class HeroSlideCreateCommand(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str | None = Field(default=None, max_length=200)
    benefit: str | None = Field(default=None, max_length=2000)
    video_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    poster_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    image_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    display_order: int | None = Field(default=None, ge=0)
    is_enabled: bool = True
    focal_x: int = Field(default=50, ge=0, le=100)
    focal_y: int = Field(default=50, ge=0, le=100)
    zoom_scale: float = Field(default=1.0, ge=1.0, le=2.5)
    target_product_id: str | None = None
    target_collection_id: str | None = None


class HeroSlideUpdateCommand(StrictCommand):
    title: str | None = Field(default=None, max_length=200)
    benefit: str | None = Field(default=None, max_length=2000)
    video_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    poster_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    image_asset_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    display_order: int | None = Field(default=None, ge=0)
    is_enabled: bool | None = None
    focal_x: int | None = Field(default=None, ge=0, le=100)
    focal_y: int | None = Field(default=None, ge=0, le=100)
    zoom_scale: float | None = Field(default=None, ge=1.0, le=2.5)
    target_product_id: str | None = None
    target_collection_id: str | None = None


class HeroSlideReorderCommand(StrictCommand):
    slide_ids: list[str] = Field(min_length=1)


class MediaRenameCommand(StrictCommand):
    name: str = Field(min_length=1, max_length=200)


class MediaFramingCommand(StrictCommand):
    focal_x: int = Field(default=50, ge=0, le=100)
    focal_y: int = Field(default=50, ge=0, le=100)
    zoom_scale: float = Field(default=1.0, ge=1.0, le=2.5)


class MediaDerivativeInfo(BaseModel):
    variant: str
    max_dim: int
    quality: int
    exists: bool
    byte_size: Optional[int] = None
    savings_pct: Optional[float] = None
    url: str


class MediaUsageProductItem(BaseModel):
    link_id: int
    product_id: str
    product_title: str
    product_slug: Optional[str] = None
    product_status: str
    role: str
    variant_id: Optional[int] = None
    variant_sku: Optional[str] = None
    variant_label: Optional[str] = None
    alt_text: str = ''
    display_order: int = 0


class MediaUsageCollectionItem(BaseModel):
    collection_id: str
    collection_name: str
    collection_slug: str
    is_active: bool
    role: str


class MediaUsageHeroSlideItem(BaseModel):
    slide_id: str
    title: Optional[str] = None
    display_order: int = 0
    is_enabled: bool = True
    role: str


class MediaUsagePosterVideoItem(BaseModel):
    asset_id: str
    original_name: str
    thumb_url: Optional[str] = None


class MediaDuplicateItem(BaseModel):
    asset_id: str
    original_name: str
    byte_size: int
    created_at: datetime
    thumb_url: Optional[str] = None


class ServerTelemetrySnapshot(BaseModel):
    disk_total_bytes: int = 0
    disk_used_bytes: int = 0
    disk_free_bytes: int = 0
    disk_used_pct: float = 0.0
    ram_total_bytes: int = 0
    ram_used_bytes: int = 0
    ram_available_bytes: int = 0
    ram_used_pct: float = 0.0
    process_rss_bytes: int = 0
    cpu_cores: int = 1
    load_1m: float = 0.0
    load_5m: float = 0.0
    load_15m: float = 0.0
    uptime_seconds: float = 0.0
    media_volume_writable: bool = True
    redis_enabled: bool = False
    decoder_status: str = 'native_fallback'
    media_total_assets: int = 0
    media_image_count: int = 0
    media_video_count: int = 0
    media_master_bytes: int = 0
    media_image_bytes: int = 0
    media_video_bytes: int = 0
    media_variants_bytes: int = 0
    media_variants_count: int = 0
    media_total_bytes: int = 0


class AdminMediaDetailResponse(BaseModel):
    id: str
    original_name: str
    kind: str
    content_type: str
    byte_size: int
    original_upload_bytes: Optional[int] = None
    compression_saved_bytes: int = 0
    compression_saved_pct: float = 0.0
    original_backup_id: Optional[str] = None
    original_backup_purge_after_at: Optional[datetime] = None
    checksum: str
    width: int
    height: int
    aspect_ratio: str
    megapixels: Optional[float] = None
    duration_ms: Optional[int] = None
    estimated_bitrate_kbps: Optional[int] = None
    state: str
    edit_version: int
    focal_x: int
    focal_y: int
    zoom_scale: float
    poster_id: Optional[str] = None
    url: str
    thumb_url: Optional[str] = None
    card_url: Optional[str] = None
    stage_url: Optional[str] = None
    full_url: Optional[str] = None
    zoom_url: Optional[str] = None
    storage_key: str
    master_file_exists: bool
    master_disk_bytes: int
    derivatives_total_bytes: int
    total_footprint_bytes: int
    share_of_media_pct: float = 0.0
    share_of_disk_pct: float = 0.0
    derivatives: list[MediaDerivativeInfo] = Field(default_factory=list)
    created_at: datetime
    uploaded_by_name: Optional[str] = None
    upload_attempts: Optional[int] = None
    upload_finished_at: Optional[datetime] = None
    total_references: int = 0
    used_as_store_logo: bool = False
    product_usages: list[MediaUsageProductItem] = Field(default_factory=list)
    collection_usages: list[MediaUsageCollectionItem] = Field(default_factory=list)
    hero_usages: list[MediaUsageHeroSlideItem] = Field(default_factory=list)
    poster_video_usages: list[MediaUsagePosterVideoItem] = Field(default_factory=list)
    duplicates: list[MediaDuplicateItem] = Field(default_factory=list)
    server_telemetry: ServerTelemetrySnapshot

