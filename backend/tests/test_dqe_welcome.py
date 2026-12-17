"""DQE welcome screen: real figures only for the suites the person can open,
and a section that fails comes back empty instead of breaking the page or
leaking the driver's message."""
import contextlib
import datetime as dt
import json
import os

import pytest
from fastapi.testclient import TestClient

os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
import app as A  # noqa: E402
import auth  # noqa: E402

perms = {}


@pytest.fixture
def client(monkeypatch):
    async def fake_auth():
        return {"user": {"email": "t@x", "name": "t"}, "role": "user", "permissions": dict(perms)}
    A.app.dependency_overrides[auth.require_auth] = fake_auth
    monkeypatch.setattr(A, "CONFIG", {"snowflake": {"table_name": "T", "schema": "S", "database": "D", "account": "a"}})
    A._welcome_cache.clear()
    A._REPORT_CACHE.clear()
    yield TestClient(A.app)
    A.app.dependency_overrides.pop(auth.require_auth, None)
    perms.clear()


def it_pool(monkeypatch, *results):
    """it_report_pool whose cursor returns each result in turn; an Exception result is raised."""
    queue = list(results)

    class Cur:
        def execute(self, *a, **k):
            self.r = queue.pop(0)
            if isinstance(self.r, Exception):
                raise self.r

        def fetchall(self):
            return self.r

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class Conn:
        def cursor(self):
            return Cur()

    @contextlib.contextmanager
    def connection():
        yield Conn()

    monkeypatch.setattr(A.it_report_pool, "connection", connection)


def run(db, when, *tables):
    """One saved IT run: (report_data, run_timestamp, load_date, database)."""
    report = {"pipeline_results": [{"pipeline_name": db, "source_schema": "SRC", "validation_results": {
        "table_validations": [{"table_name": n, "status": st, "row_counts": {"source": s, "snowflake": t}}
                              for n, st, s, t in tables]}}]}
    return (json.dumps(report), when, when, db)


# Two databases run at different times. The newest run alone has one failing table;
# the IT Checks page merges every run, so the card must count all four tables.
NEWEST = dt.datetime(2026, 11, 19, 12, 45)
RUNS = [
    run("ORA_B", NEWEST, ("EVENTS", "CRITICAL", 900, 850)),
    run("ORA_A", dt.datetime(2026, 11, 18, 6, 0),
        ("APPLICATIONS", "PASSED", 14208, 14208), ("SUBMISSIONS", "WARNING", 8430, 8417), ("LABELS", "ERROR", None, None)),
    # an older result for a table already seen: the newest one wins
    run("ORA_A", dt.datetime(2026, 11, 1, 6, 0), ("APPLICATIONS", "CRITICAL", 1, 2)),
]
FINGERPRINT = [(3, NEWEST, dt.datetime(2026, 11, 1, 6, 0))]


def test_needs_dqe_access(client):
    perms.update({"viewITChecks": True})
    assert client.get("/dq/welcome").status_code == 403


def test_it_counts_every_run_like_the_it_checks_page(client, monkeypatch):
    perms.update({"viewDQE": True, "viewITChecks": True})
    # the page's later call only re-checks the fingerprint: the merge itself comes from the shared cache
    it_pool(monkeypatch, FINGERPRINT, RUNS, FINGERPRINT)
    body = client.get("/dq/welcome").json()
    assert set(body) == {"generated_at", "it"}          # nothing for suites this role can't open
    it = body["it"]
    assert (it["tables"], it["passed"], it["critical"], it["warnings"], it["errors"]) == (4, 1, 1, 1, 1)
    assert it["run_at"] == "2026-11-19T12:45:00.000"
    # tables without row counts don't ride through the gate
    assert sorted(t["name"] for t in it["sample"]) == ["APPLICATIONS", "EVENTS", "SUBMISSIONS"]
    assert {"name": "APPLICATIONS", "source": 14208, "target": 14208, "status": "PASSED"} in it["sample"]

    # and the page itself, served from the same cached merge, agrees
    perms.update({"viewITChecks": True})
    page = client.get("/dq/validation_report").json()
    tables = [t for p in page["report_data"]["pipeline_results"] for t in p["validation_results"]["table_validations"]]
    assert len(tables) == it["tables"]
    assert sum(t["status"] == "PASSED" for t in tables) == it["passed"]


def test_bdc_uses_the_pages_summary(client, monkeypatch):
    import bdc_admin
    perms.update({"viewDQE": True, "viewBusinessChecks": True})
    seen = {}

    def summary(delta_mode, refresh, auth):
        seen.update(delta_mode=delta_mode, auth=auth)
        return {"kpi": {"tables": 12, "rules": 3, "avg_pass": 94.87}, "rules": [
            {"rule_id": "BDC_1", "dataset_title": "Labels", "pass_percentage": 99.5, "no_result": False, "status": "pass"},
            {"rule_id": "BDC_2", "dataset_title": "Labels", "pass_percentage": 0.0, "no_result": True, "status": ""},
            {"rule_id": "BDC_3", "dataset_title": "Apps", "pass_percentage": 90.24, "no_result": False, "status": "WARNING"},
        ]}
    monkeypatch.setattr(bdc_admin, "get_summary", summary)
    bdc = client.get("/dq/welcome").json()["bdc"]
    assert seen["delta_mode"] is False and seen["auth"]["permissions"]["viewBusinessChecks"]  # quarterly, as the page opens
    assert (bdc["tables"], bdc["rules"], bdc["avg_pass"]) == (12, 3, 94.87)
    assert sorted(r["name"] for r in bdc["sample"]) == ["BDC_1", "BDC_3"]   # a rule with no result has no pass rate to show


def test_safety_matches_the_pages_headline(client, monkeypatch):
    import safety_dq
    perms.update({"viewDQE": True, "viewSafetyDQ": True})
    rules = [{"rule_id": f"S{i}", "domain": "Cases", "pass_percentage": p, "status": "PASS"}
             for i, p in enumerate([88.25, 88.3, None])]
    monkeypatch.setattr(safety_dq, "safety_data", lambda: {"rules": rules})
    safety = client.get("/dq/welcome").json()["safety"]
    # every rule counts; the mean of the scored ones, rounded half up like the page (88.275 -> 88.3)
    assert (safety["rules"], safety["avg_pass"]) == (3, 88.3)
    assert len(safety["sample"]) == 2


def test_ind_uses_the_pages_default_summary(client, monkeypatch):
    import ind_cta_dq
    perms.update({"viewDQE": True, "viewIndCtaQuality": True})
    keys = []

    def cached(key, fn, refresh):
        keys.append(key)
        return {"kpis": {"open_issues": 13770, "new_7d": 7},
                "rules": [{"id": "IND_DUP", "open": 3088}, {"id": "IND_OLD", "open": 0}]}
    monkeypatch.setattr(ind_cta_dq, "_cached", cached)
    ind = client.get("/dq/welcome").json()["ind"]
    assert keys == ["summary:26"]                        # the page's default 26 weeks, same cache entry
    assert (ind["open"], ind["new_7d"]) == (13770, 7)
    assert ind["sample"] == [{"name": "IND_DUP", "open": 3088}]


def test_a_failing_section_sits_out_quietly(client, monkeypatch, caplog):
    perms.update({"viewDQE": True, "viewITChecks": True})
    it_pool(monkeypatch, RuntimeError("SQL compilation error: object 'D.S.SECRET' does not exist"))
    r = client.get("/dq/welcome")
    assert r.status_code == 200
    assert r.json()["it"] is None
    assert "SECRET" not in r.text


def test_sections_are_cached(client, monkeypatch):
    perms.update({"viewDQE": True, "viewITChecks": True})
    it_pool(monkeypatch, FINGERPRINT, RUNS)
    first = client.get("/dq/welcome").json()["it"]
    # the pool has nothing left to answer: a second call must come from the cache
    assert client.get("/dq/welcome").json()["it"] == first


def test_a_slow_section_is_marked_pending(client, monkeypatch):
    import threading
    perms.update({"viewDQE": True, "viewITChecks": True})
    gate = threading.Event()
    monkeypatch.setattr(A, "_WELCOME_WAIT", 0.2)
    monkeypatch.setattr(A, "_welcome_it", lambda: gate.wait(2) and None)
    body = client.get("/dq/welcome").json()
    gate.set()
    assert body["it"] is None and body["pending"] == ["it"]
