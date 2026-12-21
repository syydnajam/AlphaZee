"""
test_media_detail_and_telemetry.py — Integration tests for:
- GET /api/v1/admin/media/storage-summary
- GET /api/v1/admin/media/{asset_id}/detail
- POST /api/v1/admin/media/{asset_id}/rebuild-variants
"""

from __future__ import annotations

import uuid
from PIL import Image
from sqlalchemy.orm import Session

from app.models.catalog import Collection, Product
from app.models.media import HeroSlide, MediaAsset, ProductMedia
from app.models.suppliers import UserAccount
from app.services import media_storage as storage


def test_media_detail_and_telemetry_require_owner_auth(client):
    assert client.get("/api/v1/admin/media/storage-summary").status_code == 401
    assert client.get(f"/api/v1/admin/media/{'a' * 32}/detail").status_code == 401
    assert client.post(f"/api/v1/admin/media/{'a' * 32}/rebuild-variants").status_code == 401


def test_media_detail_not_found(admin_client):
    resp = admin_client.get(f"/api/v1/admin/media/{'f' * 32}/detail")
    assert resp.status_code == 404


def test_media_detail_storage_summary_and_rebuild_variants(admin_client, db_session: Session, tmp_path, monkeypatch):
    monkeypatch.setattr("app.config.settings.catalog_media_root", tmp_path)

    owner = db_session.query(UserAccount).first()
    assert owner is not None

    asset_id = uuid.uuid4().hex
    dup_id = uuid.uuid4().hex
    storage_key = f"{asset_id}.jpg"
    dup_key = f"{dup_id}.jpg"

    obj_path = storage.object_path(storage_key)
    obj_path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (600, 800), color=(30, 120, 90)).save(obj_path, format="JPEG", quality=90)
    byte_size = obj_path.stat().st_size

    dup_path = storage.object_path(dup_key)
    dup_path.write_bytes(obj_path.read_bytes())

    checksum = "a" * 64
    asset = MediaAsset(
        id=asset_id,
        storage_key=storage_key,
        original_name="linen-blazer.jpg",
        kind="image",
        content_type="image/jpeg",
        byte_size=byte_size,
        checksum=checksum,
        width=600,
        height=800,
        state="ready",
        creator_id=owner.id,
    )
    dup_asset = MediaAsset(
        id=dup_id,
        storage_key=dup_key,
        original_name="linen-blazer-copy.jpg",
        kind="image",
        content_type="image/jpeg",
        byte_size=byte_size,
        checksum=checksum,
        width=600,
        height=800,
        state="ready",
        creator_id=owner.id,
    )
    db_session.add_all([asset, dup_asset])
    db_session.flush()

    col = Collection(
        id="col-med-det",
        slug="col-med-det",
        name="Summer Tailoring",
        image_media_id=asset.id,
        is_active=True,
        display_order=1,
    )
    db_session.add(col)
    db_session.flush()

    prod = Product(
        id="prod-med-det",
        slug="prod-med-det",
        title="Linen Blazer",
        collection_id=col.id,
        status="published",
        is_active=True,
    )
    db_session.add(prod)
    db_session.flush()

    db_session.add(
        ProductMedia(
            product_id=prod.id,
            asset_id=asset.id,
            role="primary",
            display_order=0,
        )
    )
    db_session.add(
        HeroSlide(
            id=uuid.uuid4().hex,
            title="Summer Hero",
            image_asset_id=asset.id,
            display_order=0,
            is_enabled=True,
        )
    )
    db_session.commit()

    # 1. Storage summary
    sum_resp = admin_client.get("/api/v1/admin/media/storage-summary")
    assert sum_resp.status_code == 200
    tel = sum_resp.json()
    assert tel["disk_total_bytes"] > 0
    assert tel["disk_free_bytes"] >= 0
    assert tel["ram_total_bytes"] >= 0
    assert tel["cpu_cores"] >= 1
    assert tel["media_image_count"] >= 2

    # 2. Rebuild WebP variants
    reb_resp = admin_client.post(f"/api/v1/admin/media/{asset.id}/rebuild-variants")
    assert reb_resp.status_code == 200
    reb = reb_resp.json()
    assert reb["master_file_exists"] is True
    assert reb["derivatives_total_bytes"] > 0
    assert all(dv["exists"] is True for dv in reb["derivatives"])

    # 3. Detail endpoint
    det_resp = admin_client.get(f"/api/v1/admin/media/{asset.id}/detail")
    assert det_resp.status_code == 200
    det = det_resp.json()
    assert det["original_name"] == "linen-blazer.jpg"
    assert det["aspect_ratio"] == "3:4"
    assert det["total_references"] == 3
    assert len(det["product_usages"]) == 1
    assert det["product_usages"][0]["product_title"] == "Linen Blazer"
    assert len(det["collection_usages"]) == 1
    assert len(det["hero_usages"]) == 1
    assert len(det["duplicates"]) == 1
    assert det["duplicates"][0]["asset_id"] == dup_asset.id
    assert det["server_telemetry"]["disk_total_bytes"] > 0
