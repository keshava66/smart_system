"""System logs: grouping and scrubbing on their own, then capture and the API
against a real PostgreSQL.

The API half needs a disposable database:
    SYSTEM_LOGS_TEST_PG_DSN="host=localhost port=5432 user=postgres dbname=regtest" \\
        python -m pytest tests/test_system_logs.py -q
and is skipped without it. The portal's tables go in a throwaway schema.
"""

import logging
import os
import uuid
from urllib.parse import quote
from datetime import datetime, timedelta, timezone

import pytest

DSN = os.environ.get("SYSTEM_LOGS_TEST_PG_DSN")
SCHEMA = "smarthub_test_" + uuid.uuid4().hex[:8]

import system_logs as sl  # noqa: E402


def test_scrub_takes_secrets_out():
    text = ("Authorization: Bearer abc.def-ghi_jkl123 password=hunter2 "
            "postgresql://svc:S3cret@db.local/x token eyJhbGciOiJ.eyJzdWIiOiIx.c2lnbmF0dXJl")
    out = sl.scrub(text, 1000)
    for secret in ("abc.def-ghi_jkl123", "hunter2", "S3cret", "eyJhbGciOiJ"):
        assert secret not in out
    assert "a.person@jnj.com" in sl.scrub("by a.person@jnj.com", 100)
    personal = sl.scrub("by a.person@jnj.com from 10.1.2.3", 100, personal=True)
    assert "jnj.com" not in personal and "10.1.2.3" not in personal


def test_same_error_with_different_values_groups_together():
    a = sl.shape("Table 'SALES_2024' has 123 rows for 9b2c0f4e-1a2b-4c3d-8e9f-001122334455")
    b = sl.shape("Table 'ORDERS' has 7 rows for 0f0e0d0c-0b0a-4908-8706-050403020100")
    assert a == b


def test_browser_reports_group_by_shape_and_skip_noise():
    def report(**kw):
        return sl.client_event({"kind": "error", "name": "TypeError", "page": "/dqe?check=IT_Checks", **kw}, "Me@X.com")

    one = report(message="Cannot read properties of undefined (reading 'map')",
                 stack="TypeError: x\n    at Grid (https://hub/assets/DQEngine-AbCdEf12.js:1:200)")
    two = report(message="Cannot read properties of undefined (reading 'rows')",
                 stack="TypeError: x\n    at Grid (https://hub/assets/DQEngine-Zz99Yy88.js:1:999)")
    assert one["fingerprint"] == two["fingerprint"]          # new build, same bug
    assert one["user"] == "me@x.com" and one["source"] == "frontend" and one["level"] == "error"
    assert report(message="ResizeObserver loop completed with undelivered notifications") is None
    assert sl.client_event({"kind": "nope", "message": "x"}, "a@b.c") is None
    assert sl.client_event("junk", "a@b.c") is None

    net = sl.client_event({"kind": "network", "method": "get", "api": "/api/dqe/runs/42?x=1", "status": 502}, "a@b.c")
    net2 = sl.client_event({"kind": "network", "method": "GET", "api": "/api/dqe/runs/77", "status": 504}, "a@b.c")
    assert net["title"] == "GET /api/dqe/runs/42 answered 502" and net["level"] == "warning"
    assert net["fingerprint"] == net2["fingerprint"]
    assert sl.client_event({"kind": "network", "api": "https://evil/x", "status": 500}, "a@b.c") is None


def _capture(fn):
    """Run fn with the capture handler on a private logger; return what it queued."""
    handler = sl.CaptureHandler()
    log = logging.getLogger("tests.system_logs")
    log.addHandler(handler)
    log.propagate = False
    events = []
    real = sl._enqueue
    sl._enqueue = events.append
    try:
        fn(log)
    finally:
        sl._enqueue = real
        log.removeHandler(handler)
    return events


def _fails(order_id):
    raise KeyError(order_id)


def test_handler_groups_exceptions_by_where_they_happened():
    def run(log):
        for oid in ("A-1", "B-2"):
            try:
                _fails(oid)
            except KeyError:
                log.exception("Order %s failed", oid)
        log.warning("Slow query took %d ms", 1200)
        log.warning("Slow query took %d ms", 80)
        log.info("not captured")

    events = _capture(run)
    assert len(events) == 4
    exc1, exc2, slow1, slow2 = events
    assert exc1["fingerprint"] == exc2["fingerprint"]
    assert exc1["culprit"] == "tests/test_system_logs.py:_fails"
    assert "KeyError" in exc1["stack"] and exc1["level"] == "error"
    assert slow1["fingerprint"] == slow2["fingerprint"] != exc1["fingerprint"]
    assert slow1["level"] == "warning"


def test_handler_skips_the_writer_thread_and_reported_exceptions():
    def run(log):
        try:
            _fails("x")
        except KeyError as exc:
            setattr(exc, sl._MARK, True)
            log.exception("again")
    assert _capture(run) == []


def test_a_browser_leaving_mid_upload_is_not_an_error(monkeypatch):
    import asyncio
    from starlette.requests import ClientDisconnect, Request

    async def gone():
        return {"type": "http.disconnect"}

    def request():
        return Request({"type": "http", "method": "POST", "path": "/api/system-logs/client", "headers": []}, gone)

    events = []
    monkeypatch.setattr(sl, "_enqueue", events.append)
    answer = asyncio.run(sl.post_client_events(request(), {"user": {"email": "a@x.com"}}))
    assert answer == {"accepted": 0, "dropped": 0}

    async def reads_body(scope, receive, send):
        await Request(scope, receive).body()

    with pytest.raises(ClientDisconnect) as caught:
        asyncio.run(sl.SystemLogMiddleware(reads_body)(request().scope, gone, None))
    assert getattr(caught.value, sl._MARK)
    assert _capture(lambda log: log.error("Exception in ASGI application", exc_info=(
        ClientDisconnect, caught.value, None))) == []
    assert events == []


def test_ai_answer_is_held_to_shape():
    out = sl._clean_explanation({"summary": "s", "fix": ["a", "", "b"], "severity": "huge", "confidence": "high", "where": ["x"]})
    assert out["fix"] == ["a", "b"] and out["severity"] == "medium" and out["confidence"] == "high" and out["where"] == ""
    assert sl._clean_explanation({"cause": "c", "fix": "one step"})["fix"] == ["one step"]
    with pytest.raises(ValueError):
        sl._clean_explanation({"summary": ""})


def test_a_log_line_inside_the_user_lookup_does_not_loop(monkeypatch):
    import audit

    def noisy(headers):
        logging.getLogger("tests.system_logs").warning("lookup is slow")
        return "who@x.com"
    monkeypatch.setattr(audit, "_caller_email", noisy)
    token = sl._request.set({"method": "GET", "path": "/x", "scope": {"headers": []}, "reported": False})
    try:
        events = _capture(lambda log: log.error("boom"))
    finally:
        sl._request.reset(token)
    assert [e["title"] for e in events] == ["boom"] and events[0]["user"] == "who@x.com"


def test_status_changes_are_server_only_audit_events():
    import audit
    assert audit._SERVER_ONLY.match("audit_system_log_issue_updated")
    assert "/api/system-logs/client" in audit._API_CALL_SKIP


def test_ranges_line_up_on_eastern_buckets():
    start, bucket, buckets = sl._range("7d")
    assert (bucket, buckets) == (6 * 3600, 28)
    local = start.astimezone(sl.db.EASTERN)
    assert local.minute == 0 and local.hour % 6 == 0
    with pytest.raises(Exception):
        sl._range("1y")


# ---------------------------------------------------------------------------
# Capture and API against PostgreSQL
# ---------------------------------------------------------------------------

needs_db = pytest.mark.skipif(not DSN, reason="SYSTEM_LOGS_TEST_PG_DSN not set")
ADMIN = {"X-Test-User": "admin@x.com", "X-Test-Perms": "viewAudit,viewSystemLogs"}
PLAIN = {"X-Test-User": "plain@x.com", "X-Test-Perms": ""}


@pytest.fixture(scope="module")
def api():
    from fastapi import FastAPI, Header, HTTPException
    from fastapi.testclient import TestClient
    import auth
    import db

    # A throwaway schema, whatever other test modules set up before this one.
    db.close_pool()
    os.environ["SMARTHUB_DB_DSN"] = DSN
    os.environ["SMARTHUB_DB_SCHEMA"] = SCHEMA
    db._settings = None
    db._ready = False

    async def fake_auth(x_test_user: str = Header(...), x_test_perms: str = Header("")):
        perms = {p: True for p in x_test_perms.split(",") if p}
        return {"user": {"email": x_test_user, "name": x_test_user}, "role": "user", "permissions": perms}

    app = FastAPI()
    app.include_router(sl.system_logs_router)
    app.dependency_overrides[auth.require_auth] = fake_auth

    @app.get("/api/boom/{n}")
    def boom(n: int):
        return {"value": {"a": 1}[str(n)]}

    @app.get("/api/quiet-500")
    def quiet():
        raise HTTPException(status_code=503, detail="down")

    @app.get("/api/pool-work")
    def pool_work():
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda n: logging.getLogger("tests.pool").error("pool step %d failed", n), [1, 2]))
        return {"ok": True}

    @app.get("/api/page-boom")
    def page_boom():
        raise ValueError("page boom")

    @app.get("/api/logs-then-500")
    def logs_then_500():
        logging.getLogger("tests.endpoint").error("Snowflake said no")
        raise HTTPException(status_code=500, detail="x")

    # Who made a request comes from their token in real life (audit._caller_email).
    import audit
    real_caller = audit._caller_email
    audit._caller_email = lambda headers: headers.get(b"x-test-user", b"").decode()
    had_handler = sl._handler is not None       # app.py may have installed it already
    sl.install(app)
    with TestClient(app, raise_server_exceptions=False) as client:
        yield client
    audit._caller_email = real_caller
    if not had_handler:
        for name in ("", "uvicorn.error", "gunicorn.error"):
            logging.getLogger(name).removeHandler(sl._handler)
        sl._handler = None
    with db.transaction() as conn:
        conn.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE')
    db.close_pool()
    db._settings = None
    db._ready = False


def _issues(api, **params):
    sl.flush()
    r = api.get("/api/system-logs/issues", params={"status": "all", **params}, headers=ADMIN)
    assert r.status_code == 200, r.text
    return r.json()["items"]


@needs_db
def test_backend_errors_are_captured_once_with_their_request(api):
    for n in (1, 2, 3):
        assert api.get(f"/api/boom/{n}", headers=PLAIN).status_code == 500
    assert api.get("/api/quiet-500", headers=PLAIN).status_code == 503
    assert api.get("/api/logs-then-500", headers=PLAIN).status_code == 500

    items = {i["title"]: i for i in _issues(api, source="backend")}
    boom = next(i for t, i in items.items() if t.startswith("KeyError"))
    assert boom["events"] == 3 and boom["users"] == 1 and sum(boom["trend"]) == 3
    assert boom["culprit"] == "tests/test_system_logs.py:boom"
    assert "GET /api/quiet-500 answered 503" in items
    assert "Snowflake said no" in items
    assert not any("logs-then-500 answered" in t for t in items)    # already reported by its log line

    detail = api.get(f"/api/system-logs/issues/{boom['fingerprint']}", headers=ADMIN).json()
    assert detail["latest"][0]["context"]["route"] == "/api/boom/{n}"
    assert detail["latest"][0]["user_email"] == "plain@x.com"
    assert "KeyError" in detail["latest"][0]["stack"]
    assert detail["places"][0]["place"] == "/api/boom/{n}"
    assert detail["events_kept"] >= 3 and detail["events_in_range"] >= 3


DQE_PAGE = "Data Quality Engine › IT Checks"
LOGS_PAGE = "Audit Log › System Logs"


def _from_page(user, page=None, path="", app=True):
    headers = {"X-Test-User": user, "X-Test-Perms": ""}
    if app:
        headers["X-Client-App"] = "SmartHub"
    if page:
        headers.update({"X-SmartHub-Page": quote(page), "X-SmartHub-Path": quote(path)})
    return headers


@needs_db
def test_pages_and_people_are_exact_even_when_samples_thin_out(api, monkeypatch):
    monkeypatch.setattr(sl, "SAMPLES_PER_MINUTE", 2)
    monkeypatch.setattr(sl, "_samples", {})
    calls = [_from_page("ann@x.com", DQE_PAGE, "/dqe?check=IT_Checks")] * 3 + \
            [_from_page("Bob@X.com", LOGS_PAGE, "/audit/system?range=7d")] * 2 + \
            [_from_page("ann@x.com", LOGS_PAGE, "/audit/system")] + \
            [_from_page("carl@x.com", app=False), _from_page("dave@x.com")]
    for headers in calls:
        assert api.get("/api/page-boom", headers=headers).status_code == 500
    issue = next(i for i in _issues(api) if i["title"].startswith("ValueError: page boom"))
    fp = issue["fingerprint"]
    assert issue["events"] == 8 and issue["users"] == 4 and issue["page_count"] == 4
    assert issue["pages"][:2] == [{"page": LOGS_PAGE, "n": 3}, {"page": DQE_PAGE, "n": 3}]

    detail = api.get(f"/api/system-logs/issues/{fp}", headers=ADMIN).json()
    assert detail["samples"] == 2 and detail["users"] == 4
    people = {p["email"]: p for p in detail["people"]}
    assert people["ann@x.com"]["n"] == 4 and set(people["ann@x.com"]["pages"]) == {DQE_PAGE, LOGS_PAGE}
    assert people["bob@x.com"]["n"] == 2
    pages = {p["page"]: p for p in detail["pages"]}
    assert pages[DQE_PAGE] == {**pages[DQE_PAGE], "n": 3, "users": 1, "path": "/dqe?check=IT_Checks"}
    assert pages[LOGS_PAGE]["users"] == 2
    assert pages[sl.OUTSIDE_PORTAL]["n"] == 1 and pages[sl.NOT_RECORDED]["n"] == 1
    assert detail["latest"][0]["context"]["page_name"]

    mine = api.get(f"/api/system-logs/issues/{fp}", params={"user": "ANN@x.com"}, headers=ADMIN).json()
    assert mine["latest"] and {e["user_email"] for e in mine["latest"]} == {"ann@x.com"}
    assert api.get(f"/api/system-logs/issues/{fp}", params={"user": "bob@x.com"}, headers=ADMIN).json()["latest"] == []

    assert fp in {i["fingerprint"] for i in _issues(api, where=DQE_PAGE)}
    assert fp not in {i["fingerprint"] for i in _issues(api, where="Nowhere")}
    assert fp in {i["fingerprint"] for i in _issues(api, person="bob@x.com")}
    assert fp not in {i["fingerprint"] for i in _issues(api, person="zed@x.com")}

    listed = {p["page"]: p for p in api.get("/api/system-logs/pages", headers=ADMIN).json()["items"]}
    assert listed[DQE_PAGE]["issues"] >= 1 and listed[DQE_PAGE]["path"] == "/dqe?check=IT_Checks"
    everyone = api.get("/api/system-logs/people", params={"q": "ann"}, headers=ADMIN).json()
    assert [p["email"] for p in everyone["items"]] == ["ann@x.com"] and everyone["items"][0]["events"] >= 4
    person = api.get("/api/system-logs/person", params={"email": "Ann@X.com"}, headers=ADMIN).json()
    assert [i["fingerprint"] for i in person["issues"]] == [fp] and person["issues"][0]["n"] == 4
    assert {p["page"] for p in person["pages"]} == {DQE_PAGE, LOGS_PAGE}
    assert api.get("/api/system-logs/people", headers=PLAIN).status_code == 403
    summary = api.get("/api/system-logs/summary", headers=ADMIN).json()
    assert summary["pages"] == 2                    # stand-ins like "Outside the portal" aren't pages


@needs_db
def test_work_a_request_hands_to_a_thread_pool_keeps_its_page_and_person(api):
    r = api.get("/api/pool-work", headers=_from_page("pat@x.com", DQE_PAGE, "/dqe?check=IT_Checks"))
    assert r.status_code == 200 and r.headers["x-smarthub-backend"] == "1"
    issue = next(i for i in _issues(api) if i["title"].startswith("pool step"))
    detail = api.get(f"/api/system-logs/issues/{issue['fingerprint']}", headers=ADMIN).json()
    assert [p["email"] for p in detail["people"]] == ["pat@x.com"] and detail["people"][0]["n"] == 2
    assert [p["page"] for p in detail["pages"]] == [DQE_PAGE]
    assert detail["latest"][0]["context"]["route"] == "/api/pool-work"
    # Outside a request a pool behaves exactly as before
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=1) as pool:
        assert pool.submit(sl._request.get).result() is None
    assert api.get("/api/quiet-500", headers=PLAIN).headers["x-smarthub-backend"] == "1"


@needs_db
def test_work_outside_a_request_is_background(api):
    logging.getLogger("tests.background").error("nightly job fell over")
    fp = next(i for i in _issues(api) if i["title"] == "nightly job fell over")["fingerprint"]
    detail = api.get(f"/api/system-logs/issues/{fp}", headers=ADMIN).json()
    assert [p["page"] for p in detail["pages"]] == [sl.BACKGROUND] and detail["people"] == []


@needs_db
def test_browser_reports_and_permissions(api):
    body = {"events": [
        {"kind": "react", "name": "TypeError", "message": "x is undefined", "page": "/audit/system",
         "component_stack": "\n    at IssueList\n    at SystemLogs", "breadcrumbs": [{"type": "api", "text": "GET /api/x 502"}]},
        {"kind": "rejection", "message": "ResizeObserver loop limit exceeded"},
        {"kind": "bogus"},
    ]}
    r = api.post("/api/system-logs/client", json=body, headers=PLAIN)
    assert r.json() == {"accepted": 1, "dropped": 2}
    items = _issues(api, source="frontend")
    assert len(items) == 1 and items[0]["culprit"] == "IssueList"

    assert api.get("/api/system-logs/issues", headers=PLAIN).status_code == 403
    assert api.get("/api/system-logs/summary", headers=PLAIN).status_code == 403
    summary = api.get("/api/system-logs/summary", params={"range": "7d"}, headers=ADMIN).json()
    assert summary["frontend"] >= 1 and summary["backend"] >= 5
    assert len(summary["series"]["errors"]) == 28


@needs_db
def test_filters_sorting_and_paging(api):
    reports = [{"kind": "error", "name": f"Err{i}", "message": f"distinct failure number {chr(97 + i)}x"} for i in range(3)]
    reports.append({"kind": "network", "method": "GET", "api": "/api/slow", "status": 504})
    assert api.post("/api/system-logs/client", json={"events": reports}, headers=ADMIN).json()["accepted"] == 4
    sl.flush()
    q = lambda **p: api.get("/api/system-logs/issues", params={"status": "all", **p}, headers=ADMIN).json()
    assert {i["level"] for i in q(source="frontend", level="warning")["items"]} == {"warning"}
    assert all(i["level"] in ("error", "critical") for i in q(level="error")["items"])
    assert [i["title"] for i in q(q="number bx")["items"]] == ["Err1: distinct failure number bx"]
    assert q(q="100%_")["items"] == []                       # LIKE wildcards are literal
    first, second = q(page_size=2, page=1), q(page_size=2, page=2)
    assert first["total"] == second["total"] >= 4 and len(first["items"]) == 2
    assert not {i["fingerprint"] for i in first["items"]} & {i["fingerprint"] for i in second["items"]}
    for sort in ("last", "count", "users", "new"):
        assert q(sort=sort)["total"] == first["total"]
    counts = [i["events"] for i in q(sort="count")["items"]]
    assert counts == sorted(counts, reverse=True)
    assert api.get("/api/system-logs/issues", params={"range": "1y"}, headers=ADMIN).status_code == 422


@needs_db
def test_browser_reports_are_size_checked(api):
    assert api.post("/api/system-logs/client", content=b"not json", headers=PLAIN).status_code == 422
    assert api.post("/api/system-logs/client", json={"events": "x"}, headers=PLAIN).status_code == 422
    big = {"events": [{"kind": "error", "message": "x" * (sl.CLIENT_BODY_MAX + 10)}]}
    assert api.post("/api/system-logs/client", json=big, headers=PLAIN).status_code == 413


@needs_db
def test_resolved_issue_reopens_when_it_happens_again(api):
    api.get("/api/boom/9", headers=PLAIN)
    fp = next(i for i in _issues(api) if i["title"].startswith("KeyError"))["fingerprint"]
    r = api.put(f"/api/system-logs/issues/{fp}/status", json={"status": "resolved"}, headers=ADMIN)
    assert r.status_code == 200
    assert next(i for i in _issues(api, status="resolved") if i["fingerprint"] == fp)
    api.get("/api/boom/10", headers=PLAIN)
    again = next(i for i in _issues(api, status="open") if i["fingerprint"] == fp)
    assert again["reopened_at"]
    assert api.put(f"/api/system-logs/issues/{fp}/status", json={"status": "gone"}, headers=ADMIN).status_code == 422
    assert api.get("/api/system-logs/issues/nope", headers=ADMIN).status_code == 404


@needs_db
def test_explain_asks_once_and_keeps_the_answer(api, monkeypatch):
    import assistant.router as router
    calls = []

    class Completions:
        def create(self, **kw):
            calls.append(kw)
            content = '{"summary": "A missing key", "cause": "boom() indexes a dict", "fix": ["Use .get"], ' \
                      '"where": "boom", "severity": "high", "confidence": "high"}'
            msg = type("M", (), {"content": content})
            return type("R", (), {"choices": [type("C", (), {"message": msg})]})

    class Client:
        chat = type("Chat", (), {"completions": Completions()})

        def with_options(self, **kw):
            return self

    monkeypatch.setattr(sl, "ai_available", lambda: True)
    monkeypatch.setattr(router, "_chat_client", lambda s: Client())
    monkeypatch.setattr(router, "_settings", lambda: {"chat_deployment": "gpt-test"})
    fp = next(i for i in _issues(api) if i["title"].startswith("KeyError"))["fingerprint"]

    first = api.post(f"/api/system-logs/issues/{fp}/explain", json={}, headers=ADMIN).json()
    assert first["result"]["summary"] == "A missing key" and first["cached"] is False
    evidence = calls[0]["messages"][1]["content"]
    assert "plain@x.com" not in evidence and "boom" in evidence and "source_code" in evidence
    second = api.post(f"/api/system-logs/issues/{fp}/explain", json={}, headers=ADMIN).json()
    assert second["cached"] is True and len(calls) == 1
    api.post(f"/api/system-logs/issues/{fp}/explain", json={"refresh": True}, headers=ADMIN)
    assert len(calls) == 2


@needs_db
def test_a_flood_of_unique_errors_shares_one_issue(api, monkeypatch):
    import db
    monkeypatch.setattr(sl, "GROUPS_PER_MINUTE", 3)
    monkeypatch.setattr(sl, "_groups", [0, set()])
    at = datetime.now(timezone.utc)
    sl._write([{**sl.client_event({"kind": "error", "name": f"Unique{i}Error", "message": "m"}, "a@b.c"), "at": at}
               for i in range(10)])
    with db.transaction(read_only=True) as conn:
        rows = conn.execute("SELECT title, occurrences FROM system_log_issues WHERE first_seen = ?", (at,)).fetchall()
    assert len(rows) == 4
    overflow = next(r for r in rows if r["title"].startswith("More than 3"))
    assert overflow["occurrences"] == 7


@needs_db
def test_sweep_drops_what_is_past_retention(api):
    import db
    old = datetime.now(timezone.utc) - timedelta(days=sl.RETENTION_DAYS + 2)
    sl._write([{**sl.client_event({"kind": "error", "name": "OldError", "message": "ancient"}, "a@b.c"), "at": old}])
    with db.transaction(read_only=True) as conn:
        assert conn.execute("SELECT count(*) AS n FROM system_log_issues WHERE title LIKE 'OldError%'").fetchone()["n"] == 1
    sl.sweep()
    with db.transaction(read_only=True) as conn:
        assert conn.execute("SELECT count(*) AS n FROM system_log_issues WHERE title LIKE 'OldError%'").fetchone()["n"] == 0
        assert conn.execute("SELECT count(*) AS n FROM system_log_events").fetchone()["n"] > 0


@needs_db
def test_deleting_one_some_or_all(api):
    """Last in the file: it empties the tables."""
    import audit
    import db
    manage = {**ADMIN, "X-Test-Perms": "viewAudit,viewSystemLogs,manageSystemLogs"}
    reports = [{"kind": "error", "name": f"Gone{c}Error", "message": "to delete"} for c in "ABCD"]
    api.post("/api/system-logs/client", json={"events": reports}, headers=PLAIN)
    fps = {i["title"].split(":")[0]: i["fingerprint"] for i in _issues(api, q="to delete")}
    assert len(fps) == 4

    assert api.delete(f"/api/system-logs/issues/{fps['GoneAError']}", headers=ADMIN).status_code == 403
    assert api.delete(f"/api/system-logs/issues/{fps['GoneAError']}", headers=manage).json()["deleted"] == 1
    assert api.delete(f"/api/system-logs/issues/{fps['GoneAError']}", headers=manage).status_code == 404
    with db.transaction(read_only=True) as conn:
        for table in ("system_log_events", "system_log_counts", "system_log_hits"):
            assert conn.execute(f"SELECT count(*) AS n FROM {table} WHERE fingerprint = ?",
                                (fps["GoneAError"],)).fetchone()["n"] == 0

    bad = [{"fingerprints": ["nope"]}, {"fingerprints": []}, {}, {"fingerprints": [fps["GoneBError"]], "status": "all"},
           {"status": "everything"}, {"fingerprints": [f"{n:032x}" for n in range(sl.DELETE_MAX + 1)]}]
    for body in bad:
        assert api.post("/api/system-logs/delete", json=body, headers=manage).status_code == 422, body
    out = api.post("/api/system-logs/delete", json={"fingerprints": [fps["GoneBError"], fps["GoneCError"]]}, headers=manage).json()
    assert out["deleted"] == 2 and set(out["fingerprints"]) == {fps["GoneBError"], fps["GoneCError"]}

    api.put(f"/api/system-logs/issues/{fps['GoneDError']}/status", json={"status": "resolved"}, headers=ADMIN)
    stored = api.get("/api/system-logs/summary", headers=ADMIN).json()["stored"]
    assert stored["resolved"] >= 1
    assert api.post("/api/system-logs/delete", json={"status": "resolved"}, headers=manage).json()["deleted"] == stored["resolved"]
    assert api.get("/api/system-logs/summary", headers=ADMIN).json()["stored"]["resolved"] == 0

    sl.flush()
    assert api.post("/api/system-logs/delete", json={"status": "all"}, headers=manage).json()["deleted"] > 0
    with db.transaction(read_only=True) as conn:       # read before anything new is written
        for table in ("system_log_issues", "system_log_events", "system_log_counts", "system_log_hits"):
            assert conn.execute(f"SELECT count(*) AS n FROM {table}").fetchone()["n"] == 0
    assert audit._SERVER_ONLY.match("audit_system_logs_deleted") and "audit_system_logs_deleted" in audit._SENSITIVE_ACTIONS
