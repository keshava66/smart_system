"""IT Checks with it_validation.<db>.streamsets: the review and the run read the source's pipelines from StreamSets
when they start, so a stale or overwritten report file can't shrink a run without anyone noticing.

Real processes stand in for the StreamSets extractor and the validation script. The run tests also need PostgreSQL:
    PIPELINE_RUNS_TEST_PG_DSN="host=localhost port=5432 user=postgres password=pg dbname=regtest" \\
        python -m pytest tests/test_it_streamsets.py -q
(the rest runs without it).
"""
import json
import os
import sys
import textwrap
import threading
import time
import uuid

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(REPO, "backend"))

import it_streamsets as its   # noqa: E402
import streamsets_extractor as ssx   # noqa: E402

DSN = os.environ.get("PIPELINE_RUNS_TEST_PG_DSN")

PIPES = [
    {"id": "a1:x", "name": "RND_RID_Lift_Sqlsvr_Snow_SDC_BA_Views"},
    {"id": "b2:x", "name": "RDH_RND_RID_Lift_Sqlsvr_NonPrimaryTables"},
    {"id": "c3:x", "name": "RDH_RDI_LIFT_CDC_SQLSvr_Snow_SDC_BA_Tables"},
    {"id": "d4:x", "name": "RND_RID_Lift_MSSQL_SDC_BA_intake_date_tracking_to_snow"},
    {"id": "e5:x", "name": "RND_RID_Insight_Oracle_Docs"},
    {"id": "f6:x", "name": "rnd_rid_lift_TEST_copy"},
]

# Like Simplified_extractor.py: --pipeline ids... --output file; writes the ones it could read, prints a summary
# naming each failure, exits 1 if any failed. FAIL_IDS / SLOW make it fail or hang.
EXTRACTOR = """
import json, os, sys, time
a = sys.argv
ids = a[a.index('--pipeline') + 1:a.index('--output')]
out = a[a.index('--output') + 1]
names = json.loads(os.environ['FAKE_NAMES'])
fail = set(filter(None, os.environ.get('FAIL_IDS', '').split(',')))
time.sleep(float(os.environ.get('SLOW', '0')))
print('extracting', len(ids), flush=True)
reps = [{"pipeline_number": 9, "pipeline_name": names[i], "metadata": {"pipeline_id": i}, "pipeline_flow": {}} for i in ids if i not in fail]
if reps:
    json.dump(reps, open(out, 'w'))
print('EXTRACTION COMPLETE', flush=True)
for i in ids:
    if i in fail:
        print(f"   - {names[i]}: 401 Unauthorized", flush=True)
sys.exit(1 if fail else 0)
"""
# Like the validation script: --report file; --plan writes one READY pipeline per report entry; a run prints them.
# --pipeline-source: its not_extracted pipelines are listed as errors (plan) / not validated (run), as the script does.
VALIDATOR = """
import json, sys
a = sys.argv
rep = json.load(open(a[a.index('--report') + 1]))
src = json.load(open(a[a.index('--pipeline-source') + 1])) if '--pipeline-source' in a else {}
unread = [{"pipeline_number": len(rep) + i, "pipeline_name": u["name"], "pipeline_id": u["id"], "status": "ERROR",
           "error": "Couldn't read it from StreamSets: " + u["reason"]} for i, u in enumerate(src.get("not_extracted") or [], 1)]
if '--plan' in a:
    json.dump({"source_type": "SQL Server", "pipelines": [
        {"pipeline_number": r["pipeline_number"], "pipeline_name": r["pipeline_name"], "status": "READY",
         "tables": [{"source": "T", "snowflake": "T"}]} for r in rep] + unread}, open(a[a.index('--plan') + 1], 'w'))
else:
    print('source', json.dumps({k: src.get(k) for k in ("kind", "matched", "extracted")}), flush=True)
    for r in rep:
        print('validated', r["pipeline_number"], r["pipeline_name"], flush=True)
    for u in unread:
        print('unread', u["pipeline_name"], flush=True)
"""


@pytest.fixture
def fake_streamsets(monkeypatch, tmp_path):
    (tmp_path / "extract.py").write_text(textwrap.dedent(EXTRACTOR))
    (tmp_path / "validate.py").write_text(textwrap.dedent(VALIDATOR))
    (tmp_path / "lift.json").write_text("{}")
    names = {p["id"]: p["name"] for p in PIPES}
    listed = {"calls": 0}

    def pipelines(refresh=False):
        listed["calls"] += 1
        return {"pipelines": [dict(p) for p in PIPES]}
    monkeypatch.setattr(ssx, "_pipelines", pipelines)
    monkeypatch.setattr(ssx, "_settings", lambda: {"python_path": sys.executable, "script_path": str(tmp_path / "extract.py"),
                                                   "run_timeout": 30, "thread_pool_size": 2})
    monkeypatch.setattr(ssx, "_extractor_status", lambda cfg: {"ready": True, "reason": None})
    monkeypatch.setattr(ssx, "_script_env", lambda cfg, raw, work: {**os.environ, "FAKE_NAMES": json.dumps(names)})
    monkeypatch.setattr(ssx, "_semaphore", threading.BoundedSemaphore(2))
    return {"dir": tmp_path, "listed": listed}


SPEC = {"include": ["RND_RID_Lift_*", "RDH_RND_RID_Lift_*", "RDH_RDI_LIFT_*"], "exclude": ["*_TEST_*"]}


# ------------------------------------------------------------------ choosing pipelines

def test_spec_is_checked():
    assert its.spec_for("lift", {}) is None
    assert its.spec_for("lift", {"streamsets": {"include": [" A* "]}}) == {"include": ["A*"], "exclude": []}
    for bad in ({"include": []}, {"include": "A*"}, {"include": ["A", ""]}, {"include": ["A"], "exclude": "B"}, ["A"]):
        with pytest.raises(its.LiveError, match="it_validation.lift.streamsets"):
            its.spec_for("lift", {"streamsets": bad})


def test_select_matches_names_any_case_ids_and_excludes(fake_streamsets):
    got = [p["name"] for p in its.select(SPEC)]
    assert got == sorted([PIPES[0]["name"], PIPES[1]["name"], PIPES[2]["name"], PIPES[3]["name"]], key=str.casefold)
    assert "rnd_rid_lift_TEST_copy" not in got          # lower-case name still matched, then excluded
    assert [p["id"] for p in its.select({"include": ["e5:x"], "exclude": []})] == ["e5:x"]   # by id
    with pytest.raises(its.LiveError, match="No StreamSets pipeline matches"):
        its.select({"include": ["NOPE_*"], "exclude": []})


def test_select_says_when_streamsets_cant_be_reached(monkeypatch):
    from fastapi import HTTPException

    def down(refresh=False):
        raise HTTPException(502, "StreamSets didn't answer")
    monkeypatch.setattr(ssx, "_pipelines", down)
    with pytest.raises(its.LiveError, match="StreamSets didn't answer"):
        its.select(SPEC)


def test_with_report_replaces_any_report():
    assert its.with_report(["py", "s.py", "--config", "c", "--report", "old"], "new") == ["py", "s.py", "--config", "c", "--report", "new"]
    assert its.with_report(["py", "s.py"], "new", "src.json") == ["py", "s.py", "--report", "new", "--pipeline-source", "src.json"]
    assert its.with_report(["py", "--pipeline-source", "x", "--report", "y"], "new", "z") == ["py", "--report", "new", "--pipeline-source", "z"]


def test_source_file_records_the_selection_and_what_wasnt_read(fake_streamsets, tmp_path):
    chosen = its.select(SPEC)
    path = its.source_file(str(tmp_path), SPEC, chosen, [{"id": "b2:x", "name": PIPES[1]["name"], "reason": "gone"}])
    data = json.load(open(path))
    assert data["kind"] == "streamsets" and data["selection"] == its.describe(SPEC)
    assert (data["include"], data["exclude"], data["matched"], data["extracted"]) == (SPEC["include"], SPEC["exclude"], 4, 3)
    assert [p["id"] for p in data["pipelines"]] == [p["id"] for p in chosen]
    assert data["not_extracted"] == [{"id": "b2:x", "name": PIPES[1]["name"], "reason": "gone"}]


# ------------------------------------------------------------------ extracting

def run_all(ex, cancelled=None):
    outs = []
    for i in range(len(ex.batches)):
        outs.append(its.run_blocking(ex.command(i), ex.env, ex.cwd, ex.timeout, cancelled or threading.Event())[1])
    return ex.finish("\n".join(outs))


def test_extraction_merges_batches_renumbers_and_names_failures(fake_streamsets, monkeypatch, tmp_path):
    monkeypatch.setattr(its, "BATCH", 2)
    monkeypatch.setenv("FAIL_IDS", "b2:x")
    chosen = its.select(SPEC)
    ex = its.Extraction(chosen, str(tmp_path), its.extractor())
    assert len(ex.batches) == 2
    report, failures = run_all(ex)
    data = json.load(open(report))
    assert [r["pipeline_name"] for r in data] == sorted([PIPES[0]["name"], PIPES[2]["name"], PIPES[3]["name"]], key=str.casefold)
    assert [r["pipeline_number"] for r in data] == [1, 2, 3]
    assert failures == [{"id": "b2:x", "name": PIPES[1]["name"], "reason": "401 Unauthorized"}]


def test_nothing_extracted_gives_no_report(fake_streamsets, monkeypatch, tmp_path):
    monkeypatch.setenv("FAIL_IDS", ",".join(p["id"] for p in PIPES))
    report, failures = run_all(its.Extraction(its.select(SPEC), str(tmp_path), its.extractor()))
    assert report is None and len(failures) == 4


def test_a_review_left_midway_stops_the_extractor(fake_streamsets, monkeypatch, tmp_path):
    monkeypatch.setenv("SLOW", "30")
    ex = its.Extraction(its.select(SPEC), str(tmp_path), its.extractor())
    left = threading.Event()
    threading.Timer(0.5, left.set).start()
    t0 = time.time()
    with pytest.raises(its.LiveError, match="cancelled"):
        its.run_blocking(ex.command(0), ex.env, ex.cwd, ex.timeout, left)
    assert time.time() - t0 < 5


def test_extractor_slot_is_shared_with_extract_now(fake_streamsets):
    a, b, c = its.Slot(), its.Slot(), its.Slot()
    assert a.acquire() and b.acquire()
    with pytest.raises(its.LiveError, match="busy"):
        c.acquire(wait=1.5)
    assert c.acquire(give_up=lambda: True) is False
    a.release()
    assert c.acquire(wait=2)
    b.release(), c.release()


# ------------------------------------------------------------------ the review endpoint

@pytest.fixture
def app_client(monkeypatch, fake_streamsets):
    os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")
    import app as A
    import auth
    from fastapi.testclient import TestClient
    d = fake_streamsets["dir"]

    async def fake_auth():
        return {"user": {"email": "t@x.com", "name": "Tester, T [X]"}, "role": "user",
                "permissions": {"viewITChecks": True, "runITChecks": True}}
    A.app.dependency_overrides[auth.require_auth] = fake_auth
    monkeypatch.setattr(A, "CONFIG", {"scripts": {"python_path": sys.executable},
                                      "it_validation": {"script_path": str(d / "validate.py"),
                                                        "lift": {"config_path": str(d / "lift.json"), "report_path": "/stale/one.json",
                                                                 "streamsets": SPEC}}})
    with TestClient(A.app) as c:
        yield A, c
    A.app.dependency_overrides.pop(auth.require_auth, None)


def sse(r):
    return [json.loads(line[5:]) for line in r.text.splitlines() if line.startswith("data:")]


def test_review_reads_the_pipelines_from_streamsets_now(app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("FAIL_IDS", "c3:x")
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert plan["type"] == "plan"
    ready = [p["pipeline_name"] for p in plan["pipelines"] if p["status"] == "READY"]
    assert len(ready) == 3 and PIPES[2]["name"] not in ready   # the stale report file was not used
    (bad,) = [p for p in plan["pipelines"] if p["status"] != "READY"]
    assert bad["pipeline_name"] == PIPES[2]["name"] and bad["error"] == "Couldn't read it from StreamSets: 401 Unauthorized"
    assert bad["pipeline_id"] == "c3:x"
    assert plan["origin"] == {"kind": "streamsets", "selection": its.describe(SPEC), "matched": 4, "extracted": 3}


def test_review_explains_streamsets_problems(app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("FAIL_IDS", ",".join(p["id"] for p in PIPES))
    (e,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert e == {"type": "error", "message": "Couldn't extract any of the 4 pipelines from StreamSets: 401 Unauthorized"}
    monkeypatch.setitem(A.CONFIG["it_validation"]["lift"], "streamsets", {"include": ["NOPE_*"]})
    (e,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert e["type"] == "error" and "No StreamSets pipeline matches NOPE_*" in e["message"]
    monkeypatch.setitem(A.CONFIG["it_validation"]["lift"], "streamsets", {"include": "oops"})
    r = c.post("/api/it-validation-plan", json={"db": "lift"})
    assert r.status_code == 503 and "it_validation.lift.streamsets.include" in r.json()["detail"]


def test_review_without_streamsets_still_uses_the_report_file(app_client, monkeypatch, tmp_path):
    A, c = app_client
    rep = tmp_path / "file.json"
    rep.write_text(json.dumps([{"pipeline_number": 1, "pipeline_name": "From the file"}]))
    monkeypatch.setitem(A.CONFIG["it_validation"], "lift", {"config_path": A.CONFIG["it_validation"]["lift"]["config_path"],
                                                            "report_path": str(rep)})
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert [p["pipeline_name"] for p in plan["pipelines"]] == ["From the file"]
    assert plan["origin"] == {"kind": "file", "path": str(rep)}


# ------------------------------------------------------------------ the run (needs PostgreSQL)

@pytest.fixture
def run_db(monkeypatch):
    if not DSN:
        pytest.skip("PIPELINE_RUNS_TEST_PG_DSN not set")
    import db
    schema = "smarthub_test_" + uuid.uuid4().hex[:8]
    db.close_pool()
    monkeypatch.setenv("SMARTHUB_DB_DSN", DSN)
    monkeypatch.setenv("SMARTHUB_DB_SCHEMA", schema)
    db._settings = None
    db._ready = False
    yield db
    with db.transaction() as conn:
        conn.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
    db.close_pool()
    db._settings = None
    db._ready = False


def run(c, db_name="lift"):
    with c.stream("GET", f"/api/run-it-validation?db={db_name}") as r:
        out = []
        for line in r.iter_lines():
            if line.startswith("data: "):
                ev = json.loads(line[6:])
                out.append(ev)
                if ev.get("type") == "done":
                    break
        return out


def lines(evs, kind=None):
    return [e["message"] for e in evs if "message" in e and (kind is None or e["type"] == kind)]


def status_of(db, run_id):
    with db.transaction(read_only=True) as conn:
        return conn.execute("SELECT status, returncode FROM it_runs WHERE id = ?", (run_id,)).fetchone()


def test_run_extracts_then_validates_what_is_in_streamsets(run_db, app_client):
    A, c = app_client
    evs = run(c)
    text = lines(evs)
    assert f"Pipelines: from StreamSets - {its.describe(SPEC)}" in text and not any("Report:" in t for t in text)
    assert "4 pipelines match " + its.describe(SPEC) + ":" in text
    validated = [t for t in text if t.startswith("validated ")]
    assert len(validated) == 4 and validated[0].startswith("validated 1 ")
    assert 'source {"kind": "streamsets", "matched": 4, "extracted": 4}' in text   # the script is told where they came from
    assert "Lift validation completed. Results saved to Snowflake." in text
    assert evs[-1]["type"] == "done" and evs[-1]["returncode"] == 0
    assert status_of(run_db, evs[0]["run_id"])["status"] == "success"


def test_a_pipeline_that_cant_be_read_fails_the_run_but_the_rest_are_validated(run_db, app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("FAIL_IDS", "b2:x")
    evs = run(c)
    errors = lines(evs, "error")
    assert f"Not validated - couldn't read {PIPES[1]['name']} from StreamSets: 401 Unauthorized" in errors
    assert any("1 pipeline couldn't be read from StreamSets and weren't validated" in e for e in errors)
    assert len([t for t in lines(evs) if t.startswith("validated ")]) == 3
    assert f"unread {PIPES[1]['name']}" in lines(evs)   # and the script saves it with the run as a failed pipeline
    assert status_of(run_db, evs[0]["run_id"])["status"] == "failed"


def test_nothing_read_means_nothing_validated(run_db, app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("FAIL_IDS", ",".join(p["id"] for p in PIPES))
    evs = run(c)
    assert "None of the 4 pipelines could be extracted from StreamSets, so nothing was validated." in lines(evs, "error")
    assert not any(t.startswith("validated ") for t in lines(evs))
    assert status_of(run_db, evs[0]["run_id"])["status"] == "failed"


def test_stop_during_extraction(run_db, app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("SLOW", "60")
    got = {}

    def go():
        got["evs"] = run(c)
    t = threading.Thread(target=go)
    t.start()
    run_id = None
    for _ in range(100):
        with run_db.transaction(read_only=True) as conn:
            row = conn.execute("SELECT id FROM it_runs WHERE db = 'lift' AND finished_at IS NULL").fetchone()
        if row:
            run_id = row["id"]
            break
        time.sleep(0.1)
    assert run_id
    time.sleep(1.5)   # the extractor is running now
    with run_db.transaction() as conn:
        conn.execute("UPDATE it_runs SET stop_requested_by = 'Boss' WHERE id = ?", (run_id,))
        conn.execute("SELECT pg_notify('it_run_stop', ?)", (run_id,))
    t0 = time.time()
    t.join(timeout=30)
    assert not t.is_alive() and time.time() - t0 < 20
    assert "Lift validation stopped by Boss." in lines(got["evs"], "error")
    assert not any(t.startswith("validated ") for t in lines(got["evs"]))
    assert status_of(run_db, run_id)["status"] == "stopped"
