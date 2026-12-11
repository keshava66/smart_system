"""Cascading filter lists on RimDocs. Snowflake isn't reachable in tests, so
the SQL runs on DuckDB against a stand-in for the V view."""
import json
import re
import types

import pytest

duckdb = pytest.importorskip("duckdb")

import unstructured as u

ROWS = [  # file, status, domain, product, artifact
    ("f1", "Approved", "Clinical", "P1", "Protocol"),
    ("f2", "Approved", "CMC", "P1", "Form"),
    ("f3", "Draft", "CMC", "P2", "Form"),
    ("f4", "Draft", "Nonclinical", "P3", "Report"),
    ("dose_10%", "Final", "Other", "P8", "Letter"),
    ("dosex100", "Final", "Other", "P9", "Memo"),
]


@pytest.fixture
def db(monkeypatch):
    con = duckdb.connect()
    con.execute('CREATE TABLE t ("FILE_NAME" VARCHAR, "A_STATUS" VARCHAR, "DOMAIN" VARCHAR, "PRODUCT_CODE" VARCHAR, '
                '"ARTIFACT_NAME" VARCHAR, "OBJECT_NAME" VARCHAR, "JJ_TITLE" VARCHAR, "JJ_NUMBER" VARCHAR)')
    con.executemany("INSERT INTO t VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [r + (f"obj {r[0]}", "", "") for r in ROWS])
    seen = []

    def run(sql, params=None):
        seen.append(sql)
        # Snowflake's '\\' literal is DuckDB's '\'
        sql = re.sub(r"%\((\w+)\)s", r"$\1", sql).replace("ESCAPE '\\\\'", "ESCAPE '\\'")
        return types.SimpleNamespace(rows=con.execute(sql, params or {}).fetchall())

    cache = {}
    monkeypatch.setattr(u, "BASE_CTE", "WITH V AS (SELECT * FROM t)")
    monkeypatch.setattr(u, "_run", run)
    monkeypatch.setattr(u, "_cache_get", cache.get)
    monkeypatch.setattr(u, "_cache_set", cache.__setitem__)
    return seen


def _opts(column, filters=None, **search):
    return u.get_filter_options(column, json.dumps(filters) if filters else None, bypass_cache=True, auth={},
                                **{f"search_{k}": v for k, v in search.items()})["values"]


def test_every_value_without_filters(db):
    assert _opts("DOMAIN") == ["CMC", "Clinical", "Nonclinical", "Other"]


def test_percent_and_underscore_are_plain_text(db):
    assert _opts("PRODUCT_CODE", file_name="_10%") == ["P8"]
    assert _opts("PRODUCT_CODE", file_name="e_1") == ["P8"]


def test_values_follow_other_filters_and_search(db):
    assert _opts("DOMAIN", {"PRODUCT_CODE": ["P1"]}) == ["CMC", "Clinical"]
    assert _opts("PRODUCT_CODE", {"A_STATUS": ["Draft"], "DOMAIN": ["CMC"]}) == ["P2"]
    assert _opts("ARTIFACT_NAME", file_name="f4") == ["Report"]


def test_own_filter_is_ignored(db):
    assert _opts("DOMAIN", {"DOMAIN": ["CMC"]}) == ["CMC", "Clinical", "Nonclinical", "Other"]
    assert _opts("DOMAIN", {"DOMAIN": ["CMC"], "A_STATUS": ["Approved"]}) == ["CMC", "Clinical"]


def test_unknown_column_is_refused():
    with pytest.raises(u.HTTPException):
        u.get_filter_options("PASSWORD", None, bypass_cache=True, auth={})
