"""Service layer for Customer Auth, Profile, Saved Addresses, and Isolated Orders."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, selectinload

from app.models.customers import Customer, CustomerAddress, CustomerCredential
from app.models.orders import Order, normalize_pakistan_phone
from app.schemas.customer_portal import (
    CustomerAddressCreate,
    CustomerAddressOut,
    CustomerAddressPatch,
    CustomerProfileOut,
    CustomerProfileUpdateRequest,
)
from app.services.customers import compute_address_hash, upsert_customer_from_order
from app.services.customer_session_store import normalize_email
from app.services.passwords import hash_password, verify_password


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class CustomerAccountConflictError(ValueError):
    def __init__(self, message: str, *, field: str, code: str = "customer_account_exists") -> None:
        super().__init__(message)
        self.field = field
        self.code = code


def customer_to_profile_out(customer: Customer, credential: CustomerCredential) -> CustomerProfileOut:
    return CustomerProfileOut(
        id=customer.id,
        full_name=customer.full_name,
        email=credential.email_normalized,
        phone=customer.phone,
        alternate_phone=customer.alternate_phone,
        city=customer.city,
        province=customer.province,
        preferred_size=customer.preferred_size,
        preferred_payment_method=customer.preferred_payment_method,
        marketing_opt_in=bool(customer.marketing_opt_in),
        cod_available=not bool(customer.cod_blocked),
        created_at=customer.created_at,
    )


def address_to_out(addr: CustomerAddress) -> CustomerAddressOut:
    return CustomerAddressOut(
        id=addr.id,
        label=addr.label,
        address_line1=addr.address_line1,
        address_line2=addr.address_line2,
        city=addr.city,
        province=addr.province,
        postal_code=addr.postal_code,
        delivery_instructions=addr.delivery_instructions,
        is_default=bool(addr.is_default),
        use_count=addr.use_count,
        last_used_at=addr.last_used_at,
    )


def get_default_address_out(db: Session, customer_id: uuid.UUID) -> CustomerAddressOut | None:
    addr = db.scalar(
        select(CustomerAddress)
        .where(CustomerAddress.customer_id == customer_id)
        .order_by(CustomerAddress.is_default.desc(), CustomerAddress.last_used_at.desc())
        .limit(1)
    )
    return address_to_out(addr) if addr is not None else None


def signup_customer(
    db: Session,
    *,
    full_name: str,
    phone: str,
    email: str,
    password: str,
    marketing_opt_in: bool = False,
) -> tuple[Customer, CustomerCredential]:
    clean_email = normalize_email(email)
    clean_phone = normalize_pakistan_phone(phone)
    clean_name = full_name.strip()
    now = _utcnow()

    existing_cred = db.scalar(
        select(CustomerCredential).where(CustomerCredential.email_normalized == clean_email)
    )
    if existing_cred is not None:
        raise CustomerAccountConflictError(
            "An account with this email already exists. Please sign in instead.",
            field="email",
        )

    existing_customer = db.scalar(
        select(Customer)
        .options(selectinload(Customer.credential))
        .where(Customer.phone == clean_phone)
    )
    if existing_customer is not None:
        if existing_customer.credential is not None:
            raise CustomerAccountConflictError(
                "An account with this mobile number already exists. Please sign in instead.",
                field="phone",
            )
        customer = existing_customer
        if clean_name:
            customer.full_name = clean_name
        customer.email = clean_email
        if marketing_opt_in and not customer.marketing_opt_in:
            customer.marketing_opt_in = True
            customer.marketing_opt_in_at = now
        customer.updated_at = now
    else:
        customer = Customer(
            phone=clean_phone,
            full_name=clean_name,
            email=clean_email,
            marketing_opt_in=bool(marketing_opt_in),
            marketing_opt_in_at=now if marketing_opt_in else None,
            created_at=now,
            updated_at=now,
        )
        db.add(customer)
        db.flush()

    cred = CustomerCredential(
        customer_id=customer.id,
        email_normalized=clean_email,
        password_hash=hash_password(password, min_length=8),
        is_active=True,
        last_login_at=now,
        created_at=now,
        updated_at=now,
    )
    db.add(cred)
    db.flush()
    return customer, cred


def _sync_address_for_customer(
    db: Session,
    *,
    customer_id: uuid.UUID,
    address_line1: str,
    address_line2: str | None,
    city: str,
    province: str,
    postal_code: str | None,
    delivery_instructions: str | None = None,
    used_at: datetime,
) -> None:
    clean_addr1 = address_line1.strip()
    clean_addr2 = address_line2.strip() if address_line2 and address_line2.strip() else None
    clean_city = city.strip()
    clean_province = province.strip()
    clean_postal = postal_code.strip() if postal_code and postal_code.strip() else None
    clean_notes = delivery_instructions.strip() if delivery_instructions and delivery_instructions.strip() else None
    addr_hash = compute_address_hash(clean_addr1, clean_addr2, clean_city, clean_province, clean_postal)
    has_default = db.scalar(
        select(CustomerAddress.id)
        .where(CustomerAddress.customer_id == customer_id, CustomerAddress.is_default.is_(True))
        .limit(1)
    )
    now = _utcnow()
    stmt = (
        pg_insert(CustomerAddress)
        .values(
            customer_id=customer_id,
            address_line1=clean_addr1,
            address_line2=clean_addr2,
            city=clean_city,
            province=clean_province,
            postal_code=clean_postal,
            delivery_instructions=clean_notes,
            address_hash=addr_hash,
            is_default=(has_default is None),
            use_count=1,
            last_used_at=used_at,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_update(
            constraint="uq_customer_addresses_customer_hash",
            set_={
                "address_line1": clean_addr1,
                "address_line2": clean_addr2,
                "city": clean_city,
                "province": clean_province,
                "postal_code": clean_postal,
                "delivery_instructions": func.coalesce(clean_notes, CustomerAddress.delivery_instructions),
                "use_count": CustomerAddress.use_count + 1,
                "last_used_at": func.greatest(CustomerAddress.last_used_at, used_at),
                "updated_at": now,
            },
        )
    )
    db.execute(stmt)


def register_or_verify_checkout_customer(
    db: Session,
    *,
    authenticated_customer_id: uuid.UUID | None,
    phone: str,
    full_name: str,
    email: str | None,
    password: str | None,
    address_line1: str,
    address_line2: str | None,
    city: str,
    province: str,
    postal_code: str | None,
    delivery_instructions: str | None = None,
    placed_at: datetime,
    utm_source: str | None = None,
) -> uuid.UUID:
    """Resolve Customer.id for checkout, creating or verifying CustomerCredential atomically."""
    clean_phone = normalize_pakistan_phone(phone)
    now = _utcnow()

    # 1. Signed-in buyer: bind strictly to authenticated_customer_id (gift-recipient phone safe)
    if authenticated_customer_id is not None:
        customer = db.get(Customer, authenticated_customer_id)
        if customer is None:
            raise ValueError("Authenticated customer account not found.")
        customer.last_address_line1 = address_line1.strip()
        customer.last_address_line2 = address_line2.strip() if address_line2 and address_line2.strip() else None
        customer.city = city.strip()
        customer.province = province.strip()
        customer.postal_code = postal_code.strip() if postal_code and postal_code.strip() else None
        if customer.first_order_at is None:
            customer.first_order_at = placed_at
        if customer.last_order_at is None or placed_at > customer.last_order_at:
            customer.last_order_at = placed_at
        if not customer.acquisition_source and utm_source and utm_source.strip():
            customer.acquisition_source = utm_source.strip()
        customer.updated_at = now
        _sync_address_for_customer(
            db,
            customer_id=customer.id,
            address_line1=address_line1,
            address_line2=address_line2,
            city=city,
            province=province,
            postal_code=postal_code,
            delivery_instructions=delivery_instructions,
            used_at=placed_at,
        )
        return customer.id

    # 2. Signed-out buyer: require email + password
    clean_email = normalize_email(email or "")
    if not clean_email:
        raise ValueError("Email address is required to create your AlphaZee account.")
    if not password or len(password) < 8:
        raise ValueError("Create a password of at least 8 characters to track your order.")

    existing_cred = db.scalar(
        select(CustomerCredential)
        .options(selectinload(CustomerCredential.customer))
        .where(CustomerCredential.email_normalized == clean_email)
    )
    if existing_cred is not None:
        if not existing_cred.is_active or not verify_password(password, existing_cred.password_hash):
            raise CustomerAccountConflictError(
                "An account with this email already exists. Please sign in to continue.",
                field="customer_email",
            )
        # Matching password for existing email: link order to existing customer
        customer = existing_cred.customer
        customer.last_address_line1 = address_line1.strip()
        customer.last_address_line2 = address_line2.strip() if address_line2 and address_line2.strip() else None
        customer.city = city.strip()
        customer.province = province.strip()
        customer.postal_code = postal_code.strip() if postal_code and postal_code.strip() else None
        if customer.first_order_at is None:
            customer.first_order_at = placed_at
        if customer.last_order_at is None or placed_at > customer.last_order_at:
            customer.last_order_at = placed_at
        customer.updated_at = now
        _sync_address_for_customer(
            db,
            customer_id=customer.id,
            address_line1=address_line1,
            address_line2=address_line2,
            city=city,
            province=province,
            postal_code=postal_code,
            delivery_instructions=delivery_instructions,
            used_at=placed_at,
        )
        return customer.id

    # Email is new; check if phone already belongs to a credentialed customer
    phone_customer = db.scalar(
        select(Customer)
        .options(selectinload(Customer.credential))
        .where(Customer.phone == clean_phone)
    )
    if phone_customer is not None and phone_customer.credential is not None:
        raise CustomerAccountConflictError(
            "This mobile number is already linked to an AlphaZee account. Please sign in.",
            field="customer_phone",
        )

    customer_id = upsert_customer_from_order(
        db,
        phone=clean_phone,
        full_name=full_name,
        email=clean_email,
        address_line1=address_line1,
        address_line2=address_line2,
        city=city,
        province=province,
        postal_code=postal_code,
        placed_at=placed_at,
        utm_source=utm_source,
    )
    cred = CustomerCredential(
        customer_id=customer_id,
        email_normalized=clean_email,
        password_hash=hash_password(password, min_length=8),
        is_active=True,
        created_at=now,
        updated_at=now,
    )
    db.add(cred)
    db.flush()
    return customer_id


def update_customer_profile(
    db: Session,
    customer: Customer,
    credential: CustomerCredential,
    payload: CustomerProfileUpdateRequest,
) -> CustomerProfileOut:
    now = _utcnow()
    if payload.full_name is not None:
        customer.full_name = payload.full_name.strip()
    if payload.phone is not None:
        clean_phone = normalize_pakistan_phone(payload.phone)
        conflict = db.scalar(
            select(Customer.id).where(Customer.phone == clean_phone, Customer.id != customer.id)
        )
        if conflict is not None:
            raise ValueError("This mobile number is already used by another customer profile.")
        customer.phone = clean_phone
    if payload.alternate_phone is not None:
        customer.alternate_phone = payload.alternate_phone.strip() or None
    if payload.preferred_size is not None:
        customer.preferred_size = payload.preferred_size.strip() or None
    if payload.preferred_payment_method is not None:
        customer.preferred_payment_method = payload.preferred_payment_method
    if payload.marketing_opt_in is not None:
        if payload.marketing_opt_in and not customer.marketing_opt_in:
            customer.marketing_opt_in_at = now
        customer.marketing_opt_in = payload.marketing_opt_in
    customer.updated_at = now
    db.flush()
    return customer_to_profile_out(customer, credential)


def list_customer_addresses(db: Session, customer_id: uuid.UUID) -> list[CustomerAddressOut]:
    rows = db.scalars(
        select(CustomerAddress)
        .where(CustomerAddress.customer_id == customer_id)
        .order_by(CustomerAddress.is_default.desc(), CustomerAddress.last_used_at.desc())
    ).all()
    return [address_to_out(a) for a in rows]


def create_customer_address(
    db: Session,
    customer_id: uuid.UUID,
    payload: CustomerAddressCreate,
) -> CustomerAddressOut:
    now = _utcnow()
    clean_addr1 = payload.address_line1.strip()
    clean_addr2 = payload.address_line2.strip() if payload.address_line2 else None
    clean_city = payload.city.strip()
    clean_province = payload.province.strip()
    clean_postal = payload.postal_code.strip() if payload.postal_code else None
    addr_hash = compute_address_hash(clean_addr1, clean_addr2, clean_city, clean_province, clean_postal)

    existing = db.scalar(
        select(CustomerAddress).where(
            CustomerAddress.customer_id == customer_id,
            CustomerAddress.address_hash == addr_hash,
        )
    )
    if payload.is_default:
        db.execute(
            update(CustomerAddress)
            .where(CustomerAddress.customer_id == customer_id)
            .values(is_default=False)
        )
    if existing is not None:
        if payload.label is not None:
            existing.label = payload.label.strip() or None
        if payload.delivery_instructions is not None:
            existing.delivery_instructions = payload.delivery_instructions.strip() or None
        if payload.is_default:
            existing.is_default = True
        existing.last_used_at = now
        existing.updated_at = now
        db.flush()
        return address_to_out(existing)

    has_any = db.scalar(
        select(CustomerAddress.id).where(CustomerAddress.customer_id == customer_id).limit(1)
    )
    addr = CustomerAddress(
        customer_id=customer_id,
        label=payload.label.strip() if payload.label else None,
        address_line1=clean_addr1,
        address_line2=clean_addr2,
        city=clean_city,
        province=clean_province,
        postal_code=clean_postal,
        delivery_instructions=payload.delivery_instructions.strip() if payload.delivery_instructions else None,
        address_hash=addr_hash,
        is_default=bool(payload.is_default or has_any is None),
        use_count=1,
        last_used_at=now,
        created_at=now,
        updated_at=now,
    )
    db.add(addr)
    db.flush()
    return address_to_out(addr)


def update_customer_address_entry(
    db: Session,
    customer_id: uuid.UUID,
    address_id: uuid.UUID,
    payload: CustomerAddressPatch,
) -> CustomerAddressOut | None:
    addr = db.scalar(
        select(CustomerAddress).where(
            CustomerAddress.id == address_id,
            CustomerAddress.customer_id == customer_id,
        )
    )
    if addr is None:
        return None
    if payload.label is not None:
        addr.label = payload.label.strip() or None
    if payload.address_line1 is not None:
        addr.address_line1 = payload.address_line1.strip()
    if payload.address_line2 is not None:
        addr.address_line2 = payload.address_line2.strip() or None
    if payload.city is not None:
        addr.city = payload.city.strip()
    if payload.province is not None:
        addr.province = payload.province.strip()
    if payload.postal_code is not None:
        addr.postal_code = payload.postal_code.strip() or None
    if payload.delivery_instructions is not None:
        addr.delivery_instructions = payload.delivery_instructions.strip() or None
    addr.address_hash = compute_address_hash(
        addr.address_line1, addr.address_line2, addr.city, addr.province, addr.postal_code
    )
    if payload.is_default is True:
        db.execute(
            update(CustomerAddress)
            .where(CustomerAddress.customer_id == customer_id, CustomerAddress.id != addr.id)
            .values(is_default=False)
        )
        addr.is_default = True
    addr.updated_at = _utcnow()
    db.flush()
    return address_to_out(addr)


def delete_customer_address_entry(db: Session, customer_id: uuid.UUID, address_id: uuid.UUID) -> bool:
    addr = db.scalar(
        select(CustomerAddress).where(
            CustomerAddress.id == address_id,
            CustomerAddress.customer_id == customer_id,
        )
    )
    if addr is None:
        return False
    was_default = addr.is_default
    db.delete(addr)
    db.flush()
    if was_default:
        replacement = db.scalar(
            select(CustomerAddress)
            .where(CustomerAddress.customer_id == customer_id)
            .order_by(CustomerAddress.last_used_at.desc())
            .limit(1)
        )
        if replacement is not None:
            replacement.is_default = True
            db.flush()
    return True
