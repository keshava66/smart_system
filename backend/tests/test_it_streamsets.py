"""IT Checks with it_validation.<db>.streamsets: the review and the run read the source's pipelines from StreamSets
when they start, so a stale or overwritten report file can't shrink a run without anyone noticing.

Real processes stand in for the StreamSets extractor and the validation script. The run tests also need PostgreSQL:
    PIPELINE_RUNS_TEST_PG_DSN="host=localhost port=5432 user=postgres password=pg dbname=regtest" \\
        python -m pytest tests/test_it_streamsets.py -q
(the rest runs without it).
"""
import asyncio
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
    print('odd \\x00line', flush=True)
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
    path = its.source_file(str(tmp_path), SPEC, its.Choice(chosen, [], [], []), [{"id": "b2:x", "name": PIPES[1]["name"], "reason": "gone"}])
    data = json.load(open(path))
    assert data["kind"] == "streamsets" and data["selection"] == its.describe(SPEC)
    assert (data["include"], data["exclude"], data["matched"], data["extracted"]) == (SPEC["include"], SPEC["exclude"], 4, 3)
    assert [p["id"] for p in data["pipelines"]] == [p["id"] for p in chosen]
    assert data["not_extracted"] == [{"id": "b2:x", "name": PIPES[1]["name"], "reason": "gone"}]


# ------------------------------------------------------------------ pipelines only earlier runs know about

def rep(pid, name):
    return {"pipeline_name": name, "metadata": {"pipeline_id": pid} if pid else {}}


def test_choose_adds_what_earlier_runs_validated_and_the_report_file_lacks(fake_streamsets):
    base = [rep("d4:x", PIPES[3]["name"])]
    known = [{"id": "d4:x", "name": "renamed since"}, {"id": "c3:x", "name": PIPES[2]["name"]},
             {"id": None, "name": PIPES[2]["name"].lower()}, {"id": None, "name": PIPES[0]["name"]},   # older runs saved no id
             {"id": "z9:x", "name": "Deleted"}, {"id": "z8:x", "name": PIPES[3]["name"]}]   # z8: made again as d4
    pick = its.choose(None, base, known)
    assert [p["id"] for p in pick.added] == ["c3:x", "a1:x"]
    assert pick.chosen == [PIPES[3]] + pick.added and pick.base == [] and pick.old == {"d4:x": base[0]}   # read live, not from the file
    assert pick.skipped == [{"name": "Deleted", "reason": "it isn't in StreamSets any more"}]


def test_choose_reads_every_pipeline_of_the_report_file_live(fake_streamsets):
    gone = rep(None, "One")
    base = [gone, rep("b2:x", "renamed since"), rep("old", PIPES[0]["name"].upper()), rep("b2:x", "listed twice")]
    pick = its.choose(None, base, [{"id": "q", "name": "one"}])
    assert pick.chosen == [PIPES[1], PIPES[0]] and pick.added == [] and pick.skipped == []   # by id, else by name
    assert pick.base == [gone] and pick.stale == [{"name": "One", "reason": its.GONE}]   # not there: its saved copy
    assert its.choose(None, None, [{"id": "a1:x", "name": "x"}]) == its.Choice([])   # unreadable report: the script says so


def test_choose_with_a_streamsets_block_respects_exclude(fake_streamsets):
    known = [{"id": p["id"], "name": p["name"]} for p in PIPES]
    pick = its.choose(SPEC, None, known)
    assert len(pick.chosen) == 5 and [p["id"] for p in pick.added] == ["e5:x"]   # f6 (*_TEST_*) is excluded


def test_choose_says_why_when_streamsets_is_down(fake_streamsets, monkeypatch):
    def down(refresh=False):
        raise RuntimeError("boom")
    monkeypatch.setattr(ssx, "_pipelines", down)
    pick = its.choose(None, [rep("a1:x", "A")], [{"id": "b2:x", "name": "B"}])
    assert pick.chosen == [] and [r["pipeline_name"] for r in pick.base] == ["A"] and pick.stale[0]["name"] == "A"
    assert pick.added == [] and pick.skipped[0]["name"] == "B" and "couldn't list the pipelines" in pick.skipped[0]["reason"]


def test_many_warnings_with_one_reason_are_one_line():
    items = [{"name": f"P{i}", "reason": "down"} for i in range(7)] + [{"name": "Q", "reason": "gone"}]
    assert its.grouped(items) == [("P0, P1, P2, P3, P4 and 2 more", "down"), ("Q", "gone")]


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


def test_a_batch_cut_off_while_writing_and_a_shared_name_are_failures(fake_streamsets, tmp_path):
    chosen = [{"id": "a1:x", "name": "Same"}, {"id": "b2:x", "name": "Same"}, {"id": "c3:x", "name": "Cut"}]
    ex = its.Extraction(chosen, str(tmp_path), its.extractor())
    ex.batches = [[0], [1]]
    (tmp_path / "batch_0.json").write_text(json.dumps([{"pipeline_name": "Same", "metadata": {"pipeline_id": "a1:x"}}]))
    (tmp_path / "batch_1.json").write_text('[{"pipeline_name": "Cut", "meta')   # the extractor timed out mid write
    report, failures = ex.finish("")
    assert len(json.load(open(report))) == 1
    assert [f["id"] for f in failures] == ["b2:x", "c3:x"]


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


def test_review_of_a_report_file_with_a_pipeline_streamsets_doesnt_have(app_client, monkeypatch, tmp_path):
    A, c = app_client
    rep = tmp_path / "file.json"
    rep.write_text(json.dumps([{"pipeline_number": 1, "pipeline_name": "From the file"}]))
    monkeypatch.setitem(A.CONFIG["it_validation"], "lift", {"config_path": A.CONFIG["it_validation"]["lift"]["config_path"],
                                                            "report_path": str(rep)})
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert [p["pipeline_name"] for p in plan["pipelines"]] == ["From the file"]
    assert plan["origin"] == {"kind": "file", "path": str(rep), "matched": 1, "extracted": 0,
                              "stale": [{"name": "From the file", "reason": its.GONE}]}


@pytest.fixture
def one_in_file(app_client, monkeypatch, tmp_path):
    """Lift's report file has one pipeline; earlier saved runs validated two (what the user's page showed)."""
    A, c = app_client
    f = tmp_path / "file.json"
    f.write_text(json.dumps([{"pipeline_number": 1, **rep("d4:x", "name when it was saved")}]))
    monkeypatch.setitem(A.CONFIG["it_validation"], "lift", {"config_path": A.CONFIG["it_validation"]["lift"]["config_path"],
                                                            "report_path": str(f)})
    monkeypatch.setitem(A.CONFIG, "snowflake", {"database": "D", "schema": "S", "table_name": "T"})
    asked = []

    class Cur:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def execute(self, sql, args, timeout=None): asked.append((sql, args))
        def fetchall(self): return [("d4:x", PIPES[3]["name"]), ("c3:x", PIPES[2]["name"])]

    class Pool:
        def connection(self): return self
        def cursor(self): return Cur()
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def close_all(self): pass
    monkeypatch.setattr(A, "it_report_pool", Pool())
    return A, c, str(f), asked


def test_review_adds_a_pipeline_earlier_runs_validated(one_in_file, monkeypatch):
    A, c, path, asked = one_in_file
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert [p["pipeline_name"] for p in plan["pipelines"]] == [PIPES[2]["name"], PIPES[3]["name"]]
    # the file's own pipeline is read live too: its name is today's, not the one in the file
    assert plan["origin"] == {"kind": "file", "path": path, "matched": 1, "extracted": 1, "added": [PIPES[2]]}
    assert "FROM D.S.T r" in asked[0][0] and asked[0][1] == ("LIFT",)

    monkeypatch.setenv("FAIL_IDS", "c3:x")   # can't be read: warn, review the file's own
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert [(p["pipeline_name"], p["status"]) for p in plan["pipelines"]] == [(PIPES[3]["name"], "READY")]
    assert plan["origin"]["not_added"] == [{"name": PIPES[2]["name"], "reason": "401 Unauthorized"}]

    monkeypatch.setattr(ssx, "_extractor_status", lambda cfg: {"ready": False, "reason": "No extractor here"})
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert len(plan["pipelines"]) == 1 and plan["origin"]["not_added"][0]["reason"] == "No extractor here"
    assert plan["origin"]["stale"] == [{"name": PIPES[3]["name"], "reason": "No extractor here"}]
    monkeypatch.setattr(ssx, "_extractor_status", lambda cfg: {"ready": True, "reason": None})
    monkeypatch.setenv("FAIL_IDS", "d4:x")   # only the file's own can't be read: its saved copy, and it says so
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert {p["pipeline_name"] for p in plan["pipelines"]} == {PIPES[2]["name"], "name when it was saved"}
    assert (plan["origin"]["matched"], plan["origin"]["extracted"]) == (1, 0)
    assert plan["origin"]["stale"] == [{"name": PIPES[3]["name"], "reason": "401 Unauthorized"}]
    monkeypatch.delenv("FAIL_IDS")

    monkeypatch.setitem(A.CONFIG["it_validation"]["lift"], "auto_add", False)
    asked.clear()
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert plan["origin"] == {"kind": "file", "path": path, "matched": 1, "extracted": 1} and not asked


@pytest.mark.parametrize("db_name,saved_as", [("insight7", ("INSIGHT7",)), ("rimdocs", ("RIMDOCS",)), ("haq", ("HAQ", "MARIADB")), ("lift", ("LIFT",))])
def test_every_source_adds_its_own_missing_pipelines(one_in_file, monkeypatch, tmp_path, db_name, saved_as):
    A, c, path, asked = one_in_file
    block = dict(A.CONFIG["it_validation"]["lift"])
    monkeypatch.setitem(A.CONFIG["it_validation"], db_name, block)
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": db_name}))
    assert plan["origin"]["added"] == [PIPES[2]] and asked[-1][1] == saved_as
    # the name its runs are saved under, when the validation config sets one
    (tmp_path / "own.json").write_text(json.dumps({"validation": {"database_name": "MY_NAME", "report_path": path}}))
    monkeypatch.setitem(A.CONFIG["it_validation"], db_name, {"config_path": str(tmp_path / "own.json")})
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": db_name}))
    assert asked[-1][1] == ("MY_NAME", *saved_as) and plan["origin"]["added"] == [PIPES[2]] and plan["origin"]["path"] == path


def test_review_goes_on_when_the_saved_runs_cant_be_read(one_in_file, monkeypatch):
    A, c, path, _ = one_in_file

    class Down:
        def connection(self): raise RuntimeError("no Snowflake")
        def close_all(self): pass
    monkeypatch.setattr(A, "it_report_pool", Down())
    (plan,) = sse(c.post("/api/it-validation-plan", json={"db": "lift"}))
    assert plan["origin"] == {"kind": "file", "path": path, "matched": 1, "extracted": 1, "unchecked": True} and len(plan["pipelines"]) == 1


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
    assert f"Pipelines from StreamSets: {its.describe(SPEC)}" in text and not any("Report:" in t for t in text)
    assert "4 pipelines match " + its.describe(SPEC) + ":" in text
    validated = [t for t in text if t.startswith("validated ")]
    assert len(validated) == 4 and validated[0].startswith("validated 1 ")
    assert 'source {"kind": "streamsets", "matched": 4, "extracted": 4}' in text   # the script is told where they came from
    assert "odd line" in text   # a NUL in the output used to block every later write, and the run ended up 'lost'
    assert "Lift validation completed. Results saved to Snowflake." in text
    assert evs[-1]["type"] == "done" and evs[-1]["returncode"] == 0
    assert status_of(run_db, evs[0]["run_id"])["status"] == "success"


def test_a_database_blip_doesnt_show_the_run_as_failed(run_db, app_client, monkeypatch):
    A, c = app_client
    run_id = run(c)[0]["run_id"]

    async def down(*a, **kw):
        raise RuntimeError("connection refused")
    monkeypatch.setattr(A, "_it_db", down)

    async def seen():
        return [json.loads(x[6:]) async for x in A._it_watch(run_id)]
    assert [e["type"] for e in asyncio.run(seen())] == ["run"]   # no done: the page reconnects and resumes


def test_a_pipeline_that_cant_be_read_fails_the_run_but_the_rest_are_validated(run_db, app_client, monkeypatch):
    A, c = app_client
    monkeypatch.setenv("FAIL_IDS", "b2:x")
    evs = run(c)
    errors = lines(evs, "error")
    assert f"{PIPES[1]['name']} not validated, couldn't read it from StreamSets: 401 Unauthorized" in errors
    assert any("1 pipeline couldn't be read from StreamSets and weren't validated" in e for e in errors)
    assert len([t for t in lines(evs) if t.startswith("validated ")]) == 3
    assert f"unread {PIPES[1]['name']}" in lines(evs)   # and the script saves it with the run as a failed pipeline
    assert status_of(run_db, evs[0]["run_id"])["status"] == "failed"


def test_run_adds_a_pipeline_earlier_runs_validated(run_db, one_in_file, monkeypatch):
    A, c, _, _ = one_in_file
    evs = run(c)
    text = lines(evs)
    assert f"⚠️ {PIPES[2]['name']} isn't in the report file, but an earlier run validated it. Adding it from StreamSets" in text
    assert [t for t in text if t.startswith("validated ")] == [f"validated 1 {PIPES[2]['name']}", f"validated 2 {PIPES[3]['name']}"]
    assert evs[-1]["returncode"] == 0

    monkeypatch.setenv("FAIL_IDS", "c3:x")   # it was a bonus, so the run still succeeds without it
    evs = run(c)
    assert any(f"couldn't be added: {PIPES[2]['name']} (401 Unauthorized)" in t for t in lines(evs)) and not lines(evs, "error")
    assert [t for t in lines(evs) if t.startswith("validated ")] == [f"validated 1 {PIPES[3]['name']}"]
    assert evs[-1]["returncode"] == 0


def test_run_uses_the_saved_copy_only_when_streamsets_cant_be_read(run_db, one_in_file, monkeypatch):
    A, c, _, _ = one_in_file

    def down(refresh=False):
        raise RuntimeError("boom")
    monkeypatch.setattr(ssx, "_pipelines", down)
    evs = run(c)
    assert any("using the report file's saved copy, which can be old: name when it was saved (couldn't list" in t for t in lines(evs))
    assert [t for t in lines(evs) if t.startswith("validated ")] == ["validated 1 name when it was saved"]
    assert evs[-1]["returncode"] == 0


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


# ------------------------------------------------------------------ parameters kept in files on a Data Collector

FILE = '${runtime:loadResource("parameters/RID/%s/Snowflake_RID_Database.txt", false)}'
UNREAD = "${Snowflake_RID_Database} (unable to resolve)"
SSH = "   \u274c Failed to connect to SDC sdc1.jnj.com: untrusted host key SHA256:abc for sdc1.jnj.com\n"


def entry(database, folder="QA", schema="MGR_CORE"):
    return {"pipeline_name": "P", "metadata": {"pipeline_id": "p:x"},
            "parameters": {"all_definitions": {"Snowflake_RID_Database": {"definition": FILE % folder}}},
            "pipeline_flow": {"targets": [{"technology": "Snowflake", "configuration": {"Database": database, "Schema": schema}}]}}


def settled(live, copy, output=""):
    its.settle_target(live, copy, output)
    return live["pipeline_flow"]["targets"][0]["configuration"]["Database"], live.get("_notes"), live.get("_unread")


def test_an_unread_database_comes_from_the_saved_copy_with_a_warning():
    db, notes, why = settled(entry(UNREAD), entry("DEV_RAW"), SSH)
    assert db == "DEV_RAW"
    assert notes == ["Snowflake database DEV_RAW comes from the saved report file, which can be old. StreamSets keeps it in "
                     "parameter Snowflake_RID_Database, and couldn't sign in to Data Collector sdc1.jnj.com "
                     "(untrusted host key SHA256:abc for sdc1.jnj.com)."]
    assert "sdc1.jnj.com" in why


@pytest.mark.parametrize("copy", [None, entry(UNREAD), entry("PRD_RAW", folder="PROD")])   # none, no better, another file
def test_an_unread_database_is_never_guessed(copy):
    db, notes, why = settled(entry(UNREAD), copy)
    assert (db, notes) == (UNREAD, None) and why == "the file isn't on any Data Collector this server can read"


def test_a_live_database_wins_and_a_different_saved_one_is_named():
    assert settled(entry("QA_RAW"), entry("qa_raw")) == ("QA_RAW", None, None)
    assert settled(entry("QA_RAW"), entry("DEV_RAW")) == (
        "QA_RAW", ["Snowflake database QA_RAW is used, as StreamSets has it. The saved report file says DEV_RAW."], None)


def test_the_extracted_report_is_settled(tmp_path, monkeypatch):
    monkeypatch.setattr(ssx, "_script_env", lambda *a: {})
    ex = its.Extraction([{"id": "p:x", "name": "P"}], str(tmp_path), {"script_path": "x.py", "run_timeout": 1, "python_path": "py"},
                        [], {"p:x": entry("DEV_RAW")})
    (tmp_path / "batch_0.json").write_text(json.dumps([entry(UNREAD)]))
    path, failures = ex.finish(SSH)
    assert not failures
    assert json.load(open(path))[0]["pipeline_flow"]["targets"][0]["configuration"]["Database"] == "DEV_RAW"
