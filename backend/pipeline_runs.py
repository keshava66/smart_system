"""Pipeline Studio runs, shared through the portal database (tables in V014__pipeline_validation_runs.sql).

The server that starts a run owns its processes and keeps them going whoever is watching. Closing the tab or an
expired session only drops a watcher. The owner writes every event to pv_run_events in small batches, heartbeats
about once a second and sends NOTIFY pv_run_event; every server LISTENs, so watchers anywhere wake at once (polling
every second is the fallback). A stop request is a column plus NOTIFY pv_run_stop, so the owner stops right away.
A run whose owner stops heartbeating (crash, kill, restart) is marked 'lost' after STALE_SECONDS.

Same model as the IT Checks runs in app.py (it_runs).
"""
import asyncio
import hashlib
import json
import logging
import math
import select
import socket
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import db

logger = logging.getLogger(__name__)

STALE_SECONDS = 60      # no heartbeat for this long = the owning server died
KEEP_DAYS = 90          # finished runs older than this are pruned when a new one starts
FLUSH = 0.15            # seconds between writes while a run is busy
HEARTBEAT = 1.0         # seconds between heartbeats (and stop checks) when nothing else happens
FALLBACK = 1.0          # watchers re-read this often if a NOTIFY never arrives
PING = 15.0             # seconds of silence before an SSE comment, so proxies keep the stream open
READ_BATCH = 200        # events per read; a result event can be large

_EVENT_CHANNEL, _STOP_CHANNEL = "pv_run_event", "pv_run_stop"


class ReviewError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _storable(x):
    """x without what Postgres refuses in jsonb (NUL, lone surrogates, NaN and Infinity)."""
    if isinstance(x, str):
        return x.replace("\x00", "").encode("utf-8", "replace").decode("utf-8")
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {_storable(str(k)): _storable(v) for k, v in x.items()}
    return [_storable(v) for v in x] if isinstance(x, (list, tuple)) else x


def _sse(ev: Dict[str, Any]) -> str:
    return f"data: {json.dumps(ev, default=str, ensure_ascii=False)}\n\n"


async def _db(fn, *args, read_only: bool = False):
    """One short unit of database work, off the event loop."""
    def job():
        with db.transaction(read_only=read_only) as conn:
            return fn(conn, *args)
    return await asyncio.to_thread(job)


def _reap(conn):
    """Close runs whose server stopped heartbeating."""
    conn.execute(f"""UPDATE pv_runs SET status = 'lost', finished_at = now()
                     WHERE finished_at IS NULL AND heartbeat_at < now() - interval '{STALE_SECONDS} seconds'""")


# ── wake-ups (LISTEN on one thread per process) ─────────────────────────────────
class _Wake:
    """Per-run signal. Waiters take .ev before reading the database, so a wake during the read still counts."""
    def __init__(self):
        self.ev = asyncio.Event()
        self.users = 0

    def fire(self):
        old, self.ev = self.ev, asyncio.Event()
        old.set()


_EVENT_WAKE: Dict[str, _Wake] = {}
_STOP_WAKE: Dict[str, _Wake] = {}
_listener_started = False
_listener_lock = threading.Lock()


def _wake(table: Dict[str, _Wake], run_id: str) -> _Wake:
    w = table.get(run_id)
    if w is None:
        w = table[run_id] = _Wake()
    w.users += 1
    return w


def _unwake(table: Dict[str, _Wake], run_id: str, w: _Wake):
    w.users -= 1
    if w.users <= 0 and table.get(run_id) is w:
        del table[run_id]


def _start_listener():
    global _listener_started
    with _listener_lock:
        if _listener_started:
            return
        _listener_started = True
    loop = asyncio.get_running_loop()

    def on_notify(channel, run_id):
        w = (_EVENT_WAKE if channel == _EVENT_CHANNEL else _STOP_WAKE).get(run_id)
        if w:
            w.fire()

    def listen_forever():
        backoff = 1
        while True:
            conn = None
            try:
                conn = db.open_connection(application_name="smarthub-pv-listen")
                conn.autocommit = True
                with conn.cursor() as cur:
                    cur.execute(f"LISTEN {_EVENT_CHANNEL}; LISTEN {_STOP_CHANNEL};")
                backoff, idle = 1, 0.0
                while True:
                    if select.select([conn], [], [], 5)[0]:
                        conn.poll()
                        while conn.notifies:
                            n = conn.notifies.pop(0)
                            loop.call_soon_threadsafe(on_notify, n.channel, n.payload)
                        idle = 0.0
                    else:
                        idle += 5
                        if idle >= 30:   # quiet, so make sure the connection is still alive
                            with conn.cursor() as cur:
                                cur.execute("SELECT 1")
                            idle = 0.0
            except Exception as e:   # noqa: BLE001 - watchers fall back to polling meanwhile
                logger.warning("Pipeline Studio run listener: %s; reconnecting in %ss", e, backoff)
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:   # noqa: BLE001
                        pass
            time.sleep(backoff)
            backoff = min(backoff * 2, 30)

    threading.Thread(target=listen_forever, name="pv-run-listener", daemon=True).start()


# ── starting a run ──────────────────────────────────────────────────────────────
def new_id() -> str:
    return uuid.uuid4().hex


def _public(row) -> Dict[str, Any]:
    """A run as any viewer may see it (no e-mail, no review token)."""
    if row is None:
        return None
    return {k: row[k] for k in ("id", "pipeline_id", "pipeline_name", "db", "phase", "auto", "write", "started_by",
                                "started_at", "finished_at", "status", "ok", "seconds", "stop_requested_by")
            } | {"seconds": float(row["seconds"]) if row["seconds"] is not None else None}


_RUN_COLS = """id, pipeline_id, pipeline_name, db, phase, auto, write, started_by, started_by_email, started_at,
               finished_at, ok, seconds, stop_requested_by, host,
               CASE WHEN finished_at IS NULL AND heartbeat_at < now() - interval '%d seconds' THEN 'lost'
                    ELSE status END AS status""" % STALE_SECONDS


async def claim(meta: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Record a new run (meta: id, pipeline_id, pipeline_name, db, phase, auto, write, started_by,
    started_by_email). Returns None when it's ours, else the run already going for that pipeline."""
    def go(conn):
        _reap(conn)
        conn.execute(f"DELETE FROM pv_runs WHERE started_at < now() - interval '{KEEP_DAYS} days'")
        conn.execute("SAVEPOINT claim")
        try:
            conn.execute("""INSERT INTO pv_runs (id, pipeline_id, pipeline_name, db, phase, auto, write, started_by,
                                                 started_by_email, host)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                         (meta["id"], meta["pipeline_id"], meta["pipeline_name"], meta["db"], meta["phase"],
                          bool(meta["auto"]), bool(meta["write"]), meta["started_by"], meta["started_by_email"],
                          socket.gethostname()))
            return None
        except Exception as e:   # noqa: BLE001
            if getattr(e, "pgcode", None) != "23505":   # pv_runs_one_running_idx: one running per pipeline
                raise
            conn.execute("ROLLBACK TO SAVEPOINT claim")
            row = conn.execute(f"SELECT {_RUN_COLS} FROM pv_runs WHERE pipeline_id = ? AND finished_at IS NULL",
                               (meta["pipeline_id"],)).fetchone()
            if not row:   # finished between the insert and this read, so the pipeline is free again
                return {"id": None, "started_by": "someone"}
            return {**_public(row), "mine": (row["started_by_email"] or "").lower() == meta["started_by_email"].lower()}
    return await _db(go)


class EventLog:
    """The owner's buffer. Events are added from the run (and threads), written in batches by flush()."""

    def __init__(self, run_id: str):
        self.run_id, self.seq, self.pending = run_id, 0, []
        self.lock = threading.Lock()

    def add(self, event: Dict[str, Any]):
        # one event the database refuses would block every later write, and the run would end up 'lost'
        text = json.dumps(_storable(event), default=str, ensure_ascii=False)
        with self.lock:
            self.seq += 1
            self.pending.append((self.run_id, self.seq, _now(), text))

    def flush(self, conn) -> Optional[str]:
        """Write what's buffered + heartbeat, wake watchers. Returns who asked to stop, or None."""
        with self.lock:
            rows, self.pending = self.pending, []
        try:
            if rows:
                conn.executemany("INSERT INTO pv_run_events (run_id, seq, ts, event) VALUES (?, ?, ?, ?::jsonb)", rows)
                conn.execute("SELECT pg_notify(?, ?)", (_EVENT_CHANNEL, self.run_id))   # delivered on commit
            row = conn.execute("UPDATE pv_runs SET heartbeat_at = now() WHERE id = ? RETURNING stop_requested_by",
                               (self.run_id,)).fetchone()
        except Exception:
            with self.lock:
                self.pending = rows + self.pending   # kept for the next try
            raise
        return row["stop_requested_by"] if row else None


class Owner:
    """Drives one run on this server: periodic flushes, heartbeats, and stop requests from anywhere."""

    def __init__(self, run_id: str, on_stop):
        self.run_id, self.on_stop = run_id, on_stop
        self.log = EventLog(run_id)
        self.stopped_by: Optional[str] = None
        self.closed = False   # set when shutdown already wrote the run's end
        self._task: Optional[asyncio.Task] = None
        self._stop_wake: Optional[_Wake] = None

    def add(self, event: Dict[str, Any]):
        if not self.closed:
            self.log.add(event)

    async def flush(self):
        try:
            asked = await _db(self.log.flush)
        except Exception as e:   # noqa: BLE001 - keep running; the next flush retries
            logger.warning("Pipeline Studio run %s: couldn't write events, will retry: %s", self.run_id, e)
            return
        if asked and not self.stopped_by:
            self.stopped_by = asked
            logger.info("Pipeline Studio run %s stopped by %s", self.run_id, asked)
            try:
                self.on_stop(asked)
            except Exception:   # noqa: BLE001
                logger.exception("Pipeline Studio run %s: stop failed", self.run_id)

    def start(self):
        _start_listener()
        self._stop_wake = _wake(_STOP_WAKE, self.run_id)
        _OWNED[self.run_id] = self

        async def ticker():
            last = 0.0
            loop = asyncio.get_running_loop()
            while True:
                ev = self._stop_wake.ev
                try:
                    await asyncio.wait_for(ev.wait(), FLUSH)
                    woke = True
                except asyncio.TimeoutError:
                    woke = False
                now = loop.time()
                if woke or self.log.pending or now - last >= HEARTBEAT:
                    last = now
                    await self.flush()
        self._task = asyncio.ensure_future(ticker())

    async def finish(self, ok: bool, seconds: float, status: str):
        """Last events + final status in one commit; retried, the row must not stay 'running'."""
        if self._task:
            self._task.cancel()
        if self._stop_wake:
            _unwake(_STOP_WAKE, self.run_id, self._stop_wake)

        def close(conn):
            if self.closed:
                return
            conn.execute("""UPDATE pv_runs SET status = ?, ok = ?, seconds = ?, finished_at = now()
                            WHERE id = ? AND finished_at IS NULL""", (status, ok, seconds, self.run_id))
            self.log.flush(conn)
        try:
            for attempt in range(6):
                try:
                    await _db(close)
                    return
                except Exception as e:   # noqa: BLE001
                    logger.warning("Pipeline Studio run %s: couldn't save its end (%s), retrying", self.run_id, e)
                    await asyncio.sleep(2 * (attempt + 1))
            logger.error("Pipeline Studio run %s: end never saved; it will show as lost", self.run_id)
        finally:
            _OWNED.pop(self.run_id, None)


_OWNED: Dict[str, Owner] = {}   # run id -> Owner, for runs this server is driving


async def set_review(run_id: str, token: str, fingerprint: str, ttl_seconds: int):
    def go(conn):
        conn.execute(f"""UPDATE pv_runs SET review_token_hash = ?, review_fingerprint = ?,
                                review_expires_at = now() + interval '{int(ttl_seconds)} seconds' WHERE id = ?""",
                     (token_hash(token), fingerprint, run_id))
    await _db(go)


async def redeem_review(token: str, user_email: str, pipeline_id: str, db_name: str, fingerprint: str) -> Dict[str, Any]:
    """Use a review once, from any server: its extract and plan. Raises ReviewError."""
    def go(conn):
        row = conn.execute("""SELECT id, pipeline_id, db, started_by_email, review_fingerprint, review_used_at,
                                     review_expires_at < now() AS expired
                              FROM pv_runs WHERE review_token_hash = ? FOR UPDATE""", (token_hash(token),)).fetchone()
        if not row or row["review_used_at"] or row["expired"] or row["started_by_email"].lower() != user_email.lower():
            return {"error": (410, "That review has expired or was already used. Extract and review again")}
        conn.execute("UPDATE pv_runs SET review_used_at = now() WHERE id = ?", (row["id"],))
        if row["pipeline_id"] != pipeline_id or row["db"] != db_name or row["review_fingerprint"] != fingerprint:
            return {"error": (409, "The pipeline, config or logins changed after the review. Extract and review again")}
        found = {r["event"]["type"]: r["event"] for r in conn.execute(
            """SELECT event FROM pv_run_events WHERE run_id = ? AND event->>'type' IN ('extract', 'plan')
               ORDER BY seq""", (row["id"],)).fetchall()}
        if "extract" not in found or "plan" not in found:
            return {"error": (410, "That review's extract is no longer stored. Extract and review again")}
        return {"review_run": row["id"], "report": found["extract"]["report"], "plan": found["plan"]["plan"]}
    out = await _db(go)   # committed, so a failed check still uses the review up. A confirm should only work once
    if "error" in out:
        raise ReviewError(*out["error"])
    return out


# ── watching, listing, stopping ─────────────────────────────────────────────────
async def watch(run_id: str, after: int, viewer_email: str):
    """SSE: the run's details, then every event after `after`, then new ones until it ends. Any run, any server,
    live or finished. Each event carries seq (resume point) and ts. A review token goes only to its owner."""
    _start_listener()
    wake = _wake(_EVENT_WAKE, run_id)
    last, quiet, told = after, 0.0, False
    viewer = (viewer_email or "").lower()
    try:
        while True:
            ev = wake.ev   # before the read, so a NOTIFY during the read still wakes us

            def read(conn):
                run = conn.execute(f"""SELECT {_RUN_COLS}, finished_at IS NULL AND heartbeat_at < now() - interval
                                          '{STALE_SECONDS} seconds' AS stale FROM pv_runs WHERE id = ?""",
                                   (run_id,)).fetchone()
                rows = conn.execute("""SELECT seq, ts, event FROM pv_run_events WHERE run_id = ? AND seq > ?
                                       ORDER BY seq LIMIT ?""", (run_id, last, READ_BATCH)).fetchall() if run else []
                return run, rows
            try:
                run, rows = await _db(read, read_only=True)
                if run and run["stale"]:
                    await _db(_reap)
                    continue
            except Exception as e:   # noqa: BLE001
                logger.warning("Pipeline Studio run %s: watcher lost the database: %s", run_id, e)
                if not told:   # the page doesn't know the run yet, so it can't resume it
                    yield _sse({"type": "error", "message": "Couldn't read the run (the portal database didn't answer). Try again shortly"})
                    yield _sse({"type": "done", "ok": False})
                return   # no done event: the run may well be going on, so the page reconnects and resumes
            if run is None:
                yield _sse({"type": "error", "message": "That run wasn't found (runs are kept 90 days)"})
                yield _sse({"type": "done", "ok": False, "missing": True})
                return
            mine = (run["started_by_email"] or "").lower() == viewer
            if not told:
                told = True
                yield _sse({"type": "run", "run": {**_public(run), "mine": mine}})
            if rows:
                last, quiet = rows[-1]["seq"], 0.0
                out = []
                for r in rows:
                    e = dict(r["event"])
                    if e.get("type") == "plan" and not mine:
                        e["token"] = None
                    out.append(_sse({**e, "seq": r["seq"], "ts": r["ts"]}))
                    if e.get("type") == "done":
                        yield "".join(out)
                        return
                yield "".join(out)
                if len(rows) == READ_BATCH:
                    continue
            if run["finished_at"]:
                if run["status"] == "lost":   # no done event was ever written
                    yield _sse({"type": "error", "message": "The server running this validation stopped responding, "
                                                           "so it was stopped. Start it again when ready."})
                yield _sse({"type": "done", "ok": False, "seconds": run["seconds"] and float(run["seconds"]),
                            "status": run["status"]})
                return
            try:
                await asyncio.wait_for(ev.wait(), FALLBACK)
            except asyncio.TimeoutError:
                quiet += FALLBACK
                if quiet >= PING:
                    quiet = 0.0
                    yield ": ping\n\n"
    finally:
        _unwake(_EVENT_WAKE, run_id, wake)


async def list_runs(pipeline_id: Optional[str] = None, active: bool = False, limit: int = 50,
                    viewer_email: str = "") -> List[Dict[str, Any]]:
    viewer = (viewer_email or "").lower()

    def go(conn):
        _reap(conn)
        where, args = [], []
        if pipeline_id:
            where.append("pipeline_id = ?")
            args.append(pipeline_id)
        if active:
            where.append("finished_at IS NULL")
        sql = f"SELECT {_RUN_COLS} FROM pv_runs {'WHERE ' + ' AND '.join(where) if where else ''} " \
              f"ORDER BY started_at DESC LIMIT ?"
        return conn.execute(sql, (*args, limit)).fetchall()
    rows = await _db(go)
    return [{**_public(r), "mine": (r["started_by_email"] or "").lower() == viewer} for r in rows]


async def request_stop(run_id: str, who: str) -> Optional[Dict[str, Any]]:
    """Ask whichever server runs it to stop. None if it isn't running."""
    def go(conn):
        row = conn.execute("""UPDATE pv_runs SET stop_requested_by = COALESCE(stop_requested_by, ?)
                              WHERE id = ? AND finished_at IS NULL RETURNING id, pipeline_id""", (who, run_id)).fetchone()
        if row:
            conn.execute("SELECT pg_notify(?, ?)", (_STOP_CHANNEL, run_id))
        return row
    row = await _db(go)
    return dict(row) if row else None


def shutdown(message: str):
    """Server going down. Stop the runs it owns and close them now, instead of waiting for the reaper."""
    for run_id, owner in list(_OWNED.items()):
        try:
            owner.on_stop(None)
            owner.add({"type": "error", "message": message})
            owner.add({"type": "done", "ok": False, "status": "lost"})
            owner.closed = True
            if owner._task:   # thread-safe, shutdown may come from outside the loop
                owner._task.get_loop().call_soon_threadsafe(owner._task.cancel)
            with db.transaction() as conn:
                owner.log.flush(conn)
                conn.execute("UPDATE pv_runs SET status = 'lost', ok = false, finished_at = now() "
                             "WHERE id = ? AND finished_at IS NULL", (run_id,))
        except Exception as e:   # noqa: BLE001
            logger.warning("Pipeline Studio run %s: shutdown cleanup failed: %s", run_id, e)
