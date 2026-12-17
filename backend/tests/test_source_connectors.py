"""DQ_IT_Validation/source_connectors.py: the one copy of the MariaDB / SQL Server source code, used by
the IT Checks run (Source), IT Checks re-validate and Pipeline Studio (prepare_sqlserver / prepare_mariadb).
No database: discovery talks to stand-in connectors."""
import copy
import importlib.util
import json
import os
import types

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IT_DIR = os.path.join(REPO, "DQ_IT_Validation")


@pytest.fixture(scope="module")
def sc():
    spec = importlib.util.spec_from_file_location("sc_under_test", os.path.join(IT_DIR, "source_connectors.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Base:
    """The bits of the script's OracleConnector the connectors build on."""
    def __init__(self, user, password, dsn, schema):
        self.user, self.password, self.dsn, self.schema, self.conn = user, password, dsn, schema, None

    def ensure_connected(self):
        return self.conn is not None or self.connect()

    def disconnect(self):
        self.conn = None


V = types.SimpleNamespace(OracleConnector=_Base, print_safe=print, log_detailed_error=lambda *a, **k: None)


@pytest.fixture
def oracle_pipeline():
    with open(os.path.join(IT_DIR, "INSIGHTS_REPORT_DEV.json"), encoding="utf-8") as f:
        return json.load(f)[0]


def haq_pipeline(p):
    p = copy.deepcopy(p)
    s = p["pipeline_flow"]["sources"][0]["configuration"]
    s["Connection String"] = "jdbc:mariadb://haqhost:3306/HAQ?useSSL=true"
    tc = json.loads(s["Tableconfigs"])
    tc[0].update(schema="", tablePatternList=["ALERT", "USERS"])
    s["Tableconfigs"] = json.dumps(tc)
    p["pipeline_flow"]["targets"] = [{"technology": "Snowflake", "configuration": {
        "Database": "rdh", "Schema": "haq", "Table(s)": "RDH_HAQ_ALERT\nRDH_HAQ_USERS"}}]
    return p


def lift_cdc_pipeline(p):
    p = copy.deepcopy(p)
    st = p["pipeline_flow"]["sources"][0]
    st["type"] = "com_streamsets_pipeline_stage_origin_mssql_SqlServerCDCDSource"
    st["configuration"] = {"Tableconfigs": json.dumps([{"capture_instance": "dbo_%"}]), "Username": "svc"}
    p["pipeline_flow"]["targets"] = [{"technology": "Snowflake", "configuration": {
        "Database": "RDH", "Schema": "LIFT", "Table(s)": "LIFT_${record:attribute('jdbc.cdc.source_name')}"}}]
    return p


def test_config_section_picks_the_source(sc):
    assert sc.source_kind({"oracle": {}}) == "oracle"
    assert sc.source_kind({"mariadb": {"user": "u"}}) == "mariadb"
    assert sc.source_kind({"sqlserver": {"user": "u"}, "oracle": {}}) == "sqlserver"


def test_mariadb_settings_first_set_wins(sc):
    assert sc.mariadb_settings({"jdbc_url": "jdbc:mariadb://a:3307/X?useSSL=true"}, "jdbc:mariadb://b:3306/Y") == ("a", "3307", True)
    assert sc.mariadb_settings({"host": "h"}, "jdbc:mariadb://b:3310/Y") == ("h", "3310", False)
    assert sc.mariadb_settings({"ssl": False}, "jdbc:mariadb://b/Y?useSSL=true") == ("b", 3306, False)


def test_an_oracle_pipeline_under_a_mariadb_config_is_refused(sc, oracle_pipeline):
    src = sc.Source(V, "mariadb")
    r = src.prepare(oracle_pipeline, {"mariadb": {"user": "u", "password": "p", "jdbc_url": "jdbc:mariadb://h:3306/HAQ"}})
    assert "Oracle" in r["error"]


def test_haq_tables_are_discovered_and_named_for_snowflake(sc, oracle_pipeline):
    src = sc.Source(V, "mariadb")
    seen = {}

    class Fake(src.base):
        def connect(self):
            seen["schema"] = self.schema
            return True

        def get_all_tables(self):
            return ["ALERT", "USERS", "REQUESTALERT", "TMP_X"]
    src.base = Fake
    r = src.prepare(haq_pipeline(oracle_pipeline), {"mariadb": {"user": "u", "password": "p"}})
    assert "error" not in r, r
    assert r["cfg"]["oracle"]["dsn"] == "haqhost:3306" and r["cls"].use_ssl is True
    assert seen["schema"] == "HAQ"
    tc = json.loads(r["p"]["pipeline_flow"]["sources"][0]["configuration"]["Tableconfigs"])[0]
    assert tc["schema"] == "HAQ" and tc["tablePatternList"] == ["ALERT", "USERS", "REQUESTALERT", "TMP_X"]
    target = r["p"]["pipeline_flow"]["targets"][0]["configuration"]
    assert target["Database"] == "RDH" and "RDH_HAQ_REQUESTALERT" in target["Table(s)"]


def test_lift_cdc_capture_instances_become_tables_with_exact_names(sc, oracle_pipeline):
    src = sc.Source(V, "sqlserver")

    class Fake(src.base):
        def connect(self):
            return True

        def get_cdc_tables(self):
            return [("dbo_ALERT", "dbo", "ALERT"), ("dbo_USERS", "dbo", "USERS"), ("hr_X", "hr", "X")]
    src.base = Fake
    cfg = {"sqlserver": {"user": "svc", "password": "p", "domain": "NA",
                         "jdbc_url": "jdbc:sqlserver://liftdb:1433;databaseName=LIFT;encrypt=true"}}
    r = src.prepare(lift_cdc_pipeline(oracle_pipeline), cfg)
    assert "error" not in r, r
    assert r["cls"].opts["database"] == "LIFT" and r["cls"].opts["encrypt"] and r["cfg"]["oracle"]["dsn"] == "liftdb:1433"
    assert r["p"]["_table_map"] == {"ALERT": "LIFT_ALERT", "USERS": "LIFT_USERS"}
    assert Fake.opts == {}   # each pipeline gets its own subclass: parallel runs never share settings


def test_missing_login_says_where_to_put_it(sc, oracle_pipeline):
    base = sc.sqlserver_connector(V)
    r = sc.prepare_sqlserver(lift_cdc_pipeline(oracle_pipeline), {"sqlserver": {"user": "u"}}, "", None, base, " - hint")
    assert r["error"].startswith("No SQL Server login") and r["error"].endswith(" - hint")
    r = sc.prepare_mariadb(haq_pipeline(oracle_pipeline), {"mariadb": {"password": "p"}}, "", None, sc._mariadb_connector(V))
    assert r["error"].startswith("MariaDB host unknown")


def test_sql_server_cursor_rewrites_the_scripts_oracle_sql(sc):
    assert sc._tsql("SELECT /*+ PARALLEL(8) */ COUNT(*) FROM (SELECT 1 FROM DUAL)") == "SELECT COUNT_BIG(*) FROM (SELECT 1) AS _d0"
    assert sc._alias_derived("SELECT COUNT(*) FROM (SELECT 1) WHERE 1=1") == "SELECT COUNT(*) FROM (SELECT 1) AS _d0 WHERE 1=1"


def test_pipeline_studio_uses_the_same_code(monkeypatch):
    """Pipeline Studio's runner prepares MariaDB / SQL Server pipelines through source_connectors, not a copy."""
    monkeypatch.syspath_prepend(os.path.join(REPO, "backend"))
    import pipeline_validation as pv
    import source_connectors
    assert pv.prepare_sqlserver is source_connectors.prepare_sqlserver
    assert pv.prepare_mariadb is source_connectors.prepare_mariadb
    assert not os.path.exists(os.path.join(REPO, "backend", "pipeline_sources.py"))


def test_pipeline_studio_setup_prepares_a_haq_pipeline(monkeypatch, oracle_pipeline):
    monkeypatch.syspath_prepend(os.path.join(REPO, "backend"))
    import pipeline_validation as pv
    v = types.SimpleNamespace(OracleConnector=_Base)
    maria = pv._mariadb_connector(types.SimpleNamespace(**vars(V)))

    class Fake(maria):
        def connect(self):
            return True

        def get_all_tables(self):
            return ["ALERT", "USERS"]
    conns = {"oracle": _Base, "mariadb": Fake, "sqlserver": pv.sqlserver_connector(V)}
    st = pv._setup(v, haq_pipeline(oracle_pipeline), {"mariadb": {"user": "u", "password": "p"}}, 1, conns)
    assert "error" not in st, st
    assert st["label"] == "MariaDB" and issubclass(v.OracleConnector, Fake) and st["cfg"]["oracle"]["dsn"] == "haqhost:3306"
    st = pv._setup(v, haq_pipeline(oracle_pipeline), {"mariadb": {"user": "u"}}, 1, conns)
    assert st["error"]["error"].endswith("pick the MariaDB option")


def test_oracle_service_name_from_every_dsn_form():
    spec = importlib.util.spec_from_file_location("it_script", os.path.join(IT_DIR, "Src_to_Trgt_Validation_Script.py"))
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)   # __main__ guard: nothing runs
    name = script.oracle_service_name
    assert name("OPCITSNAL013C.jnj.com:1521/QNA3213C") == "QNA3213C"
    assert name("host:1521:QNA3213C") == "QNA3213C"
    assert name("(DESCRIPTION=(ADDRESS=(HOST=h)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=RIMP.jnj.com)))") == "RIMP.jnj.com"
    assert name("RIMDOCS_TNS") == "" and name("host:1521") == "" and name(None) == ""
