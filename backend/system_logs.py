"""System logs: warnings and errors from the backend (every logger, plus any
request that ends in a 5xx) and from people's browsers, grouped into issues,
kept RETENTION_DAYS, explained by Azure OpenAI when someone asks.

Capture never slows a request and never raises. A record goes on a queue and
one thread per process writes batches. The exact count per issue per hour is
always kept; full copies (stack, context) are sampled at most
SAMPLES_PER_MINUTE per issue per process and capped at SAMPLES_PER_ISSUE, so a
flood can't fill the database. While the database is down, records are
dropped here; they are still in the console log, which this sits beside.

Tables: migrations/smarthub_core/V012__system_logs.sql.
"""

import contextvars
import functools
import hashlib
import json
import logging
import os
import queue
import re
import threading
import time
import traceback
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import unquote

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

import db
from auth import require_auth, require_permission

logger = logging.getLogger(__name__)

system_logs_router = APIRouter(prefix="/api/system-logs", tags=["System logs"])

RETENTION_DAYS = 30
SAMPLES_PER_MINUTE = 10
SAMPLES_PER_ISSUE = 500
GROUPS_PER_MINUTE = 300               # more distinct errors than this a minute share one overflow issue
FLUSH_SECONDS = 2
SWEEP_EVERY_SECONDS = 3600
QUEUE_MAX = 20_000
BATCH_MAX = 500
CLIENT_BATCH_MAX = 50
CLIENT_BODY_MAX = 1_000_000
CLIENT_PER_USER_PER_MINUTE = 120
EXPLAINS_PER_USER_PER_HOUR = 30
MAX_TITLE, MAX_CULPRIT, MAX_MESSAGE, MAX_STACK = 300, 300, 4000, 20_000
LEVELS = ("warning", "error", "critical")
RANGES = {"24h": (timedelta(hours=24), 3600), "7d": (timedelta(days=7), 6 * 3600), "30d": (timedelta(days=30), 86400)}
BACKEND_DIR = Path(__file__).resolve().parent

# Where an error happened, when it isn't a portal page the browser named.
OUTSIDE_PORTAL = "Outside the portal"     # an API key or script, not the SmartHub app
BACKGROUND = "Background work"            # no request at all: startup, a scheduled job, a worker thread
NOT_RECORDED = "Page not recorded"        # the app, but a tab from before pages were sent
NOT_PAGES = (OUTSIDE_PORTAL, BACKGROUND, NOT_RECORDED)

ENABLED = (os.environ.get("SMARTHUB_SYSTEM_LOGS") or "true").strip().lower() not in ("0", "false", "no", "off")
WRITER_NAME = "system-log-writer"


# ── scrubbing and grouping ───────────────────────────────────────────────────

_SECRETS = [
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9\-._~+/]{8,}=*"), r"\1 [redacted]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}"), "[token]"),
    (re.compile(r"(?i)((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret"
                r"|authorization|private[_-]?key|sig|signature|sas)[\"']?\s*[=:]\s*[\"']?)[^\s&\"',;}]+"),
     r"\1[redacted]"),
    (re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@]+):[^@\s/]+@"), r"\1:[redacted]@"),
]
_PERSONAL = [
    (re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"), "[email]"),
    (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "[ip]"),
]
_SHAPES = [
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I), "<id>"),
    (re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"), "<email>"),
    (re.compile(r"\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b", re.I), "<hex>"),
    (re.compile(r"'[^'\n]{0,200}'|\"[^\"\n]{0,200}\""), "<str>"),
    (re.compile(r"\d+(?:\.\d+)?"), "<n>"),
]
_PY_FRAME = re.compile(r'File "([^"]+)", line (\d+), in (\S+)')
_JS_FRAME = re.compile(r"(?:at\s+(?:(\S+)\s+\()?|@)(?:https?://[^/\s]+)?(/[^\s():]*?)(?:\?[^\s():]*)?:(\d+):(\d+)")
_CHUNK_HASH = re.compile(r"-[A-Za-z0-9_-]{8,}(?=\.m?js$)")
# Browser noise that says nothing about SmartHub.
_CLIENT_IGNORE = re.compile(r"ResizeObserver loop|^Script error\.?$|chrome-extension://|moz-extension://|safari-extension://")


def scrub(text: Any, limit: int, *, personal: bool = False) -> str:
    """Secrets out (always), and emails / IPs too when it leaves the building."""
    out = str(text or "")[:limit * 2]
    for pattern, repl in _SECRETS + (_PERSONAL if personal else []):
        out = pattern.sub(repl, out)
    return out[:limit]


def shape(text: str) -> str:
    """The message with its variable parts blanked, so the same error with a
    different id, number or name groups together."""
    out = (text or "").strip().splitlines()[0] if (text or "").strip() else ""
    for pattern, repl in _SHAPES:
        out = pattern.sub(repl, out)
    return out[:300]


def _fingerprint(*parts: str) -> str:
    return hashlib.sha256("\x1f".join(parts).encode("utf-8", "replace")).hexdigest()[:32]


def _first_line(text: str) -> str:
    text = (text or "").strip()
    return text.splitlines()[0] if text else ""


def _top_backend_frame(stack: str) -> str:
    """Deepest frame in our own code, as 'file.py:function'; else the deepest frame."""
    frames = _PY_FRAME.findall(stack or "")
    ours = [f for f in frames if _is_ours(f[0])]
    pick = (ours or frames or [None])[-1]
    if not pick:
        return ""
    return f"{_rel(pick[0])}:{pick[2]}"


@functools.lru_cache(maxsize=4096)
def _is_ours(filename: str) -> bool:
    try:
        rel = Path(filename).resolve().relative_to(BACKEND_DIR)
    except (ValueError, OSError):
        return False
    return not any(p in ("site-packages", "dist-packages", ".venv", "venv") for p in rel.parts)


def _top_js_frame(stack: str) -> str:
    """First frame in the stack as 'chunk.js:function', the build hash taken off
    the file so the same bug keeps its group across deploys."""
    for m in _JS_FRAME.finditer(stack or ""):
        fn, path = m.group(1) or "", m.group(2) or ""
        name = _CHUNK_HASH.sub("", path.rsplit("/", 1)[-1])
        if name:
            return f"{name}:{fn}" if fn else name
    return ""


# ── request context ──────────────────────────────────────────────────────────

# A dict, not a flag, so a record from the threadpool (which runs on a copy of
# the context) can still mark the request as already reported.
_request: contextvars.ContextVar[Optional[dict]] = contextvars.ContextVar("system_log_request", default=None)


def _request_context(error: bool) -> Dict[str, Any]:
    req = _request.get()
    if not req:
        return {}
    if error:
        req["reported"] = True              # the request's own error, so no separate 5xx entry
    _page_of(req)
    if not req.get("route"):
        req["route"] = _route_of(req["scope"])   # known once routing has matched
    return {k: req[k] for k in ("method", "path", "route", "page", "page_name") if req.get(k)}


def _page_of(req: dict) -> None:
    """The portal page the request came from: the browser sends its name and
    address with every call (utils/apiClient.js)."""
    if "page_name" in req:
        return
    headers = dict(req["scope"].get("headers") or [])
    name = unquote(headers.get(b"x-smarthub-page", b"").decode("latin-1")).strip()
    path = unquote(headers.get(b"x-smarthub-path", b"").decode("latin-1")).strip()
    if not name:
        from_app = headers.get(b"x-client-app", b"").strip().lower() == b"smarthub"
        name = NOT_RECORDED if from_app else OUTSIDE_PORTAL
    req["page_name"] = scrub(name, 200)
    req["page"] = scrub(path, 500) if path.startswith("/") else ""


def _request_user() -> str:
    req = _request.get()
    if not req:
        return ""
    if "user" not in req:
        req["user"] = ""                    # set first: a log line inside the lookup must not loop
        try:
            from audit import _caller_email
            req["user"] = (_caller_email(dict(req["scope"].get("headers") or [])) or "").lower()[:320]
        except Exception:
            pass
    return req["user"]


# ── capture ──────────────────────────────────────────────────────────────────

_queue: "queue.Queue[dict]" = queue.Queue(QUEUE_MAX)
_writer: Optional[threading.Thread] = None
_writer_pid: Optional[int] = None
_writer_lock = threading.Lock()
_status = {"written": 0, "dropped": 0, "last_write_at": None, "last_error": None, "last_error_at": None}
_MARK = "_smarthub_system_log"
_local = threading.local()             # .busy while this thread is inside emit


def _level_of(levelno: int) -> str:
    return "critical" if levelno >= logging.CRITICAL else "error" if levelno >= logging.ERROR else "warning"


def _enqueue(event: dict) -> None:
    try:
        _queue.put_nowait(event)
        _ensure_writer()
    except queue.Full:
        _status["dropped"] += 1
    except Exception:
        _status["dropped"] += 1


def _backend_event(level: str, message: str, stack: str, culprit: str, group: str, extra: dict) -> dict:
    message = scrub(message, MAX_MESSAGE)
    stack = scrub(stack, MAX_STACK)
    context = {**_request_context(level != "warning"), **extra}
    return {
        "id": str(uuid.uuid4()),
        "at": datetime.now(timezone.utc),
        "source": "backend",
        "level": level,
        "fingerprint": _fingerprint("backend", group),
        "title": scrub(_first_line(message) or "(no message)", MAX_TITLE),
        "culprit": culprit[:MAX_CULPRIT],
        "message": message,
        "stack": stack,
        "context": context,
        "user": _request_user(),
    }


def capture_exception(exc: BaseException, *, level: str = "error", note: str = "") -> None:
    """Record an exception that won't otherwise reach a logger. Never raises."""
    try:
        if getattr(exc, _MARK, False):
            return
        stack = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
        frame = _top_backend_frame(stack)
        kind = type(exc).__qualname__
        message = f"{kind}: {exc}" if str(exc) else kind
        if note:
            message = f"{message}\n{note}"
        _enqueue(_backend_event(level, message, stack, frame, f"exc|{kind}|{frame}", {"logger": "unhandled"}))
        try:
            setattr(exc, _MARK, True)
        except Exception:
            pass
    except Exception:
        _status["dropped"] += 1


class CaptureHandler(logging.Handler):
    """WARNING and above from any logger, onto the queue."""

    def __init__(self):
        super().__init__(logging.WARNING)

    def emit(self, record: logging.LogRecord) -> None:
        if getattr(_local, "busy", False) or record.name == __name__ or threading.current_thread().name == WRITER_NAME:
            return
        # junk bytes on the port (scanners, https:// sent to an http port), not our bug
        if record.name == "uvicorn.error" and record.getMessage().startswith("Invalid HTTP request"):
            return
        _local.busy = True
        try:
            self._capture(record)
        finally:
            _local.busy = False

    def _capture(self, record: logging.LogRecord) -> None:
        try:
            exc = record.exc_info[1] if record.exc_info else None
            if exc is not None and getattr(exc, _MARK, False):
                return
            message = record.getMessage()
            stack = ""
            if record.exc_info and exc is not None:
                stack = "".join(traceback.format_exception(*record.exc_info))
            elif record.stack_info:
                stack = record.stack_info
            where = _top_backend_frame(stack) if stack else ""
            here = f"{_rel(record.pathname)}:{record.funcName}"
            if exc is not None:
                kind = type(exc).__qualname__
                group = f"exc|{kind}|{where or here}"
                detail = f"{kind}: {exc}" if str(exc) else kind
                if detail not in message:
                    message = f"{message}\n{detail}"
            else:
                group = f"log|{record.name}|{here}|{shape(message)}"
            _enqueue(_backend_event(_level_of(record.levelno), message, stack, where or here, group,
                                    {"logger": record.name}))
            if exc is not None:
                try:
                    setattr(exc, _MARK, True)
                except Exception:
                    pass
        except Exception:
            _status["dropped"] += 1


@functools.lru_cache(maxsize=4096)
def _rel(pathname: str) -> str:
    try:
        return Path(pathname).resolve().relative_to(BACKEND_DIR).as_posix()
    except (ValueError, OSError):
        return Path(pathname or "").name


class SystemLogMiddleware:
    """Puts the request on the context for records made during it, records an
    unhandled exception with its request, and a 5xx that nothing logged."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        req = {"method": scope.get("method", ""), "path": scope.get("path", ""), "scope": scope, "reported": False}
        token = _request.set(req)
        status = {"code": 0}

        async def capture(message):
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
                # Marks the answer as the backend's: a 502-504 without it came
                # from a proxy in front, which the browser reports (errorReporter.js)
                message = {**message, "headers": [*message.get("headers", []), (b"x-smarthub-backend", b"1")]}
            await send(message)

        try:
            await self.app(scope, receive, capture)
        except ClientDisconnect as exc:
            # The browser left mid-upload (reload, closed tab): nothing broke
            setattr(exc, _MARK, True)
            raise
        except Exception as exc:
            req["route"] = _route_of(scope)
            capture_exception(exc, note=f"Unhandled on {req['method']} {req['path']}")
            raise
        else:
            if status["code"] >= 500 and not req["reported"]:
                req["route"] = _route_of(scope)
                try:
                    route = req["route"] or req["path"]
                    _enqueue(_backend_event(
                        "error", f"{req['method']} {req['path']} answered {status['code']}", "",
                        f"{req['method']} {route}", f"http|{req['method']}|{route}|{status['code']}",
                        {"logger": "http", "status": status["code"]}))
                except Exception:
                    _status["dropped"] += 1
        finally:
            _request.reset(token)


def _route_of(scope) -> str:
    route = scope.get("route")
    return getattr(route, "path", "") or ""


_handler: Optional[CaptureHandler] = None


def _carry_request_into_pools() -> None:
    """Work a request hands to a ThreadPoolExecutor (fuzzy_search, rag,
    unstructured, ...) runs in a copy of the request's context, so an error
    there still knows its endpoint, person and page. Only submits made during
    a request are wrapped; everything else is untouched. A plain
    threading.Thread started from a request stays "Background work"."""
    from concurrent.futures import ThreadPoolExecutor
    if getattr(ThreadPoolExecutor.submit, "_system_logs", False):
        return
    plain = ThreadPoolExecutor.submit

    def submit(self, fn, /, *args, **kwargs):
        if _request.get() is None:
            return plain(self, fn, *args, **kwargs)
        return plain(self, contextvars.copy_context().run, fn, *args, **kwargs)

    submit._system_logs = True
    submit.__doc__ = plain.__doc__
    ThreadPoolExecutor.submit = submit


def install(app) -> None:
    """Hook capture into the app and, once per process, into logging. A no-op
    with SMARTHUB_SYSTEM_LOGS=false."""
    global _handler
    if not ENABLED:
        return
    app.add_middleware(SystemLogMiddleware)
    _carry_request_into_pools()
    if _handler is None:
        _handler = CaptureHandler()
        logging.getLogger().addHandler(_handler)
        # Uvicorn's own loggers don't propagate to the root.
        for name in ("uvicorn.error", "gunicorn.error"):
            logging.getLogger(name).addHandler(_handler)


# ── writer ───────────────────────────────────────────────────────────────────

_samples: Dict[str, list] = {}       # fingerprint -> [minute, stored this minute]
_groups = [0, set()]                  # [minute, fingerprints seen this minute]


def _within_group_limit(e: dict) -> dict:
    """A bug that puts something unique in every message would make a new
    issue each time; past GROUPS_PER_MINUTE a minute they pile into one."""
    minute = int(e["at"].timestamp() // 60)
    if _groups[0] != minute:
        _groups[:] = [minute, set()]
    seen = _groups[1]
    if e["fingerprint"] in seen or len(seen) < GROUPS_PER_MINUTE:
        seen.add(e["fingerprint"])
        return e
    return {**e, "fingerprint": _fingerprint(e["source"], "overflow"), "culprit": "System Logs",
            "title": f"More than {GROUPS_PER_MINUTE} different {e['source']} errors in a minute (the rest are here)"}


def _sampled(fp: str, at: datetime) -> bool:
    minute = int(at.timestamp() // 60)
    slot = _samples.get(fp)
    if not slot or slot[0] != minute:
        if len(_samples) > 5000:
            _samples.clear()
        _samples[fp] = slot = [minute, 0]
    if slot[1] >= SAMPLES_PER_MINUTE:
        return False
    slot[1] += 1
    return True


_UPSERT_ISSUE = """
INSERT INTO system_log_issues (fingerprint, source, level, title, culprit, first_seen, last_seen, occurrences)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (fingerprint) DO UPDATE SET
    last_seen   = GREATEST(system_log_issues.last_seen, EXCLUDED.last_seen),
    first_seen  = LEAST(system_log_issues.first_seen, EXCLUDED.first_seen),
    occurrences = system_log_issues.occurrences + EXCLUDED.occurrences,
    title       = EXCLUDED.title,
    culprit     = EXCLUDED.culprit,
    level       = CASE WHEN array_position(ARRAY['warning','error','critical'], EXCLUDED.level)
                           > array_position(ARRAY['warning','error','critical'], system_log_issues.level)
                       THEN EXCLUDED.level ELSE system_log_issues.level END,
    reopened_at = CASE WHEN system_log_issues.status = 'resolved' THEN now() ELSE system_log_issues.reopened_at END,
    status      = CASE WHEN system_log_issues.status = 'resolved' THEN 'open' ELSE system_log_issues.status END
"""
_UPSERT_COUNT = """
INSERT INTO system_log_counts (fingerprint, hour, n) VALUES (?, ?, ?)
ON CONFLICT (fingerprint, hour) DO UPDATE SET n = system_log_counts.n + EXCLUDED.n
"""
_UPSERT_HIT = """
INSERT INTO system_log_hits (fingerprint, user_email, page, path, first_seen, last_seen, n) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (fingerprint, user_email, page) DO UPDATE SET
    n          = system_log_hits.n + EXCLUDED.n,
    first_seen = LEAST(system_log_hits.first_seen, EXCLUDED.first_seen),
    path       = CASE WHEN EXCLUDED.last_seen >= system_log_hits.last_seen AND EXCLUDED.path <> ''
                      THEN EXCLUDED.path ELSE system_log_hits.path END,
    last_seen  = GREATEST(system_log_hits.last_seen, EXCLUDED.last_seen)
"""
_INSERT_EVENT = """
INSERT INTO system_log_events (id, fingerprint, occurred_at, level, message, stack, context, user_email)
VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?) ON CONFLICT (id) DO NOTHING
"""


def _page_key(e: dict) -> str:
    return e["context"].get("page_name") or (BACKGROUND if e["source"] == "backend" else NOT_RECORDED)


def _write(batch: List[dict]) -> None:
    issues: Dict[str, dict] = {}
    counts: Dict[tuple, int] = {}
    hits: Dict[tuple, dict] = {}         # (fingerprint, person, page): every occurrence, never sampled
    samples = []
    for e in batch:
        e = _within_group_limit(e)
        fp = e["fingerprint"]
        cur = issues.get(fp)
        if cur is None:
            issues[fp] = cur = {**e, "first": e["at"], "last": e["at"], "n": 0, "rank": -1}
        cur["n"] += 1
        cur["first"] = min(cur["first"], e["at"])
        if e["at"] >= cur["last"]:
            cur.update(last=e["at"], title=e["title"], culprit=e["culprit"])
        rank = LEVELS.index(e["level"])
        if rank > cur["rank"]:
            cur.update(rank=rank, level=e["level"])
        hour = e["at"].replace(minute=0, second=0, microsecond=0)
        counts[(fp, hour)] = counts.get((fp, hour), 0) + 1
        key = (fp, e["user"], _page_key(e))
        hit = hits.get(key)
        if hit is None:
            hits[key] = hit = {"first": e["at"], "last": e["at"], "n": 0, "path": ""}
        hit["n"] += 1
        hit["first"] = min(hit["first"], e["at"])
        if e["at"] >= hit["last"]:
            hit["last"] = e["at"]
            hit["path"] = e["context"].get("page") or hit["path"]
        if _sampled(fp, e["at"]):
            samples.append(e)
    # One order everywhere, so two workers writing the same issues can't deadlock.
    with db.transaction() as conn:
        conn.executemany(_UPSERT_ISSUE, [
            (fp, i["source"], i["level"], i["title"], i["culprit"], i["first"], i["last"], i["n"])
            for fp, i in sorted(issues.items())])
        conn.executemany(_UPSERT_COUNT, [(fp, hour, n) for (fp, hour), n in sorted(counts.items())])
        conn.executemany(_UPSERT_HIT, [(fp, who, page, h["path"], h["first"], h["last"], h["n"])
                                       for (fp, who, page), h in sorted(hits.items())])
        conn.executemany(_INSERT_EVENT, [
            (e["id"], e["fingerprint"], e["at"], e["level"], e["message"], e["stack"],
             json.dumps(e["context"], ensure_ascii=False, default=str), e["user"])
            for e in samples])


def sweep() -> None:
    """Drop what's past retention and trim each issue to its newest samples.
    One worker at a time across the fleet."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=RETENTION_DAYS)
    with db.transaction() as conn:
        if not db.advisory_xact_lock(conn, "system_logs:sweep", wait=False):
            return
        conn.execute("DELETE FROM system_log_issues WHERE last_seen < ?", (cutoff,))
        conn.execute("DELETE FROM system_log_counts WHERE hour < ?", (cutoff,))
        conn.execute("DELETE FROM system_log_hits WHERE last_seen < ?", (cutoff,))
        conn.execute("DELETE FROM system_log_events WHERE occurred_at < ?", (cutoff,))
        conn.execute("""
            DELETE FROM system_log_events e USING (
                SELECT id FROM (
                    SELECT id, row_number() OVER (PARTITION BY fingerprint ORDER BY occurred_at DESC) AS rn
                    FROM system_log_events) ranked
                WHERE rn > ?) extra
            WHERE e.id = extra.id""", (SAMPLES_PER_ISSUE,))


def _drain(batch: List[dict]) -> None:
    while len(batch) < BATCH_MAX:
        try:
            batch.append(_queue.get_nowait())
        except queue.Empty:
            return


def _writer_loop() -> None:
    next_sweep = time.monotonic() + 60
    last_warned = 0.0
    while True:
        try:
            batch = []
            try:
                batch.append(_queue.get(timeout=FLUSH_SECONDS))
            except queue.Empty:
                pass
            time.sleep(0.05 if batch else 0)      # let a burst land in one batch
            _drain(batch)
            if batch and not _write_batch(batch) and time.monotonic() - last_warned > 60:
                last_warned = time.monotonic()
                logger.warning("System logs not written (%s); %d record(s) dropped", _status["last_error"], len(batch))
            if time.monotonic() >= next_sweep:
                next_sweep = time.monotonic() + SWEEP_EVERY_SECONDS
                try:
                    sweep()
                except Exception as e:
                    logger.warning("System log sweep failed: %s", e)
        except Exception as e:                     # the loop must never die
            logger.warning("System log writer error: %s", e)
            time.sleep(1)


def _ensure_writer() -> None:
    global _writer, _writer_pid
    pid = os.getpid()
    if _writer is not None and _writer_pid == pid and _writer.is_alive():
        return
    with _writer_lock:
        if _writer is not None and _writer_pid == pid and _writer.is_alive():
            return
        _writer_pid = pid
        _writer = threading.Thread(target=_writer_loop, name=WRITER_NAME, daemon=True)
        _writer.start()


def _write_batch(batch: List[dict]) -> bool:
    try:
        _write(batch)
        _status["written"] += len(batch)
        _status["last_write_at"] = datetime.now(timezone.utc).isoformat()
        return True
    except Exception as e:
        _status["dropped"] += len(batch)
        _status["last_error"] = scrub(f"{type(e).__name__}: {e}", 300)
        _status["last_error_at"] = datetime.now(timezone.utc).isoformat()
        return False
    finally:
        for _ in batch:
            _queue.task_done()


def flush(timeout: float = 10.0) -> None:
    """Write whatever is queued, and wait for a batch the writer has in hand.
    Called on shutdown and by tests."""
    while True:
        batch: List[dict] = []
        _drain(batch)
        if not batch:
            break
        if not _write_batch(batch):
            logger.warning("System logs not written: %s", _status["last_error"])
    deadline = time.monotonic() + timeout
    while _queue.unfinished_tasks and time.monotonic() < deadline:
        time.sleep(0.02)


# ── browser reports ──────────────────────────────────────────────────────────

_CLIENT_KINDS = {"error": "error", "rejection": "error", "react": "error", "network": "warning", "resource": "warning"}
_client_budget: Dict[str, list] = {}
_client_budget_lock = threading.Lock()


def _client_allowance(email: str, wanted: int) -> int:
    minute = int(time.time() // 60)
    with _client_budget_lock:
        slot = _client_budget.get(email)
        if not slot or slot[0] != minute:
            if len(_client_budget) > 5000:
                _client_budget.clear()
            _client_budget[email] = slot = [minute, 0]
        take = max(0, min(wanted, CLIENT_PER_USER_PER_MINUTE - slot[1]))
        slot[1] += take
        return take


def _text(raw: dict, key: str, limit: int) -> str:
    value = raw.get(key)
    return scrub(value, limit) if isinstance(value, (str, int, float)) else ""


def client_event(raw: Any, email: str) -> Optional[dict]:
    """One browser report, checked and shaped. None if it isn't usable."""
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    if kind not in _CLIENT_KINDS:
        return None
    name = _text(raw, "name", 120) or "Error"
    message = _text(raw, "message", MAX_MESSAGE)
    stack = _text(raw, "stack", MAX_STACK)
    if _CLIENT_IGNORE.search(message) or _CLIENT_IGNORE.search(stack):
        return None
    page = _text(raw, "page", 500)
    pathname = page.split("?", 1)[0]
    component_stack = _text(raw, "component_stack", 6000)
    context: Dict[str, Any] = {k: v for k, v in {
        "page": page, "page_name": _text(raw, "page_name", 200) or NOT_RECORDED,
        "browser": _text(raw, "ua", 400), "viewport": _text(raw, "viewport", 40),
        "build": _text(raw, "build", 80), "kind": kind,
    }.items() if v}
    if component_stack:
        context["component_stack"] = component_stack
    crumbs = raw.get("breadcrumbs")
    if isinstance(crumbs, list):
        context["breadcrumbs"] = [
            {"at": _text(c, "at", 40), "type": _text(c, "type", 20), "text": _text(c, "text", 300)}
            for c in crumbs[-20:] if isinstance(c, dict)]

    if kind == "network":
        method = (_text(raw, "method", 10) or "GET").upper()
        api = _text(raw, "api", 300).split("?", 1)[0]
        status = raw.get("status") if isinstance(raw.get("status"), int) else 0
        if not api.startswith("/"):
            return None
        context.update(method=method, api=api, status=status)
        what = f"answered {status}" if status else "could not be reached"
        title = f"{method} {api} {what}"
        group = f"network|{method}|{shape(api)}|{status // 100 if status else 0}"
        culprit = pathname or api
        message = message or title
    else:
        title = f"{name}: {_first_line(message)}" if message else name
        where = _top_js_frame(stack)
        component = re.search(r"at (\w+)", component_stack or "")
        culprit = (component.group(1) if component else where) or pathname
        group = f"{kind}|{name}|{shape(message)}|{where or (component.group(1) if component else '')}"

    age = raw.get("age_ms")
    at = datetime.now(timezone.utc)
    if isinstance(age, int) and 0 < age < 86_400_000:
        at -= timedelta(milliseconds=age)
    event_id = raw.get("id") if isinstance(raw.get("id"), str) and re.fullmatch(r"[0-9a-fA-F-]{32,36}", raw["id"]) else None
    return {
        "id": event_id or str(uuid.uuid4()),
        "at": at,
        "source": "frontend",
        "level": _CLIENT_KINDS[kind],
        "fingerprint": _fingerprint("frontend", group),
        "title": title[:MAX_TITLE],
        "culprit": culprit[:MAX_CULPRIT],
        "message": message,
        "stack": stack,
        "context": context,
        "user": (email or "").lower()[:320],
    }


async def _read_capped(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail="Report too large")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > limit:
            raise HTTPException(status_code=413, detail="Report too large")
    return bytes(body)


@system_logs_router.post("/client")
async def post_client_events(request: Request, auth: dict = Depends(require_auth)):
    """Errors from a browser: {"events": [...]}. Anyone signed in may report;
    each person is capped at CLIENT_PER_USER_PER_MINUTE a minute and
    CLIENT_BODY_MAX bytes a request."""
    try:
        payload = json.loads(await _read_capped(request, CLIENT_BODY_MAX))
    except ClientDisconnect:
        # A keepalive flush cut short by a reload; the next page reports again
        return {"accepted": 0, "dropped": 0}
    except ValueError:
        raise HTTPException(status_code=422, detail="Body must be JSON")
    events = payload.get("events") if isinstance(payload, dict) else None
    if not isinstance(events, list):
        raise HTTPException(status_code=422, detail="events must be a list")
    if not ENABLED:
        return {"accepted": 0, "dropped": len(events)}
    email = auth["user"]["email"]
    batch = events[:CLIENT_BATCH_MAX]
    accepted = 0
    for raw in batch[:_client_allowance(email, len(batch))]:
        event = client_event(raw, email)
        if event:
            _enqueue(event)
            accepted += 1
    return {"accepted": accepted, "dropped": len(events) - accepted}


# ── reading ──────────────────────────────────────────────────────────────────

def _range(key: str):
    if key not in RANGES:
        raise HTTPException(status_code=422, detail=f"range must be one of {', '.join(RANGES)}")
    span, bucket = RANGES[key]
    now = datetime.now(timezone.utc)
    # Buckets end on a whole hour / 6 hours / day of Eastern time, so a bar
    # keeps its meaning between refreshes and a day is the team's day.
    shift = int(db.EASTERN.utcoffset(now.replace(tzinfo=None)).total_seconds())
    end_ts = (int(now.timestamp() + shift) // bucket + 1) * bucket - shift
    buckets = int(span.total_seconds() // bucket)
    start = datetime.fromtimestamp(end_ts - bucket * buckets, timezone.utc)
    return start, bucket, buckets


def _like(q: str) -> str:
    return "%" + q.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _filters(source: str, level: str, status: str, q: str, page_name: str, person: str, start: datetime):
    where, params = [], []
    if source in ("backend", "frontend"):
        where.append("i.source = ?")
        params.append(source)
    if level == "error":
        where.append("i.level IN ('error', 'critical')")
    elif level == "warning":
        where.append("i.level = 'warning'")
    if status in ("open", "resolved", "muted"):
        where.append("i.status = ?")
        params.append(status)
    q = (q or "").strip()[:200]
    if q:
        where.append("(lower(i.title) LIKE ? ESCAPE '\\' OR lower(i.culprit) LIKE ? ESCAPE '\\' OR i.fingerprint = ?)")
        params += [_like(q), _like(q), q]
    if page_name:
        where.append("EXISTS (SELECT 1 FROM system_log_hits h WHERE h.fingerprint = i.fingerprint AND h.page = ? AND h.last_seen >= ?)")
        params += [page_name[:200], start]
    if person:
        where.append("EXISTS (SELECT 1 FROM system_log_hits h WHERE h.fingerprint = i.fingerprint AND h.user_email = ? AND h.last_seen >= ?)")
        params += [person.strip().lower()[:320], start]
    return where, params


_SORTS = {
    "last": "i.last_seen DESC",
    "count": "events DESC, i.last_seen DESC",
    "new": "i.first_seen DESC",
    "users": "users DESC, events DESC",
}


def _top_pages(conn, column: str, keys: List[str], start: datetime, limit: int = 3) -> Dict[str, dict]:
    """Per issue (column='fingerprint') or person (column='user_email'): the
    pages hit most since start, and how many pages in all."""
    if not keys:
        return {}
    rows = conn.execute(
        f"SELECT {column} AS k, page, sum(n) AS n FROM system_log_hits "
        f"WHERE {column} = ANY(?) AND last_seen >= ? GROUP BY 1, 2 ORDER BY 1, n DESC, page",
        (keys, start)).fetchall()
    out: Dict[str, dict] = {k: {"pages": [], "page_count": 0} for k in keys}
    for r in rows:
        slot = out[r["k"]]
        slot["page_count"] += 1
        if len(slot["pages"]) < limit:
            slot["pages"].append({"page": r["page"], "n": int(r["n"])})
    return out


@system_logs_router.get("/issues")
def list_issues(
    range_: str = Query("24h", alias="range"),
    source: str = Query(""),
    level: str = Query(""),
    status: str = Query("open"),
    q: str = Query(""),
    page_name: str = Query("", alias="where", description="Only issues seen on this portal page"),
    person: str = Query("", description="Only issues that hit this person (email)"),
    sort: str = Query("last"),
    page: int = Query(1, ge=1, le=10_000),
    page_size: int = Query(25, ge=1, le=100),
    auth: dict = Depends(require_permission("viewSystemLogs")),
):
    start, bucket, buckets = _range(range_)
    where, params = _filters(source, level, status, q, page_name, person, start)
    order = _SORTS.get(sort, _SORTS["last"])
    base = f"""
        WITH c AS (
            SELECT fingerprint, sum(n) AS events FROM system_log_counts WHERE hour >= ? GROUP BY fingerprint
        ), u AS (
            SELECT fingerprint, count(DISTINCT user_email) AS users FROM system_log_hits
            WHERE last_seen >= ? AND user_email <> '' GROUP BY fingerprint
        )
        SELECT i.fingerprint, i.source, i.level, i.title, i.culprit, i.first_seen, i.last_seen, i.occurrences,
               i.status, i.reopened_at, (i.ai_result IS NOT NULL) AS explained,
               c.events, COALESCE(u.users, 0) AS users, count(*) OVER () AS total
        FROM system_log_issues i JOIN c USING (fingerprint) LEFT JOIN u USING (fingerprint)
        {"WHERE " + " AND ".join(where) if where else ""}
        ORDER BY {order}
        LIMIT ? OFFSET ?"""
    with db.transaction(read_only=True) as conn:
        rows = conn.execute(base, [start, start, *params, page_size, (page - 1) * page_size]).fetchall()
        fps = [r["fingerprint"] for r in rows]
        trends = _trends(conn, fps, start, bucket, buckets)
        pages = _top_pages(conn, "fingerprint", fps, start)
    total = rows[0]["total"] if rows else 0
    items = []
    for r in rows:
        item = {k: r[k] for k in r if k != "total"}
        item["events"] = int(item["events"] or 0)
        item["trend"] = trends.get(r["fingerprint"], [0] * buckets)
        item.update(pages.get(r["fingerprint"], {"pages": [], "page_count": 0}))
        items.append(item)
    return {"items": items, "total": total, "page": page, "page_size": page_size}


def _trends(conn, fps: List[str], start: datetime, bucket: int, buckets: int) -> Dict[str, List[int]]:
    if not fps:
        return {}
    rows = conn.execute(
        "SELECT fingerprint, floor(extract(epoch FROM hour - ?::timestamptz) / ?)::int AS b, sum(n) AS n "
        "FROM system_log_counts WHERE hour >= ? AND fingerprint = ANY(?) GROUP BY 1, 2",
        (start, bucket, start, fps)).fetchall()
    out = {fp: [0] * buckets for fp in fps}
    for r in rows:
        if 0 <= r["b"] < buckets:
            out[r["fingerprint"]][r["b"]] = int(r["n"])
    return out


@system_logs_router.get("/summary")
def get_summary(range_: str = Query("24h", alias="range"), auth: dict = Depends(require_permission("viewSystemLogs"))):
    start, bucket, buckets = _range(range_)
    with db.transaction(read_only=True) as conn:
        totals = conn.execute("""
            SELECT
              count(*) FILTER (WHERE i.status = 'open') AS open_issues,
              count(*) FILTER (WHERE i.first_seen >= ?) AS new_issues,
              count(*) FILTER (WHERE i.status = 'open' AND i.reopened_at >= ?) AS regressed,
              COALESCE(sum(c.events), 0) AS events,
              COALESCE(sum(c.events) FILTER (WHERE i.source = 'backend'), 0) AS backend,
              COALESCE(sum(c.events) FILTER (WHERE i.source = 'frontend'), 0) AS frontend
            FROM system_log_issues i
            JOIN (SELECT fingerprint, sum(n) AS events FROM system_log_counts WHERE hour >= ? GROUP BY 1) c
              USING (fingerprint)""", (start, start, start)).fetchone()
        by_status = {r["status"]: r["n"] for r in conn.execute(
            "SELECT status, count(*) AS n FROM system_log_issues GROUP BY status").fetchall()}
        reach = conn.execute(
            "SELECT count(DISTINCT user_email) FILTER (WHERE user_email <> '') AS users, "
            "count(DISTINCT page) FILTER (WHERE page <> ALL(?)) AS pages "
            "FROM system_log_hits WHERE last_seen >= ?", (list(NOT_PAGES), start)).fetchone()
        series = conn.execute("""
            SELECT floor(extract(epoch FROM c.hour - ?::timestamptz) / ?)::int AS b,
                   sum(c.n) FILTER (WHERE i.level <> 'warning') AS errors,
                   sum(c.n) FILTER (WHERE i.level = 'warning') AS warnings
            FROM system_log_counts c JOIN system_log_issues i USING (fingerprint)
            WHERE c.hour >= ? GROUP BY 1""", (start, bucket, start)).fetchall()
    errors, warnings = [0] * buckets, [0] * buckets
    for r in series:
        if 0 <= r["b"] < buckets:
            errors[r["b"]] = int(r["errors"] or 0)
            warnings[r["b"]] = int(r["warnings"] or 0)
    return {
        "range": range_,
        "start": db.eastern_iso(start),
        "bucket_seconds": bucket,
        "open_issues": totals["open_issues"],
        "new_issues": totals["new_issues"],
        "regressed": totals["regressed"],
        "events": int(totals["events"]),
        "backend": int(totals["backend"]),
        "frontend": int(totals["frontend"]),
        "users": reach["users"],
        "pages": reach["pages"],
        "series": {"errors": errors, "warnings": warnings},
        # every issue kept, whatever the range: what a clean-up would remove
        "stored": {k: by_status.get(k, 0) for k in ("open", "resolved", "muted")},
        "capture": {**_status, "enabled": ENABLED, "queued": _queue.qsize()},
        "ai": ai_available(),
    }


@system_logs_router.get("/pages")
def list_pages(range_: str = Query("24h", alias="range"), auth: dict = Depends(require_permission("viewSystemLogs"))):
    """Every page an error happened on since the range start, worst first."""
    start, _, _ = _range(range_)
    with db.transaction(read_only=True) as conn:
        rows = conn.execute("""
            SELECT page, count(DISTINCT fingerprint) AS issues, sum(n) AS events,
                   count(DISTINCT user_email) FILTER (WHERE user_email <> '') AS users,
                   max(last_seen) AS last_seen,
                   (array_agg(path ORDER BY last_seen DESC) FILTER (WHERE path <> ''))[1] AS path
            FROM system_log_hits WHERE last_seen >= ?
            GROUP BY page ORDER BY events DESC, page LIMIT 500""", (start,)).fetchall()
    return {"items": [{**dict(r), "events": int(r["events"]), "path": r["path"] or ""} for r in rows]}


_PEOPLE_SORTS = {"events": "events DESC, last_seen DESC", "issues": "issues DESC, events DESC", "last": "last_seen DESC"}


@system_logs_router.get("/people")
def list_people(
    range_: str = Query("24h", alias="range"),
    q: str = Query(""),
    sort: str = Query("events"),
    page: int = Query(1, ge=1, le=10_000),
    page_size: int = Query(50, ge=1, le=200),
    auth: dict = Depends(require_permission("viewSystemLogs")),
):
    """Everyone an error hit since the range start. events counts the last
    RETENTION_DAYS of hits on the issues they hit in range."""
    start, _, _ = _range(range_)
    where, params = ["h.last_seen >= ?", "h.user_email <> ''"], [start]
    if q.strip():
        where.append("h.user_email LIKE ? ESCAPE '\\'")
        params.append(_like(q.strip()[:200]))
    with db.transaction(read_only=True) as conn:
        rows = conn.execute(f"""
            SELECT h.user_email AS email, count(DISTINCT h.fingerprint) AS issues, sum(h.n) AS events,
                   count(DISTINCT h.fingerprint) FILTER (WHERE i.level <> 'warning') AS error_issues,
                   min(h.first_seen) AS first_seen, max(h.last_seen) AS last_seen, count(*) OVER () AS total
            FROM system_log_hits h JOIN system_log_issues i USING (fingerprint)
            WHERE {" AND ".join(where)}
            GROUP BY h.user_email ORDER BY {_PEOPLE_SORTS.get(sort, _PEOPLE_SORTS["events"])}, email
            LIMIT ? OFFSET ?""", [*params, page_size, (page - 1) * page_size]).fetchall()
        pages = _top_pages(conn, "user_email", [r["email"] for r in rows], start)
    items = [{**{k: r[k] for k in r if k != "total"}, "events": int(r["events"]), **pages.get(r["email"], {})}
             for r in rows]
    return {"items": items, "total": rows[0]["total"] if rows else 0, "page": page, "page_size": page_size}


@system_logs_router.get("/person")
def get_person(email: str = Query(..., min_length=3, max_length=320), range_: str = Query("24h", alias="range"),
               auth: dict = Depends(require_permission("viewSystemLogs"))):
    """One person: every issue that hit them since the range start, and where."""
    start, _, _ = _range(range_)
    email = email.strip().lower()
    with db.transaction(read_only=True) as conn:
        issues = conn.execute("""
            SELECT i.fingerprint, i.title, i.level, i.source, i.status, i.culprit,
                   sum(h.n) AS n, min(h.first_seen) AS first_seen, max(h.last_seen) AS last_seen
            FROM system_log_hits h JOIN system_log_issues i USING (fingerprint)
            WHERE h.user_email = ? AND h.last_seen >= ?
            GROUP BY i.fingerprint ORDER BY last_seen DESC LIMIT 500""", (email, start)).fetchall()
        pages = conn.execute("""
            SELECT page, sum(n) AS n, max(last_seen) AS last_seen,
                   (array_agg(path ORDER BY last_seen DESC) FILTER (WHERE path <> ''))[1] AS path
            FROM system_log_hits WHERE user_email = ? AND last_seen >= ?
            GROUP BY page ORDER BY n DESC, page""", (email, start)).fetchall()
        # The pages each issue hit this person on (not everyone's)
        per_issue: Dict[str, dict] = {}
        for r in conn.execute(
                "SELECT fingerprint, page, sum(n) AS n FROM system_log_hits WHERE user_email = ? AND last_seen >= ? "
                "GROUP BY 1, 2 ORDER BY 1, n DESC, page", (email, start)).fetchall():
            slot = per_issue.setdefault(r["fingerprint"], {"pages": [], "page_count": 0})
            slot["page_count"] += 1
            if len(slot["pages"]) < 3:
                slot["pages"].append({"page": r["page"], "n": int(r["n"])})
    items = [{**dict(r), "n": int(r["n"]), **per_issue.get(r["fingerprint"], {"pages": [], "page_count": 0})}
             for r in issues]
    return {
        "email": email,
        "issues": items,
        "events": sum(i["n"] for i in items),
        "first_seen": min((i["first_seen"] for i in items), default=None),
        "last_seen": max((i["last_seen"] for i in items), default=None),
        "pages": [{"page": p["page"], "n": int(p["n"]), "last_seen": p["last_seen"], "path": p["path"] or ""} for p in pages],
    }


def _issue_row(conn, fingerprint: str) -> dict:
    row = conn.execute("SELECT * FROM system_log_issues WHERE fingerprint = ?", (fingerprint,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="That issue is gone (older than 30 days, or never existed).")
    return dict(row)


@system_logs_router.get("/issues/{fingerprint}")
def get_issue(fingerprint: str, range_: str = Query("24h", alias="range"),
              user: str = Query("", description="Only this person's occurrences in latest"),
              auth: dict = Depends(require_permission("viewSystemLogs"))):
    start, bucket, buckets = _range(range_)
    user = user.strip().lower()[:320]
    with db.transaction(read_only=True) as conn:
        issue = _issue_row(conn, fingerprint)
        events = [dict(r) for r in conn.execute(
            "SELECT id, occurred_at, level, message, stack, context, user_email FROM system_log_events "
            f"WHERE fingerprint = ? {'AND user_email = ?' if user else ''} ORDER BY occurred_at DESC LIMIT 25",
            (fingerprint, user) if user else (fingerprint,)).fetchall()]
        samples = conn.execute("SELECT count(*) AS n FROM system_log_events WHERE fingerprint = ?",
                               (fingerprint,)).fetchone()["n"]
        counted = conn.execute(
            "SELECT COALESCE(sum(n) FILTER (WHERE hour >= ?), 0) AS in_range, COALESCE(sum(n), 0) AS kept "
            "FROM system_log_counts WHERE fingerprint = ?", (start, fingerprint)).fetchone()
        places = conn.execute("""
            SELECT COALESCE(context->>'route', context->>'path', context->>'api', '') AS place, count(*) AS n
            FROM system_log_events WHERE fingerprint = ? GROUP BY 1 ORDER BY n DESC LIMIT 5""",
            (fingerprint,)).fetchall()
        people = conn.execute("""
            SELECT user_email AS email, sum(n) AS n, min(first_seen) AS first_seen, max(last_seen) AS last_seen,
                   array_agg(page ORDER BY n DESC) AS pages
            FROM system_log_hits WHERE fingerprint = ? AND last_seen >= ? AND user_email <> ''
            GROUP BY user_email ORDER BY n DESC, last_seen DESC LIMIT 200""", (fingerprint, start)).fetchall()
        pages = conn.execute("""
            SELECT page, sum(n) AS n, count(DISTINCT user_email) FILTER (WHERE user_email <> '') AS users,
                   max(last_seen) AS last_seen,
                   (array_agg(path ORDER BY last_seen DESC) FILTER (WHERE path <> ''))[1] AS path
            FROM system_log_hits WHERE fingerprint = ? AND last_seen >= ?
            GROUP BY page ORDER BY n DESC, page LIMIT 100""", (fingerprint, start)).fetchall()
        users = conn.execute(
            "SELECT count(DISTINCT user_email) AS n FROM system_log_hits WHERE fingerprint = ? AND last_seen >= ? "
            "AND user_email <> ''", (fingerprint, start)).fetchone()["n"]
        trend = _trends(conn, [fingerprint], start, bucket, buckets)[fingerprint]
    for e in events:
        if isinstance(e["context"], str):
            e["context"] = json.loads(e["context"])
    if isinstance(issue.get("ai_result"), str):
        issue["ai_result"] = json.loads(issue["ai_result"])
    return {
        **issue,
        "events_in_range": int(counted["in_range"]),
        "events_kept": int(counted["kept"]),        # everything within RETENTION_DAYS
        "users": users,
        "samples": samples,
        "places": [{"place": p["place"], "n": p["n"]} for p in places if p["place"]],
        "people": [{**dict(p), "n": int(p["n"]), "pages": list(dict.fromkeys(p["pages"]))[:5]} for p in people],
        "pages": [{**dict(p), "n": int(p["n"]), "path": p["path"] or ""} for p in pages],
        "user": user,
        "trend": trend,
        "bucket_seconds": bucket,
        "range_start": db.eastern_iso(start),
        "latest": events,
    }


class StatusRequest(BaseModel):
    status: str


@system_logs_router.put("/issues/{fingerprint}/status")
def set_status(fingerprint: str, body: StatusRequest, auth: dict = Depends(require_permission("viewSystemLogs"))):
    if body.status not in ("open", "resolved", "muted"):
        raise HTTPException(status_code=422, detail="status must be open, resolved or muted")
    email = auth["user"]["email"]
    with db.transaction() as conn:
        issue = _issue_row(conn, fingerprint)
        conn.execute(
            "UPDATE system_log_issues SET status = ?, status_by = ?, status_at = now(), "
            "reopened_at = CASE WHEN ? = 'open' THEN reopened_at ELSE NULL END WHERE fingerprint = ?",
            (body.status, email, body.status, fingerprint))
    from audit import write_audit_event
    verb = {"open": "Reopened", "resolved": "Resolved", "muted": "Muted"}[body.status]
    write_audit_event("audit_system_log_issue_updated", email, f"system-logs/{fingerprint}",
                      f"{verb}: {issue['title']}"[:500])
    return {"fingerprint": fingerprint, "status": body.status, "status_by": email}


# ── deleting ─────────────────────────────────────────────────────────────────

DELETE_MAX = 500


def _delete(where: str, params: tuple, email: str, what: str) -> dict:
    """Delete matching issues with everything under them (counts, people and
    pages, samples cascade), and say so in the Audit Log. An issue that
    happens again later simply comes back as new."""
    with db.transaction() as conn:
        rows = conn.execute(f"DELETE FROM system_log_issues WHERE {where} RETURNING fingerprint, title",
                            params).fetchall()
    if rows:
        from audit import write_audit_event
        titles = "; ".join(r["title"] for r in rows[:5]) + (f"; and {len(rows) - 5} more" if len(rows) > 5 else "")
        write_audit_event("audit_system_logs_deleted", email, "system-logs",
                          f"{what}: {len(rows)} issue{'s' if len(rows) != 1 else ''} ({titles})"[:1000])
    return {"deleted": len(rows), "fingerprints": [r["fingerprint"] for r in rows]}


@system_logs_router.delete("/issues/{fingerprint}")
def delete_issue(fingerprint: str, auth: dict = Depends(require_permission("manageSystemLogs"))):
    out = _delete("fingerprint = ?", (fingerprint,), auth["user"]["email"], "Deleted one issue")
    if not out["deleted"]:
        raise HTTPException(status_code=404, detail="That issue is already gone.")
    return out


class DeleteRequest(BaseModel):
    fingerprints: Optional[List[str]] = Field(None, max_length=DELETE_MAX)   # these issues
    status: Optional[str] = None                 # or every issue with this status ('all' for everything)


@system_logs_router.post("/delete")
def delete_issues(body: DeleteRequest, auth: dict = Depends(require_permission("manageSystemLogs"))):
    """Delete chosen issues, or clear every open / resolved / muted issue, or
    all of them. Exactly one of fingerprints and status."""
    email = auth["user"]["email"]
    if (body.fingerprints is None) == (body.status is None):
        raise HTTPException(status_code=422, detail="Give either fingerprints or status")
    if body.fingerprints is not None:
        fps = sorted(set(body.fingerprints))
        if not fps or not all(re.fullmatch(r"[0-9a-f]{32}", f) for f in fps):
            raise HTTPException(status_code=422, detail="fingerprints must be 32-character issue ids")
        return _delete("fingerprint = ANY(?)", (fps,), email, "Deleted chosen issues")
    if body.status == "all":
        return _delete("TRUE", (), email, "Cleared all system logs")
    if body.status in ("open", "resolved", "muted"):
        return _delete("status = ?", (body.status,), email, f"Cleared {body.status} issues")
    raise HTTPException(status_code=422, detail="status must be open, resolved, muted or all")


# ── AI explanation ───────────────────────────────────────────────────────────

EXPLAIN_SYSTEM = """You are the senior engineer who maintains GRA SmartHub, an internal \
Johnson & Johnson portal: React 19 + Vite + Tailwind in the browser, FastAPI with \
PostgreSQL (the portal's own database) and Snowflake behind it, Azure AD sign-in.

You get one error group from the portal's logs: what it says, where it happened, \
how often, the portal pages it hit and how many people, sample stacks and context, \
recent steps in the browser, and for backend errors the source lines around the \
frames in our code. Personal data and secrets were removed before you saw it. \
In "impact", say what people on those pages would have seen.

Explain it for the developer on call. Be specific to the evidence; never invent a \
file, function, table or setting that isn't in it. If the evidence isn't enough, \
say what is missing and set confidence to "low".

Answer with one JSON object and nothing else:
{"summary": "one plain sentence: what went wrong",
 "cause": "the most likely root cause, pointing at the code or data involved",
 "impact": "who or what is affected, and how badly",
 "fix": ["ordered, concrete steps; at most 5"],
 "where": "file:function, endpoint or page to look at first",
 "severity": "low | medium | high | critical",
 "confidence": "low | medium | high"}"""

_explain_locks: Dict[str, threading.Lock] = {}
_explain_locks_guard = threading.Lock()
_explain_budget: Dict[str, List[float]] = {}


def ai_available() -> bool:
    try:
        from communication_ai import is_available
        return is_available()
    except Exception:
        return False


def _source_around(stack: str, max_frames: int = 3, radius: int = 12) -> List[dict]:
    """The lines around the deepest frames that are in our own code."""
    out, seen = [], set()
    for file, line, func in reversed(_PY_FRAME.findall(stack or "")):
        if len(out) >= max_frames:
            break
        if not _is_ours(file) or (file, line) in seen:
            continue
        seen.add((file, line))
        try:
            lines = Path(file).read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        n = int(line)
        lo, hi = max(1, n - radius), min(len(lines), n + radius)
        code = "\n".join(f"{'>' if i == n else ' '}{i:5d} {lines[i - 1]}" for i in range(lo, hi + 1))
        out.append({"file": _rel(file), "function": func, "line": n, "code": scrub(code, 6000)})
    return out


def _evidence(issue: dict, events: List[dict]) -> dict:
    def clean(value, limit):
        return scrub(value, limit, personal=True)

    samples = []
    for e in events[:3]:
        ctx = e["context"] if isinstance(e["context"], dict) else json.loads(e["context"] or "{}")
        ctx = {k: v for k, v in ctx.items() if k not in ("breadcrumbs", "component_stack")}
        samples.append({
            "at": e["occurred_at"],
            "message": clean(e["message"], 2000),
            "stack": clean(e["stack"], 6000),
            "context": clean(json.dumps(ctx, ensure_ascii=False, default=str), 1500),
        })
    first = events[0] if events else {}
    ctx0 = first.get("context") if isinstance(first.get("context"), dict) else {}
    evidence = {
        "source": issue["source"],
        "level": issue["level"],
        "title": clean(issue["title"], MAX_TITLE),
        "where": clean(issue["culprit"], MAX_CULPRIT),
        "first_seen": issue["first_seen"],
        "last_seen": issue["last_seen"],
        "events_last_30_days": issue.get("events_kept", issue["occurrences"]),
        "status": issue["status"],
        "pages_affected": issue.get("pages_affected", []),
        "people_affected": issue.get("people_affected", 0),
        "samples": samples,
    }
    if ctx0.get("component_stack"):
        evidence["react_component_stack"] = clean(ctx0["component_stack"], 2000)
    if ctx0.get("breadcrumbs"):
        evidence["browser_steps_before"] = [clean(f"{c.get('type')}: {c.get('text')}", 300) for c in ctx0["breadcrumbs"]]
    if issue["source"] == "backend" and first:
        evidence["source_code"] = _source_around(first.get("stack") or "")
    return evidence


def _clean_explanation(data: dict) -> dict:
    """The model's JSON, held to the shape the page shows."""

    def s(key, limit):
        v = data.get(key)
        return str(v).strip()[:limit] if isinstance(v, (str, int, float)) else ""

    fix = data.get("fix")
    steps = [str(x).strip()[:600] for x in fix if str(x).strip()][:5] if isinstance(fix, list) else (
        [s("fix", 600)] if s("fix", 600) else [])
    severity = s("severity", 20).lower()
    confidence = s("confidence", 20).lower()
    out = {
        "summary": s("summary", 600), "cause": s("cause", 2000), "impact": s("impact", 1000),
        "fix": steps, "where": s("where", 300),
        "severity": severity if severity in ("low", "medium", "high", "critical") else "medium",
        "confidence": confidence if confidence in ("low", "medium", "high") else "low",
    }
    if not out["summary"] and not out["cause"]:
        raise ValueError("The AI answer was empty")
    return out


def _take_explain_budget(email: str) -> bool:
    now = time.time()
    with _explain_locks_guard:
        recent = [t for t in _explain_budget.get(email, []) if now - t < 3600]
        if len(recent) >= EXPLAINS_PER_USER_PER_HOUR:
            _explain_budget[email] = recent
            return False
        recent.append(now)
        _explain_budget[email] = recent
        return True


class ExplainRequest(BaseModel):
    refresh: bool = False


@system_logs_router.post("/issues/{fingerprint}/explain")
def explain_issue(fingerprint: str, body: ExplainRequest = Body(default_factory=ExplainRequest),
                  auth: dict = Depends(require_permission("viewSystemLogs"))):
    """Ask Azure OpenAI what this issue means. Kept on the issue, so the next
    person sees it at once; refresh asks again."""
    email = auth["user"]["email"]
    with _explain_locks_guard:
        lock = _explain_locks.setdefault(fingerprint, threading.Lock())
    with lock:                    # a double click waits for the first answer instead of paying twice
        with db.transaction(read_only=True) as conn:
            issue = _issue_row(conn, fingerprint)
            if issue.get("ai_result") and not body.refresh:
                result = issue["ai_result"]
                return {"result": json.loads(result) if isinstance(result, str) else result,
                        "ai_by": issue["ai_by"], "ai_at": issue["ai_at"], "cached": True}
            events = [dict(r) for r in conn.execute(
                "SELECT occurred_at, message, stack, context FROM system_log_events "
                "WHERE fingerprint = ? ORDER BY occurred_at DESC LIMIT 3", (fingerprint,)).fetchall()]
            issue["events_kept"] = int(conn.execute(
                "SELECT COALESCE(sum(n), 0) AS n FROM system_log_counts WHERE fingerprint = ?",
                (fingerprint,)).fetchone()["n"])
            reach = conn.execute(
                "SELECT page, sum(n) AS n, count(DISTINCT user_email) FILTER (WHERE user_email <> '') AS people "
                "FROM system_log_hits WHERE fingerprint = ? GROUP BY page ORDER BY n DESC LIMIT 8", (fingerprint,)).fetchall()
            issue["pages_affected"] = [{"page": r["page"], "times": int(r["n"]), "people": r["people"]} for r in reach]
            issue["people_affected"] = conn.execute(
                "SELECT count(DISTINCT user_email) AS n FROM system_log_hits WHERE fingerprint = ? AND user_email <> ''",
                (fingerprint,)).fetchone()["n"]
        if not ai_available():
            raise HTTPException(status_code=503, detail="Azure OpenAI isn't configured on this server.")
        if not _take_explain_budget(email):
            raise HTTPException(status_code=429, detail="That's a lot of explanations for one hour. Try again later.")
        for e in events:
            if isinstance(e["context"], str):
                e["context"] = json.loads(e["context"] or "{}")
        evidence = _evidence(issue, events)
        try:
            from assistant.router import _chat_client, _settings
            from rag import _json_response       # JSON mode with a plain-call fallback, reasoning models handled
            s = _settings()
            client = _chat_client(s).with_options(timeout=60, max_retries=1)
            result = _clean_explanation(_json_response(client, s["chat_deployment"], [
                {"role": "system", "content": EXPLAIN_SYSTEM},
                {"role": "user", "content": json.dumps(evidence, ensure_ascii=False, default=str)},
            ], max_tokens=1200))
        except ValueError as e:
            logger.info("System log explain got an unusable answer for %s: %s", fingerprint, e)
            raise HTTPException(status_code=502, detail="The AI answer couldn't be read. Try again.")
        except Exception as e:
            logger.info("System log explain failed for %s: %s: %s", fingerprint, type(e).__name__, e)
            raise HTTPException(status_code=502, detail="Azure OpenAI didn't answer. Try again in a moment.")
        with db.transaction() as conn:
            row = conn.execute(
                "UPDATE system_log_issues SET ai_result = ?::jsonb, ai_by = ?, ai_at = now() "
                "WHERE fingerprint = ? RETURNING ai_at", (json.dumps(result), email, fingerprint)).fetchone()
        return {"result": result, "ai_by": email, "ai_at": row["ai_at"] if row else None, "cached": False}
