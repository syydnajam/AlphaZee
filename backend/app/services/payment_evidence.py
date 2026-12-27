"""Validate and serve immutable private receipt files."""
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO

from fastapi import HTTPException, Response
from sqlalchemy import delete, select

from app.models.orders import PaymentReceipt, PrivatePaymentEvidence
from app.services.catalog_errors import CatalogError
from app.services.decoder_client import decode, decoder_socket
from app.services.orders import upload_payment_receipt
from app.services.receipt_validation import FORMATS, INVALID_PROOF, MAX_EVIDENCE_BYTES, validate_receipt_native


def validate_payment_evidence(file):
    content = file.read(MAX_EVIDENCE_BYTES + 1)
    if len(content) > MAX_EVIDENCE_BYTES:
        raise HTTPException(413, 'The payment proof must be 8 MiB or smaller.')
    if not content:
        raise HTTPException(422, INVALID_PROOF)
    try:
        if socket_path := decoder_socket('receipt'):
            with decode(socket_path, BytesIO(content), len(content), 'receipt', 35) as (response, _):
                content_type = response['content_type']
                if content_type not in FORMATS.values():
                    raise ValueError('Invalid receipt content type')
        else:
            content_type = validate_receipt_native(BytesIO(content))
    except CatalogError as error:
        raise HTTPException(error.status, str(error)) from None
    return content, content_type


def store_payment_evidence(
    db,
    order,
    content,
    content_type,
    bank_reference,
    *,
    sender_name: str | None = None,
    sender_account: str | None = None,
    sender_note: str | None = None,
):
    digest = sha256(content).hexdigest()
    url = f'/api/v1/orders/{order.order_number}/payment-evidence/{digest}'
    receipt = upload_payment_receipt(
        db,
        order_id=order.id,
        receipt_image_url=url,
        bank_reference=bank_reference,
        sender_name=sender_name,
        sender_account=sender_account,
        sender_note=sender_note,
        max_receipts=10,
    )
    if db.get(PrivatePaymentEvidence, receipt.id) is None:
        db.add(PrivatePaymentEvidence(receipt_id=receipt.id, content_type=content_type, content=content))
    return receipt


def purge_expired_payment_evidence(db, now: datetime | None = None, *, limit: int = 200) -> int:
    """Delete binary screenshot proofs and scrub sender PII after the 5-day retention window."""
    cutoff = now or datetime.now(timezone.utc)
    expired_receipts = db.scalars(
        select(PaymentReceipt)
        .where(
            PaymentReceipt.evidence_expires_at.is_not(None),
            PaymentReceipt.evidence_expires_at <= cutoff,
            PaymentReceipt.evidence_purged_at.is_(None),
        )
        .order_by(PaymentReceipt.evidence_expires_at.asc(), PaymentReceipt.id.asc())
        .limit(limit)
        .with_for_update(skip_locked=True)
    ).all()
    if not expired_receipts:
        return 0
    receipt_ids = [r.id for r in expired_receipts]
    db.execute(
        delete(PrivatePaymentEvidence).where(PrivatePaymentEvidence.receipt_id.in_(receipt_ids))
    )
    for r in expired_receipts:
        r.sender_name = None
        r.sender_account = None
        r.sender_note = None
        r.evidence_purged_at = cutoff
    db.flush()
    return len(expired_receipts)


def payment_evidence_response(db, receipt_filter):
    evidence = db.scalars(select(PrivatePaymentEvidence).join(
        PaymentReceipt, PaymentReceipt.id == PrivatePaymentEvidence.receipt_id).where(receipt_filter).limit(1)).first()
    if evidence is None:
        raise HTTPException(404, 'Payment proof unavailable.')
    ext_map = {'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg'}
    extension = ext_map.get(evidence.content_type, 'jpg')
    return Response(evidence.content, media_type=evidence.content_type, headers={
        'Content-Disposition': f'attachment; filename="payment-proof.{extension}"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
    })
