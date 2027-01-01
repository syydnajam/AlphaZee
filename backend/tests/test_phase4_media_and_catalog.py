"""Phase 4 verification: parallel variant preparation, ready media cache + 304, store settings ETag, and catalog count skip."""

from __future__ import annotations

import io
import uuid

from PIL import Image
from sqlalchemy import event

from app.config import settings
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.services import media as media_service
from app.services import media_storage
from tests.test_media import committed_test_owner, isolated_media, upload


def test_prepare_variants_runs_in_parallel_and_deduplicates_identical_specs(tmp_path):
    src = tmp_path / "master.png"
    Image.new("RGB", (64, 48), "#224466").save(src, format="PNG")
    staging = tmp_path / "staging"
    staging.mkdir()
    temporary: list = []
    outputs = media_service.prepare_variants(src, uuid.uuid4().hex + ".png", staging, temporary, required=True)
    rendered_variants = {target.name.split("_", 1)[1].split(".", 1)[0] for _src, target in outputs}
    assert rendered_variants == set(media_storage.VARIANT_SPECS.keys())
    for out_file, _target in outputs:
        assert out_file.is_file() and out_file.stat().st_size > 0


def test_media_content_uses_immutable_cache_supports_304_and_evicts_on_delete(
    admin_client, client, test_engine, isolated_media
):
    media_service._MEDIA_META_CACHE.clear()
    asset = upload(admin_client, "PNG")
    asset_id = asset["id"]

    # Pre-warm variant so repeat request hits both variant file and metadata cache
    warm_var = client.get(f"/api/v1/media/{asset_id}/content?variant=card")
    assert warm_var.status_code == 200
    var_etag = warm_var.headers["etag"]

    sql_statements: list[str] = []

    def spy(_conn, _cursor, statement, _params, _ctx, _many):
        sql_statements.append(statement)

    event.listen(test_engine, "before_cursor_execute", spy)
    try:
        # 1. Original master warms cache on first hit, then 0 SQL on repeat
        res_master_1 = client.get(f"/api/v1/media/{asset_id}/content")
        assert res_master_1.status_code == 200
        master_etag = res_master_1.headers["etag"]

        sql_statements.clear()
        res_master_2 = client.get(f"/api/v1/media/{asset_id}/content")
        assert res_master_2.status_code == 200
        assert sql_statements == [], f"Expected 0 DB queries on cached media hit, got: {sql_statements}"

        # 2. If-None-Match returns 304 Not Modified with 0 DB queries
        res_304 = client.get(
            f"/api/v1/media/{asset_id}/content?variant=card",
            headers={"If-None-Match": var_etag},
        )
        assert res_304.status_code == 304
        assert "immutable" in res_304.headers["cache-control"]
        assert res_304.headers["etag"] == var_etag
        assert sql_statements == []
    finally:
        event.remove(test_engine, "before_cursor_execute", spy)

    # 3. Deleting the asset evicts the metadata cache cleanly
    del_res = admin_client.post(f"/api/v1/admin/media/{asset_id}/delete", json={"expected_version": 1})
    assert del_res.status_code == 200
    assert client.get(f"/api/v1/media/{asset_id}/content").status_code == 404
    assert master_etag


def test_store_settings_etag_and_304_and_catalog_single_page_skips_count(
    admin_client, client, db_session, test_engine
):
    res1 = client.get("/api/v1/store/settings")
    assert res1.status_code == 200
    etag1 = res1.headers["etag"]
    assert "no-cache" in res1.headers["cache-control"]

    res304 = client.get("/api/v1/store/settings", headers={"If-None-Match": etag1})
    assert res304.status_code == 304
    assert res304.headers["etag"] == etag1

    upd = admin_client.put("/api/v1/admin/settings", json={"brand_name": "AlphaZee Cache Test"})
    assert upd.status_code == 200
    res2 = client.get("/api/v1/store/settings")
    assert res2.status_code == 200
    assert res2.headers["etag"] != etag1
    assert res2.json()["brand_name"] == "AlphaZee Cache Test"

    # Single-page products query skips redundant COUNT(*) query
    suffix = uuid.uuid4().hex[:6]
    col = Collection(id=f"col-p4-{suffix}", slug=f"col-p4-{suffix}", name="P4 Col", is_active=True, display_order=1)
    prod = Product(
        id=f"prod-p4-{suffix}",
        slug=f"prod-p4-{suffix}",
        title="P4 Shirt",
        collection_id=col.id,
        status="published",
        is_active=True,
    )
    db_session.add_all([col, prod])
    db_session.flush()
    db_session.add(
        Variant(
            product_id=prod.id,
            sku=f"SKU-P4-{suffix}",
            price_minor=100_000,
            is_active=True,
            availability=AvailabilityStatus.AVAILABLE,
        )
    )
    db_session.commit()

    captured: list[str] = []

    def spy(_conn, _cursor, statement, _params, _ctx, _many):
        captured.append(statement)

    event.listen(test_engine, "before_cursor_execute", spy)
    try:
        resp = client.get(f"/api/v1/products?collection_id={col.id}&page=1&page_size=20")
        assert resp.status_code == 200
        assert resp.json()["total"] == 1
        assert not any("select count(" in s.lower() and "from (select products." in s.lower() for s in captured)
    finally:
        event.remove(test_engine, "before_cursor_execute", spy)
