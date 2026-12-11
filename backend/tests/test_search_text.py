"""Search boxes take % and _ as plain text, and the filter lists on Q! and
FDA follow the search boxes the same way the table does. Postgres isn't
reachable in tests, so the SQL runs on DuckDB."""
import re
from urllib.parse import urlencode

import pytest
from starlette.requests import Request

from like_search import contains, like_escape

duckdb = pytest.importorskip("duckdb")


def test_escape():
    assert like_escape("10%") == "10\\%"
    assert like_escape("A_B") == "A\\_B"
    assert like_escape("C:\\x") == "C:\\\\x"
    assert contains("a%b") == "%a\\%b%"


def on_duckdb(monkeypatch, module, con):
    # psycopg %s -> ?, and Postgres's default LIKE escape is backslash, DuckDB has none
    def run(sql, params=None):
        sql = sql.replace("%s", "?").replace("%%", "%")
        sql = re.sub(r"ILIKE \?", r"ILIKE ? ESCAPE '\\'", sql)
        cur = con.execute(sql, params or [])
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]

    monkeypatch.setattr(module, "_run", run)


@pytest.fixture
def haq_db(monkeypatch):
    import haq
    con = duckdb.connect()
    cols = haq.FILTERABLE_COLUMNS + ["question", "answer", "question_number"]
    con.execute("CREATE TABLE t (" + ", ".join(f'"{c}" VARCHAR' for c in cols) + ")")
    rows = [("A", "dose 10% up"), ("B", "dose 100 up"), ("C", "A_B"), ("D", "AxB")]
    for outcome, question in rows:
        row = {c: "x" for c in cols} | {"outcome": outcome, "question": question}
        con.execute(f"INSERT INTO t VALUES ({', '.join('?' * len(cols))})", list(row.values()))
    monkeypatch.setattr(haq, "TABLE", "t")
    on_duckdb(monkeypatch, haq, con)
    return haq


def _outcomes(haq, **search):
    out = haq.haq_facets(filters=None, question=search.get("question"), answer=None, question_number=None)
    return sorted(r["value"] for r in out["outcome"])


def test_haq_list_follows_question_search(haq_db):
    assert _outcomes(haq_db) == ["A", "B", "C", "D"]
    assert _outcomes(haq_db, question="dose") == ["A", "B"]


def test_haq_percent_and_underscore_are_plain_text(haq_db):
    assert _outcomes(haq_db, question="10%") == ["A"]
    assert _outcomes(haq_db, question="A_B") == ["C"]


def _req(**q):
    return Request({"type": "http", "query_string": urlencode(q).encode(), "headers": []})


@pytest.fixture
def facility_db(monkeypatch):
    import fda
    con = duckdb.connect()
    con.execute("CREATE TABLE t (status VARCHAR, placebo_label VARCHAR, responsibility VARCHAR, mime_type VARCHAR, "
                "facility_name VARCHAR, address_full VARCHAR, file_name VARCHAR, doc_sha256 VARCHAR, "
                "nas_path VARCHAR, raw_content VARCHAR, address_json JSON)")
    con.execute("""INSERT INTO t VALUES
        ('OK', 'n', 'r', 'pdf', 'Plant_1', '', 'a.pdf', 'aa11', '', '', '{"city": "Ghent", "state": "VOV"}'),
        ('OK', 'n', 'r', 'pdf', 'Plantx1', '', 'b.pdf', 'bb22', '', '', '{"city": "Cork", "state": "CO"}'),
        ('NEW', 'n', 'r', 'pdf', 'Other', '', 'c.pdf', 'cc33', '', '', '{"city": "Leiden", "state": "ZH"}')""")
    monkeypatch.setattr(fda, "FACILITY_TABLE", "t")
    on_duckdb(monkeypatch, fda, con)
    return fda


def test_fda_facility_lists_follow_every_search_box(facility_db):
    def lists(**q):
        out = facility_db.fda_facility_facets(_req(**q), filters=None)
        return sorted(r["value"] for r in out["status"]), sorted(r["value"] for r in out["city"])

    assert lists() == (["NEW", "OK"], ["CORK", "GHENT", "LEIDEN"])
    assert lists(search_facility_name="plant") == (["OK"], ["CORK", "GHENT"])
    assert lists(search_facility_name="Plant_1") == (["OK"], ["GHENT"])
    assert lists(search_doc_sha256="cc3") == (["NEW"], ["LEIDEN"])
