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


# ------------------------------------------------------------------ Lift: LIFT and LIFT_INTAKE on one server

LISTED = {"LIFT": ["ALERT"], "LIFT_INTAKE": ["USERS", "ORDERS"]}


def lift_listed_pipeline(p, tables, database="LIFT", listed=True):
    p = copy.deepcopy(p)
    st = p["pipeline_flow"]["sources"][0]
    st["configuration"]["Connection String"] = f"jdbc:sqlserver://liftdb:1433;databaseName={database}"
    tc = json.loads(st["configuration"]["Tableconfigs"])
    tc[0].update(schema="dbo", tablePatternList=tables, isTablePatternListProvided=listed, tablePattern="%")
    tc[0].pop("tableExclusionPattern", None)
    st["configuration"]["Tableconfigs"] = json.dumps(tc)
    return p


def lift_source(sc, tables_by_db=LISTED):
    src = sc.Source(V, "sqlserver")
    opened = []

    class Fake(src.base):
        def connect(self):
            opened.append(self.opts["database"])
            return True

        def get_all_tables(self):
            return list(tables_by_db.get(self.opts["database"], []))
    src.base = Fake
    return src, opened


LIFT_CFG = {"sqlserver": {"user": "svc", "password": "p", "databases": ["LIFT", "LIFT_INTAKE"]}}


def tables_of(r):
    return json.loads(r["p"]["pipeline_flow"]["sources"][0]["configuration"]["Tableconfigs"])[0]["tablePatternList"]


def test_the_pipelines_own_database_wins_over_the_configs(sc):
    url = "jdbc:sqlserver://liftdb:1433;databaseName=LIFT_INTAKE"
    assert sc.sqlserver_settings({"database": "LIFT"}, url)["database"] == "LIFT_INTAKE"
    assert sc.sqlserver_settings({"jdbc_url": "jdbc:sqlserver://h:1433;databaseName=LIFT"}, url)["database"] == "LIFT_INTAKE"
    assert sc.sqlserver_settings({"database": "LIFT"}, "jdbc:sqlserver://liftdb:1433")["database"] == "LIFT"
    assert sc.sqlserver_settings({"host": "cfghost"}, url)["host"] == "cfghost"   # the rest stays config-first


def test_candidate_databases_in_order_without_repeats(sc):
    assert sc.sqlserver_databases({"databases": ["LIFT", "lift_intake", "", 3]}, "LIFT_INTAKE") == ["LIFT_INTAKE", "LIFT"]
    assert sc.sqlserver_databases({}, None) == []


def test_listed_tables_missing_from_the_pipelines_database_are_read_from_the_other(sc, oracle_pipeline):
    src, _ = lift_source(sc)
    r = src.prepare(lift_listed_pipeline(oracle_pipeline, ["ALERT", "USERS", "MISSING"]), LIFT_CFG)
    assert "error" not in r, r
    cls = r["cls"]
    assert cls.opts["database"] == "LIFT" and cls.opts["table_db"] == {"USERS": "LIFT_INTAKE"}
    assert tables_of(r) == ["ALERT", "USERS", "MISSING"]   # MISSING stays: the run reports it not found
    assert cls.table_database("users") == "LIFT_INTAKE" and cls.table_database("ALERT") == "LIFT"
    conn = cls("u", "p", "liftdb:1433", "dbo")
    assert conn.table_ref("USERS") == '"LIFT_INTAKE"."dbo"."USERS"' and conn.table_ref("ALERT") == '"dbo"."ALERT"'


def test_a_pipeline_whose_tables_are_all_in_the_other_database_moves_there(sc, oracle_pipeline):
    src, _ = lift_source(sc)
    r = src.prepare(lift_listed_pipeline(oracle_pipeline, ["USERS", "ORDERS"]), LIFT_CFG)
    assert r["cls"].opts["database"] == "LIFT_INTAKE" and r["cls"].opts["table_db"] == {}


def test_tables_all_in_the_pipelines_database_need_no_other(sc, oracle_pipeline):
    src, opened = lift_source(sc)
    r = src.prepare(lift_listed_pipeline(oracle_pipeline, ["USERS"], database="LIFT_INTAKE"), LIFT_CFG)
    assert r["cls"].opts["database"] == "LIFT_INTAKE" and r["cls"].opts["table_db"] == {}
    assert opened == ["LIFT_INTAKE"]


def test_pattern_with_no_match_in_its_database_is_read_from_the_other(sc, oracle_pipeline):
    src, opened = lift_source(sc)
    p = lift_listed_pipeline(oracle_pipeline, ["STALE"], listed=False)
    tc = json.loads(p["pipeline_flow"]["sources"][0]["configuration"]["Tableconfigs"])
    tc[0]["tablePattern"] = "U%"
    p["pipeline_flow"]["sources"][0]["configuration"]["Tableconfigs"] = json.dumps(tc)
    r = src.prepare(p, LIFT_CFG)
    assert r["cls"].opts["database"] == "LIFT_INTAKE" and tables_of(r) == ["USERS"]
    assert opened == ["LIFT", "LIFT_INTAKE"]


def test_without_a_databases_list_nothing_else_is_tried(sc, oracle_pipeline):
    src, opened = lift_source(sc)
    r = src.prepare(lift_listed_pipeline(oracle_pipeline, ["USERS"]), {"sqlserver": {"user": "svc", "password": "p"}})
    assert r["cls"].opts["database"] == "LIFT" and r["cls"].opts["table_db"] == {} and opened == []


def test_metadata_of_a_table_in_the_other_database_is_read_there(sc):
    base = sc.sqlserver_connector(V)
    sent = []

    class Conn(base):
        opts = {"database": "LIFT", "table_db": {"USERS": "LIFT]X"}}

        def _rows(self, sql, params=()):
            sent.append((sql, params))
            return [("ID", "int", "NO")] if "INFORMATION_SCHEMA" in sql else []
    c = Conn("u", "p", "h:1433", "dbo")
    c.get_columns("USERS")
    c.get_constraints("USERS")
    assert "[LIFT]]X].INFORMATION_SCHEMA.COLUMNS" in sent[0][0]
    rest = sent[1:]
    assert rest and all("[LIFT]]X].sys." in q and "sys." not in q.replace("[LIFT]]X].sys.", "") for q, _ in rest)
    assert all(p[0] == "LIFT]X" and len(p) == 3 for _, p in rest)
    assert any("DB_ID('LIFT]X')" in q for q, _ in rest)
    sent.clear()
    c.get_columns("ALERT")   # its own database: unchanged queries
    assert "FROM INFORMATION_SCHEMA.COLUMNS" in sent[0][0] and sent[0][1] == ("dbo", "ALERT")


def _studio(monkeypatch):
    monkeypatch.syspath_prepend(os.path.join(REPO, "backend"))
    import pipeline_validation as pv
    return pv


def test_pipeline_studio_a_database_typed_for_the_run_beats_the_pipelines(sc, monkeypatch, oracle_pipeline):
    pv = _studio(monkeypatch)
    src, _ = lift_source(sc)
    conns = {"oracle": _Base, "mariadb": _Base, "sqlserver": src.base}
    p = lift_listed_pipeline(oracle_pipeline, ["USERS"])   # the pipeline says LIFT
    typed = {"user": "me", "password": "pw", "connection": "jdbc:sqlserver://liftdb:1433;databaseName=LIFT_INTAKE"}
    v = types.SimpleNamespace(OracleConnector=_Base)
    assert "error" not in pv._setup(v, p, LIFT_CFG, 1, conns, typed)
    assert v.OracleConnector.opts["database"] == "LIFT_INTAKE" and v.OracleConnector.opts["table_db"] == {}
    v = types.SimpleNamespace(OracleConnector=_Base)
    p = lift_listed_pipeline(oracle_pipeline, ["ALERT", "USERS"])
    pv._setup(v, p, LIFT_CFG, 1, conns, {**typed, "connection": "jdbc:sqlserver://liftdb:1433"})   # no database typed
    assert v.OracleConnector.opts["database"] == "LIFT" and v.OracleConnector.opts["table_db"] == {"USERS": "LIFT_INTAKE"}


def test_pipeline_studio_review_says_which_tables_come_from_the_other_database(sc, monkeypatch, oracle_pipeline):
    pv = _studio(monkeypatch)
    spec = importlib.util.spec_from_file_location("it_script_pv", os.path.join(IT_DIR, "Src_to_Trgt_Validation_Script.py"))
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    base = sc.sqlserver_connector(script)

    class Fake(base):
        def connect(self):
            return True

        def disconnect(self):
            pass

        def get_all_tables(self):
            return list(LISTED.get(self.opts["database"], []))

    class Sf:
        def __init__(self, *a):
            pass
        connect = lambda self: True
        disconnect = lambda self: None
    monkeypatch.setattr(script, "SnowflakeConnector", Sf)
    conns = {"oracle": script.OracleConnector, "mariadb": script.OracleConnector, "sqlserver": Fake}
    cfg = {**LIFT_CFG, "snowflake": {"account": "a", "user": "u", "database": "RDH"}}
    plan = pv._plan(script, lift_listed_pipeline(oracle_pipeline, ["ALERT", "USERS"]), cfg, 1, conns)
    assert plan["source"]["connection"].endswith("/LIFT")
    assert [t.get("database") for t in plan["tables"]] == [None, "LIFT_INTAKE"]
    # a parameter that couldn't be read isn't a database to look in
    p = lift_listed_pipeline(oracle_pipeline, ["ALERT"])
    next(t for t in p["pipeline_flow"]["targets"] if t["technology"] == "Snowflake")["configuration"]["Database"] = "${DB} (unable to resolve)"
    plan = pv._plan(script, p, cfg, 1, conns)
    assert plan["ok"] is False and plan["error"].startswith("Can't read the Snowflake database of this pipeline. It comes from parameter DB")


def test_a_pipeline_database_the_login_cant_open_falls_back_to_the_other(sc, oracle_pipeline):
    src, opened = lift_source(sc)

    class Locked(src.base):
        def connect(self):
            opened.append(self.opts["database"])
            return self.opts["database"] != "LIFT"
    src.base = Locked
    r = src.prepare(lift_listed_pipeline(oracle_pipeline, ["USERS", "ORDERS"]), LIFT_CFG)
    assert r["cls"].opts["database"] == "LIFT_INTAKE" and opened == ["LIFT", "LIFT_INTAKE"]


SECRETS = {"oracle": {"username": "RPT", "password": "ora-secret", "dsn": "jdbc:oracle:thin:@//orahost:1521/orcl.its.jnj.com"},
           "sqlserver": {"user": "SA-LIFT", "password": "mss-secret", "domain": "NA",
                         "jdbc_url": "jdbc:sqlserver://liftdb\\INST:1433;databaseName=LIFT;encrypt=true", "databases": ["LIFT", "LIFT_INTAKE"]},
           "mariadb": {"password": "maria-secret", "jdbc_url": "jdbc:mariadb://haqdb:3307/HAQ"},
           "snowflake": {"account": "fub18184", "user": "SVC", "private_key_path": "C:\\keys\\rsa_key.p8",
                         "private_key_password": "key-secret", "role": ["R1", "R2"], "warehouse": "WH"}}


def _rows(part):
    return {r["label"]: r["value"] for r in part["rows"]}


def test_config_logins_show_where_and_who_but_never_a_secret(monkeypatch):
    pv = _studio(monkeypatch)
    out = pv._config_logins(SECRETS)
    text = json.dumps(out)
    assert not any(s in text for s in ("ora-secret", "mss-secret", "maria-secret", "key-secret"))
    ora, mss, maria, sf = out["source"]["oracle"], out["source"]["sqlserver"], out["source"]["mariadb"], out["target"]
    assert _rows(ora) == {"Host": "orahost", "Port": "1521", "Service": "orcl.its.jnj.com", "User": "RPT", "Password": "set"}
    m = _rows(mss)
    assert m["Host"] == "liftdb\\INST" and m["Database"] == "LIFT" and m["Also looks in"] == "LIFT_INTAKE"
    assert m["Login"] == "NA\\SA-LIFT" and m["Password"] == "set" and m["Encrypted"] == "yes"
    assert _rows(maria)["User"] == "RPT" and _rows(maria)["Port"] == "3307"   # falls back to the report user, like a run
    assert _rows(sf)["Role"] == "R1, then R2" and _rows(sf)["Login"] == "key pair · rsa_key.p8"
    assert all(x["problem"] is None for x in (ora, mss, maria, sf))


def test_config_logins_say_what_is_missing(monkeypatch):
    pv = _studio(monkeypatch)
    out = pv._config_logins({"sqlserver": {"user": "u", "jdbc_url": "jdbc:sqlserver://h:1433"}, "snowflake": {"account": "a"}})
    assert set(out["source"]) == {"sqlserver"}   # only the sections the config has
    assert "password" in out["source"]["sqlserver"]["problem"] and _rows(out["source"]["sqlserver"])["Password"] == "missing"
    assert "private_key_path" in out["target"]["problem"] and _rows(out["target"])["Login"] == "missing"
    trusted = pv._config_logins({"sqlserver": {"trusted": True, "jdbc_url": "jdbc:sqlserver://h:1433"}})["source"]["sqlserver"]
    assert trusted["problem"] is None and "Password" not in _rows(trusted)
    assert pv._config_logins({})["target"] is None


def test_config_logins_endpoint_reads_the_chosen_config(monkeypatch, tmp_path):
    pv = _studio(monkeypatch)
    cfg = tmp_path / "lift_config.json"
    cfg.write_text(json.dumps(SECRETS), encoding="utf-8")
    monkeypatch.setattr(pv, "_validation_settings", lambda db: {"config": str(cfg)})
    r = pv.config_logins("lift", auth={})
    assert r["file"] == "lift_config.json" and r["db"] == "lift" and "key-secret" not in json.dumps(r)
    cfg.write_text("{ nope", encoding="utf-8")
    with pytest.raises(pv.HTTPException) as e:
        pv.config_logins("lift", auth={})
    assert e.value.status_code == 503
