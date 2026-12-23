"""Every pipeline in a saved validation run says where it ran: StreamSets pipeline id, source server, database and
schema, Snowflake database and schema - also when it failed, and also for pipelines the portal couldn't read from
StreamSets. The run records where its pipeline list came from. No databases: pools and Snowflake are stand-ins."""
import copy
import importlib.util
import json
import os
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IT_DIR = os.path.join(REPO, "DQ_IT_Validation")
sys.path.insert(0, os.path.join(REPO, "backend"))

from test_it_validation_plan import CONFIG, pools   # noqa: E402  (same stand-ins as the review tests)

PID = "ce79a81a-ddfa-472e-88bf-50fb24dbba4b:its.jnj.com"
WHERE = {"pipeline_id": PID, "source_server": "orahost:1521", "source_database": "QNA3213C", "source_schema": "MGR",
         "snowflake_database": "DEV_RAW", "snowflake_schema": "INSIGHTS7_MGR_CORE"}


@pytest.fixture
def script(monkeypatch):
    sys.path.insert(0, IT_DIR)
    spec = importlib.util.spec_from_file_location("it_script_identity", os.path.join(IT_DIR, "Src_to_Trgt_Validation_Script.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setitem(sys.modules, spec.name, mod)   # main() looks itself up there
    monkeypatch.setattr(mod.OracleConnector, "connect", lambda self: True)
    monkeypatch.setattr(mod.OracleConnector, "get_all_tables", lambda self: ["ALERT"])
    return mod


@pytest.fixture
def pipeline():
    with open(os.path.join(IT_DIR, "INSIGHTS_REPORT_DEV.json"), encoding="utf-8") as f:
        return json.load(f)[0]


class Validator:
    def __init__(self, *a, **kw):
        pass

    def validate_all_tables(self):
        pass

    def get_results(self):
        return {"summary": {"total_validations": 1, "passed": 1, "critical": 0, "warnings": 0, "errors": 0,
                            "not_found": 0, "faulty": 0}, "faulty_tables": [], "table_validations": []}


# ------------------------------------------------------------------ where the source is

@pytest.mark.parametrize("dsn, server", [
    ("orahost:1521/SVC", "orahost:1521"),
    ("//orahost:1521/SVC?x=1", "orahost:1521"),
    ("orahost:1521:SID", "orahost:1521"),
    ("orahost/SVC", "orahost"),
    ("scott/tiger@orahost:1521/SVC", "orahost:1521"),             # the login never ends up in the report
    ("jdbc:oracle:thin:@orahost:1521/SVC", "orahost:1521"),
    ("(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=ora1.x.com)(PORT=1522))(CONNECT_DATA=(SERVICE_NAME=S)))", "ora1.x.com:1522"),
    ("PRODDB", "PRODDB"),                                           # a TNS alias
    ("", ""),
])
def test_oracle_server_name(script, dsn, server):
    assert script.oracle_server_name(dsn) == server


def test_sql_server_and_mariadb_connectors_say_their_database_and_server(script):
    import source_connectors as sc
    ss = type("SS", (sc.sqlserver_connector(script),), {"opts": {"host": "opcits", "port": 1433, "instance": None, "database": "LIFT"}})
    assert (ss.database_name("opcits:1433", "dbo"), ss.server_name("opcits:1433")) == ("LIFT", "opcits:1433")
    named = type("SS", (ss,), {"opts": {"host": "opcits", "port": 1500, "instance": "INST1", "database": None}})
    assert (named.database_name("x", "dbo"), named.server_name("x")) == ("", "opcits\\INST1:1500")
    maria = sc._mariadb_connector(script)
    assert (maria.database_name("haqhost:3306", "HAQ"), maria.server_name("haqhost:3306")) == ("HAQ", "haqhost:3306")


def test_pipeline_studio_reads_the_database_from_the_connector_it_swapped_in(script, pipeline, monkeypatch):
    """Pipeline Studio calls the script with no `source` after swapping OracleConnector for the SQL Server one:
    the source database must come from that connector, not from Oracle's DSN rules (it used to come out empty)."""
    import source_connectors as sc
    ss = type("SS", (sc.sqlserver_connector(script),), {"opts": {"host": "opcits", "port": 1433, "database": "LIFT"}})
    monkeypatch.setattr(script, "OracleConnector", ss)
    ctx = script.resolve_pipeline(copy.deepcopy(pipeline), {**CONFIG, "oracle": {**CONFIG["oracle"], "dsn": "opcits:1433"}}, 1)
    assert (ctx["source_database"], ctx["source_server"]) == ("LIFT", "opcits:1433")


# ------------------------------------------------------------------ every result says where it ran

def test_success_and_review_results_carry_where_they_ran(script, pipeline, monkeypatch):
    pools(monkeypatch, script, ["ALERT"], ["RDH_INSIGHTS7_MGR_ALERT"])
    monkeypatch.setattr(script, "DataValidator", Validator)
    ok = script.validate_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert ok["status"] == "SUCCESS" and ok["source_type"] == "Oracle"
    assert {k: ok[k] for k in WHERE} == WHERE
    plan = script.plan_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert plan["status"] == "READY" and {k: plan[k] for k in WHERE} == WHERE


def test_failures_after_setup_keep_everything_known(script, pipeline, monkeypatch):
    pools(monkeypatch, script, [], [])   # no source tables
    bad = script.plan_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert bad["status"] == "ERROR" and {k: bad[k] for k in WHERE} == WHERE

    pools(monkeypatch, script, ["ALERT"], [])

    class Boom(Validator):
        def validate_all_tables(self):
            raise RuntimeError("lost the source")
    monkeypatch.setattr(script, "DataValidator", Boom)
    bad = script.validate_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert bad["status"] == "ERROR" and bad["error"] == "lost the source" and {k: bad[k] for k in WHERE} == WHERE


def test_connection_failures_keep_everything_known(script, pipeline, monkeypatch):
    class NoConn:
        def get_connection(self, *a):
            return None

        def close_all(self, force_skip_disconnect=False):
            pass
    monkeypatch.setattr(script, "open_pools", lambda ctx: (NoConn(), NoConn()))
    bad = script.validate_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert bad["status"] == "ERROR" and "connection" in bad["error"] and {k: bad[k] for k in WHERE} == WHERE


def test_early_failures_still_name_the_pipeline_id(script, pipeline):
    broken = copy.deepcopy(pipeline)
    broken["pipeline_flow"]["targets"] = []   # no Snowflake target: the table-list settings are missing
    bad = script.validate_single_pipeline(broken, CONFIG, 1)
    assert bad["status"] == "ERROR" and bad["pipeline_id"] == PID and bad["source_schema"] == "MGR"
    assert bad["error"] == "Can't find the Snowflake database and Snowflake schema in this pipeline."

    class Refuses:
        kind, label = "sqlserver", "SQL Server"

        def prepare(self, p, cfg):
            return {"error": "No SQL Server login"}
    bad = script.validate_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1, Refuses())
    assert bad == {"pipeline_name": pipeline["pipeline_name"], "pipeline_number": pipeline["pipeline_number"], "status": "ERROR",
                   "error": "No SQL Server login", "source_type": "SQL Server", "pipeline_id": PID, "validation_results": None}


# ------------------------------------------------------------------ pipelines the portal couldn't read

SOURCE = {"kind": "streamsets", "selection": "RND_RID_Lift_*", "matched": 3, "extracted": 1,
          "not_extracted": [{"id": "b:x", "name": "Lift_B", "reason": "401 Unauthorized"},
                            {"id": "c:x", "name": "Lift_C", "reason": "Pipeline not found"}]}


def test_review_lists_pipelines_that_couldnt_be_read(script, pipeline, monkeypatch, tmp_path):
    pools(monkeypatch, script, ["ALERT"], ["RDH_INSIGHTS7_MGR_ALERT"])
    out = tmp_path / "plan.json"
    script.write_plan(str(out), [pipeline], CONFIG, None, SOURCE)
    plans = json.loads(out.read_text())["pipelines"]
    assert [(p["pipeline_name"], p["status"], p["pipeline_number"]) for p in plans] == [
        (pipeline["pipeline_name"], "READY", pipeline["pipeline_number"]), ("Lift_B", "ERROR", 2), ("Lift_C", "ERROR", 3)]
    assert plans[1]["error"] == "Couldn't read it from StreamSets: 401 Unauthorized" and plans[1]["pipeline_id"] == "b:x"


def _main(script, monkeypatch, tmp_path, pipeline, extra_args):
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps({**CONFIG, "validation": {"database_name": "INSIGHT7"}}))
    rep = tmp_path / "report.json"
    rep.write_text(json.dumps([pipeline]))
    saved = {}
    monkeypatch.setattr(script, "load_snowflake_config", lambda c: {"account": "a"})
    monkeypatch.setattr(script, "load_snowflake_save_config", lambda c: {"account": "a", "database": "D"})
    monkeypatch.setattr(script, "validate_single_pipeline", lambda p, c, i, s=None: {
        "pipeline_name": p["pipeline_name"], "pipeline_number": i, "status": "SUCCESS", "source_type": "Oracle", **WHERE,
        "validation_results": Validator().get_results()})
    monkeypatch.setattr(script, "save_report_to_snowflake",
                        lambda report, sf, db, core_table=None: saved.update(report=report, db=db, core_table=core_table))
    monkeypatch.setattr(sys, "argv", ["script", "--config", str(cfg), "--report", str(rep), *extra_args])
    try:
        script.main()
    except SystemExit as e:
        assert not e.code
    _main.saved = saved
    return saved["report"]


def test_a_run_saves_every_pipeline_it_was_meant_to_cover(script, pipeline, monkeypatch, tmp_path):
    src = tmp_path / "source.json"
    src.write_text(json.dumps(SOURCE))
    report = _main(script, monkeypatch, tmp_path, pipeline, ["--pipeline-source", str(src)])
    results = report["pipeline_results"]
    assert [(r["pipeline_name"], r["status"]) for r in results] == [
        (pipeline["pipeline_name"], "SUCCESS"), ("Lift_B", "ERROR"), ("Lift_C", "ERROR")]
    assert results[2]["pipeline_id"] == "c:x" and results[2]["error"] == "Couldn't read it from StreamSets: Pipeline not found"
    meta = report["report_metadata"]
    assert meta["pipeline_source"] == SOURCE and meta["source_report"] is None and meta["total_pipelines"] == 3
    assert report["overall_summary"]["failed_pipelines"] == 2   # so the run goes to staging only, like any failed pipeline


def test_a_run_from_a_report_file_says_so(script, pipeline, monkeypatch, tmp_path):
    report = _main(script, monkeypatch, tmp_path, pipeline, [])
    meta = report["report_metadata"]
    assert meta["pipeline_source"] == {"kind": "file", "path": str(tmp_path / "report.json")}
    assert meta["source_report"] == str(tmp_path / "report.json") and meta["total_pipelines"] == 1
    assert {k: report["pipeline_results"][0][k] for k in WHERE} == WHERE


def test_a_run_writes_to_the_core_table_it_is_given(script, pipeline, monkeypatch, tmp_path):
    _main(script, monkeypatch, tmp_path, pipeline, ["--core-table", "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"])
    assert _main.saved["core_table"] == "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"
    _main(script, monkeypatch, tmp_path, pipeline, [])
    assert _main.saved["core_table"] is None   # the script's own default


def test_a_bad_core_table_stops_the_run_before_it_starts(script, pipeline, monkeypatch, tmp_path, capsys):
    ran = []
    monkeypatch.setattr(script, "validate_single_pipeline", lambda *a, **k: ran.append(1))
    monkeypatch.setattr(sys, "argv", ["script", "--config", "x.json", "--core-table", "T; DROP TABLE X"])
    with pytest.raises(SystemExit) as e:
        script.main()
    assert e.value.code == 1 and not ran and "isn't a table name" in capsys.readouterr().out


def test_a_broken_pipeline_source_file_stops_the_run(script, pipeline, monkeypatch, tmp_path):
    bad = tmp_path / "bad.json"
    bad.write_text("[1, 2]")
    monkeypatch.setattr(sys, "argv", ["script", "--config", "x", "--pipeline-source", str(bad)])
    with pytest.raises(SystemExit) as e:
        script.main()
    assert e.value.code == 1


# ------------------------------------------------------------------ the portal

def test_it_checks_tags_every_table_with_where_it_ran():
    os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
    import app as A
    run = {"pipeline_results": [{"pipeline_name": "P", "source_schema": "MGR", "source_database": "QNA", "source_server": "ora:1521",
                                 "pipeline_id": "id:x", "snowflake_database": "D", "snowflake_schema": "S",
                                 "validation_results": {"table_validations": [{"table_name": "T"}]}}]}
    old = {"pipeline_results": [{"pipeline_name": "P", "source_schema": "MGR", "validation_results": {"table_validations": [
        {"table_name": "U"}]}}]}   # a run from before these were saved
    merged = A._merge_reports([(json.dumps(run), None, None, "INSIGHT7"), (json.dumps(old), None, None, "INSIGHT7")])
    t, u = merged["pipeline_results"][0]["validation_results"]["table_validations"]
    assert (t["_source_server"], t["_pipeline_id"]) == ("ora:1521", "id:x")
    assert (u["_source_server"], u["_pipeline_id"]) == ("", "")


def test_pipeline_studio_reports_say_the_pipeline_came_from_streamsets(script):
    import pipeline_validation as pv
    ok = {"pipeline_name": "P", "pipeline_id": "id:x", "status": "SUCCESS", "validation_results": Validator().get_results()}
    meta = pv._consolidated(script, [ok], 3.2)["report_metadata"]
    assert meta["source_report"] is None and meta["generated_by"] == "pipeline_validation"
    assert meta["pipeline_source"] == {"kind": "streamsets", "selection": "Pipeline Studio", "matched": 1, "extracted": 1,
                                       "pipelines": [{"id": "id:x", "name": "P"}], "not_extracted": []}


# ------------------------------------------------------------------ Lift: a table read from the other database

def test_a_table_read_from_another_database_says_so_in_results_and_review(script, pipeline, monkeypatch):
    import source_connectors as sc
    ss = type("SS", (sc.sqlserver_connector(script),), {"opts": {"host": "opcits", "port": 1433, "database": "LIFT",
                                                                    "table_db": {"ALERT": "LIFT_INTAKE"}}})
    monkeypatch.setattr(script, "OracleConnector", ss)
    cfg = {**CONFIG, "oracle": {**CONFIG["oracle"], "dsn": "opcits:1433"}}
    pools(monkeypatch, script, ["ALERT"], ["RDH_INSIGHTS7_MGR_ALERT"])

    class Two(Validator):
        def get_results(self):
            r = super().get_results()
            r["table_validations"] = [{"table_name": "ALERT"}, {"table_name": "OTHER"}]
            return r
    monkeypatch.setattr(script, "DataValidator", Two)
    ok = script.validate_single_pipeline(copy.deepcopy(pipeline), cfg, 1)
    assert ok["source_database"] == "LIFT"
    tv = ok["validation_results"]["table_validations"]
    assert tv[0]["source_database"] == "LIFT_INTAKE" and "source_database" not in tv[1]
    plan = script.plan_single_pipeline(copy.deepcopy(pipeline), cfg, 1)
    row = next(t for t in plan["tables"] if t["source"].upper() == "ALERT")
    assert row["in_source"] is True and row["source_database"] == "LIFT_INTAKE"


def test_source_queries_name_a_table_in_another_database_in_full(script):
    plain = type("C", (), {"schema": "MGR"})()
    assert script.source_table_ref(plain, "ALERT") == '"MGR"."ALERT"'
    lift = type("C", (), {"schema": "dbo", "table_ref": lambda self, t: f'"LIFT_INTAKE"."dbo"."{t}"'})()
    assert script.source_table_ref(lift, "ALERT") == '"LIFT_INTAKE"."dbo"."ALERT"'
    assert script.table_home(object, "ALERT", "LIFT") is None   # Oracle / MariaDB: no such thing


# ------------------------------------------------------------------ nothing is called found that wasn't looked up

def test_a_placeholder_is_not_used_as_a_database_name(script, pipeline, monkeypatch):
    pools(monkeypatch, script, ["ALERT"], ["RDH_INSIGHTS7_MGR_ALERT"])
    for t in pipeline["pipeline_flow"]["targets"]:
        if t["technology"] == "Snowflake":
            t["configuration"]["Database"] = "${Snowflake_RID_Database} (unable to resolve)"
    pipeline["_unread"] = "couldn't sign in to Data Collector sdc1 (untrusted host key)"
    for call in (script.plan_single_pipeline, script.validate_single_pipeline):
        r = call(copy.deepcopy(pipeline), CONFIG, 1)
        assert r["status"] == "ERROR"
        assert r["error"] == ("Can't read the Snowflake database of this pipeline. It comes from parameter Snowflake_RID_Database, kept in "
                              "parameters/RID/BT/Snowflake_QA_Raw/Snowflake_RID_Database.txt on a Data Collector. "
                              "Reason: couldn't sign in to Data Collector sdc1 (untrusted host key).")


def test_tables_that_could_not_be_listed_say_so(script, pipeline, monkeypatch):
    pools(monkeypatch, script, ["ALERT"], [])
    monkeypatch.setattr(script, "_source_table_names", lambda pool: None)
    pipeline["_notes"] = ["Snowflake database DEV_RAW comes from the saved report file"]

    class NoRights:
        conn = type("C", (), {"cursor": lambda self: (_ for _ in ()).throw(RuntimeError("not authorized"))})()

        def ensure_connected(self):
            return True
    snow = type("P", (), {"get_connection": lambda s, *a: NoRights(), "return_connection": lambda s, *a: None,
                          "close_all": lambda s, **k: None})()
    opened = script.open_pools
    monkeypatch.setattr(script, "open_pools", lambda ctx: (opened(ctx)[0], snow))
    plan = script.plan_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert plan["status"] == "READY" and [(t["in_source"], t["in_snowflake"]) for t in plan["tables"]] == [(None, None)]
    assert plan["notes"] == [
        "Snowflake database DEV_RAW comes from the saved report file",
        "Couldn't list the tables in Snowflake DEV_RAW.INSIGHTS7_MGR_CORE, so none of them are checked. Reason: not authorized",
        "Couldn't list the tables in Oracle, so none of them are checked there."]
