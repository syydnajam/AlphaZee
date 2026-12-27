"""Pydantic schemas for Customer Auth, Profile, Address Book, and Isolated Orders."""
from __future__ import annotations

import re
import uuid
from datetime import datetime
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.orders import OrderResponseSchema


class CustomerAddressOut(BaseModel):
    id: uuid.UUID
    label: Optional[str] = None
    address_line1: str
    address_line2: Optional[str] = None
    city: str
    province: str
    postal_code: Optional[str] = None
    delivery_instructions: Optional[str] = None
    is_default: bool
    use_count: int
    last_used_at: datetime


class CustomerAddressCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    label: Optional[str] = Field(default=None, max_length=64)
    address_line1: str = Field(min_length=5, max_length=300)
    address_line2: Optional[str] = Field(default=None, max_length=300)
    city: str = Field(min_length=2, max_length=100)
    province: str = Field(min_length=2, max_length=100)
    postal_code: Optional[str] = Field(default=None, max_length=20)
    delivery_instructions: Optional[str] = Field(default=None, max_length=300)
    is_default: bool = False


class CustomerAddressPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    label: Optional[str] = Field(default=None, max_length=64)
    address_line1: Optional[str] = Field(default=None, min_length=5, max_length=300)
    address_line2: Optional[str] = Field(default=None, max_length=300)
    city: Optional[str] = Field(default=None, min_length=2, max_length=100)
    province: Optional[str] = Field(default=None, min_length=2, max_length=100)
    postal_code: Optional[str] = Field(default=None, max_length=20)
    delivery_instructions: Optional[str] = Field(default=None, max_length=300)
    is_default: Optional[bool] = None


class CustomerProfileOut(BaseModel):
    id: uuid.UUID
    full_name: str
    email: str
    phone: str
    alternate_phone: Optional[str] = None
    city: Optional[str] = None
    province: Optional[str] = None
    preferred_size: Optional[str] = None
    preferred_payment_method: Optional[str] = None
    marketing_opt_in: bool = False
    cod_available: bool = True
    created_at: datetime


class CustomerSessionResponse(BaseModel):
    authenticated: bool
    csrf_token: Optional[str] = None
    customer: Optional[CustomerProfileOut] = None
    default_address: Optional[CustomerAddressOut] = None


_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _validate_email(value: str) -> str:
    cleaned = (value or "").strip().lower()
    if len(cleaned) > 254 or not _EMAIL_RE.match(cleaned):
        raise ValueError("Enter a valid email address.")
    return cleaned


class CustomerSignupRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    full_name: str = Field(min_length=2, max_length=200)
    phone: str = Field(min_length=7, max_length=50)
    email: str = Field(min_length=5, max_length=254)
    password: str = Field(min_length=8, max_length=128)
    marketing_opt_in: bool = False

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        return _validate_email(v)


class CustomerLoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    email: str = Field(min_length=5, max_length=254)
    password: str = Field(min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        return _validate_email(v)


class CustomerProfileUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    full_name: Optional[str] = Field(default=None, min_length=2, max_length=200)
    phone: Optional[str] = Field(default=None, min_length=7, max_length=50)
    alternate_phone: Optional[str] = Field(default=None, max_length=50)
    preferred_size: Optional[str] = Field(default=None, max_length=32)
    preferred_payment_method: Optional[Literal["cod", "bank_transfer", "easypaisa"]] = None
    marketing_opt_in: Optional[bool] = None


class CustomerPasswordChangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=8, max_length=128)


class CustomerOrderListResponse(BaseModel):
    orders: list[OrderResponseSchema]
    total: int
    page: int
    page_size: int
