"""Cascading filter lists for the Snowflake explorers (Virtual Regulator).

Snowflake isn't reachable in tests, so the SQL runs on DuckDB with
TO_VARCHAR defined: enough for the plain (non CONTENT_TYPE) lists."""
import re
import types

import pytest

duckdb = pytest.importorskip("duckdb")

import chunk_explorer as ce
import virtual_regulator as vr

ROWS = [  # doc, study, status, owner, chunk level
    ("d1", "S1", "SUCCESS", "ann", "1"), ("d1", "S1", "SUCCESS", "ann", "2"),
    ("d2", "S1", "FAILED", "bob", "1"),
    ("d3", "S2", "SUCCESS", "bob", "1"),
    ("d4", "S2", "SUCCESS", "cat", "2"),
]


@pytest.fixture
def db(monkeypatch):
    con = duckdb.connect()
    con.execute("CREATE MACRO TO_VARCHAR(x) AS CAST(x AS VARCHAR)")
    con.execute('CREATE TABLE subx ("DOC_ID" VARCHAR, "STUDY_ID" VARCHAR, "STATUS" VARCHAR, "MODIFIED_BY" VARCHAR, '
                '"CHUNK_LEVEL" VARCHAR, "TITLE" VARCHAR)')
    con.executemany("INSERT INTO subx VALUES (?, ?, ?, ?, ?, ?)", [r + (f"Title {r[0]}",) for r in ROWS])
    con.execute("INSERT INTO subx VALUES ('d9', 'S9', 'SUCCESS', 'dan', 'L1', 'Dose 10% up'), "
                "('d10', 'S10', 'SUCCESS', 'dan', 'L1', 'Dose 100 up'), ('d11', 'S11', 'SUCCESS', 'dan', 'L1', 'A_B'), "
                "('d12', 'S12', 'SUCCESS', 'dan', 'L1', 'AxB')")
    seen = []

    def run(sql, params):
        seen.append(sql)
        # pyformat %(name)s -> DuckDB $name; Snowflake's '\\' literal is DuckDB's '\'
        sql = re.sub(r"%\((\w+)\)s", r"$\1", sql).replace("ESCAPE '\\\\'", "ESCAPE '\\'")
        rows = con.execute(sql, params or {}).fetchall()
        return types.SimpleNamespace(rows=rows)

    cache = {}
    monkeypatch.setattr(ce, "_run", run)
    monkeypatch.setattr(ce, "_cache_get", cache.get)
    monkeypatch.setattr(ce, "_cache_set", cache.__setitem__)
    vr.set_virtual_regulator_dependencies({"virtual_regulator_table": "subx"})
    yield seen
    vr.set_virtual_regulator_dependencies(None)


def _endpoint():
    return next(r.endpoint for r in vr.virtual_regulator_router.routes if r.path.endswith("/filter-options"))


def _opts(column, filters=None, search=None, bypass=True):
    import json
    out = _endpoint()(column, json.dumps(filters) if filters else None, json.dumps(search) if search else None, bypass, {})
    return {v["value"]: v["count"] for v in out["values"]}


def test_whole_table_without_filters(db):
    assert _opts("STUDY_ID", {"MODIFIED_BY": ["ann", "bob", "cat"]}) == {"S1": 2, "S2": 2}
    assert _opts("MODIFIED_BY") == {"ann": 1, "bob": 2, "cat": 1, "dan": 4}


def test_percent_and_underscore_are_plain_text(db):
    assert _opts("STUDY_ID", search={"TITLE": "10%"}) == {"S9": 1}
    assert _opts("STUDY_ID", search={"TITLE": "A_B"}) == {"S11": 1}


def test_lists_follow_other_filters_and_search(db):
    assert _opts("MODIFIED_BY", {"STUDY_ID": ["S2"]}) == {"bob": 1, "cat": 1}
    assert _opts("STATUS", {"MODIFIED_BY": ["bob"]}) == {"FAILED": 1, "SUCCESS": 1}
    assert _opts("STUDY_ID", search={"TITLE": "d4"}) == {"S2": 1}


def test_list_ignores_its_own_filter(db):
    assert _opts("STUDY_ID", {"STUDY_ID": ["S1"], "MODIFIED_BY": ["ann", "bob", "cat"]}) == {"S1": 2, "S2": 2}
    assert _opts("STUDY_ID", {"STUDY_ID": ["S1"], "STATUS": ["FAILED"]}) == {"S1": 1}


def test_different_filters_are_cached_apart(db):
    assert _opts("MODIFIED_BY", {"STUDY_ID": ["S1"]}, bypass=False) == {"ann": 1, "bob": 1}
    assert _opts("MODIFIED_BY", {"STUDY_ID": ["S2"]}, bypass=False) == {"bob": 1, "cat": 1}
    assert _opts("MODIFIED_BY", {"STUDY_ID": ["S1"]}, bypass=False) == {"ann": 1, "bob": 1}  # from cache
    assert len(db) == 2
