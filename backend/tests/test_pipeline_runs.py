"""Pipeline Studio runs belong to the server, not the browser: they keep going when the tab closes or the session
expires, anyone can watch or stop them, and a review can be confirmed from any server.

Runs the real endpoints against a real PostgreSQL, with small stand-in scripts for the StreamSets extractor and
the validator:
    PIPELINE_RUNS_TEST_PG_DSN="host=localhost port=5432 user=postgres password=pg dbname=regtest" \\
        python -m pytest tests/test_pipeline_runs.py -q
and is skipped without it. The portal's tables go in a throwaway schema.
"""
import json
import os
import sys
import textwrap
import time
import uuid

import pytest

DSN = os.environ.get("PIPELINE_RUNS_TEST_PG_DSN")
pytestmark = pytest.mark.skipif(not DSN, reason="PIPELINE_RUNS_TEST_PG_DSN not set")
SCHEMA = "smarthub_test_" + uuid.uuid4().hex[:8]

ME = {"X-Test-User": "me@x.com", "X-Test-Perms": "runITChecks"}
OTHER = {"X-Test-User": "other@x.com", "X-Test-Perms": "runITChecks"}
NOBODY = {"X-Test-User": "nobody@x.com", "X-Test-Perms": ""}

# The extractor: writes a one-pipeline report. The validator: a plan for --plan, else a result; it prints the
# source password it was handed (scrubbing must catch it) and sleeps FAKE_SLEEP seconds first.
EXTRACTOR = """
import json, sys, time
a = sys.argv
out = a[a.index('--output') + 1]
print('extracting', a[a.index('--pipeline') + 1], flush=True)
json.dump([{"pipeline_name": "Pipe One", "pipeline_flow": {"sources": [], "targets": []}}], open(out, 'w'))
print('extracted', flush=True)
"""
RUNNER = """
import json, os, sys, time
a = sys.argv
out = a[a.index('--output') + 1]
if '--overrides' in a:
    ov = json.load(open(a[a.index('--overrides') + 1]))
    print('using password', (ov.get('source') or {}).get('password'), flush=True)
time.sleep(float(os.environ.get('FAKE_SLEEP', '0')))
if '--plan' in a:
    ok = os.environ.get('FAKE_PLAN_OK', '1') == '1'
    json.dump({"plan": [{"pipeline_name": "Pipe One", "ok": ok, "tables": [{"source": "A", "target": "A"}]}]}, open(out, 'w'))
    print('planned', flush=True)
elif os.environ.get('FAKE_ODD'):
    sys.stdout.buffer.write(b'odd \\x00 line\\n'); sys.stdout.flush()
    json.dump({"results": [{"pipeline_name": "Pipe\\x00 \\ud800One", "status": "SUCCESS", "ratio": float('nan')}]}, open(out, 'w'))
else:
    print('[1/1] A - PASSED', flush=True)
    json.dump({"results": [{"pipeline_name": "Pipe One", "status": "SUCCESS"}]}, open(out, 'w'))
"""


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    from fastapi import FastAPI, Header
    from fastapi.testclient import TestClient
    import auth
    import db

    db.close_pool()
    os.environ["SMARTHUB_DB_DSN"] = DSN
    os.environ["SMARTHUB_DB_SCHEMA"] = SCHEMA
    db._settings = None
    db._ready = False

    import pipeline_runs as pr
    import pipeline_validation as pv
    import streamsets_extractor as ssx

    d = tmp_path_factory.mktemp("pv")
    (d / "extract.py").write_text(textwrap.dedent(EXTRACTOR))
    (d / "runner.py").write_text(textwrap.dedent(RUNNER))
    (d / "config.json").write_text("{}")
    mp = pytest.MonkeyPatch()
    mp.setattr(ssx, "_check_id", lambda pid: None)
    mp.setattr(ssx, "_settings", lambda: {"python_path": sys.executable, "script_path": str(d / "extract.py"), "run_timeout": 60})
    mp.setattr(ssx, "_extractor_status", lambda ext: {"ready": True, "reason": None})
    mp.setattr(ssx, "_pipelines", lambda refresh=False: {"pipelines": [{"id": "p1", "name": "Pipe One"},
                                                                      {"id": "p2", "name": "Pipe Two"},
                                                                      {"id": "p3", "name": "Pipe Three"}]})
    mp.setattr(ssx, "_script_env", lambda ext, cfg, work: dict(os.environ))
    mp.setattr(pv, "_validation_settings", lambda name: {"script": "unused", "config": str(d / "config.json"),
                                                         "python": sys.executable, "timeout": 60})
    mp.setattr(pv, "RUNNER", str(d / "runner.py"))
    audits = []

    async def audit(action, user, target, details):
        audits.append((action, user, target, details))
    mp.setattr(pv, "_audit", audit)

    async def fake_auth(x_test_user: str = Header(...), x_test_perms: str = Header("")):
        return {"user": {"email": x_test_user, "name": f"{x_test_user.split('@')[0].title()} [JRDUS]"}, "role": "user",
                "permissions": {p: True for p in x_test_perms.split(",") if p}}

    app = FastAPI()
    app.include_router(pv.pipeline_validation_router)
    app.dependency_overrides[auth.require_auth] = fake_auth
    with TestClient(app) as client:
        yield {"client": client, "pr": pr, "pv": pv, "db": db, "audits": audits, "mp": mp}
    mp.undo()
    with db.transaction() as conn:
        conn.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE')
    db.close_pool()


def events(resp, until=None):
    """SSE data events of a streamed response, stopping after `until` (a type) if given."""
    out = []
    for line in resp.iter_lines():
        if line.startswith("data: "):
            ev = json.loads(line[6:])
            out.append(ev)
            if ev.get("type") == "done" or ev.get("type") == until:
                break
    return out


def post(env, path, body, who=ME, until=None):
    with env["client"].stream("POST", f"/api/pipeline-validation/{path}", json=body, headers=who) as r:
        assert r.status_code == 200
        return events(r, until)


def watch(env, run_id, after=0, who=ME):
    with env["client"].stream("GET", f"/api/pipeline-validation/runs/{run_id}/stream?after={after}", headers=who) as r:
        assert r.status_code == 200
        return events(r)


def row(env, run_id):
    with env["db"].transaction(read_only=True) as conn:
        return conn.execute("SELECT * FROM pv_runs WHERE id = ?", (run_id,)).fetchone()


def wait_finished(env, run_id, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        r = row(env, run_id)
        if r and r["finished_at"]:
            return r
        time.sleep(0.2)
    raise AssertionError(f"run {run_id} didn't finish")


def test_review_then_confirm_validates_the_reviewed_extract(env):
    evs = post(env, "prepare", {"pipeline_id": "p1", "db": "lift"})
    run = evs[0]["run"]
    assert evs[0]["type"] == "run" and run["mine"] and run["phase"] == "prepare" and run["started_by"] == "Me"
    plan = next(e for e in evs if e["type"] == "plan")
    assert plan["token"] and plan["expires_in"] == env["pv"].REVIEW_TTL
    assert evs[-1] == {**evs[-1], "type": "done", "ok": True, "status": "success"}
    assert all("seq" in e and "ts" in e for e in evs[1:])
    assert row(env, run["id"])["status"] == "success"

    # another user watching the review never sees its token
    assert next(e for e in watch(env, run["id"], who=OTHER) if e["type"] == "plan")["token"] is None

    evs = post(env, "run", {"pipeline_id": "p1", "db": "lift", "token": plan["token"]})
    kinds = [e["type"] for e in evs]
    assert kinds[0] == "run" and "extract" in kinds and "plan" in kinds and "result" in kinds
    assert not any(e.get("step") == "extract" and e.get("state") == "running" for e in evs)   # not extracted again
    assert evs[-1]["ok"] is True

    again = post(env, "run", {"pipeline_id": "p1", "db": "lift", "token": plan["token"]})
    assert again[0]["status"] == 410 and again[-1]["type"] == "done"


def test_review_only_holds_for_the_same_logins(env):
    plan = next(e for e in post(env, "prepare", {"pipeline_id": "p1", "db": "lift"}) if e["type"] == "plan")
    changed = post(env, "run", {"pipeline_id": "p1", "db": "haq", "token": plan["token"]})
    assert changed[0]["status"] == 409
    # someone else can't redeem my review
    plan = next(e for e in post(env, "prepare", {"pipeline_id": "p1", "db": "lift"}) if e["type"] == "plan")
    assert post(env, "run", {"pipeline_id": "p1", "db": "lift", "token": plan["token"]}, who=OTHER)[0]["status"] == 410
    # a refused confirm leaves no run behind and frees the pipeline
    with env["db"].transaction(read_only=True) as conn:
        assert not conn.execute("SELECT 1 FROM pv_runs WHERE finished_at IS NULL").fetchall()


def test_closing_the_tab_doesnt_stop_the_run(env, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "2")
    first = post(env, "run", {"pipeline_id": "p1", "db": "lift"}, until="log")   # leave after the first log line
    run_id = first[0]["run"]["id"]
    assert row(env, run_id)["finished_at"] is None
    done = wait_finished(env, run_id)
    assert done["status"] == "success" and done["ok"] is True

    # back later (any user): the whole run replays, result included; or just what was missed
    evs = watch(env, run_id, who=OTHER)
    assert evs[0]["run"]["mine"] is False and evs[0]["run"]["status"] == "success"
    assert any(e["type"] == "result" for e in evs) and evs[-1]["type"] == "done" and evs[-1]["ok"] is True
    last_seen = first[-1]["seq"]
    rest = watch(env, run_id, after=last_seen)
    assert rest[1]["seq"] == last_seen + 1


def test_one_run_per_pipeline_and_everyone_sees_it(env, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "3")
    mine = post(env, "run", {"pipeline_id": "p2", "db": "lift"}, until="run")[0]["run"]
    busy = post(env, "prepare", {"pipeline_id": "p2", "db": "lift"}, who=OTHER)
    assert busy[0]["type"] == "busy" and busy[0]["run"]["id"] == mine["id"] and busy[0]["run"]["started_by"] == "Me"
    assert "already being validated by Me" in busy[0]["message"]

    listed = env["client"].get("/api/pipeline-validation/runs?active=true", headers=OTHER).json()["runs"]
    assert [r["id"] for r in listed] == [mine["id"]] and listed[0]["mine"] is False and listed[0]["status"] == "running"
    assert "started_by_email" not in listed[0]
    assert env["client"].get("/api/pipeline-validation/runs", headers=NOBODY).status_code == 403
    wait_finished(env, mine["id"])
    assert not env["client"].get("/api/pipeline-validation/runs?active=true", headers=ME).json()["runs"]


def test_anyone_can_stop_a_run_and_it_stops_at_once(env, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "60")
    run_id = post(env, "run", {"pipeline_id": "p3", "db": "lift"}, until="run")[0]["run"]["id"]
    time.sleep(1.5)   # the validator is now sleeping
    r = env["client"].post(f"/api/pipeline-validation/runs/{run_id}/stop", headers=OTHER)
    assert r.status_code == 200
    t0 = time.time()
    done = wait_finished(env, run_id, timeout=15)
    assert time.time() - t0 < 10 and done["status"] == "stopped" and done["stop_requested_by"] == "Other"
    evs = watch(env, run_id)
    assert evs[-1]["status"] == "stopped" and any(e.get("message") == "Stopped by Other" for e in evs)
    assert env["client"].post(f"/api/pipeline-validation/runs/{run_id}/stop", headers=OTHER).status_code == 404
    assert env["client"].post("/api/pipeline-validation/runs/nope/stop", headers=OTHER).status_code == 400
    assert any(a[0] == "pipeline_validation_cancelled" for a in env["audits"])


def test_straight_through_validates_in_the_same_run(env):
    evs = post(env, "prepare", {"pipeline_id": "p1", "db": "lift", "auto": True})
    plan = next(e for e in evs if e["type"] == "plan")
    assert plan["token"] is None and any(e["type"] == "result" for e in evs) and evs[-1]["ok"] is True


def test_failed_checks_stop_straight_through(env, monkeypatch):
    monkeypatch.setenv("FAKE_PLAN_OK", "0")
    evs = post(env, "prepare", {"pipeline_id": "p1", "db": "lift", "auto": True})
    assert not any(e["type"] == "result" for e in evs) and evs[-1]["ok"] is False and evs[-1]["status"] == "failed"


def test_logins_never_reach_the_log(env):
    evs = post(env, "run", {"pipeline_id": "p1", "db": "lift",
                            "source": {"user": "svc", "password": "hunter2-secret", "connection": ""}})
    logs = [e["message"] for e in evs if e["type"] == "log"]
    assert "using password ********" in logs and not any("hunter2" in m for m in logs)
    with env["db"].transaction(read_only=True) as conn:
        stored = conn.execute("SELECT string_agg(event::text, ' ') AS t FROM pv_run_events").fetchone()["t"]
    assert "hunter2" not in stored


def test_a_dead_server_s_run_shows_as_lost(env):
    pr = env["pr"]
    dead = uuid.uuid4().hex
    with env["db"].transaction() as conn:
        conn.execute("""INSERT INTO pv_runs (id, pipeline_id, db, phase, started_by, heartbeat_at)
                        VALUES (?, 'p9', 'lift', 'run', 'Ghost', now() - interval '5 minutes')""", (dead,))
    evs = watch(env, dead)
    assert evs[-1]["type"] == "done" and evs[-1]["status"] == "lost"
    assert any("stopped responding" in e.get("message", "") for e in evs)
    assert row(env, dead)["status"] == "lost"
    # and the pipeline is free again
    with env["db"].transaction(read_only=True) as conn:
        assert not conn.execute("SELECT 1 FROM pv_runs WHERE pipeline_id = 'p9' AND finished_at IS NULL").fetchall()
    assert pr.STALE_SECONDS == 60


def test_server_shutdown_closes_its_runs(env, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "60")
    run_id = post(env, "run", {"pipeline_id": "p2", "db": "lift"}, until="run")[0]["run"]["id"]
    time.sleep(1)
    env["pv"].shutdown()
    r = row(env, run_id)
    assert r["status"] == "lost" and r["finished_at"]
    evs = watch(env, run_id)
    assert evs[-1]["status"] == "lost" and any("server restarted" in e.get("message", "") for e in evs)
    wait_finished(env, run_id)
    time.sleep(1)   # let the driver wind down before the next test reuses the slot


def test_a_server_only_takes_two_runs_at_once(env, monkeypatch):
    monkeypatch.setenv("FAKE_SLEEP", "4")
    a = post(env, "run", {"pipeline_id": "p1", "db": "lift"}, until="run")[0]["run"]["id"]
    b = post(env, "run", {"pipeline_id": "p2", "db": "lift"}, until="run")[0]["run"]["id"]
    third = post(env, "run", {"pipeline_id": "p3", "db": "lift"})
    assert third[0]["status"] == 429 and third[-1]["type"] == "done"
    # full, but that pipeline is already running: you're shown that run, not "server busy"
    again = post(env, "prepare", {"pipeline_id": "p1", "db": "lift"}, who=OTHER)
    assert again[0]["type"] == "busy" and again[0]["run"]["id"] == a
    for rid in (a, b):
        assert wait_finished(env, rid)["status"] == "success"
    time.sleep(0.5)
    assert post(env, "run", {"pipeline_id": "p3", "db": "lift"})[-1]["ok"] is True


def test_characters_postgres_refuses_dont_kill_the_run(env, monkeypatch):
    """NUL, a lone surrogate or NaN used to fail every later write, so a good run ended up 'lost'."""
    monkeypatch.setenv("FAKE_ODD", "1")
    evs = post(env, "run", {"pipeline_id": "p1", "db": "lift"})
    assert evs[-1]["type"] == "done" and evs[-1]["ok"] is True
    assert any(e.get("message") == "odd  line" for e in evs)
    assert next(e for e in evs if e["type"] == "result")["result"] == [{"pipeline_name": "Pipe ?One", "status": "SUCCESS", "ratio": None}]


def test_a_database_blip_ends_the_stream_without_calling_the_run_finished(env, monkeypatch):
    run_id = post(env, "run", {"pipeline_id": "p1", "db": "lift"})[0]["run"]["id"]
    pr, real, calls = env["pr"], env["pr"]._db, []

    async def flaky(fn, *args, **kw):
        calls.append(1)
        if len(calls) > 1:
            raise RuntimeError("connection refused")
        return await real(fn, *args, **kw)
    monkeypatch.setattr(pr, "READ_BATCH", 2)   # so the stream needs a second read
    monkeypatch.setattr(pr, "_db", flaky)
    evs = watch(env, run_id)
    assert evs[0]["type"] == "run" and len(evs) == 3
    assert not any(e["type"] in ("done", "error") for e in evs)   # the page reconnects from the last seq
    monkeypatch.setattr(pr, "_db", real)
    assert watch(env, run_id, after=evs[-1]["seq"])[-1]["ok"] is True
