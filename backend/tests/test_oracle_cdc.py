"""RIMDocs: an Oracle CDC Client pipeline in IT Checks, from the stage StreamSets exports to the tables under review.
The origin keeps its tables in schemaTableConfigs, not in the table list the JDBC origins use. No databases."""
import copy
import importlib.util
import os
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IT_DIR = os.path.join(REPO, "DQ_IT_Validation")
sys.path.insert(0, os.path.join(REPO, "backend"))

from test_it_validation_plan import CONFIG, pools   # noqa: E402  (same stand-ins as the review tests)

CDC = "com_streamsets_pipeline_stage_origin_jdbc_cdc_oracle_OracleCDCDSource"
TABLES = ["DOCS", "DOC_AUDIT", "DOC_TMP", "USERS"]


def load(name, *path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(IT_DIR, *path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def script(monkeypatch):
    sys.path.insert(0, IT_DIR)
    mod = load("it_script_cdc", "Src_to_Trgt_Validation_Script.py")
    monkeypatch.setattr(mod.OracleConnector, "connect", lambda self: True)
    monkeypatch.setattr(mod.OracleConnector, "get_all_tables", lambda self: TABLES if self.schema == "RIMDOCS" else [])
    return mod


@pytest.fixture
def extractor(monkeypatch):
    for name in ("URL", "USERNAME", "PASSWORD"):   # it reads its login on import
        monkeypatch.setenv(f"STREAMSETS_{name}", "https://sch.example")
    return load("extractor_cdc", "Streamsets", "Simplified_extractor.py").ParameterResolver


def rimdocs(extractor, tables, stage=CDC):
    """The pipeline as the extractor writes it to the report, from the origin's raw settings."""
    raw = {"configuration": [
        {"name": "oracleCDCConfigBean.baseConfigBean.schemaTableConfigs", "value": tables},
        {"name": "oracleCDCConfigBean.baseConfigBean.changeTypes", "value": ["INSERT", "UPDATE", "DELETE"]},
        {"name": "hikariConf.connectionString", "value": "jdbc:oracle:thin:@orahost:1521/RIM"}]}
    lib = "streamsets-datacollector-jdbc-lib"
    tech = extractor._extract_technology_name(lib, stage, "Oracle CDC Client 1")
    return {"pipeline_name": "RID_RIMDOCS_CDC_ORL_SF", "pipeline_number": 1, "metadata": {"pipeline_id": "p1"}, "pipeline_flow": {
        "sources": [{"technology": tech, "stage_name": "Oracle CDC Client 1", "type": stage,
                     "configuration": extractor._extract_stage_configuration(raw, stage, tech)}],
        "targets": [{"technology": "Snowflake", "stage_name": "Snowflake 1", "type": "x", "configuration": {
            "Database": "RID_PROD", "Schema": "INSIGHTS7_MGR_CORE",
            "Table(s)": "RDH_${record:attribute('oracle.cdc.table')} (unable to resolve)"}}]}}


def review(script, monkeypatch, pipeline, in_snowflake=()):
    from source_connectors import Source
    pools(monkeypatch, script, TABLES, list(in_snowflake))
    return script.plan_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1, Source(script, "oracle"))


def test_the_tables_come_from_the_cdc_settings(script, extractor, monkeypatch):
    p = rimdocs(extractor, [{"schema": "RIMDOCS", "table": "DOC%", "excludePattern": ".*_TMP"}])
    plan = review(script, monkeypatch, p, ["RDH_DOCS"])
    assert plan["status"] == "READY", plan
    assert (plan["source_schema"], plan["snowflake_database"], plan["snowflake_schema"]) == ("RIMDOCS", "RID_PROD", "INSIGHTS7_MGR_CORE")
    assert [(t["source"], t["snowflake"], t["in_source"], t["in_snowflake"]) for t in plan["tables"]] == [
        ("DOCS", "RDH_DOCS", True, True), ("DOC_AUDIT", "RDH_DOC_AUDIT", True, False)]
    assert plan["other_schemas"] == []


def test_a_run_compares_the_tables_the_review_showed(script, extractor, monkeypatch):
    from source_connectors import Source
    ctx = script.resolve_pipeline(rimdocs(extractor, [{"schema": "RIMDOCS", "table": "%"}]), CONFIG, 1, Source(script, "oracle"))
    assert script.resolve_tables(ctx, None) is None
    assert ctx["table_mapping"] == {t: f"RDH_{t}" for t in TABLES}


def test_a_second_schema_is_named_and_its_rules_stay_out(script, extractor, monkeypatch):
    p = rimdocs(extractor, [{"schema": "RIMDOCS", "table": "DOCS"}, {"schema": "HR", "table": "USERS"}])
    plan = review(script, monkeypatch, p)
    assert [t["source"] for t in plan["tables"]] == ["DOCS"]
    assert plan["other_schemas"] == ["HR"]


def test_no_matching_table_is_an_error_not_an_empty_pass(script, extractor, monkeypatch):
    plan = review(script, monkeypatch, rimdocs(extractor, [{"schema": "RIMDOCS", "table": "NOPE%"}]))
    assert plan["status"] == "ERROR"
    assert plan["error"].startswith("No tables in Oracle schema RIMDOCS match this pipeline")


def test_unknown_table_settings_are_named(script, extractor, monkeypatch):
    p = rimdocs(extractor, [{"schema": "RIMDOCS", "table": "%"}])
    cfg = p["pipeline_flow"]["sources"][0]["configuration"]
    cfg["Tablefilters"] = cfg.pop("Schematableconfigs")
    plan = review(script, monkeypatch, p)
    assert plan["error"] == (f"Can't find the source schema in this pipeline. Its origin is {CDC}, "
                             "with these table settings: Tablefilters.")


def test_the_usual_oracle_pipeline_reviews_the_same_as_before(script, monkeypatch):
    import json
    with open(os.path.join(IT_DIR, "INSIGHTS_REPORT_DEV.json"), encoding="utf-8") as f:
        insights = json.load(f)[0]
    monkeypatch.setattr(script.OracleConnector, "get_all_tables", lambda self: ["ALERT", "USERS"])
    names = ["RDH_INSIGHTS7_MGR_ALERT"]
    new = review(script, monkeypatch, insights, names)
    pools(monkeypatch, script, ["ALERT", "USERS"], names)
    old = script.plan_single_pipeline(copy.deepcopy(insights), CONFIG, 1)
    assert [t["snowflake"] for t in new["tables"]] == ["RDH_INSIGHTS7_MGR_ALERT", "RDH_INSIGHTS7_MGR_USERS"]
    assert [(t["source"], t["snowflake"], t["in_snowflake"]) for t in new["tables"]] == [(t["source"], t["snowflake"], t["in_snowflake"]) for t in old["tables"]]
