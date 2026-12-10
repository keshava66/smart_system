import gzip
import json
import time

import pytest

duckdb = pytest.importorskip("duckdb")

import immbot as m


def _row(doc, product, **kw):
    r = {c: None for c in m.API_COLUMNS}
    r.update(R_OBJECT_ID=doc, PRODUCT_CODE=product, OBJECT_NAME=f"Obj {doc}", A_STATUS="Approved",
             DOMAIN="Clinical", JJ_COMPOUND_ASSET="Cmp A", I_LATEST_FLAG="1",
             APPROVED_DATE="2021-03-04 00:00:00", SECURITY_MODEL="restricted")
    r.update(kw)
    return r


@pytest.fixture
def snap(tmp_path, monkeypatch):
    rows = [
        _row("d1", "P1"), _row("d1", "P2"),
        _row("d1", "P1", REGION="ASIA"),  # same object and product again, differs elsewhere
        _row("d2", "P1", DOMAIN="CMC", OBJECT_NAME='has, a "quote"\nand a newline'),
        _row("d3", "P3", A_STATUS="Draft", DOMAIN="", APPROVED_DATE=None, I_LATEST_FLAG="0"),
    ]
    # what Postgres COPY ... CSV writes: NULL is an empty field, '' is ""
    field = lambda v: "" if v is None else '"' + v.replace('"', '""') + '"'
    csv_path = str(tmp_path / "load.csv.gz")
    with gzip.open(csv_path, "wt", newline="") as f:
        f.write(",".join(m.API_COLUMNS) + "\n")
        for r in rows:
            f.write(",".join(field(r[c]) for c in m.API_COLUMNS) + "\n")

    monkeypatch.setattr(m, "_config", {"immbot_snapshot_dir": str(tmp_path)})
    monkeypatch.setitem(m._snap, "con", None)
    monkeypatch.setitem(m._snap, "path", None)
    db = str(tmp_path / "immbot_test.duckdb")
    assert m._load_csv(csv_path, db, "stamp-1") == 5
    m._use(db, "stamp-1", time.time())
    yield
    m._snap.update(con=None, path=None, stamp=None, built_at=0.0, rows=None, building_since=None, error=None)


def _scope(filters=None, search=None):
    return m.scope_dep(json.dumps(filters) if filters else None, json.dumps(search) if search else None)


def test_overview_counts_documents_not_rows(snap):
    o = m.get_overview(_scope(), True, {})
    s = o["summary"]
    assert (s["documents"], s["rows"], s["approved_documents"], s["latest_documents"]) == (3, 5, 2, 2)
    assert s["products"] == 3
    assert dict(map(tuple, o["facets"]["DOMAIN"])) == {"Clinical": 1, "CMC": 1, "": 1}
    assert "__IMMBOT_BASE__" not in o["sql"]


def test_rows_filter_and_text_survive_the_copy(snap):
    r = m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope({"DOMAIN": ["CMC"]}), True, {})
    assert r["total_count"] == 1
    doc = dict(zip(r["columns"], r["rows"][0]))
    assert doc["OBJECT_NAME"] == 'has, a "quote"\nand a newline'
    assert doc["APPROVED_DATE"] == "2021-03-04T00:00:00"


def test_latest_flag_filter_and_search(snap):
    r = m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope({"I_LATEST_FLAG": ["0"]}), True, {})
    assert [dict(zip(r["columns"], x))["R_OBJECT_ID"] for x in r["rows"]] == ["d3"]
    r = m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope(search={"PRODUCT_CODE": "p2"}), True, {})
    assert r["total_count"] == 1


def test_artifact_years_counts_each_document_once(snap):
    # d1 has two rows; d3 has no approval date so it stays out
    r = m.chart_artifact_years(_scope(), True, {})
    assert r["rows"] == [[None, 2021, 2]]
    r = m.chart_artifact_years(_scope({"DOMAIN": ["CMC"]}), True, {})
    assert r["rows"] == [[None, 2021, 1]]
    assert "__IMMBOT_BASE__" not in r["sql"]


def test_document_lists_every_product_link(snap):
    d = m.get_document("d1", True, {})
    assert [p["PRODUCT_CODE"] for p in d["products"]] == ["P1", "P2"]


def test_refresh_waits_for_the_source_to_settle(snap, monkeypatch):
    stamps = iter(["stamp-1", "stamp-2", "stamp-2"])
    monkeypatch.setattr(m, "_source_stamp", lambda: next(stamps))
    seen = {}
    assert m._refresh_due(seen) is False   # unchanged
    assert m._refresh_due(seen) is False   # changed, maybe still loading
    assert m._refresh_due(seen) is True    # same change on the next check


def test_old_snapshot_gets_rebuilt(snap, monkeypatch):
    monkeypatch.setattr(m, "_source_stamp", lambda: "stamp-1")
    monkeypatch.setitem(m._snap, "built_at", time.time() - 25 * 3600)
    assert m._refresh_due({}) is True


AUTH = {"user": {"email": "me@x.com"}}


def test_pull_live_skips_when_nothing_changed(snap, monkeypatch):
    monkeypatch.setattr(m, "_source_stamp", lambda: "stamp-1")
    assert m.snapshot_refresh(AUTH)["result"] == "current"


def test_pull_live_builds_once_even_if_pressed_twice(snap, monkeypatch):
    monkeypatch.setattr(m, "_source_stamp", lambda: "stamp-2")
    release = __import__("threading").Event()
    built = []

    def slow_build(stamp):
        release.wait(5)
        built.append(stamp)

    monkeypatch.setattr(m, "_build", slow_build)
    first = m.snapshot_refresh(AUTH)
    assert (first["result"], first["building"]) == ("started", True)
    assert m.snapshot_refresh(AUTH)["result"] == "building"
    release.set()
    for _ in range(50):
        if not m.snapshot_status({})["building"]:
            break
        time.sleep(0.05)
    assert built == ["stamp-2"]


def test_failed_pull_is_reported(snap, monkeypatch):
    monkeypatch.setattr(m, "_source_stamp", lambda: "stamp-2")

    def broken(stamp):
        raise RuntimeError("disk full")

    monkeypatch.setattr(m, "_build", broken)
    m.snapshot_refresh(AUTH)
    for _ in range(50):
        if not m.snapshot_status({})["building"]:
            break
        time.sleep(0.05)
    st = m.snapshot_status({})
    assert st["error"] == "disk full" and st["rows"] == 5


def test_first_start_builds_before_warming(monkeypatch):
    # no copy of this table yet: build first, then warm from the copy
    calls = []

    class Stop(Exception):
        pass

    def sleep(sec):
        if sec != 5:
            raise Stop

    monkeypatch.setattr(m.time, "sleep", sleep)
    monkeypatch.setattr(m, "_snapshot_enabled", lambda: True)
    monkeypatch.setattr(m, "_open_existing", lambda: None)
    monkeypatch.setitem(m._snap, "path", None)
    monkeypatch.setattr(m, "_claim_build", lambda: True)
    monkeypatch.setattr(m, "_source_stamp", lambda: "s1")
    monkeypatch.setattr(m, "_run_claimed_build", lambda stamp, why: calls.append("build"))
    monkeypatch.setattr(m, "_warm", lambda: calls.append("warm"))
    monkeypatch.setattr(m, "_refresh_due", lambda seen: False)
    with pytest.raises(Stop):
        m._warm_loop()
    assert calls[:2] == ["build", "warm"]


def test_document_lists_each_product_once(snap):
    # d1 has three rows but only two products
    d = m.get_document("d1", True, {})
    assert [p["PRODUCT_CODE"] for p in d["products"]] == ["P1", "P2"]
    assert d["row_count"] == 3


def test_rows_only_return_table_columns(snap):
    for all_rows in (False, True):
        r = m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope(), True, {}, all_rows)
        assert sorted(r["columns"]) == sorted(m.API_COLUMNS)


def test_all_rows_shows_every_row(snap):
    r = m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope(), True, {}, True)
    assert r["total_count"] == 5 and len(r["rows"]) == 5
    ids = [dict(zip(r["columns"], x))["R_OBJECT_ID"] for x in r["rows"]]
    assert ids.count("d1") == 3
    # a column the table doesn't have can't sort; falls back to the name
    r = m.get_rows(1, 2, "NOT_A_COLUMN", "desc", _scope({"DOMAIN": ["Clinical"]}), True, {}, True)
    assert r["total_count"] == 3 and len(r["rows"]) == 2 and r["page_size"] == 2
    # one per object stays the default
    assert m.get_rows(1, 50, "OBJECT_NAME", "asc", _scope(), True, {})["total_count"] == 3
