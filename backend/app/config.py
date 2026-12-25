from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import List, Union
from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url


class Settings(BaseSettings):
    """
    Application configuration loaded from environment variables or .env file.

    All secrets (database credentials) stay server-side — never returned in
    API responses and never logged.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
    )
    trusted_reverse_proxy_host: str = ''
    production_maintenance_enabled: bool = False
    report_export_worker_enabled: bool = False
    media_background_worker_enabled: bool = True
    legacy_public_order_tracking_enabled: bool = False
    order_hold_review_hours: int = Field(default=24, ge=1, le=168)

    # ── Database ─────────────────────────────────────────────────────────────
    database_url: str = Field(
        default="postgresql://alphazee:changeme@localhost:5433/alphazee_dev",
        exclude=True,
        repr=False,
    )
    database_pool_size: int = Field(default=8, ge=1, le=64)
    database_pool_overflow: int = Field(default=4, ge=0, le=64)
    database_pool_timeout_seconds: int = Field(default=5, ge=1, le=30)
    database_lock_timeout_ms: int = Field(default=5000, ge=100, le=60000)
    database_statement_timeout_ms: int = Field(default=30000, ge=1000, le=300000)
    database_idle_in_transaction_timeout_ms: int = Field(default=30000, ge=1000, le=300000)

    # ── Redis Cache & Coordination ────────────────────────────────────────────
    redis_url: str | None = Field(default=None, exclude=True, repr=False)
    redis_socket_timeout_seconds: float = Field(default=0.5, ge=0.05, le=5.0)
    catalog_media_root: Path = Path(__file__).resolve().parents[2] / '.local' / 'catalog-media'
    media_probe_timeout: int = Field(default=15, ge=1, le=60)
    media_decode_timeout: int = Field(default=30, ge=1, le=120)
    upload_body_idle_timeout_seconds: int = Field(default=30, ge=1, le=120)
    catalog_upload_account: str = Field(default='', pattern=r'^(?:[a-z0-9]{3,24})?$')
    catalog_upload_container: str = 'catalog-originals'
    catalog_upload_photo_limit: int = Field(default=300 * 1024**2, ge=1, le=5 * 1024**3)
    catalog_upload_video_limit: int = Field(default=5 * 1024**3, ge=1, le=5 * 1024**3)
    catalog_original_retention_hours: int = Field(default=48, ge=0, le=168)
    catalog_upload_enabled: bool = False
    catalog_decoder_socket: str = ''
    receipt_decoder_socket: str = ''
    media_decoder_required: bool = False

    # ── Application ───────────────────────────────────────────────────────────
    app_env: str = "development"
    debug: bool = False
    app_title: str = "AlphaZee API"
    app_version: str = "0.1.0"
    test_checkout_enabled: bool = False
    production_checkout_enabled: bool = False
    checkout_lab: bool = False

    @property
    def test_checkout_allowed(self) -> bool:
        """The isolated lab gate is independent of production release."""
        url = make_url(self.database_url)
        return bool(
            self.test_checkout_enabled
            and self.app_env.lower() == "test"
            and url.get_backend_name() == "postgresql"
            and url.host in {"localhost", "127.0.0.1", "::1"}
            and (url.database or "").endswith("_test")
            and not url.query
        )

    @property
    def checkout_enabled(self) -> bool:
        return self.test_checkout_allowed or (self.is_production and self.production_checkout_enabled)

    @model_validator(mode="after")
    def validate_test_checkout(self):
        if self.test_checkout_enabled and not self.test_checkout_allowed:
            raise ValueError(
                "Test checkout requires APP_ENV=test and a loopback PostgreSQL "
                "DATABASE_URL ending in _test, without connection query overrides."
            )
        if self.checkout_lab and not self.test_checkout_allowed:
            raise ValueError('CHECKOUT_LAB requires the isolated test checkout gate.')
        if self.production_checkout_enabled:
            url = make_url(self.database_url)
            if (not self.is_production or self.debug or self.test_checkout_enabled or self.checkout_lab
                    or url.get_backend_name() != 'postgresql' or not url.host or url.query
                    or not url.database or url.database.endswith('_test')
                    or not url.username or len(url.password or '') < 20
                    or any(marker in (url.password or '').upper() for marker in ('REPLACE', 'CHANGEME'))):
                raise ValueError('Production checkout requires production mode, debug off, a real PostgreSQL database with strong credentials, and no test/lab flags.')
        return self

    # ── Security & Authentication ─────────────────────────────────────────────
    # Deprecated compatibility input only. Never accepted as authentication.
    admin_api_key: str = Field(default="", exclude=True, repr=False)
    session_max_age_seconds: int = Field(default=28800, ge=300, le=28800)

    # ── Bank Transfer Configuration ───────────────────────────────────────────
    bank_name: str = "Meezan Bank Ltd."
    bank_account_title: str = "AlphaZee Private Limited"
    bank_account_number: str = "PENDING_CONFIGURATION"
    bank_iban: str = "PENDING_IBAN_CONFIGURATION"

    @property
    def bank_transfer_enabled(self) -> bool:
        """Only a complete, checksum-valid Pakistani bank account may be offered."""
        import re

        if self.checkout_lab:
            return True  # Explicit simulation; guarded by validate_test_checkout.

        fields = (self.bank_name, self.bank_account_title, self.bank_account_number, self.bank_iban)
        if any(not value or any(marker in value.upper() for marker in
                                ('PENDING', 'PLACEHOLDER', 'SAMPLE', 'TEST_ACCOUNT')) for value in fields):
            return False
        account = re.sub(r'[\s-]', '', self.bank_account_number)
        iban = re.sub(r'\s', '', self.bank_iban).upper()
        if not re.fullmatch(r'[0-9]{8,24}', account) or not re.fullmatch(r'PK[0-9]{2}[A-Z]{4}[A-Z0-9]{16}', iban):
            return False
        rearranged = iban[4:] + iban[:4]
        digits = ''.join(str(ord(char) - 55) if char.isalpha() else char for char in rearranged)
        return int(digits) % 97 == 1

    @property
    def permitted_payment_methods(self) -> list[str]:
        return ['cod', 'bank_transfer'] if self.bank_transfer_enabled else ['cod']

    # ── CORS ──────────────────────────────────────────────────────────────────
    # In development: localhost Vite dev servers.
    # In production: set to the actual domain serving the frontend.
    allowed_origins: Union[List[str], str] = [
        "http://localhost:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:3001",
    ]

    @field_validator("allowed_origins", mode="before")
    @classmethod
    def assemble_cors_origins(cls, v: Union[str, List[str]]) -> List[str]:
        if isinstance(v, str) and not v.startswith("["):
            return [i.strip() for i in v.split(",") if i.strip()]
        elif isinstance(v, list):
            return v
        elif isinstance(v, str) and v.startswith("["):
            import json
            return json.loads(v)
        return []

    @model_validator(mode="after")
    def validate_owner_origins(self):
        from urllib.parse import urlsplit
        if not self.allowed_origins:
            raise ValueError("Configure at least one exact allowed origin.")
        for origin in self.allowed_origins:
            parsed = urlsplit(origin)
            if (parsed.scheme not in {"http", "https"} or not parsed.hostname
                    or parsed.username or parsed.password or parsed.path
                    or parsed.query or parsed.fragment or "*" in origin):
                raise ValueError("ALLOWED_ORIGINS must contain exact HTTP(S) origins without paths or wildcards.")
            if self.is_production and (parsed.scheme != "https" or parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
                raise ValueError("Production owner sessions require HTTPS deployment origins.")
        return self

    @property
    def is_production(self) -> bool:
        return self.app_env.lower() == "production"

    @property
    def is_development(self) -> bool:
        return self.app_env.lower() == "development"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return a cached Settings instance. Only reads the environment once."""
    return Settings()


# Module-level singleton — import this in other modules
settings = get_settings()
