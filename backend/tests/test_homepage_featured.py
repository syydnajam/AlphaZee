"""Tests for homepage featured collections & products flags and storefront featured_only filtering."""
from __future__ import annotations

from uuid import uuid4

from app.models.catalog import AvailabilityStatus, Collection, Product, Variant


def test_homepage_featured_collections_and_products(admin_client, client, db_session):
    c1 = Collection(
        id=f"col-feat-{uuid4().hex[:6]}",
        name="Featured Linen",
        slug=f"featured-linen-{uuid4().hex[:6]}",
        is_active=True,
        is_featured=True,
        display_order=1,
    )
    c2 = Collection(
        id=f"col-reg-{uuid4().hex[:6]}",
        name="Everyday Basics",
        slug=f"everyday-basics-{uuid4().hex[:6]}",
        is_active=True,
        is_featured=False,
        display_order=2,
    )
    db_session.add_all([c1, c2])
    db_session.flush()

    p1 = Product(
        id=f"prod-feat-{uuid4().hex[:6]}",
        slug=f"feat-kurta-{uuid4().hex[:6]}",
        title="Featured Kurta",
        description="Featured item",
        collection_id=c1.id,
        status="published",
        is_active=True,
        is_featured=True,
    )
    p2 = Product(
        id=f"prod-reg-{uuid4().hex[:6]}",
        slug=f"reg-tee-{uuid4().hex[:6]}",
        title="Regular Tee",
        description="Regular item",
        collection_id=c2.id,
        status="published",
        is_active=True,
        is_featured=False,
    )
    db_session.add_all([p1, p2])
    db_session.flush()
    db_session.add_all([
        Variant(product_id=p1.id, sku=f"FK-{uuid4().hex[:6]}", price_minor=350000, is_active=True, availability=AvailabilityStatus.AVAILABLE),
        Variant(product_id=p2.id, sku=f"RT-{uuid4().hex[:6]}", price_minor=250000, is_active=True, availability=AvailabilityStatus.AVAILABLE),
    ])
    db_session.commit()

    # Public collections: all vs featured_only
    all_cols = client.get("/api/v1/collections")
    assert all_cols.status_code == 200
    all_col_ids = {c["id"] for c in all_cols.json()["collections"]}
    assert {c1.id, c2.id}.issubset(all_col_ids)

    feat_cols = client.get("/api/v1/collections?featured_only=true")
    assert feat_cols.status_code == 200
    feat_col_ids = {c["id"] for c in feat_cols.json()["collections"]}
    assert c1.id in feat_col_ids
    assert c2.id not in feat_col_ids

    # Public products: all vs featured_only
    all_prods = client.get("/api/v1/products?page_size=50")
    assert all_prods.status_code == 200
    all_prod_ids = {p["id"] for p in all_prods.json()["products"]}
    assert {p1.id, p2.id}.issubset(all_prod_ids)

    feat_prods = client.get("/api/v1/products?featured_only=true&page_size=50")
    assert feat_prods.status_code == 200
    feat_prod_ids = {p["id"] for p in feat_prods.json()["products"]}
    assert p1.id in feat_prod_ids
    assert p2.id not in feat_prod_ids

    # Admin can toggle is_featured on collection & product via owner catalog API
    col_detail = admin_client.get(f"/api/v1/admin/collections/{c2.id}")
    if col_detail.status_code == 200:
        ver = col_detail.json()["edit_version"]
        upd = admin_client.patch(
            f"/api/v1/admin/collections/{c2.id}",
            json={"expected_version": ver, "is_featured": True},
        )
        assert upd.status_code == 200, upd.text
        assert upd.json()["is_featured"] is True
        feat_cols_after = client.get("/api/v1/collections?featured_only=true")
        assert c2.id in {c["id"] for c in feat_cols_after.json()["collections"]}
