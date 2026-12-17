import psycopg2
import pytest
from fastapi import HTTPException

import immbot as m


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.description = None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=None):
        self.conn.statements.append((sql, params))
        if self.conn.fail and not sql.startswith("SET"):
            raise self.conn.fail
        if sql.startswith("SELECT") or sql.startswith("WITH"):
            self.description = [(c,) for c in m.CHUNK_COLUMNS]

    def fetchall(self):
        return self.conn.rows


class FakeConn:
    def __init__(self, rows=(), fail=None):
        self.rows = list(rows)
        self.fail = fail
        self.statements = []
        self.closed = False
        self.autocommit = True

    def cursor(self):
        return FakeCursor(self)

    def rollback(self):
        pass

    def close(self):
        self.closed = True


def row(i, doc="d1", types=("text",), text="hello"):
    return (f"c{i}", doc, i, 3, "section", f"Title {i}", i + 1, i + 1, list(types), text)


@pytest.fixture
def conn(monkeypatch):
    holder = {"conn": FakeConn()}
    monkeypatch.setattr(m, "_connect", lambda: holder["conn"])
    return holder


def test_reads_by_exact_file_name(conn):
    conn["conn"] = FakeConn([row(0), row(1)])
    out = m.get_chunks("0901bacc804ebebf", auth={})
    sql, params = conn["conn"].statements[-1]
    assert params == ["0901bacc804ebebf.pdf"]
    # exact match on the bare column so the btree index on file_name is used
    assert "WHERE file_name = %s" in sql
    assert "MATERIALIZED" in sql
    assert "chunk_vector" not in sql
    assert conn["conn"].statements[0][0].startswith("SET LOCAL statement_timeout")
    assert conn["conn"].autocommit is False
    assert conn["conn"].closed
    assert out["file_name"] == "0901bacc804ebebf.pdf"
    assert out["count"] == 2
    assert out["ingestions"] == 1
    assert out["truncated"] is False
    assert out["chunks"][0]["CHUNK_ID"] == "c0"
    assert out["chunks"][0]["CONTENT_TYPES"] == ["text"]


def test_no_chunks(conn):
    out = m.get_chunks("0901bacc804ebebf", auth={})
    assert out["chunks"] == [] and out["count"] == 0 and out["ingestions"] == 0


def test_strips_whitespace(conn):
    m.get_chunks("  0901bacc804ebebf ", auth={})
    assert conn["conn"].statements[-1][1] == ["0901bacc804ebebf.pdf"]


@pytest.mark.parametrize("bad", ["x'; drop table t;--", "a/b", "a.pdf", "a b", "%", "  "])
def test_rejects_odd_ids(conn, bad):
    with pytest.raises(HTTPException) as e:
        m.get_chunks(bad, auth={})
    assert e.value.status_code == 400
    assert conn["conn"].statements == []


def test_truncates_past_cap(conn, monkeypatch):
    monkeypatch.setattr(m, "MAX_CHUNKS", 3)
    conn["conn"] = FakeConn([row(i) for i in range(4)])
    out = m.get_chunks("abc", auth={})
    assert out["count"] == 3 and out["truncated"] is True
    assert "LIMIT 4" in conn["conn"].statements[-1][0]


def test_counts_ingestions_and_drops_null_types(conn):
    conn["conn"] = FakeConn([row(0, "d1", types=("text", None)), row(0, "d2")])
    out = m.get_chunks("abc", auth={})
    assert out["ingestions"] == 2
    assert out["chunks"][0]["CONTENT_TYPES"] == ["text"]


def test_timeout_is_504_and_closes(conn):
    conn["conn"] = FakeConn(fail=psycopg2.errors.QueryCanceled("canceling statement due to statement timeout"))
    with pytest.raises(HTTPException) as e:
        m.get_chunks("abc", auth={})
    assert e.value.status_code == 504
    assert conn["conn"].closed


def test_other_errors_are_500_without_detail_leak(conn):
    conn["conn"] = FakeConn(fail=RuntimeError("password=secret"))
    with pytest.raises(HTTPException) as e:
        m.get_chunks("abc", auth={})
    assert e.value.status_code == 500
    assert "secret" not in e.value.detail
    assert conn["conn"].closed


def test_busy_when_all_slots_taken(conn, monkeypatch):
    slots = m.threading.BoundedSemaphore(1)
    slots.acquire()
    monkeypatch.setattr(m, "_chunk_slots", slots)
    real_acquire = slots.acquire
    monkeypatch.setattr(slots, "acquire", lambda timeout=None: real_acquire(timeout=0.01))
    with pytest.raises(HTTPException) as e:
        m.get_chunks("abc", auth={})
    assert e.value.status_code == 503


def test_chunks_table_from_config(monkeypatch):
    monkeypatch.setattr(m, "_state", dict(m._state))
    monkeypatch.setattr(m, "_config", m._config)
    m.set_immbot_dependencies({"immbot_chunks_table": "other_schema.other_chunks"})
    assert m._state["chunks_table"] == "other_schema.other_chunks"
    m.set_immbot_dependencies({"immbot_chunks_table": "bad; drop"})
    assert m._state["chunks_table"] == m.DEFAULT_CHUNKS_TABLE


def test_chunked_ids_probe_the_index_per_document(conn, monkeypatch):
    class IdsConn(FakeConn):
        def cursor(self):
            c = FakeCursor(self)
            c.fetchall = lambda: [("d1",), ("d2",)]
            return c

    conn["conn"] = IdsConn()
    monkeypatch.setattr(m, "_config", {"immbot_chunk_flags_timeout_seconds": 30})
    assert m._chunked_ids() == ["d1", "d2"]
    timeout_sql, sql = conn["conn"].statements[0][0], conn["conn"].statements[1][0]
    assert timeout_sql == "SET LOCAL statement_timeout = 30000"
    assert "SELECT DISTINCT r_object_id" in sql
    assert f"WHERE EXISTS (SELECT 1 FROM {m._state['chunks_table']} c WHERE c.file_name = m.r_object_id || '.pdf')" in sql
    assert "chunk_vector" not in sql and "chunk_text" not in sql
    assert conn["conn"].closed
