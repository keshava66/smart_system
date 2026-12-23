"""IT Checks report endpoints: what the page gets back when Snowflake has
nothing, or fails. A driver error can carry SQL and object names, so it goes
to the log, never to the browser."""
import contextlib
import importlib.util
import json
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


# ------------------------------------------------------- HAQ / Lift re-validate

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def it_config(monkeypatch, tmp_path, **sections):
    """CONFIG with it_validation.<id>.config_path files holding the given sections."""
    it = {"script_path": os.path.join(REPO, "DQ_IT_Validation", "Src_to_Trgt_Validation_Script.py")}
    for sid, section in sections.items():
        p = tmp_path / f"{sid}.json"
        p.write_text(json.dumps(section))
        it[sid] = {"config_path": str(p)}
    monkeypatch.setattr(A, "CONFIG", {"it_validation": it})


def test_haq_and_lift_route_to_their_validation_config(monkeypatch, tmp_path):
    it_config(monkeypatch, tmp_path,
              haq={"mariadb": {"user": "u", "password": "p", "jdbc_url": "jdbc:mariadb://haqdb:3307/HAQ?useSSL=true"},
                   "snowflake": {"user": "HAQ_SF"}},
              lift={"sqlserver": {"user": "svc", "password": "p", "domain": "NA",
                                  "jdbc_url": "jdbc:sqlserver://liftdb:1433;databaseName=LIFT"},
                    "snowflake": {"user": "LIFT_SF"}})
    haq = A._it_source_side("HAQ_PROD", "HAQ")
    assert haq.label == "MariaDB" and haq.c.dsn == "haqdb:3307" and haq.c.schema == "HAQ" and haq.c.use_ssl
    lift = A._it_source_side("LIFT_PROD", "dbo")
    assert lift.label == "SQL Server" and lift.c.opts["database"] == "LIFT" and lift.c._login_name() == "NA\\svc"
    assert A._it_source_side("INSIGHT7_PROD", "MGR") is None   # Oracle path, unchanged
    assert haq.snowflake is None and lift.snowflake == {"user": "LIFT_SF"}   # only Lift brings its own Snowflake login


def test_haq_without_a_config_is_a_clear_503(monkeypatch, tmp_path):
    it_config(monkeypatch, tmp_path)
    with pytest.raises(A.HTTPException) as e:
        A._it_source_side("HAQ_PROD", "HAQ")
    assert e.value.status_code == 503 and "it_validation.haq.config_path" in e.value.detail


def test_connections_list_names_haq_and_lift_when_configured(client, monkeypatch, tmp_path):
    it_config(monkeypatch, tmp_path, haq={"mariadb": {}})
    assert client.get("/dq/oracle_connections").json()["sources"] == ["HAQ"]


def test_revalidate_a_mariadb_table_end_to_end(monkeypatch):
    """The real comparison, with sqlite standing in for MariaDB (through the same cursor wrapper)
    and for Snowflake. One row is missing in Snowflake: CRITICAL, counted on both sides."""
    import sqlite3
    spec = importlib.util.spec_from_file_location("sc_test", os.path.join(REPO, "DQ_IT_Validation", "source_connectors.py"))
    sc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sc)

    def db(schema, rows):
        c = sqlite3.connect(":memory:", check_same_thread=False)
        c.execute(f'ATTACH ":memory:" AS "{schema}"')
        c.execute(f'CREATE TABLE "{schema}"."ORDERS" ("ID" INTEGER NOT NULL, "NAME" TEXT)')
        c.executemany(f'INSERT INTO "{schema}"."ORDERS" VALUES (?, ?)', rows)
        return c

    src = db("HAQ", [(1, "a"), (2, "b"), (3, None)])
    sf = db("SC", [(1, "a"), (2, "b")])

    class Raw:   # pymysql takes execute(sql, None); sqlite wants ()
        def cursor(self):
            cur = src.cursor()
            return type("C", (), {"execute": lambda _, sql, p=None: cur.execute(sql, p or ()),
                                   "fetchone": lambda _: cur.fetchone(), "fetchall": lambda _: cur.fetchall(),
                                   "description": property(lambda _: cur.description), "close": lambda _: cur.close()})()

    class Maria:   # the connector's own get_columns reads information_schema, which sqlite lacks
        conn = sc._MariaConn(Raw())
        def get_columns(self, table):
            return [{"name": r[1], "type": r[2], "nullable": not r[3]} for r in src.execute(f'PRAGMA "HAQ".table_info("{table}")')]
        def get_constraints(self, table):
            return {"primary_keys": [], "unique_constraints": [], "check_constraints": [], "not_null_columns": ["ID"], "foreign_keys": []}

    class SfCur:
        def execute(self, sql, params=None, **kw):
            if sql.startswith(("ALTER SESSION", "SHOW")):
                self.rows = []
                if sql.startswith("SHOW"):
                    raise RuntimeError("no SHOW in sqlite")
            elif "INFORMATION_SCHEMA.TABLES" in sql:
                self.rows = [(None,)]
            elif sql.startswith("DESCRIBE"):
                self.rows = [("ID", "NUMBER", "COLUMN", "N", None, "N", "N"), ("NAME", "VARCHAR", "COLUMN", "Y", None, "N", "N")]
            else:
                self.rows = sf.execute(sql.replace('"SF"."SC".', '"SC".')).fetchall()
        def fetchone(self):
            return self.rows[0] if self.rows else None
        def fetchall(self):
            return self.rows
        def close(self):
            pass

    class SfConn:
        def cursor(self):
            return SfCur()

    monkeypatch.setattr(A, "CONFIG", {"validation": {}})
    r = A.validate_single_table_logic(A._ConnectorSide(Maria(), "MariaDB"), SfConn(), {
        "table_name": "ORDERS", "source_schema": "HAQ", "target_database": "SF", "target_schema": "SC",
        "snowflake_table": "ORDERS", "pipeline_name": "p"}, None, timeout=30)
    assert r["source_type"] == "MariaDB"
    assert r["status"] == "CRITICAL", r.get("error")
    assert r["row_counts"] == {"source": 3, "snowflake": 2, "match": False}
    assert r["data_quality"]["source_nulls"] == 1 and r["data_quality"]["snowflake_nulls"] == 0
    assert r["column_analysis"]["common_columns"] == 2


def test_lift_revalidate_uses_the_lift_configs_snowflake_login(client, monkeypatch):
    """The app's own Snowflake login reads the reports; it may not see RID_PROD.LIFT_CORE at all,
    which showed up as 'does not exist in Snowflake'. HAQ / Lift use their config's login."""
    sf_section = {"user": "SA-PRD-RDH-PROD", "role": ["ITS_APP_PROD_RDDW_RID_DEVELOPERS"]}
    conn = type("C", (), {"dsn": "liftdb:1433", "connect": lambda self: True, "disconnect": lambda self: None})()
    asked = []
    monkeypatch.setattr(A, "_it_source_side", lambda key, schema, database='': asked.append(database)
                        or A._ConnectorSide(conn, "SQL Server", sf_section))
    monkeypatch.setattr(A, "_pipeline_transformations", lambda name: {})
    opened, closed, used = [], [], []

    class Sf:
        def close(self):
            closed.append(1)
    monkeypatch.setattr(A, "_snowflake_from", lambda sf: opened.append(sf) or Sf())

    def logic(side, sf_conn, *a):
        used.append(sf_conn)
        return {"status": "PASSED", "validation_time": 1}
    monkeypatch.setattr(A, "validate_single_table_logic", logic)
    monkeypatch.setattr(A.it_report_pool, "connection", lambda: pytest.fail("used the report login"))
    r = client.post("/dq/validate_single_table", json={
        "pipeline_name": "p", "table_name": "intake_date_tracking", "source_schema": "dbo", "target_database": "RID_PROD",
        "target_schema": "LIFT_CORE", "snowflake_table": "INTAKE_DATE_TRACKING", "source_db": "Lift_PROD"})
    assert r.status_code == 200, r.text
    assert opened == [sf_section] and isinstance(used[0], Sf) and closed == [1]
    assert asked == [""]   # no database recorded for the table: the config's


def test_merged_report_tags_each_table_with_its_source_database():
    run = {"pipeline_results": [{"pipeline_name": "p", "source_schema": "dbo", "source_database": "LIFT_INTAKE",
                                 "validation_results": {"table_validations": [{"table_name": "T"}]}}]}
    merged = A._merge_reports([(json.dumps(run), None, None, "LIFT_PROD")])
    t = merged["pipeline_results"][0]["validation_results"]["table_validations"][0]
    assert t["_source_database"] == "LIFT_INTAKE" and t["_source_schema"] == "dbo"


def test_merged_report_keeps_a_tables_own_database():
    run = {"pipeline_results": [{"pipeline_name": "p", "source_schema": "dbo", "source_database": "LIFT",
                                 "validation_results": {"table_validations": [
                                     {"table_name": "T"}, {"table_name": "U", "source_database": "LIFT_INTAKE"}]}}]}
    merged = A._merge_reports([(json.dumps(run), None, None, "LIFT_PROD")])
    tv = merged["pipeline_results"][0]["validation_results"]["table_validations"]
    assert [t["_source_database"] for t in tv] == ["LIFT", "LIFT_INTAKE"]


def test_lift_revalidate_opens_the_database_the_run_read_the_table_from(monkeypatch, tmp_path):
    sql = {"user": "svc", "password": "p", "jdbc_url": "jdbc:sqlserver://liftdb:1433;databaseName=LIFT"}
    it_config(monkeypatch, tmp_path, lift={"sqlserver": {**sql, "databases": ["LIFT", "LIFT_INTAKE"]}})
    assert A._it_source_side("LIFT_PROD", "dbo", "lift_intake").c.opts["database"] == "lift_intake"
    assert A._it_source_side("LIFT_PROD", "dbo").c.opts["database"] == "LIFT"
    with pytest.raises(A.HTTPException) as e:
        A._it_source_side("LIFT_PROD", "dbo", "MASTER")   # not one of the config's databases
    assert e.value.status_code == 400 and "MASTER" in e.value.detail
    it_config(monkeypatch, tmp_path, lift={"sqlserver": sql})   # no list: whatever the run recorded
    assert A._it_source_side("LIFT_PROD", "dbo", "LIFT_INTAKE").c.opts["database"] == "LIFT_INTAKE"


def test_a_database_name_that_isnt_one_is_refused(monkeypatch, tmp_path):
    it_config(monkeypatch, tmp_path, lift={"sqlserver": {"user": "svc", "password": "p",
                                                         "jdbc_url": "jdbc:sqlserver://liftdb:1433;databaseName=LIFT"}})
    with pytest.raises(A.HTTPException) as e:
        A._it_source_side("LIFT_PROD", "dbo", "LIFT]; DROP")
    assert e.value.status_code == 400


def test_oracle_revalidate_ignores_the_service_name_it_is_sent(client, monkeypatch):
    """Oracle tables carry their service name (orcl.its.jnj.com) as source_database; only SQL Server uses it."""
    seen = []
    monkeypatch.setattr(A, "get_oracle_config", lambda key: seen.append(key) or {"dsn": "orahost:1521/orcl.its.jnj.com"})
    monkeypatch.setattr(A, "create_oracle_connection", lambda cfg: (_ for _ in ()).throw(ConnectionError("no db here")))
    r = client.post("/dq/validate_single_table", json={
        "pipeline_name": "p", "table_name": "T", "source_schema": "MGR", "target_database": "D",
        "target_schema": "S", "snowflake_table": "T", "source_db": "INSIGHT7", "source_database": "orcl.its.jnj.com"})
    assert seen == ["INSIGHT7"] and r.status_code == 502, r.text   # past the name checks, on to the Oracle connection


def test_run_list_marks_pipeline_studio_saves(client, monkeypatch):
    from datetime import datetime
    when = datetime(2026, 12, 21, 16, 0)
    pool_answering(monkeypatch, [(when, when, "LIFT", 3, "pipeline_validation", "RND_RID_Lift_Views"),
                                 (when, when, "LIFT", 240, None, None)])
    runs = client.get("/dq/validation_report_dates").json()["runs"]
    assert [(r["studio"], r["pipeline"], r["tables"]) for r in runs] == [(True, "RND_RID_Lift_Views", 3), (False, None, 240)]
