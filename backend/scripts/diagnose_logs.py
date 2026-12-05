"""Replays the startup and the calls behind the console errors, live, and
says what is really going on. Changes nothing in Denodo, Snowflake or
System Logs.

    cd backend
    python scripts/diagnose_logs.py

Paste back the whole output (also saved to diagnose_report.txt in your temp folder).
Secrets are scrubbed; Denodo bodies are cut short.
"""

import asyncio
import io
import logging
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

out = io.StringIO()


def say(*parts):
    line = " ".join(str(p) for p in parts)
    print(line, flush=True)
    out.write(line + "\n")


def head(title):
    say("")
    say("=" * 78)
    say(title)
    say("=" * 78)


class Recorder(logging.Handler):
    """Keeps every record that reaches the root, so we can see its real
    logger name and level, and whether the console would print it."""

    def __init__(self):
        super().__init__(logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)

    def take(self):
        got, self.records = self.records, []
        return got


def console_handlers():
    return [h for h in logging.getLogger().handlers
            if isinstance(h, logging.StreamHandler) and type(h).__module__ == "logging"]


def show(records, scrub, limit=60):
    if not records:
        say("  (no log lines)")
        return
    consoles = console_handlers()
    for r in records[:limit]:
        printed = any(r.levelno >= h.level and h.filter(r) for h in consoles)
        msg = scrub(r.getMessage(), 400).splitlines()[0] if r.getMessage() else ""
        say(f"  [{'console' if printed else 'hidden '}] {r.levelname:<8} {r.name:<40} {msg[:220]}")
    if len(records) > limit:
        say(f"  ... and {len(records) - limit} more")


def short_body(resp):
    ctype = resp.headers.get("Content-Type", "")
    text = resp.text or ""
    if "html" in ctype.lower() or text.lstrip()[:1] == "<":
        title = ""
        low = text.lower()
        if "<title>" in low:
            title = text[low.index("<title>") + 7: low.index("</title>")].strip() if "</title>" in low else ""
        return f"HTML page, title={title!r}"
    return " ".join(text.split())[:200]


# ── 0. which code is this ────────────────────────────────────────────────────

head("0. CODE ON THIS MACHINE")
git = lambda *a: subprocess.run(["git", *a], cwd=BACKEND, capture_output=True, text=True).stdout.strip()
say("branch:", git("rev-parse", "--abbrev-ref", "HEAD") or "?", " commit:", git("log", "-1", "--format=%h %s") or "?")
say("local edits:", git("status", "--porcelain", "--", ".") or "none")
checks = {
    "fuzzy_search.py: HTML bodies summarised": ("fuzzy_search.py", "def _denodo_body"),
    "system_logs.py: ClientDisconnect handled": ("system_logs.py", "except ClientDisconnect"),
    "review.py: table checked before create": ("review.py", "LIMIT 0"),
    "app.py: proxy notice filtered": ("app.py", "Proxy configuration: using environment variable"),
}
for label, (name, needle) in checks.items():
    say(f"  {'yes' if needle in (BACKEND / name).read_text(encoding='utf-8') else 'NO '}  {label}")

# ── 1. startup, exactly as uvicorn imports it ────────────────────────────────

head("1. STARTUP (import app) - every log line, and where it ends up")
# app.py's basicConfig is a no-op once the root has a handler, so set up
# the same console first or every line reads as hidden
logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")
recorder = Recorder()
logging.getLogger().addHandler(recorder)

import system_logs  # noqa: E402

would_store = []
system_logs._enqueue = would_store.append      # see what System Logs gets, store nothing

t0 = time.time()
try:
    import app as portal  # noqa: E402
except Exception as exc:
    say("app failed to import:", repr(exc))
    raise
say(f"imported in {time.time() - t0:.1f}s")
scrub = system_logs.scrub
show(recorder.take(), scrub)
say("")
say("Snowflake/sf_core loggers seen so far and their levels:")
for name in sorted(n for n in logging.root.manager.loggerDict if "snowflake" in n or "sf_core" in n)[:40]:
    lg = logging.getLogger(name)
    say(f"  {name:<55} level={logging.getLevelName(lg.level)} effective={logging.getLevelName(lg.getEffectiveLevel())}")

# ── 2. Denodo ────────────────────────────────────────────────────────────────

head("2. DENODO - every path the portal calls, on every server")
import fuzzy_search  # noqa: E402
import requests  # noqa: E402
from requests.auth import HTTPBasicAuth  # noqa: E402

cfg = fuzzy_search._cfg
if not cfg["base_url"]:
    say("denodo_service_account.base_url is empty - nothing to test")
else:
    say("base_url:", cfg["base_url"], " verify_ssl:", cfg["verify"], " server_ids:", cfg["server_ids"])
    auth = HTTPBasicAuth(cfg["user"] or "", cfg["password"] or "")

    def probe(url):
        try:
            r = fuzzy_search._session.get(url, auth=auth, headers={"Accept": "application/json"},
                                          verify=cfg["verify"], timeout=(10, 120), allow_redirects=False)
            extra = f" -> {r.headers.get('Location')}" if r.is_redirect else ""
            return r.status_code, f"{short_body(r)}{extra}"
        except requests.exceptions.SSLError as e:
            return "SSL", str(e)[:200]
        except requests.exceptions.RequestException as e:
            return type(e).__name__, str(e)[:200]

    paths = ["/public/api/indexes/databases?serverId={sid}",
             "/public/api/database-management/local/databases?serverId={sid}",
             "/public/api/database-management/user/databases?serverId={sid}",
             "/public/api/database-management/vdp/databases?serverId={sid}"]
    for sid in cfg["server_ids"]:
        for p in paths:
            code, body = probe(cfg["base_url"] + p.format(sid=sid))
            say(f"  {code!s:<5} {p.format(sid=sid):<70} {body}")

    say("")
    say("Same check on other likely roots (finds a wrong context path):")
    parts = urlsplit(cfg["base_url"])
    origin = f"{parts.scheme}://{parts.netloc}"
    roots = {cfg["base_url"], origin, origin + "/denodo-data-catalog", cfg["base_url"] + "/denodo-data-catalog"}
    for root in sorted(roots):
        code, body = probe(root + "/public/api/indexes/databases?serverId=1")
        say(f"  {code!s:<5} {root:<60} {body}")

    say("")
    say("What the portal itself logs while loading the database lists:")
    recorder.take()
    fuzzy_search._load_index_names()
    fuzzy_search._load_all_names()
    show(recorder.take(), scrub)

# ── 3. Snowflake ─────────────────────────────────────────────────────────────

head("3. SNOWFLAKE - DQ_REVIEW_REGISTRY and the proxy notice")
manager = getattr(portal, "bdc_connection_manager", None)
if not manager or not manager.available:
    say("BDC connection not available - see startup lines above")
else:
    import review  # noqa: E402
    recorder.take()
    try:
        sf = manager.get_client()
        say("connected")
    except Exception as exc:
        sf = None
        say("could not connect:", scrub(repr(exc), 300))
    say("log lines while connecting:")
    show(recorder.take(), scrub)
    if sf:
        table = review._review_table()
        schema = table.rsplit(".", 1)[0]

        def run(sql):
            try:
                res = sf.execute(sql)
                return res.columns, res.rows
            except Exception as e:
                return None, scrub(str(e), 300)

        cols, rows = run("SELECT CURRENT_USER(), CURRENT_ROLE(), CURRENT_DATABASE(), CURRENT_SCHEMA()")
        say("user/role/db/schema:", rows)
        say("review table:", table)
        cols, rows = run(f"SELECT COUNT(*) FROM {table}")
        say("  table readable:", "yes, rows=" + str(rows[0][0]) if cols else "NO - " + str(rows))
        cols, rows = run(f"SHOW GRANTS ON SCHEMA {schema}")
        if cols:
            idx = {c.lower(): i for i, c in enumerate(cols)}
            say(f"  grants on {schema}:")
            for r in rows:
                say(f"    {r[idx['privilege']]:<20} -> {r[idx['grantee_name']]}")
        else:
            say(f"  grants on {schema}: could not read -", rows)

# ── 4. browser leaving mid-report ────────────────────────────────────────────

head("4. /api/system-logs/client WHEN THE BROWSER LEAVES MID-UPLOAD")
from auth import require_auth  # noqa: E402

portal.app.dependency_overrides[require_auth] = lambda: {"user": {"email": "diagnose@local"}}
recorder.take()
stored_before = len(would_store)
sent = []


async def gone():
    return {"type": "http.disconnect"}


async def send(message):
    sent.append(message)


scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
         "path": "/api/system-logs/client", "raw_path": b"/api/system-logs/client", "query_string": b"",
         "root_path": "", "headers": [(b"content-type", b"application/json"), (b"content-length", b"500")],
         "client": ("127.0.0.1", 1), "server": ("127.0.0.1", 8000)}
try:
    asyncio.run(portal.app(scope, gone, send))
    status = next((m["status"] for m in sent if m["type"] == "http.response.start"), None)
    say("finished, status", status, "(uvicorn prints no traceback)")
except Exception as exc:
    say("RAISED", type(exc).__name__, "- uvicorn would print a traceback for this")
portal.app.dependency_overrides.clear()
show(recorder.take(), scrub)
say("events System Logs would store:", len(would_store) - stored_before)

# ── 5. summary ───────────────────────────────────────────────────────────────

head("5. EVERYTHING SYSTEM LOGS WOULD HAVE STORED DURING THIS RUN")
system_logs._enqueue = lambda e: None
counts = Counter((e.get("level"), (e.get("context") or {}).get("logger", ""), (e.get("message") or "").splitlines()[0][:150])
                 for e in would_store)
for (level, name, msg), n in counts.most_common(40) or [(("-", "-", "nothing"), 0)]:
    say(f"  {n:>3}x {level:<8} {name:<30} {msg}")

report = Path(tempfile.gettempdir()) / "diagnose_report.txt"
report.write_text(out.getvalue(), encoding="utf-8")
print(f"\nSaved to {report}")
