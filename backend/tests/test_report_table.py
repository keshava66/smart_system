"""IT runs and Pipeline Studio write to the table the IT Checks page reads (dq_config.json 'snowflake')."""
import importlib.util
import json
import os
import sys

import pytest

os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IT_DIR = os.path.join(REPO, "DQ_IT_Validation")
sys.path.insert(0, os.path.join(REPO, "backend"))
sys.path.insert(0, os.path.join(REPO, "backend", "scripts"))

READS = {"account": "JNJ77001.us-east-1", "database": "DQ_DB", "schema": "PUBLIC", "table_name": "IT_VALIDATION_RESULTS"}
SAVE = {"account": "jnj77001.us-east-1", "user": "u", "database": "RDH", "stg_schema": "STG", "core_schema": "CORE"}


@pytest.fixture(scope="module")
def script():
    sys.path.insert(0, IT_DIR)
    spec = importlib.util.spec_from_file_location("it_script_report_table", os.path.join(IT_DIR, "Src_to_Trgt_Validation_Script.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Cursor:
    def __init__(self, sent):
        self.sent, self.rowcount = sent, 1

    def execute(self, sql, params=None):
        self.sent.append(" ".join(sql.split()))

    def fetchone(self):
        return (1,)

    def close(self):
        pass


class Conn:
    def __init__(self):
        self.sent = []

    def cursor(self):
        return Cursor(self.sent)

    def commit(self):
        pass

    def close(self):
        pass


REPORT = {"report_metadata": {"generated_timestamp": "2026-12-21T10:00:00"}, "overall_summary": {"failed_pipelines": 0}}


def core_sql(sent):
    return [q for q in sent if "STG." not in q]


def test_script_writes_core_to_the_table_it_is_given(script, monkeypatch):
    conn = Conn()
    monkeypatch.setattr(script, "create_snowflake_connection", lambda cfg: conn)
    script.save_report_to_snowflake(REPORT, SAVE, "LIFT", "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS")
    core = core_sql(conn.sent)
    assert core and all("DQ_DB.PUBLIC.IT_VALIDATION_RESULTS" in q for q in core)
    assert any(q.startswith("CREATE TABLE IF NOT EXISTS DQ_DB.PUBLIC.IT_VALIDATION_RESULTS") for q in core)
    assert any(q.startswith("INSERT INTO DQ_DB.PUBLIC.IT_VALIDATION_RESULTS") for q in core)
    assert any(q.startswith("DELETE FROM DQ_DB.PUBLIC.IT_VALIDATION_RESULTS") for q in core)   # its 10-run trim too
    assert not any("DQ_IT_VALIDATION_REPORT " in q or q.endswith("DQ_IT_VALIDATION_REPORT") for q in core)


def test_script_default_is_unchanged(script, monkeypatch):
    conn = Conn()
    monkeypatch.setattr(script, "create_snowflake_connection", lambda cfg: conn)
    script.save_report_to_snowflake(REPORT, SAVE, "LIFT")
    assert all("CORE.DQ_IT_VALIDATION_REPORT" in q for q in core_sql(conn.sent))


@pytest.mark.parametrize("bad", ["DQ_DB.PUBLIC.T; DROP TABLE X", "a.b.c.d", "DQ_DB..T", "1DB.S.T", ""])
def test_script_refuses_what_isnt_a_table_name(script, bad):
    if bad:
        with pytest.raises(ValueError):
            script.core_table_of(SAVE, bad)
    else:
        assert script.core_table_of(SAVE, bad) == "CORE.DQ_IT_VALIDATION_REPORT"


def test_it_runs_are_told_the_table_it_checks_reads(monkeypatch, tmp_path):
    import app as A
    cfg = tmp_path / "lift.json"
    cfg.write_text("{}")
    it = {"script_path": "s.py", "lift": {"config_path": str(cfg)}}
    monkeypatch.setattr(A, "CONFIG", {"it_validation": it, "scripts": {"python_path": "py"}, "snowflake": READS})
    cmd, _ = A._it_command("lift")
    assert cmd[cmd.index("--core-table") + 1] == "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"
    monkeypatch.setattr(A, "CONFIG", {"it_validation": it, "scripts": {"python_path": "py"}, "snowflake": {"account": "a"}})
    assert "--core-table" not in A._it_command("lift")[0]   # nothing to read from: the script's own default


def test_pipeline_studio_writes_where_it_checks_reads(monkeypatch, tmp_path):
    import pipeline_validation as pv
    cfg = tmp_path / "lift_config.json"
    cfg.write_text(json.dumps({"snowflake_save": {**SAVE, "private_key_path": "k", "private_key_password": "p",
                                                  "role": "r", "warehouse": "w"}}))
    monkeypatch.setattr(pv, "_report_table", "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS")
    assert pv._write_target("lift", str(cfg))["table"] == "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"
    conn = Conn()
    v = type("V", (), {"load_snowflake_save_config": staticmethod(lambda c: SAVE), "create_snowflake_connection": staticmethod(lambda sf: conn),
                       "EASTERN": __import__("datetime").timezone.utc})
    monkeypatch.setattr(pv, "_consolidated", lambda v, ok, s: REPORT)
    out = pv._write_report(v, {}, [{"status": "SUCCESS", "validation_results": {"summary": {}}, "pipeline_name": "p"}], "LIFT", 3,
                           "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS")
    assert out["table"] == "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"
    assert all("DQ_DB.PUBLIC.IT_VALIDATION_RESULTS" in q for q in conn.sent)
    monkeypatch.setattr(pv, "_report_table", None)
    assert pv._write_target("lift", str(cfg))["table"] == "RDH.CORE.DQ_IT_VALIDATION_REPORT"


def test_config_check_warns_when_the_save_login_is_another_account(monkeypatch, tmp_path):
    import check_config as c
    path = tmp_path / "lift.json"
    path.write_text(json.dumps({"snowflake_save": {**SAVE, "account": "xyz99999"}}))
    monkeypatch.setattr(c, "findings", [])
    c.check_validation_config("it_validation.lift", path, "sqlserver", "lift", reads=READS)
    hits = [f for f in c.findings if f[1].endswith("snowflake_save.account")]
    assert hits and hits[0][0] == c.WARN and "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS" in hits[0][2]
    path.write_text(json.dumps({"snowflake_save": {**SAVE, "account": "jnj77001.us-east-1.snowflakecomputing.com"}}))
    monkeypatch.setattr(c, "findings", [])
    c.check_validation_config("it_validation.lift", path, "sqlserver", "lift", reads=READS)
    assert not [f for f in c.findings if f[1].endswith("snowflake_save.account")]   # same account, other spelling


STUB_SCRIPT = '''
"""Stands in for the validation script: Pipeline Studio's worker loads it, and it swaps the worker's
validate step for a canned result so the run gets straight to the write."""
import json, os, sys
from datetime import timezone
EASTERN = timezone.utc
print_safe = print
class OracleConnector:
    pass
def load_config_file(path):
    with open(path) as f:
        return json.load(f)
def load_pipeline_report(path):
    with open(path) as f:
        return json.load(f)
def load_snowflake_save_config(cfg):
    return cfg["snowflake_save"]
class _Cur:
    rowcount = 1
    def execute(self, sql, params=None):
        with open(os.environ["SQL_LOG"], "a") as f:
            f.write(" ".join(sql.split()) + "\\n")
    def close(self):
        pass
class _Conn:
    def cursor(self):
        return _Cur()
    def close(self):
        pass
def create_snowflake_connection(sf):
    return _Conn()
sys.modules["__main__"]._validate = lambda v, p, c, i, conns, source=None: {
    "pipeline_name": p["pipeline_name"], "status": "SUCCESS",
    "validation_results": {"summary": {"total_validations": 1, "passed": 1}, "faulty_tables": []}}
'''


@pytest.mark.parametrize("core_table, expect", [("DQ_DB.PUBLIC.IT_VALIDATION_RESULTS", "DQ_DB.PUBLIC.IT_VALIDATION_RESULTS"),
                                                (None, "RDH.CORE.DQ_IT_VALIDATION_REPORT")])
def test_pipeline_studio_worker_process_writes_where_it_is_told(tmp_path, core_table, expect):
    """The write happens in a separate process (this file run as a script), not in the server."""
    import subprocess
    stub = tmp_path / "stub_script.py"
    stub.write_text(STUB_SCRIPT)
    cfg = tmp_path / "lift_config.json"
    cfg.write_text(json.dumps({"snowflake_save": SAVE}))
    rep = tmp_path / "report.json"
    rep.write_text(json.dumps([{"pipeline_name": "RND_RID_Lift_Sqlsvr_Snow_SDC_BA_Views"}]))
    out, log = tmp_path / "out.json", tmp_path / "sql.log"
    cmd = [sys.executable, os.path.join(REPO, "backend", "pipeline_validation.py"), "--script", str(stub),
           "--config", str(cfg), "--report", str(rep), "--output", str(out), "--write", "--database-name", "LIFT"]
    if core_table:
        cmd += ["--core-table", core_table]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120, env={**os.environ, "SQL_LOG": str(log)})
    write = json.loads(out.read_text())["write"]
    assert write["written"] is True and write["table"] == expect, p.stdout[-2000:] + p.stderr[-2000:]
    sql = log.read_text().splitlines()
    assert len(sql) == 2 and all(f" {expect} " in q for q in sql)
