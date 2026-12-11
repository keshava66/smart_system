#!/usr/bin/env python3
"""Release check for the Unstructured Explorer work (PR #2). Temporary, delete before merging.

Run from the repo root, backend venv active, backend and frontend running:

    pip install playwright
    python release_check.py --url http://localhost:3000 --non-admin

It runs the backend and frontend tests, a few startup diagnostics, then opens
a browser: sign in as admin (and later as a non-admin user). It clicks through
every explorer at phone, tablet and desktop sizes and checks the API on real
data. Everything ends up in release_check_report.md, to hand back for fixing.
"""
import argparse
import json
import os
import platform
import re
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import threading
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

SLOW_SECONDS = 10

results = []  # (status, area, message, details)
sections = {}  # extra report sections: title -> text


_print_lock = threading.Lock()


def report(status, area, msg, details=None):
    results.append((status, area, msg, details))
    colour = {"PASS": "\033[32m", "FAIL": "\033[31m", "WARN": "\033[33m", "SKIP": "\033[90m"}.get(status, "")
    with _print_lock:
        print(f"{colour}{status:4}\033[0m  {area:<22} {msg}")


class Api:
    def __init__(self, base, token, insecure=False):
        self.base = base.rstrip("/")
        self._token = token  # a string, or a function returning the latest one
        self.ctx = ssl._create_unverified_context() if insecure else None

    @property
    def token(self):
        return self._token() if callable(self._token) else self._token

    def get(self, path, params=None, timeout=120):
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v not in (None, "")})
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self.token}", "X-Client-App": "SmartHub"})
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=self.ctx) as r:
                body = r.read()
                status = r.status
        except urllib.error.HTTPError as e:
            body, status = e.read(), e.code
        except Exception as e:  # timeout, DNS, refused
            return 0, str(e), time.time() - t0
        took = time.time() - t0
        text = body.decode("utf-8", "replace")
        try:
            data = json.loads(text)
        except ValueError:
            # NDJSON streams (cortellis, vr-external): keep the last line
            lines = [l for l in text.splitlines() if l.strip()]
            try:
                data = [json.loads(l) for l in lines] if lines else text
            except ValueError:
                data = text
        return status, data, took


def ok_call(api, area, path, params=None):
    """GET that must return 200. Returns the data or None."""
    status, data, took = api.get(path, params)
    if status != 200:
        detail = data.get("detail") if isinstance(data, dict) else str(data)[:160]
        full = json.dumps(data, indent=1, default=str)[:3000] if not isinstance(data, str) else data[:3000]
        report("FAIL", area, f"{path} -> {status} {str(detail)[:160]}", f"GET {path} params={params}\nstatus {status}\n{full}")
        return None
    if took > SLOW_SECONDS:
        report("WARN", area, f"{path} took {took:.1f}s")
    return data


# ---------------------------------------------------------------- smoke

SMOKE = {
    "IMMBOT": ["/api/immbot/overview", "/api/immbot/snapshot", "/api/immbot/chart/artifact-years"],
    "RimDocs": ["/api/unstructured/summary", "/api/unstructured/chart/domain-status", "/api/unstructured/chart/ingestion-status",
                "/api/unstructured/chart/documents-over-time", "/api/unstructured/chart/therapeutic-area"],
    "VR Internal": ["/api/virtual-regulator/summary"],
    "VR External": ["/api/vr-external/sources"],
    "Cortellis": ["/api/cortellis/sources"],
    "Q!": ["/api/haq/summary"],
    "Nipo": ["/api/nipo/summary", "/api/nipo/charts/by-indication", "/api/nipo/charts/by-application-type"],
    "FDA CRL matches": ["/api/fda/summary", "/api/fda/charts/decision", "/api/fda/charts/method", "/api/fda/charts/top-sponsors"],
    "FDA letters": ["/api/fda/letters/summary", "/api/fda/letters/charts/status", "/api/fda/letters/charts/by-year"],
    "FDA pink letters": ["/api/fda/pink-letters/summary", "/api/fda/pink-letters/charts/therapeutic-area",
                         "/api/fda/pink-letters/charts/approval-outcome"],
    "FDA eCTD": ["/api/fda/ectd/summary", "/api/fda/ectd/charts/status", "/api/fda/ectd/charts/top-products"],
    "FDA letters v2": ["/api/fda/fda-letters/summary", "/api/fda/fda-letters/charts/by-year", "/api/fda/fda-letters/charts/top-indications"],
    "FDA milvexian": ["/api/fda/milvexian/summary", "/api/fda/milvexian/charts/status"],
    "FDA facility index": ["/api/fda/facility-index/summary", "/api/fda/facility-index/charts/top-cities"],
}


def smoke_area(api, area, paths):
    bad = sum(ok_call(api, area, p) is None for p in paths)
    if not bad:
        report("PASS", area, f"{len(paths)} endpoints load")


# ------------------------------------------- explorers with /facets + /data
# (EPOD, Nipo, Q!, all FDA dashboards). Filters look like "col:v1||v2".
# search = (query param, row field) used for the search box test.

FACET_EXPLORERS = {
    "Q!": ("/api/haq", ("question", "question")),
    "Nipo": ("/api/nipo", ("search_filename", "filename")),
    "EPOD": ("/api/epod", ("search_file_name", "file_name")),
    "FDA CRL matches": ("/api/fda", ("search_fda_sponsor", "fda_sponsor")),
    "FDA letters": ("/api/fda/letters", [("search_sponsor", "sponsor"), ("search_product_name", "product_name"), ("search_file_name", "file_name")]),
    "FDA pink letters": ("/api/fda/pink-letters", ("search_sponsor_product", "Sponsor & Product")),
    "FDA eCTD": ("/api/fda/ectd", ("search_jj_title", "jj_title")),
    "FDA letters v2": ("/api/fda/fda-letters", [("search_sponsor", "sponsor"), ("search_product_name", "product_name"), ("search_file_name", "file_name")]),
    "FDA milvexian": ("/api/fda/milvexian", ("search_jj_title", "jj_title")),
    "FDA facility index": ("/api/fda/facility-index", ("search_facility_name", "facility_name")),
}


def facet_sum(lst):
    return sum(int(x.get("count") or 0) for x in lst or [])


def fmt_filter(col, val):
    return f"{col}:{val}"


def check_facet_explorer(api, area, prefix, search, extra):
    data = ok_call(api, area, prefix + "/data", {**extra, "page_size": 5})
    facets = ok_call(api, area, prefix + "/facets", extra)
    if data is None or facets is None:
        return
    total = data.get("total", 0)
    rows = data.get("rows") or []
    if not total:
        report("SKIP", area, "table is empty, nothing to check")
        return

    # columns where every row has exactly one value: counts add up to the table total
    exact = [c for c, lst in facets.items() if isinstance(lst, list) and len(lst) > 1 and facet_sum(lst) == total]
    single = [c for c, lst in facets.items() if isinstance(lst, list) and len(lst) == 1 and facet_sum(lst) == total]
    if not exact and single:
        report("PASS", area, f"every list holds one value covering all {total} rows ({', '.join(single)}); nothing to cascade")
    elif not exact:
        report("WARN", area, "no filter list adds up to the table total, skipped cascade checks",
               "lists and their totals vs table total " + str(total) + ":\n" +
               "\n".join(f"{c}: {len(l)} values, sum {facet_sum(l)}" for c, l in facets.items() if isinstance(l, list)))
    else:
        col = exact[0]
        top = facets[col][0]
        picked = ok_call(api, area, prefix + "/data", {**extra, "filters": fmt_filter(col, top["value"]), "page_size": 1})
        if picked is not None:
            if picked.get("total") == top["count"]:
                report("PASS", area, f"filter {col}={top['value']!r}: list count {top['count']} matches table")
            else:
                report("FAIL", area, f"filter {col}={top['value']!r}: list says {top['count']}, table says {picked.get('total')}")
        narrowed = ok_call(api, area, prefix + "/facets", {**extra, "filters": fmt_filter(col, top["value"])})
        if narrowed is not None:
            own = narrowed.get(col) or []
            if len(own) == len(facets[col]):
                report("PASS", area, f"{col} list keeps its other values when one is ticked")
            else:
                report("FAIL", area, f"{col} list shrank from {len(facets[col])} to {len(own)} after ticking its own value")
            others = [c for c in exact[1:] if c in narrowed]
            if others:
                s = facet_sum(narrowed[others[0]])
                if s == top["count"]:
                    report("PASS", area, f"{others[0]} list follows the {col} filter ({s})")
                else:
                    report("FAIL", area, f"{others[0]} list sums to {s}, expected {top['count']}")

    # search box narrows the filter lists the same as the table
    word = None
    for param, field in (search if isinstance(search, list) else [search]):
        word = next((str(r.get(field))[:4] for r in rows if r.get(field) and len(str(r.get(field)).strip()) >= 4), None)
        if word:
            break
    if not word:
        report("SKIP", area, f"no {field} value to search with")
    else:
        t = ok_call(api, area, prefix + "/data", {**extra, param: word, "page_size": 1})
        f = ok_call(api, area, prefix + "/facets", {**extra, param: word})
        if t is not None and f is not None and exact:
            s = facet_sum(f.get(exact[0]))
            if s == t.get("total"):
                report("PASS", area, f"search {word!r}: lists and table agree ({s})")
            else:
                report("FAIL", area, f"search {word!r}: table {t.get('total')}, {exact[0]} list {s}")

    # % and _ are plain characters now; before they matched everything
    for ch in ("%", "_"):
        t = ok_call(api, area, prefix + "/data", {**extra, param: ch, "page_size": 1})
        if t is None:
            continue
        if t.get("total", 0) < total:
            report("PASS", area, f"search {ch!r} matches {t.get('total')} of {total} (literal)")
            continue
        # every row matched: fine if every value really holds the character
        sample = ok_call(api, area, prefix + "/data", {**extra, param: ch, "page_size": 100})
        vals = [str(r.get(field) or "") for r in (sample or {}).get("rows", [])]
        if vals and all(ch in v for v in vals):
            report("PASS", area, f"search {ch!r} matches all {total}: every {field} checked has a {ch}")
        else:
            missing = [v for v in vals if ch not in v][:5]
            report("FAIL", area, f"search {ch!r} matched every row, but some {field} values have no {ch}",
                   f"examples without {ch!r}: {missing}")


def epod_all(api, prefix, search):
    ds = ok_call(api, "EPOD", "/api/epod/datasets")
    for item in (ds or {}).get("items", []):
        check_facet_explorer(api, f"EPOD {item['id']}"[:22], prefix, search, {"dataset": item["id"]})


def api_checks(api, workers):
    """Every API check, several explorers at once. Each job is independent."""
    jobs = [(smoke_area, (api, area, paths)) for area, paths in SMOKE.items()]
    for area, (prefix, search) in FACET_EXPLORERS.items():
        if area == "EPOD":
            jobs.append((epod_all, (api, prefix, search)))
        else:
            jobs.append((check_facet_explorer, (api, area, prefix, search, {})))
    jobs += [
        (check_json_cascade, (api, "IMMBOT", "/api/immbot", "DOMAIN", "A_STATUS", "OBJECT_NAME", "json")),
        (check_json_cascade, (api, "RimDocs", "/api/unstructured", "DOMAIN", "A_STATUS", "search_file_name", "flat")),
        (check_json_cascade, (api, "VR Internal", "/api/virtual-regulator", "STUDY_ID", "STATUS", "TITLE", "json")),
        (immbot_limits, (api,)),
    ]

    def safe(fn, a):
        try:
            fn(*a)
        except Exception as e:
            import traceback
            report("FAIL", "check crashed", f"{fn.__name__}{a[1:3]}: {e!r}"[:200], traceback.format_exc())

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(lambda j: safe(*j), jobs))


# ----------------------------------- IMMBOT, RimDocs, VR Internal (JSON filters)

def values_of(resp):
    vals = resp.get("values") or []
    return [v["value"] if isinstance(v, dict) else v for v in vals]


def check_json_cascade(api, area, prefix, col_a, col_b, search_col, search_style):
    a = ok_call(api, area, prefix + "/filter-options", {"column": col_a, "bypass_cache": "true"})
    if a is None:
        return
    a_vals = values_of(a)
    if len(a_vals) < 2:
        report("SKIP", area, f"{col_a} has under 2 values")
        return
    pick = a_vals[0]
    filters = json.dumps({col_a: [pick]})
    own = ok_call(api, area, prefix + "/filter-options", {"column": col_a, "filters": filters, "bypass_cache": "true"})
    if own is not None:
        if len(values_of(own)) == len(a_vals):
            report("PASS", area, f"{col_a} list keeps its other values when one is ticked")
        else:
            report("FAIL", area, f"{col_a} list shrank {len(a_vals)} -> {len(values_of(own))} after ticking its own value")
    b_all = ok_call(api, area, prefix + "/filter-options", {"column": col_b, "bypass_cache": "true"})
    b_cut = ok_call(api, area, prefix + "/filter-options", {"column": col_b, "filters": filters, "bypass_cache": "true"})
    if b_all is not None and b_cut is not None:
        n_all, n_cut = len(values_of(b_all)), len(values_of(b_cut))
        if n_cut <= n_all and set(values_of(b_cut)) <= set(values_of(b_all)):
            report("PASS", area, f"{col_b} list follows {col_a}={pick!r} ({n_all} -> {n_cut})")
        else:
            report("FAIL", area, f"{col_b} list has values that aren't in the full list")

    # literal % in search
    if search_style == "json":
        sp = {"search": json.dumps({search_col: "%"})}
    else:
        sp = {search_col: "%"}
    full = ok_call(api, area, prefix + "/rows", {"page_size": 1})
    pct = ok_call(api, area, prefix + "/rows", {**sp, "page_size": 1})
    if full is not None and pct is not None:
        if pct.get("total_count", 0) < full.get("total_count", 0):
            report("PASS", area, f"search '%' matches {pct.get('total_count')} of {full.get('total_count')} (literal)")
        else:
            report("WARN", area, "search '%' matched every row; check by hand")


def immbot_limits(api):
    too_many = json.dumps({"DOMAIN": [f"v{i}" for i in range(501)]})
    status, _, _ = api.get("/api/immbot/rows", {"filters": too_many, "page_size": 1})
    report("PASS" if status == 400 else "FAIL", "IMMBOT", f"501 filter values -> {status} (want 400)")
    status, _, _ = api.get("/api/immbot/rows", {"search": json.dumps({"OBJECT_NAME": "x" * 300}), "page_size": 1})
    # long searches are cut to 200 characters, not refused
    report("PASS" if status == 200 else "FAIL", "IMMBOT", f"300-char search -> {status} (want 200, cut to 200 chars)")


# --------------------------------------------------- non-admin: no SQL leaks

def sql_keys(obj, path=""):
    found = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("sql", "count_sql") or (isinstance(k, str) and k.endswith("_sql")):
                found.append(path + k)
            found += sql_keys(v, path + k + ".")
    elif isinstance(obj, list):
        for v in obj[:20]:
            found += sql_keys(v, path)
    return found


def token_email(token):
    import base64
    try:
        part = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        return (claims.get("preferred_username") or claims.get("upn") or claims.get("email") or "?").lower()
    except Exception:
        return "?"


def who(api):
    """(email, role, may see SQL) for the token's user. Email from the token, the rest from the API."""
    email = token_email(api.token)
    status, data, _ = api.get("/api/rbac/config")
    perms = (data or {}).get("caller_permissions", {}) if status == 200 and isinstance(data, dict) else {}
    role = (data or {}).get("caller_role", "?") if isinstance(data, dict) else "?"
    return email, role, perms.get("viewUnstructuredSQL") is True


def non_admin(api, admin_api):
    email, role, sees_sql = who(api)
    admin_email = who(admin_api)[0]
    sections["Accounts"] = f"admin: {admin_email}\nsecond: {email}  role={role}  View SQL={sees_sql}"
    if email != "?" and email == admin_email:
        report("FAIL", "non-admin", f"the second sign-in was the same account ({email}); Windows sign-in may have "
               "picked it automatically. Run again and choose a different account in the second window")
        return
    if sees_sql:
        report("WARN", "non-admin", f"{email} (role {role}) has the View SQL permission, so seeing SQL is expected; "
               "use an account without it to test the hiding")
    paths = [("/api/immbot/overview", None), ("/api/immbot/rows", {"page_size": 2}),
             ("/api/immbot/filter-options", {"column": "DOMAIN"}), ("/api/unstructured/rows", {"page_size": 2}),
             ("/api/virtual-regulator/rows", {"page_size": 2}), ("/api/immbot/breakdown", None)]
    for p, params in paths:
        status, data, _ = api.get(p, params)
        if status in (401, 403):
            report("WARN", "non-admin", f"{p} -> {status}; this user has no access (expected if their role lacks it)")
            continue
        if status != 200:
            report("FAIL", "non-admin", f"{p} -> {status}")
            continue
        leaks = sql_keys(data)
        if sees_sql:
            report("PASS", "non-admin", f"{p} loads (this account may see SQL)")
        else:
            report("FAIL" if leaks else "PASS", "non-admin", f"{p} " + (f"leaks {leaks[:3]} to {email}, who has no View SQL" if leaks else "has no SQL in it"))


# ------------------------------------------------------------- local repo

def run(area, cmd, cwd, timeout=1800, details_from=None):
    """Run a command, output to a file. details_from(out_text) -> extra failure details."""
    print(f"      running: {' '.join(cmd)}  (in {cwd})")
    log = WORK / (area.replace(" ", "_") + ".log")
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "FORCE_COLOR": "0", "NO_COLOR": "1", "CI": "1"}
    t0 = time.time()
    with open(log, "w", encoding="utf-8", errors="replace") as fh:
        try:
            p = subprocess.run(cmd, cwd=cwd, stdout=fh, stderr=subprocess.STDOUT, env=env,
                               shell=(os.name == "nt"), timeout=timeout)
            code = p.returncode
        except subprocess.TimeoutExpired:
            code = "timeout"
    out = log.read_text(encoding="utf-8", errors="replace")
    lines = out.strip().splitlines()
    summary = " | ".join(lines[-2:])[:200]
    if code == 0:
        report("PASS", area, f"{time.time() - t0:.0f}s  {summary}")
        return out
    extra = details_from(out) if details_from else ""
    report("FAIL", area, f"{time.time() - t0:.0f}s  exit {code}  {summary}",
           (extra + "\n\n" if extra else "") + "last 120 lines of output:\n" + "\n".join(lines[-120:]))
    for l in [l for l in lines if l.startswith(("FAILED", "ERROR")) or " FAIL " in l][:25]:
        print("            " + l[:300])
    return out


def junit_failures(path):
    def read(_out):
        if not path.exists():
            return "(no junit file)"
        parts = []
        for case in ET.parse(path).getroot().iter("testcase"):
            for bad in list(case.findall("failure")) + list(case.findall("error")):
                text = (bad.text or "").strip()
                parts.append(f"### {case.get('classname')}::{case.get('name')}  [{bad.tag}]\n"
                             f"message: {(bad.get('message') or '')[:600]}\n```\n{text[-4000:]}\n```")
        return "\n\n".join(parts) or "(junit has no failures)"
    return read


def vitest_failures(path):
    def read(_out):
        if not path.exists():
            return "(no vitest json)"
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        parts = []
        for f in data.get("testResults", []):
            if f.get("status") == "failed" and not any(a.get("status") == "failed" for a in f.get("assertionResults", [])):
                parts.append(f"### {f.get('name')}  [file failed]\n```\n{(f.get('message') or '')[-3000:]}\n```")
            for a in f.get("assertionResults", []):
                if a.get("status") == "failed":
                    msg = "\n".join(a.get("failureMessages") or [])
                    parts.append(f"### {f.get('name')} > {a.get('fullName')}\n```\n{msg[-3000:]}\n```")
        return "\n\n".join(parts) or "(json has no failures)"
    return read


def local(repo):
    backend, frontend = repo / "backend", repo / "frontend"
    if not backend.is_dir() or not frontend.is_dir():
        report("FAIL", "local", f"{repo} doesn't look like the smart_system repo")
        return
    junit = WORK / "pytest.xml"
    parallel = []
    if _has_xdist():
        # one worker per CPU; a test file stays on one worker so its tests don't trip over each other
        parallel = ["-n", "auto", "--dist", "loadfile"]
    vjson = WORK / "vitest.json"
    steps = [
        ("backend tests", [sys.executable, "-m", "pytest", "-q", "-rfE", "tests", f"--junitxml={junit}", "-p", "no:cacheprovider", *parallel],
         backend, junit_failures(junit)),
        ("preflight", [sys.executable, "scripts/preflight.py"], backend, None),
        ("frontend tests", ["npx", "vitest", "run", "--reporter=default", "--reporter=json", f"--outputFile.json={vjson}"],
         frontend, vitest_failures(vjson)),
        ("frontend lint", ["npx", "eslint", "src"], frontend, None),
        ("frontend build", ["npx", "vite", "build"], frontend, None),
    ]
    with ThreadPoolExecutor(max_workers=len(steps)) as pool:
        list(pool.map(lambda st: run(st[0], st[1], st[2], details_from=st[3]), steps))


def _has_xdist():
    try:
        import xdist  # noqa: F401
        return True
    except ImportError:
        pass
    print("      installing pytest-xdist so the backend tests run in parallel...")
    r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "pytest-xdist"], capture_output=True, text=True)
    if r.returncode:
        print("      couldn't install it, running the tests one at a time")
        return False
    return True


def diagnostics(repo):
    """Why 'import app' is slow or failing: run it with a time limit, output to a file."""
    backend = repo / "backend"
    if not (backend / "app.py").exists():
        return
    print("      import app (60s limit)...")
    log = WORK / "import_app.log"
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "CORS_ORIGINS": os.environ.get("CORS_ORIGINS") or "http://localhost:5173"}
    t0 = time.time()
    with open(log, "w", encoding="utf-8", errors="replace") as fh:
        p = subprocess.Popen([sys.executable, "-X", "importtime", "-c", "import app; print('IMPORT OK')"],
                             cwd=backend, stdout=fh, stderr=subprocess.STDOUT, env=env)
        try:
            code = p.wait(timeout=60)
        except subprocess.TimeoutExpired:
            p.kill()
            code = "killed after 60s"
    took = time.time() - t0
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
    timing, other = [], []
    for l in lines:
        m = re.match(r"import time:\s+(\d+)\s+\|\s+(\d+)\s+\|(\s*)(\S+)", l)
        if m:
            timing.append((int(m.group(2)), m.group(4)))
        else:
            other.append(l)
    slow = "\n".join(f"{us / 1e6:8.2f}s  {mod}" for us, mod in sorted(timing, reverse=True)[:25])
    ok = code == 0 and any("IMPORT OK" in l for l in other)
    report("PASS" if ok and took < 30 else ("WARN" if ok else "FAIL"), "import app",
           f"exit {code} in {took:.1f}s",
           f"exit {code}, {took:.1f}s\n\nslowest imports (cumulative):\n{slow}\n\noutput (not timing):\n" + "\n".join(other[-150:]))


def env_info(repo, args):
    def out(cmd, cwd=None):
        try:
            return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                  shell=(os.name == "nt"), timeout=30).stdout.strip()
        except Exception as e:
            return f"({e})"
    sections["Environment"] = "\n".join([
        f"time: {datetime.now().isoformat(timespec='seconds')}",
        f"os: {platform.platform()}",
        f"python: {sys.version.split()[0]} ({sys.executable})",
        f"node: {out(['node', '--version'])}   npm: {out(['npm', '--version'])}",
        f"git: {out(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], repo)} @ {out(['git', 'rev-parse', '--short', 'HEAD'], repo)}",
        f"uncommitted: {out(['git', 'status', '--short'], repo)[:800] or 'none'}",
        f"url: {args.url}",
    ])


# ---------------------------------------------------------- real frontend

PAGE = "/unstructured-explorer"
VIEWS = {
    "welcome": "",
    "vr-explore": "?doctype=vr&vrscope=internal&vrtab=explore",
    "vr-library": "?doctype=vr&vrscope=internal&vrtab=library",
    "vr-table": "?doctype=vr&vrscope=internal&vrtab=table",
    "vr-external": "?doctype=vr&vrscope=external",
    "vr-cortellis": "?doctype=vr&vrscope=cortellis",
    "immbot-explore": "?doctype=immbot&immbottab=explore",
    "immbot-table": "?doctype=immbot&immbottab=table",
    "immbot-breakdown": "?doctype=immbot&immbottab=breakdown",
    "haq": "?doctype=haq",
    "nipo-explore": "?doctype=nipo",
    "nipo-table": "?doctype=nipo&nipotab=table",
    "rimdocs-overview": "?doctype=rimdocs&tab=overview",
    "rimdocs-table": "?doctype=rimdocs&tab=table",
    "rimdocs-breakdown": "?doctype=rimdocs&tab=breakdown",
    "epod-explore": "?doctype=epod",
    "epod-table": "?doctype=epod&epodtab=table",
    **{f"fda-{d}": f"?doctype=fda&fdadashboard={d}" for d in
       ["crl_matches", "crl_letters", "crl_pink_letters", "ectd_docs", "fda_letters_v2", "milvexian_metadata", "rim_facility_index"]},
    **{f"fda-{d}-table": f"?doctype=fda&fdadashboard={d}&fdatab=table" for d in
       ["crl_matches", "crl_letters", "crl_pink_letters", "ectd_docs", "fda_letters_v2", "milvexian_metadata", "rim_facility_index"]},
}
RAIL_VIEWS = ["vr-table", "immbot-table", "haq", "nipo-table", "rimdocs-table", "epod-table",
              "fda-crl_matches-table", "fda-ectd_docs-table", "fda-rim_facility_index-table"]
WIDTHS = [390, 768, 1280, 1920]

LAYOUT = """() => {
  const W = innerWidth;
  const START = /^(Couldn.t load|Could not load|Something went wrong|Failed to load|Error loading)/i;
  const inData = e => e.closest('td, th, [role="cell"], [role="gridcell"], table, pre, code, [role="dialog"]');
  const alerts = [...document.querySelectorAll('[role="alert"]')].filter(e => e.offsetParent && !inData(e) && (e.textContent || '').trim());
  const texts = [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && e.offsetParent && !inData(e) && START.test((e.textContent || '').trim()));
  const banners = [...alerts, ...texts].map(e => e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 120));
  return {overflow: document.documentElement.scrollWidth > W + 1 ? document.documentElement.scrollWidth : 0, banners: [...new Set(banners)].slice(0, 3)};
}"""
RAIL = "() => { const p = [...document.querySelectorAll('.rail-panel')].find(e => e.offsetParent); return p ? getComputedStyle(p).position : null; }"


class Browser:
    """One signed-in browser profile. Watches every API call: grabs the bearer
    token and notes calls that fail."""

    def __init__(self, pw, url, profile, headless=False):
        self.url = url.rstrip("/")
        self.token = None
        self.api_base = None
        self.failed = []
        self.console = []
        self.ctx = None
        errors = []
        # the saved profile keeps you signed in between runs; if a browser left
        # over from an earlier run still holds it, fall back to a fresh one
        for prof in (profile, Path(f"{profile}_{int(time.time())}")):
            kw = dict(user_data_dir=str(prof), headless=headless, viewport={"width": 1440, "height": 900})
            for channel in ("chrome", "msedge", None):
                try:
                    self.ctx = pw.chromium.launch_persistent_context(**({**kw, "channel": channel} if channel else kw))
                    break
                except Exception as e:
                    errors.append(f"[{channel or 'playwright chromium'} @ {prof}] {str(e).splitlines()[0][:300]}")
            if self.ctx:
                break
        if not self.ctx:
            raise RuntimeError("couldn't start a browser. Close any Chrome/Edge windows left from an earlier check run, "
                               "or run: python -m playwright install chromium\n" + "\n".join(errors))
        self.ctx.on("request", self._request)
        self.ctx.on("response", self._response)
        self.page = self.ctx.pages[0] if self.ctx.pages else self.ctx.new_page()
        self.page.on("console", lambda m: m.type == "error" and self.console.append(m.text[:600]))
        self.page.on("pageerror", lambda e: self.console.append("page crash: " + str(e)[:200] + "\n" + (getattr(e, "stack", "") or "")[:1500]))

    def _request(self, req):
        if "/api/" not in req.url:
            return
        auth = req.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            self.token = auth[7:]
            self.api_base = req.url.split("/api/")[0]

    def _response(self, res):
        if "/api/" in res.url and res.status >= 400:
            self.failed.append(f"{res.status} {res.request.method} /api/{res.url.split('/api/', 1)[1][:300]}")

    def sign_in(self, who, wait_minutes=5):
        self.page.goto(self.url + PAGE)
        print(f"\n>>> Sign in to SmartHub as {who} in the browser window that just opened.")
        print("    Waiting for the app to make its first API call...")
        end = time.time() + wait_minutes * 60
        while not self.token and time.time() < end:
            self.page.wait_for_timeout(1000)
        if not self.token:
            sys.exit("no token seen; did the sign-in finish?")
        print(f"    Got it. API is at {self.api_base}")

    def open(self, query, width):
        self.page.set_viewport_size({"width": width, "height": 900})
        self.failed.clear()
        self.console.clear()
        self.page.goto(self.url + PAGE + query)
        try:
            self.page.wait_for_load_state("networkidle", timeout=25000)
        except Exception:
            pass
        self.page.wait_for_timeout(800)

    def close(self):
        self.ctx.close()


class Tab:
    """One browser tab at a fixed width, with its own list of failed calls and console errors."""

    def __init__(self, ctx, base, width):
        self.base, self.width = base, width
        self.page = ctx.new_page()
        self.page.set_viewport_size({"width": width, "height": 900})
        self.failed, self.console = [], []
        self.page.on("response", lambda r: "/api/" in r.url and r.status >= 400 and self.failed.append(
            f"{r.status} {r.request.method} /api/{r.url.split('/api/', 1)[1][:300]}"))
        self.page.on("console", lambda m: m.type == "error" and self.console.append(m.text[:600]))
        self.page.on("pageerror", lambda e: self.console.append("page crash: " + str(e)[:200] + "\n" + (getattr(e, "stack", "") or "")[:1500]))

    def start(self, query):
        self.failed.clear()
        self.console.clear()
        try:
            self.page.goto(self.base + PAGE + query, wait_until="commit")
        except Exception as e:
            self.console.append(f"navigation failed: {e}")

    def finish(self):
        try:
            self.page.wait_for_load_state("networkidle", timeout=25000)
        except Exception:
            pass
        self.page.wait_for_timeout(800)


def frontend(br, shots, widths, views_at_once):
    """Every view at every width. Tabs load side by side: start every
    navigation, then wait on each, so the waits overlap."""
    shots.mkdir(exist_ok=True)
    tabs = [Tab(br.ctx, br.url, w) for _ in range(views_at_once) for w in widths]
    names = list(VIEWS)
    for i in range(0, len(names), views_at_once):
        batch = names[i:i + views_at_once]
        jobs = [(name, tabs[j * len(widths) + k]) for j, name in enumerate(batch) for k in range(len(widths))]
        for name, tab in jobs:
            tab.start(VIEWS[name])
        for name, tab in jobs:
            tab.finish()
        for name in batch:
            check_view(name, [t for n, t in jobs if n == name], shots, widths)
    for t in tabs:
        t.page.close()
    phone_and_clicks(br, shots)


def check_view(name, tabs, shots, widths):
    problems_at = {}
    q = VIEWS[name]
    for tab in tabs:
        w = tab.width
        tab.page.screenshot(path=str(shots / f"{name}_{w}.png"))
        lay = tab.page.evaluate(LAYOUT)
        problems = []
        if tab.failed:
            problems.append("API errors: " + "; ".join(sorted(set(tab.failed))[:3]))
        if lay["banners"]:
            problems.append("error on page: " + " / ".join(lay["banners"]))
        if lay["overflow"]:
            problems.append(f"page scrolls sideways ({lay['overflow']}px wide)")
        crashes = [c for c in tab.console if "crash" in c or "Uncaught" in c or "navigation failed" in c]
        if crashes:
            problems.append(crashes[0])
        if problems:
            problems_at[w] = (problems, "failed API calls:\n" + "\n".join(sorted(set(tab.failed))) +
                              "\n\nconsole errors:\n" + "\n".join(tab.console[:30]) +
                              "\n\npage messages: " + json.dumps(lay["banners"]))
    if not problems_at:
        report("PASS", "page " + name, "loads clean at " + ", ".join(map(str, widths)))
    for w, (probs, extra) in problems_at.items():
        for pr in probs:
            report("FAIL", "page " + name, f"@{w}: {pr[:200]}",
                   f"url: {PAGE + q}\nwidth: {w}\nscreenshot: live_check_shots/{name}_{w}.png\n\n{extra}")


def phone_and_clicks(br, shots):
    # filter rail on a phone: opens over the page, tap outside closes it
    phones = [Tab(br.ctx, br.url, 390) for _ in RAIL_VIEWS]
    for name, tab in zip(RAIL_VIEWS, phones):
        tab.start(VIEWS[name])
    for tab in phones:
        tab.finish()
    for name, tab in zip(RAIL_VIEWS, phones):
        pg = tab.page
        btn = pg.locator('button[title="Expand filters"]:visible').first
        if not btn.count():
            report("FAIL", "phone rail", f"{name}: no filter button", f"screenshot: live_check_shots/rail_{name}_390.png")
            pg.screenshot(path=str(shots / f"rail_{name}_390.png"))
            pg.close()
            continue
        btn.click()
        pg.wait_for_timeout(500)
        pos = pg.evaluate(RAIL)
        pg.screenshot(path=str(shots / f"rail_{name}_390.png"))
        scrim = pg.locator(".rail-scrim:visible").first
        closed = False
        if scrim.count():
            scrim.click(position={"x": 370, "y": 450})
            pg.wait_for_timeout(400)
            closed = pg.evaluate(RAIL) is None
        good = pos == "absolute" and closed
        report("PASS" if good else "FAIL", "phone rail", f"{name}: opens over the page={pos == 'absolute'}, closes on tap={closed}")
        pg.close()

    # switching document set drops the old set's URL settings
    br.open(VIEWS["rimdocs-table"], 1440)
    for label in ("IMMBOT", "Virtual Regulator", "RimDocs"):
        # the tabs shorten to "VR" or an icon on narrow bars; the full name stays in aria-label
        tab = br.page.locator(".ux-doc-tabs button").filter(has_text=label).or_(
            br.page.locator(f'.ux-doc-tabs button[aria-label="{label}"]')).first
        if not tab.count():
            report("SKIP", "doc set switch", f"no {label} tab (not allowed for this user?)")
            continue
        tab.click()
        br.page.wait_for_timeout(1500)
        query = br.page.url.split("?", 1)[-1]
        leftovers = [k for k in urllib.parse.parse_qs(query) if k != "doctype"]
        # the new set may add its own default settings; none of RimDocs' "tab" should survive a switch away
        bad = label != "RimDocs" and "tab" in leftovers
        report("FAIL" if bad else "PASS", "doc set switch", f"-> {label}: {query}")

    # one real filter click: tick the first value in the IMMBOT table rail
    br.open(VIEWS["immbot-table"], 1440)
    group = br.page.locator('.rail-panel button[aria-expanded="false"]').filter(has_not_text=re.compile("search fields", re.I)).first
    if group.count():
        group.click()
        br.page.wait_for_timeout(2500)
    box = br.page.locator('.rail-panel input[type="checkbox"]:visible').first
    if box.count():
        before = br.page.url
        box.check()
        br.page.wait_for_timeout(2500)
        changed = br.page.url != before or br.page.locator("text=/Clear all/").count() > 0
        br.page.screenshot(path=str(shots / "immbot_filter_ticked.png"))
        report("PASS" if changed and not br.failed else "FAIL", "IMMBOT filter click",
               "ticked a filter, table reloaded" + (f"; API errors {br.failed[:2]}" if br.failed else ""))
    else:
        report("SKIP", "IMMBOT filter click", "no checkbox visible (filter groups folded?)")


# ------------------------------------------------------------------- report

def write_report(path):
    counts = {k: sum(1 for r in results if r[0] == k) for k in ("PASS", "FAIL", "WARN", "SKIP")}
    out = ["# Release check report", "",
           f"{counts['PASS']} passed, {counts['FAIL']} failed, {counts['WARN']} warnings, {counts['SKIP']} skipped", ""]
    for title, text in sections.items():
        out += [f"## {title}", "```", text, "```", ""]
    out += ["## Summary", "", "| status | area | result |", "|---|---|---|"]
    for st, area, msg, _ in results:
        out.append(f"| {st} | {area} | {msg.replace('|', '/')} |")
    out += ["", "## Details of failures and warnings", ""]
    for st, area, msg, details in results:
        if st in ("FAIL", "WARN") and details:
            out += [f"### {st}: {area}: {msg}", "", details if details.lstrip().startswith("###") else "```\n" + details + "\n```", ""]
    path.write_text("\n".join(out), encoding="utf-8")
    return counts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", help="SmartHub frontend address, e.g. http://localhost:3000")
    ap.add_argument("--non-admin", action="store_true", help="also sign in as a non-admin user (second browser profile)")
    ap.add_argument("--skip-local", action="store_true", help="skip the repo tests, lint, build and preflight")
    ap.add_argument("--repo", default=".", help="repo root (default: current folder)")
    ap.add_argument("--widths", default=",".join(map(str, WIDTHS)), help="screen widths to test")
    ap.add_argument("--skip-frontend", action="store_true", help="only grab the token and run the API checks")
    ap.add_argument("--insecure", action="store_true", help="skip TLS verification for the API checks")
    ap.add_argument("--report", default="release_check_report.md")
    ap.add_argument("--views-at-once", type=int, default=2, help="pages loaded side by side (x widths = open tabs)")
    ap.add_argument("--api-workers", type=int, default=6, help="API checks running at once")
    ap.add_argument("--headless", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--token", help=argparse.SUPPRESS)  # testing: skip the sign-in wait
    ap.add_argument("--api", help=argparse.SUPPRESS)
    args = ap.parse_args()

    global WORK
    repo = Path(args.repo).resolve()
    WORK = repo / "release_check_logs"
    WORK.mkdir(exist_ok=True)
    report_path = repo / args.report
    env_info(repo, args)

    background = None
    try:
        if not args.skip_local:
            # tests, lint, build and the import check run while the browser works
            def local_all():
                local(repo)
                diagnostics(repo)
            print("\n== tests, lint, build, preflight, import check: running in the background ==")
            background = threading.Thread(target=local_all, daemon=True)
            background.start()
        if args.url:
            browser_part(args)
        if background:
            if background.is_alive():
                print("\n== waiting for the background tests to finish ==")
            background.join()
    except KeyboardInterrupt:
        report("FAIL", "run", "stopped with Ctrl+C before the end")
    except BaseException as e:
        import traceback
        report("FAIL", "run", f"the check itself crashed: {e!r}"[:200], traceback.format_exc())
    finally:
        if background and background.is_alive():
            print("\n== waiting for the background tests to finish before writing the report ==")
            background.join()
        counts = write_report(report_path)
        print(f"\n{counts['PASS']} passed, {counts['FAIL']} failed, {counts['WARN']} warnings, {counts['SKIP']} skipped")
        print(f"\nReport: {report_path}")
        print("Send that file back (screenshots for failed pages are in live_check_shots).")


def browser_part(args):
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        report("FAIL", "browser", "Playwright missing: pip install playwright")
        return
    home = Path.home()
    shots = Path("live_check_shots").resolve()
    widths = [int(w) for w in args.widths.split(",")]
    with sync_playwright() as pw:
        br = Browser(pw, args.url, home / ".smarthub_check_admin", args.headless)
        if args.token:
            br.token, br.api_base = args.token, args.api
            br.page.goto(br.url + PAGE)
        else:
            br.sign_in("an ADMIN user")
        br2 = None
        if args.non_admin:
            # second sign-in now, so the rest runs without you
            # a brand-new profile each run: a saved one remembers whoever signed
            # in last (often the admin) and signs them straight back in
            second_profile = home / f".smarthub_check_user_{int(time.time())}"
            br2 = Browser(pw, args.url, second_profile, args.headless)
            br2.sign_in("a NON-ADMIN user (a different account)", wait_minutes=10)
            # Windows can sign the second window in as you without asking
            admin_email = token_email(br.token)
            if admin_email != "?" and token_email(br2.token) == admin_email:
                print("\a")
                print("=" * 70)
                print(f">>> ACTION NEEDED: the second window signed in as {admin_email} (the admin).")
                print("    In that window: sign out, then sign in with a different, non-admin account.")
                print("    Waiting up to 10 minutes...")
                print("=" * 70)
                end = time.time() + 600
                br2.token = None
                while time.time() < end and (not br2.token or token_email(br2.token) == admin_email):
                    if br2.token:
                        br2.token = None  # still the admin, keep waiting
                    br2.page.wait_for_timeout(1000)
                if not br2.token:
                    report("FAIL", "non-admin", "no different account signed in within 10 minutes")
                print(f"    Second account: {token_email(br2.token)}")
            print("\n>>> Both signed in. You can leave it now.")
        sections["Environment"] += f"\napi: {br.api_base}"
        api = Api(br.api_base, lambda: br.token, args.insecure)

        # API checks need no browser: run them in threads while the tabs load pages
        print("\n== API checks on real data: running alongside the pages ==")
        api_thread = threading.Thread(target=api_checks, args=(api, args.api_workers), daemon=True)
        api_thread.start()
        if not args.skip_frontend:
            print("\n== real frontend (screenshots in live_check_shots) ==")
            frontend(br, shots, widths, args.views_at_once)
        while api_thread.is_alive():
            br.page.wait_for_timeout(1000)  # keeps the browser answering (token refresh) while API checks finish
        br.close()

        if br2 and br2.token:
            print("\n== non-admin user ==")
            non_admin(Api(br2.api_base, lambda: br2.token, args.insecure), api)
            if not args.skip_frontend:
                for name in ("welcome", "immbot-explore", "rimdocs-table", "vr-table"):
                    br2.open(VIEWS[name], 1440)
                    br2.page.screenshot(path=str(shots / f"nonadmin_{name}.png"))
                    bad = [f for f in br2.failed if not f.startswith("403")]
                    report("FAIL" if bad else "PASS", "non-admin page", f"{name}" + (f": {bad[:2]}" if bad else " loads"),
                           "\n".join(bad) if bad else None)
            br2.close()
        if br2:
            if not br2.token:
                br2.close()
            shutil.rmtree(second_profile, ignore_errors=True)
        else:
            report("SKIP", "non-admin", "run again with --non-admin to check a normal user")


WORK = Path("release_check_logs")

if __name__ == "__main__":
    main()
