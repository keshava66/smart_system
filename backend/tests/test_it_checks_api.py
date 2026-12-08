"""IT Checks report endpoints: what the page gets back when Snowflake has
nothing, or fails. A driver error can carry SQL and object names, so it goes
to the log, never to the browser."""
import contextlib
import os

import pytest
from fastapi.testclient import TestClient

os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
import app as A  # noqa: E402
import auth  # noqa: E402


@pytest.fixture
def client(monkeypatch):
    async def fake_auth():
        return {"user": {"email": "t@x", "name": "t"}, "role": "user",
                "permissions": {"viewITChecks": True, "runITChecks": True}}
    A.app.dependency_overrides[auth.require_auth] = fake_auth
    monkeypatch.setattr(A, "CONFIG", {"snowflake": {"table_name": "T", "schema": "S", "database": "D", "account": "a"}})
    A._REPORT_CACHE.clear()
    yield TestClient(A.app)
    A.app.dependency_overrides.pop(auth.require_auth, None)


def pool_answering(monkeypatch, *results):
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


SECRET = "SQL compilation error: object 'D.S.SECRET_TABLE' does not exist"


def test_report_failure_is_a_plain_message(client, monkeypatch):
    pool_answering(monkeypatch, RuntimeError(SECRET))
    r = client.get("/dq/validation_report")
    assert r.status_code == 503
    assert "SECRET" not in r.text
    assert r.json()["detail"] == A._IT_REPORT_UNAVAILABLE


def test_run_list_failure_is_a_plain_message(client, monkeypatch):
    pool_answering(monkeypatch, RuntimeError(SECRET))
    r = client.get("/dq/validation_report_dates")
    assert r.status_code == 503
    assert "SECRET" not in r.text


def test_no_runs_saved_is_a_404_the_page_reads_as_empty(client, monkeypatch):
    pool_answering(monkeypatch, [(0, None, None)], [])
    r = client.get("/dq/validation_report")
    assert r.status_code == 404
    assert r.json()["detail"] == "No validation runs have been saved yet."


def test_picked_runs_that_are_gone_say_so(client, monkeypatch):
    pool_answering(monkeypatch, [(3, None, None)], [])
    r = client.get("/dq/validation_report", params={"load_date": "2020-01-01 00:00:00.000"})
    assert r.status_code == 404
    assert r.json()["detail"] == "The selected runs aren't saved anymore."


def test_revalidate_without_a_source_connection_is_a_clear_502(client, monkeypatch):
    monkeypatch.setitem(A.CONFIG, "oracle", {"dsn": "x"})
    monkeypatch.setattr(A, "get_oracle_config", lambda key: {"dsn": "x"})
    monkeypatch.setattr(A, "_pipeline_transformations", lambda name: {})

    def refuse(cfg):
        raise ConnectionError("DPY-6005: cannot connect, password=hunter2")
    monkeypatch.setattr(A, "create_oracle_connection", refuse)
    r = client.post("/dq/validate_single_table", json={
        "pipeline_name": "p", "table_name": "T1", "source_schema": "S", "target_database": "D",
        "target_schema": "SC", "snowflake_table": "T1", "source_db": "INSIGHT7"})
    assert r.status_code == 502
    assert "hunter2" not in r.text
    assert "INSIGHT7" in r.json()["detail"]
