"""
test_server_monitoring_and_trash.py — Integration tests for:
- GET /api/v1/admin/server/dashboard
- GET /api/v1/admin/server/trash
- POST /api/v1/admin/media/{id}/delete -> 60-day Trash lifecycle
- POST /api/v1/admin/server/trash/{id}/restore
- POST /api/v1/admin/server/trash/{id}/purge & /trash/purge
- POST /api/v1/admin/server/probe
- POST /api/v1/admin/server/cache/flush
- GET /api/v1/admin/server/metrics.prom
"""

from __future__ import annotations

import uuid
from PIL import Image
from sqlalchemy.orm import Session

from app.models.media import MediaAsset
from app.models.suppliers import UserAccount
from app.services import media_storage as storage


def test_server_endpoints_require_owner_auth(client):
    assert client.get("/api/v1/admin/server/dashboard").status_code == 401
    assert client.get("/api/v1/admin/server/trash").status_code == 401
    assert client.post("/api/v1/admin/server/probe").status_code == 401
    assert client.post("/api/v1/admin/server/cache/flush").status_code == 401
    assert client.get("/api/v1/admin/server/metrics.prom").status_code == 401


def test_server_monitoring_and_60d_trash_lifecycle(client, admin_client, db_session: Session, tmp_path, monkeypatch):
    monkeypatch.setattr("app.config.settings.catalog_media_root", tmp_path)

    owner = db_session.query(UserAccount).first()
    assert owner is not None

    asset_id = uuid.uuid4().hex
    storage_key = f"{asset_id}.jpg"
    obj_path = storage.object_path(storage_key)
    obj_path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (400, 500), color=(20, 90, 70)).save(obj_path, format="JPEG", quality=88)
    byte_size = obj_path.stat().st_size

    asset = MediaAsset(
        id=asset_id,
        storage_key=storage_key,
        original_name="heavy-shoot.jpg",
        kind="image",
        content_type="image/jpeg",
        byte_size=byte_size,
        original_upload_bytes=byte_size * 3,
        checksum="c" * 64,
        width=400,
        height=500,
        state="ready",
        edit_version=1,
        creator_id=owner.id,
    )
    db_session.add(asset)
    db_session.commit()

    # 1. Soft-delete moves asset to 60-day Trash
    del_resp = admin_client.post(f"/api/v1/admin/media/{asset.id}/delete", json={"expected_version": 1})
    assert del_resp.status_code == 200
    assert del_resp.json()["state"] == "trashed"
    assert del_resp.json()["deleted"] is True
    assert not storage.object_path(storage_key).exists()
    assert storage.trash_path(storage_key).is_file()

    # Public content returns 404 while trashed
    assert client.get(f"/api/v1/media/{asset.id}/content").status_code == 404

    # 2. Trash list shows it with ~30 days remaining
    tr_resp = admin_client.get("/api/v1/admin/server/trash")
    assert tr_resp.status_code == 200
    tr_data = tr_resp.json()
    assert tr_data["total"] >= 1
    item = next(i for i in tr_data["items"] if i["id"] == asset.id)
    assert 28 <= item["days_remaining"] <= 30

    # 3. Restore from 60-day Trash
    res_resp = admin_client.post(f"/api/v1/admin/server/trash/{asset.id}/restore")
    assert res_resp.status_code == 200
    assert res_resp.json()["state"] == "ready"
    assert storage.object_path(storage_key).is_file()
    assert not storage.trash_path(storage_key).exists()

    # 4. Dashboard reflects compression savings & hardware metrics
    dash_resp = admin_client.get("/api/v1/admin/server/dashboard")
    assert dash_resp.status_code == 200
    dash = dash_resp.json()
    assert dash["verdict_level"] in ("healthy", "warn", "danger")
    assert dash["hardware"]["disk_total_bytes"] > 0
    assert dash["database"]["pool_max_capacity"] > 0
    assert dash["media_pipeline"]["compression_saved_bytes"] >= byte_size * 2
    assert len(dash["time_series"]) >= 1

    # 5. Re-trash and permanently purge
    db_session.expire_all()
    cur_ver = db_session.get(MediaAsset, asset.id).edit_version
    del2 = admin_client.post(f"/api/v1/admin/media/{asset.id}/delete", json={"expected_version": cur_ver})
    assert del2.status_code == 200
    purge_resp = admin_client.post(f"/api/v1/admin/server/trash/{asset.id}/purge")
    assert purge_resp.status_code == 200
    assert purge_resp.json()["state"] == "deleted"
    assert not storage.trash_path(storage_key).exists()

    # 6. Probe, cache flush, and Prometheus export
    probe_resp = admin_client.post("/api/v1/admin/server/probe")
    assert probe_resp.status_code == 200
    assert any(c["name"] == "PostgreSQL Query" and c["status"] == "ok" for c in probe_resp.json()["checks"])

    assert admin_client.post("/api/v1/admin/server/cache/flush").status_code == 200
    prom_resp = admin_client.get("/api/v1/admin/server/metrics.prom")
    assert prom_resp.status_code == 200
    assert "alphazee_cpu_used_percent" in prom_resp.text
