"""IT Checks "review before run": the validation script's --plan mode and the shared steps the run uses.
No databases: the source and Snowflake pools are stand-ins."""
import copy
import importlib.util
import io
import json
import os
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
IT_DIR = os.path.join(REPO, "DQ_IT_Validation")


@pytest.fixture(scope="module")
def script():
    sys.path.insert(0, IT_DIR)
    spec = importlib.util.spec_from_file_location("it_script_plan", os.path.join(IT_DIR, "Src_to_Trgt_Validation_Script.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)   # __main__ guard: nothing runs
    return mod


@pytest.fixture
def pipeline():
    with open(os.path.join(IT_DIR, "INSIGHTS_REPORT_DEV.json"), encoding="utf-8") as f:
        return json.load(f)[0]   # Oracle, every table in schema MGR, Snowflake DEV_RAW.INSIGHTS7_MGR_CORE, prefix RDH_INSIGHTS7_MGR_


CONFIG = {
    "oracle": {"username": "u", "password": "p", "dsn": "orahost:1521/QNA3213C"},
    "snowflake": {"account": "a", "user": "u", "private_key_path": "k", "private_key_password": "x",
                  "warehouse": "w", "role": "R1"},
    "validation": {"excluded_columns": ["dl_id"]},
}


class FakeSource:
    def __init__(self, tables):
        self.tables = tables

    def get_all_tables(self):
        return list(self.tables)


class FakeCursor:
    def __init__(self, names):
        self.names = names

    def execute(self, sql, params=None):
        assert "INFORMATION_SCHEMA.TABLES" in sql and params == ("INSIGHTS7_MGR_CORE",)

    def fetchall(self):
        return [(n,) for n in self.names]

    def close(self):
        pass


class FakeSnowflake:
    def __init__(self, names):
        self.conn = type("C", (), {"cursor": lambda _: FakeCursor(names)})()

    def ensure_connected(self):
        return True


class FakePool:
    def __init__(self, conn):
        self.conn, self.closed = conn, False

    def get_connection(self, *a):
        return self.conn

    def return_connection(self, *a):
        pass

    def close_all(self, force_skip_disconnect=False):
        self.closed = True


def pools(monkeypatch, script, source_tables, snowflake_tables):
    made = []

    def open_pools(ctx):
        made.extend([FakePool(FakeSource(source_tables)), FakePool(FakeSnowflake(snowflake_tables))])
        return made[-2], made[-1]
    monkeypatch.setattr(script, "open_pools", open_pools)
    return made


def test_plan_lists_each_table_with_its_snowflake_name_and_where_it_is(script, pipeline, monkeypatch):
    made = pools(monkeypatch, script, ["ALERT", "USERS"], ["RDH_INSIGHTS7_MGR_ALERT"])
    plan = script.plan_single_pipeline(pipeline, CONFIG, 1)
    assert plan["status"] == "READY" and plan["source_type"] == "Oracle"
    assert (plan["source_database"], plan["source_schema"]) == ("QNA3213C", "MGR")
    assert (plan["snowflake_database"], plan["snowflake_schema"]) == ("DEV_RAW", "INSIGHTS7_MGR_CORE")
    assert plan["tables"] == [
        {"source": "ALERT", "snowflake": "RDH_INSIGHTS7_MGR_ALERT", "in_source": True, "in_snowflake": True},
        {"source": "USERS", "snowflake": "RDH_INSIGHTS7_MGR_USERS", "in_source": True, "in_snowflake": False},
    ]
    assert all(p.closed for p in made)   # pools are always closed


def test_plan_of_a_pipeline_with_no_source_tables_is_an_error(script, pipeline, monkeypatch):
    pools(monkeypatch, script, [], [])
    plan = script.plan_single_pipeline(pipeline, CONFIG, 1)
    assert plan["status"] == "ERROR" and "No tables found" in plan["error"]


def test_run_compares_exactly_the_tables_the_review_showed(script, pipeline, monkeypatch):
    """validate_single_pipeline and plan_single_pipeline share resolve_pipeline / resolve_tables."""
    pools(monkeypatch, script, ["ALERT", "USERS"], [])
    seen = {}

    class Validator:
        def __init__(self, oracle_pool, sf_pool, tables, prefix, excluded, **kw):
            seen.update(tables=tables, prefix=prefix, excluded=excluded, **kw)

        def validate_all_tables(self):
            pass

        def get_results(self):
            return {"summary": {}}
    monkeypatch.setattr(script, "DataValidator", Validator)
    result = script.validate_single_pipeline(copy.deepcopy(pipeline), CONFIG, 1)
    assert result["status"] == "SUCCESS" and result["source_database"] == "QNA3213C"
    assert seen["tables"] == ["ALERT", "USERS"] and seen["prefix"] == "RDH_INSIGHTS7_MGR_"
    assert seen["use_prefix"] is True and seen["excluded"] == ["DL_ID"]


def test_write_plan_writes_the_whole_file(script, pipeline, monkeypatch, tmp_path):
    pools(monkeypatch, script, ["ALERT"], ["RDH_INSIGHTS7_MGR_ALERT"])
    out = tmp_path / "plan.json"
    script.write_plan(str(out), [pipeline], {**CONFIG, "validation": {"database_name": "INSIGHT7_DEV"}})
    data = json.loads(out.read_text())
    assert data["source_type"] == "Oracle" and data["database_name"] == "INSIGHT7_DEV"
    assert data["pipelines"][0]["tables"][0]["in_snowflake"] is True
    assert not (tmp_path / "plan.json.part").exists()


def test_snowflake_table_for(script):
    assert script.snowflake_table_for("A", {"A": "X_A"}, True, "P_") == "X_A"
    assert script.snowflake_table_for("A", {}, True, "P_") == "P_A"
    assert script.snowflake_table_for("A", {}, False, "P_") == "A"


# ------------------------------------------------------------------ the endpoint

@pytest.fixture
def client(monkeypatch):
    os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
    sys.path.insert(0, os.path.join(REPO, "backend"))
    import app as A
    import auth
    from fastapi.testclient import TestClient

    async def fake_auth():
        return {"user": {"email": "t@x", "name": "t"}, "role": "user",
                "permissions": {"viewITChecks": True, "runITChecks": True}}
    A.app.dependency_overrides[auth.require_auth] = fake_auth
    monkeypatch.setattr(A, "CONFIG", {"scripts": {"python_path": "python"},
                                      "it_validation": {"script_path": "/x/script.py", "lift": {"config_path": "/x/lift.json"}}})
    yield A, TestClient(A.app)
    A.app.dependency_overrides.pop(auth.require_auth, None)


def fake_script(monkeypatch, A, *, plan=None, code=0, output=b"", slow=False):
    """subprocess.Popen stand-in for the validation script's --plan run."""
    calls = []

    class Proc:
        def __init__(self, cmd, **kw):
            calls.append(cmd)
            self.cmd, self.returncode, self.killed = cmd, None, False
            self.stdout = io.BytesIO(output)

        def wait(self, timeout=None):
            if slow and not self.killed:
                raise A.subprocess.TimeoutExpired("python", timeout)
            if plan is not None:
                with open(self.cmd[self.cmd.index("--plan") + 1], "w", encoding="utf-8") as f:
                    json.dump(plan, f)
            self.returncode = code
            return code

        def kill(self):
            self.killed = True

        def poll(self):
            return self.returncode
    monkeypatch.setattr(A.subprocess, "Popen", Proc)
    return calls


def events(r):
    return [json.loads(line[5:]) for line in r.text.splitlines() if line.startswith("data:")]


def test_review_runs_the_script_with_plan_and_streams_its_answer(client, monkeypatch):
    A, c = client
    plan = {"source_type": "SQL Server", "pipelines": [{"status": "READY", "tables": [{"source": "T", "snowflake": "T"}]}]}
    calls = fake_script(monkeypatch, A, plan=plan)
    r = c.post("/api/it-validation-plan", json={"db": "lift"})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert events(r) == [{"type": "plan", "db": "lift", "label": "Lift", **plan, "origin": {"kind": "file", "path": None, "matched": 0, "extracted": 0}}]
    assert calls[0][:4] == ["python", "/x/script.py", "--config", "/x/lift.json"] and "--plan" in calls[0]


def test_review_streams_its_steps_when_asked(client, monkeypatch):
    A, c = client
    said = "🔎 Reviewing 2 pipeline(s)...\n  ✅ Connected to SQL Server\n  ❌ Failed to connect to SQL Server\n" \
           "  ✅ Connected to Snowflake\n  ✅ Connected to SQL Server\n  📋 204 table(s): L.dbo -> R.L\n  📋 1 table(s): L.dbo -> R.L\n"
    fake_script(monkeypatch, A, plan={"pipelines": []}, output=said.encode())
    evs = events(c.post("/api/it-validation-plan", json={"db": "lift", "steps": True}))
    assert evs[-1]["type"] == "plan"
    told = [{k: v for k, v in e.items() if k != "type"} for e in evs[:-1]]
    assert told[:2] == [{"step": "runs", "state": "now"}, {"step": "runs", "state": "done", "pipelines": 0}]
    told = told[2:]
    assert told[1:3] == [{"step": "streamsets", "state": "warn"}, {"step": "source", "state": "now"}]   # no report file here
    # one pipeline that can't connect doesn't undo a side another one reached
    assert told[3:] == [{"step": "source", "state": "done"}, {"step": "snowflake", "state": "now"}, {"step": "snowflake", "state": "done"},
                        {"step": "tables", "state": "now", "tables": 0, "done": 0, "of": 2},
                        {"step": "tables", "state": "now", "tables": 204, "done": 1, "of": 2},
                        {"step": "tables", "state": "now", "tables": 205, "done": 2, "of": 2}]


def test_the_script_says_when_each_side_connects(script, pipeline, monkeypatch, tmp_path, capsys):
    """The lines _ReviewSteps reads, from the real script."""
    pools(monkeypatch, script, ["ALERT", "USERS"], [])
    script.write_plan(str(tmp_path / "p.json"), [pipeline], CONFIG)
    import app as A
    told = []
    steps = A._ReviewSteps(told.append)
    [steps.line(x) for x in capsys.readouterr().out.splitlines()]
    assert [(e["step"], e["state"]) for e in told][:4] == [("source", "done"), ("snowflake", "now"), ("snowflake", "done"), ("tables", "now")]
    assert told[-1]["done"] == told[-1]["of"] == 1 and told[-1]["tables"] > 0


def test_a_failed_review_says_why_in_one_line(client, monkeypatch):
    A, c = client
    fake_script(monkeypatch, A, code=1, output="🗄️ Source: SQL Server\n❌ Missing required config: snowflake.role\n".encode())
    r = c.post("/api/it-validation-plan", json={"db": "lift"})
    assert events(r) == [{"type": "error", "message": "Couldn't review Lift: Missing required config: snowflake.role"}]


def test_a_slow_review_is_stopped(client, monkeypatch):
    A, c = client
    monkeypatch.setitem(A.CONFIG["it_validation"], "plan_timeout_seconds", 20)
    fake_script(monkeypatch, A, slow=True)
    r = c.post("/api/it-validation-plan", json={"db": "lift"})
    (e,) = events(r)
    assert e["type"] == "error" and "longer than 20s" in e["message"]


def test_review_of_an_unconfigured_or_unknown_source(client, monkeypatch):
    A, c = client
    assert c.post("/api/it-validation-plan", json={"db": "haq"}).status_code == 503
    assert c.post("/api/it-validation-plan", json={"db": "nope"}).status_code == 400


def test_listed_names_compare_without_database_schema_or_quotes(script):
    assert script._bare_name('RID_PROD.LIFT_CORE."Intake"') == "INTAKE"
    assert script._bare_name("intake_date_tracking") == "INTAKE_DATE_TRACKING"
    assert script._bare_name(None) == ""


def test_write_plan_keeps_tracebacks_out_of_the_page(script, pipeline, monkeypatch, tmp_path):
    def boom(*a, **k):
        raise RuntimeError("source went away")
    monkeypatch.setattr(script, "resolve_pipeline", boom)
    out = tmp_path / "plan.json"
    script.write_plan(str(out), [pipeline, pipeline], CONFIG)
    plans = json.loads(out.read_text())["pipelines"]
    assert [p["error"] for p in plans] == ["source went away"] * 2
    assert all("error_details" not in p and "validation_results" not in p for p in plans)


def test_backend_starts_without_pipeline_studio():
    """Production has no Pipeline Studio files: the backend must still start, with IT Checks routes on."""
    import subprocess
    code = (
        "import sys, importlib.abc\n"
        "class Block(importlib.abc.MetaPathFinder):\n"
        "    def find_spec(self, name, path, target=None):\n"
        "        if name == 'pipeline_validation':\n"
        "            raise ModuleNotFoundError(\"No module named 'pipeline_validation'\", name=name)\n"
        "sys.meta_path.insert(0, Block())\n"
        "import app\n"
        "from fastapi.testclient import TestClient\n"
        "c = TestClient(app.app)\n"
        "print(c.get('/api/pipeline-validation/setup').status_code, c.post('/api/it-validation-plan', json={'db': 'lift'}).status_code)\n"
    )
    backend = os.path.join(REPO, "backend")
    done = subprocess.run([sys.executable, "-c", code], cwd=backend, capture_output=True, text=True, timeout=180,
                          env={**os.environ, "PYTHONPATH": backend, "CORS_ORIGINS": "http://localhost:3000"})
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip().splitlines()[-1] == "404 401"   # Studio off, IT Checks review on (needs sign-in)


def test_review_says_what_to_check_instead_of_pointing_at_a_log_it_doesnt_show(script, pipeline, monkeypatch, tmp_path):
    class NoLogin(FakePool):
        def get_connection(self, *a):
            return None
    monkeypatch.setattr(script, "open_pools", lambda ctx: (NoLogin(None), FakePool(FakeSnowflake([]))))
    out = tmp_path / "plan.json"
    script.write_plan(str(out), [pipeline], CONFIG)
    (p,) = json.loads(out.read_text())["pipelines"]
    assert p["error"] == ("Failed to establish Oracle connection. Check the login and host in this source's "
                          "validation config; the server log has the details.")
