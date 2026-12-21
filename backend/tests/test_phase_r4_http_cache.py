"""Phase R4 tests for public HTTP Cache-Control, ETag/304 conditional responses, and cache isolation."""

from __future__ import annotations

from sqlalchemy import event

from app.config import settings
from app.models.catalog import AvailabilityStatus, Collection, Product, Variant
from app.models.inventory import InventoryBalance, SupplierVariant
from app.models.suppliers import Supplier
from app.services import cache
from tests.test_phase_r1_redis_cache import _MiniRespServer


def test_public_catalog_http_cache_headers_and_etag_304(client, db_session, test_engine):
    server = _MiniRespServer()
    original_url = settings.redis_url
    try:
        settings.redis_url = f"redis://:fixture-secret@127.0.0.1:{server.port}/0"
        cache.reset_cache_client()

        col = Collection(id="r4-col", slug="r4-col", name="R4 Collection", is_active=True, display_order=1)
        sup = Supplier(name="R4 Sup", slug="r4-sup", status="active")
        db_session.add_all([col, sup])
        db_session.flush()
        prod = Product(
            id="r4-prod",
            slug="r4-prod",
            title="R4 Jacket",
            collection_id=col.id,
            status="published",
            is_active=True,
            stock_management_source="vendor_managed",
            vendor_id=sup.id,
        )
        db_session.add(prod)
        db_session.flush()
        variant = Variant(
            product_id=prod.id,
            sku="R4-SKU-1",
            price_minor=290000,
            availability=AvailabilityStatus.AVAILABLE,
            is_active=True,
        )
        db_session.add(variant)
        db_session.flush()
        mapping = SupplierVariant(supplier_id=sup.id, variant_id=variant.id, supplier_cost_minor=150000, active=True)
        db_session.add(mapping)
        db_session.flush()
        db_session.add(InventoryBalance(supplier_variant_id=mapping.id, on_hand=3))
        db_session.commit()

        for path in (
            "/api/v1/collections",
            "/api/v1/products",
            "/api/v1/products/hero",
            "/api/v1/hero/slides",
            "/api/v1/products/r4-prod",
        ):
            res = client.get(path)
            assert res.status_code == 200, path
            cc = res.headers.get("Cache-Control", "")
            if path == "/api/v1/products/r4-prod":
                assert "public" in cc and "max-age=0" in cc and "must-revalidate" in cc, (path, cc)
            else:
                assert "public" in cc and "max-age=15" in cc and "stale-while-revalidate=60" in cc, (path, cc)
            etag = res.headers.get("ETag")
            assert etag, f"Missing ETag on {path}"

            # Conditional request hits 304 with zero DB queries
            queries: list[str] = []

            def count_sql(conn, cursor, statement, parameters, context, executemany):
                queries.append(statement)

            event.listen(test_engine, "before_cursor_execute", count_sql)
            try:
                res_304 = client.get(path, headers={"If-None-Match": etag})
                assert res_304.status_code == 304
                assert res_304.headers.get("ETag") == etag
                assert res_304.content == b""
                assert queries == []
            finally:
                event.remove(test_engine, "before_cursor_execute", count_sql)

        # Updating product invalidates ETag immediately
        prod_before = client.get("/api/v1/products/r4-prod")
        old_etag = prod_before.headers["ETag"]
        db_session.get(Product, "r4-prod").title = "R4 Updated Jacket"
        db_session.commit()
        prod_after = client.get("/api/v1/products/r4-prod", headers={"If-None-Match": old_etag})
        assert prod_after.status_code == 200
        assert prod_after.headers["ETag"] != old_etag
        assert prod_after.json()["title"] == "R4 Updated Jacket"

        # /catalog/products/{id} stays strictly no-store
        by_id = client.get("/api/v1/catalog/products/r4-prod")
        assert by_id.status_code == 200
        assert by_id.headers.get("Cache-Control") == "no-store"
    finally:
        settings.redis_url = original_url
        cache.reset_cache_client()
        server.close()

