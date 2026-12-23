"""IT Checks: the pipelines a source validates, read live from StreamSets when the run or review starts.

Without this a source validates whatever pipeline report file its config points at, and that file goes stale or gets
overwritten (one pipeline instead of all of them) without anyone noticing. With it, dq_config.json names the
pipelines once and every run extracts their current version from Control Hub:

    "it_validation": {
      "lift": {
        "config_path": ".../lift_config.json",
        "streamsets": {
          "include": ["RND_RID_Lift_*", "RDH_RND_RID_Lift_*", "RDH_RDI_LIFT_*"],
          "exclude": ["*_TEST"]
        }
      }
    }

include / exclude: pipeline names (shell-style patterns, case-insensitive: * any text, ? one character) or exact
pipeline ids. A source with a "streamsets" block ignores its report file. Extraction reuses the StreamSets Extractor
(streamsets_extractor.py settings, the same script and concurrency limit as Pipeline Studio's "Extract now").

A source with a report file is read live too: the file only says which pipelines, their current version comes from
Control Hub. The file's own copy is the fallback when StreamSets can't give one, with a warning, as it can be old.

Either way, a pipeline that earlier saved runs of the source validated but the
config leaves out is read from StreamSets and added to the run, with a warning. exclude keeps one out for good;
"auto_add": false in the source's block turns this off.
"""
import fnmatch
import json
import os
import re
import threading
import time
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

import streamsets_extractor as ssx

BATCH = 50              # pipelines per extractor process (keeps the command line short on Windows)
SLOT_WAIT = 30 * 60     # longest wait for a free extractor slot
GONE = "it isn't in StreamSets any more"


class LiveError(Exception):
    """Why the pipelines couldn't be read from StreamSets, in words for the page."""


def spec_for(db_name: str, db_cfg: Dict[str, Any]) -> Optional[Dict[str, List[str]]]:
    """The source's "streamsets" block, checked; None when the source uses its report file."""
    raw = (db_cfg or {}).get("streamsets")
    if raw is None:
        return None
    where = f"it_validation.{db_name}.streamsets"
    if not isinstance(raw, dict):
        raise LiveError(f"{where} must be an object with an 'include' list")

    def names(key: str, required: bool) -> List[str]:
        value = raw.get(key)
        if value is None and not required:
            return []
        if not isinstance(value, list) or not all(isinstance(x, str) and x.strip() for x in value) or (required and not value):
            raise LiveError(f"{where}.{key} must be a list of pipeline names, name patterns or pipeline ids")
        return [x.strip() for x in value]
    return {"include": names("include", True), "exclude": names("exclude", False)}


def describe(spec: Dict[str, List[str]]) -> str:
    text = ", ".join(spec["include"])
    return text + (f" (except {', '.join(spec['exclude'])})" if spec["exclude"] else "")


def _hit(p: Dict[str, Any], patterns: List[str]) -> bool:
    name = (p.get("name") or "").casefold()
    return any(p["id"] == pat or fnmatch.fnmatchcase(name, pat.casefold()) for pat in patterns)


def select(spec: Dict[str, List[str]]) -> List[Dict[str, str]]:
    """The pipelines in Control Hub right now that the spec takes, sorted by name. Raises LiveError."""
    try:
        listing = ssx._pipelines(True)["pipelines"]
    except Exception as e:   # noqa: BLE001 - HTTPException from the client, or a network error
        raise LiveError(f"Couldn't list the pipelines in StreamSets: {getattr(e, 'detail', None) or type(e).__name__}")
    chosen = [{"id": p["id"], "name": p.get("name") or p["id"]} for p in listing
              if _hit(p, spec["include"]) and not _hit(p, spec["exclude"])]
    if not chosen:
        raise LiveError(f"No StreamSets pipeline matches {describe(spec)}. Check the names in dq_config.json")
    return sorted(chosen, key=lambda p: p["name"].casefold())


class Choice(NamedTuple):
    """What a run covers: `chosen` is extracted from StreamSets, `base` comes from the report file as it was saved."""
    chosen: List[Dict[str, str]]    # [{id, name}], the added ones included
    added: List[Dict[str, str]] = []     # the ones only earlier runs knew about
    skipped: List[Dict[str, str]] = []   # known from earlier runs but can't be added: [{name, reason}]
    base: List[Dict[str, Any]] = []
    old: Dict[str, Dict[str, Any]] = {}  # chosen id -> the report file's copy, for when StreamSets can't be read
    stale: List[Dict[str, str]] = []     # validated from the report file's copy after all: [{name, reason}]


def _id(entry: Dict[str, Any]) -> Optional[str]:
    return (entry.get("metadata") or {}).get("pipeline_id")


def _name(entry: Dict[str, Any]) -> str:
    return str(entry.get("pipeline_name") or "")


def read_report(path: Optional[str]) -> Optional[List[Dict[str, Any]]]:
    """The report file's pipelines, or None when it can't be read (the validation script then says why)."""
    try:
        with open(path or "", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    entries = data if isinstance(data, list) else [data]
    return entries if all(isinstance(e, dict) for e in entries) else None


def choose(spec: Optional[Dict[str, List[str]]], base: Optional[List[Dict[str, Any]]],
           known: List[Dict[str, Any]]) -> Choice:
    """The source's pipelines as StreamSets has them now: the ones its "streamsets" block or its report file (`base`)
    names, plus the `known` ones ([{id or None, name}], validated by earlier runs) that are in neither. A report file
    only says which pipelines; its copy of one is used when StreamSets can't give it. Raises LiveError only for a
    "streamsets" block, which has no copy to fall back on."""
    configured = select(spec) if spec else []
    if not spec and base is None:
        return Choice([])
    base = [] if spec else base
    ids = {p["id"] for p in configured} | {_id(r) for r in base}
    names = {p["name"].casefold() for p in configured} | {_name(r).casefold() for r in base}
    # a report entry without an id covers whatever has its name
    unnumbered = {_name(r).casefold() for r in base if not _id(r)}
    exclude = (spec or {}).get("exclude") or []

    def covered(k):
        name = k["name"].casefold()
        return k["id"] in ids or name in unnumbered or (not k["id"] and name in names)
    left = [k for k in known if not covered(k) and not _hit(k, exclude)]
    if not left and not base:
        return Choice(configured)
    try:
        listing = ssx._pipelines(not spec)["pipelines"]   # select() has just refreshed it
    except Exception as e:   # noqa: BLE001 - HTTPException from the client, or a network error
        why = f"couldn't list the pipelines in StreamSets ({getattr(e, 'detail', None) or type(e).__name__})"
        return Choice(configured, [], [{"name": n, "reason": why} for n in sorted({k["name"] for k in left})], base, {},
                      [{"name": _name(r), "reason": why} for r in base])

    def find(pid, name):
        # by id; by name when there's no id, and for a pipeline made again under the same name
        return [p for p in listing if pid and p["id"] == pid] \
            or [p for p in listing if (p.get("name") or "").casefold() == name.casefold()]
    own, old, kept, stale = [], {}, [], []
    for r in base:
        now = find(_id(r), _name(r))
        if not now:
            kept.append(r)
            stale.append({"name": _name(r), "reason": GONE})
        elif now[0]["id"] not in old:   # listed twice in the file: read once
            old[now[0]["id"]] = r
            own.append({"id": now[0]["id"], "name": now[0].get("name") or now[0]["id"]})
    ids |= set(old)
    added, skipped = {}, {}
    for k in left:
        found = find(k["id"], k["name"])
        for p in found:
            if p["id"] not in ids and not _hit(p, exclude):
                added[p["id"]] = {"id": p["id"], "name": p.get("name") or p["id"]}
        if not found and k["name"].casefold() not in names:
            skipped[k["name"]] = {"name": k["name"], "reason": GONE}
    new = sorted(added.values(), key=lambda p: p["name"].casefold())
    return Choice(configured + own + new, new, list(skipped.values()), kept, old, stale)


def from_file(pick: Choice, reason: str) -> Choice:
    """The report file's own copies alone, when StreamSets can't be read at all."""
    return Choice([], [], pick.skipped + [{"name": p["name"], "reason": reason} for p in pick.added],
                  pick.base + list(pick.old.values()), {},
                  pick.stale + [{"name": p["name"], "reason": reason} for p in pick.chosen if p["id"] in pick.old])


def split_failures(pick: Choice, failures: List[Dict[str, str]]) -> Tuple[Choice, List[Dict[str, str]]]:
    """(pick, failures) with only the failures that count: a pipeline the report file has a copy of is validated from
    that (`stale`), an added one is left out (`skipped`), both with a warning. The rest fail the run."""
    lost = {f["id"]: f for f in failures}
    extra = {p["id"] for p in pick.added}

    def why(ids):
        return [{"name": f["name"], "reason": f["reason"]} for f in failures if f["id"] in ids]
    gone = extra | set(pick.old)
    return Choice([p for p in pick.chosen if p["id"] not in lost or p["id"] not in gone], [p for p in pick.added if p["id"] not in lost],
                  pick.skipped + why(extra), pick.base + [r for i, r in pick.old.items() if i in lost],
                  {i: r for i, r in pick.old.items() if i not in lost}, pick.stale + why(set(pick.old))), \
        [f for f in failures if f["id"] not in gone]


def grouped(items: List[Dict[str, str]]) -> List[Tuple[str, str]]:
    """[(names, reason)], one line per reason, so StreamSets being down isn't fifty of them."""
    by: Dict[str, List[str]] = {}
    for x in items:
        by.setdefault(x["reason"], []).append(x["name"])
    return [(", ".join(n[:5]) + (f" and {len(n) - 5} more" if len(n) > 5 else ""), why) for why, n in by.items()]


def extractor() -> Dict[str, Any]:
    """The StreamSets Extractor's settings, ready to run. Raises LiveError."""
    try:
        ext = ssx._settings()
    except Exception as e:   # noqa: BLE001 - not configured
        raise LiveError(getattr(e, "detail", None) or "The StreamSets Extractor isn't configured")
    status = ssx._extractor_status(ext)
    if not status["ready"]:
        raise LiveError(status["reason"])
    return ext


def _targets(entry: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [t for t in (entry.get("pipeline_flow") or {}).get("targets") or [] if t.get("technology") == "Snowflake"]


def _definitions(entry: Dict[str, Any]) -> Dict[str, Any]:
    return {k: (v or {}).get("definition") for k, v in ((entry.get("parameters") or {}).get("all_definitions") or {}).items()}


def _why_unread(output: str) -> str:
    """Why the extractor couldn't read a parameter file, from what it printed."""
    failed = dict(re.findall(r"Failed to connect to SDC (\S+): (.+)", output or ""))
    if failed:
        host, why = next(iter(failed.items()))
        return f"couldn't sign in to Data Collector {host} ({why.strip()[:300]})" + (f" and {len(failed) - 1} more" if len(failed) > 1 else "")
    return "the file isn't on any Data Collector this server can read"


def settle_target(live: Dict[str, Any], copy: Optional[Dict[str, Any]], output: str = "") -> None:
    """Where a live pipeline writes in Snowflake is often a parameter kept in a file on a Data Collector. When that
    file couldn't be read the setting still says ${NAME}: take the value the report file's copy has, unless the
    parameter points to another file since. What was done, or what differs, goes in `_notes` for the page."""
    notes = []
    mine, theirs = _targets(live), _targets(copy or {})
    if mine and any("${" in str((mine[0].get("configuration") or {}).get(k)) for k in ("Database", "Schema")):
        live["_unread"] = _why_unread(output)
    if mine and theirs:   # the validation script reads the first Snowflake target
        cfg, saved = mine[0].setdefault("configuration", {}), theirs[0].get("configuration") or {}
        now, then = _definitions(live), _definitions(copy)
        for key in ("Database", "Schema"):
            value, old = str(cfg.get(key) or ""), str(saved.get(key) or "")
            if not old or "${" in old or value.casefold() == old.casefold():
                continue
            names = re.findall(r"\$\{([^}]+)\}", value)
            if not names:
                if value:
                    notes.append(f"Snowflake {key.lower()} {value} is used, as StreamSets has it. The saved report file says {old}.")
            elif all(now.get(n) == then.get(n) or n not in then for n in names):
                cfg[key] = old
                notes.append(f"Snowflake {key.lower()} {old} comes from the saved report file, which can be old. "
                             f"StreamSets keeps it in parameter {', '.join(names)}, and {live['_unread']}.")
    if notes:
        live["_notes"] = notes


class Extraction:
    """Extract the chosen pipelines in batches into one report file the validation script reads (--report),
    together with the ones that come from the source's report file: `base`, and `old` ({id: entry}) for the chosen
    ones that can't be extracted."""

    def __init__(self, chosen: List[Dict[str, str]], workdir: str, ext: Dict[str, Any], base: List[Dict[str, Any]] = (),
                 old: Optional[Dict[str, Dict[str, Any]]] = None):
        self.chosen, self.workdir, self.ext, self.base, self.old = chosen, workdir, ext, list(base), old or {}
        self.env = ssx._script_env(ext, ssx._config or {}, workdir)
        self.cwd = os.path.dirname(ext["script_path"]) or None
        self.timeout = ext["run_timeout"]
        self.batches = [chosen[i:i + BATCH] for i in range(0, len(chosen), BATCH)]

    def command(self, i: int) -> List[str]:
        out = os.path.join(self.workdir, f"batch_{i}.json")
        return [self.ext["python_path"], self.ext["script_path"], "--pipeline", *[p["id"] for p in self.batches[i]],
                "--output", out]

    def finish(self, output: str) -> Tuple[Optional[str], List[Dict[str, str]]]:
        """(report path or None when nothing was extracted, [{id, name, reason}] for pipelines not extracted).
        `output` is everything the extractor printed: its summary names each failure and why."""
        reports: List[Dict[str, Any]] = []
        for i in range(len(self.batches)):
            path = os.path.join(self.workdir, f"batch_{i}.json")
            if not os.path.isfile(path):
                continue
            try:
                with open(path, encoding="utf-8") as f:
                    data = json.load(f)
            except ValueError:   # cut off while it was being written (extractor stopped or timed out)
                continue
            reports += data if isinstance(data, list) else [data]
        for r in reports:
            settle_target(r, self.old.get(_id(r)), output)
        got_ids = {_id(r) for r in reports}
        # the name only counts for a report without an id: two pipelines can share a name and only one be read
        got_names = {r.get("pipeline_name") for r in reports if not _id(r)}
        reasons = {}
        for m in re.finditer(r"^ {3}- (.+?): (.+)$", output or "", re.M):   # the extractor's "Failed" summary
            reasons[m.group(1).strip()] = m.group(2).strip()
        failures = [{"id": p["id"], "name": p["name"],
                     "reason": reasons.get(p["name"]) or reasons.get(p["id"]) or "It wasn't extracted, see the run log"}
                    for p in self.chosen if p["id"] not in got_ids and p["name"] not in got_names]
        reports += self.base + [self.old[f["id"]] for f in failures if f["id"] in self.old]
        if not reports:
            return None, failures
        reports.sort(key=lambda r: (r.get("pipeline_name") or "").casefold())
        reports = [{**r, "pipeline_number": n} for n, r in enumerate(reports, 1)]
        path = os.path.join(self.workdir, "report.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(reports, f, ensure_ascii=False)
        return path, failures


class Slot:
    """One of the StreamSets Extractor's run slots (streamsets_extractor.max_concurrent_runs), shared with
    Pipeline Studio's "Extract now", so IT runs don't pile extra load on Control Hub and the data collectors."""

    def __init__(self):
        self.sem = None

    def acquire(self, give_up=lambda: False, wait: float = SLOT_WAIT) -> bool:
        sem = ssx._semaphore   # a config reload swaps the module's one; release the one we took
        end = time.monotonic() + wait
        while time.monotonic() < end:
            if give_up():
                return False
            if sem.acquire(timeout=1):
                self.sem = sem
                return True
        raise LiveError("The StreamSets Extractor stayed busy with other extractions. Try again shortly")

    def release(self):
        if self.sem is not None:
            self.sem.release()
            self.sem = None


def origin_of(spec: Optional[Dict[str, List[str]]], pick: Choice, failures: List[Dict[str, str]],
              path: Optional[str] = None) -> Dict[str, Any]:
    """Where a run's pipelines come from, for the review page: the config's own, and what was added to them."""
    own = len(pick.chosen) - len(pick.added)
    out = {"kind": "streamsets", "selection": describe(spec), "matched": own, "extracted": own - len(failures)} if spec \
        else {"kind": "file", "path": path, "matched": own + len(pick.base), "extracted": own}
    if pick.stale:
        out["stale"] = pick.stale
    if pick.added:
        out["added"] = pick.added
    if pick.skipped:
        out["not_added"] = pick.skipped
    return out


def source_file(workdir: str, spec: Optional[Dict[str, List[str]]], pick: Choice, failures: List[Dict[str, str]],
                path_read: Optional[str] = None) -> str:
    """The --pipeline-source file for the validation script: saved with the run (report_metadata.pipeline_source),
    and the pipelines that couldn't be extracted are reported as failed, so the run lists every pipeline."""
    path = os.path.join(workdir, "pipeline_source.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({**origin_of(spec, pick, failures, path_read),
                   **({"include": spec["include"], "exclude": spec["exclude"]} if spec else {}),
                   "pipelines": [{"id": p["id"], "name": p["name"]} for p in pick.chosen]
                   + [{"id": _id(r), "name": _name(r)} for r in pick.base],
                   "not_extracted": failures}, f, ensure_ascii=False)
    return path


def with_report(cmd: List[str], report: str, pipeline_source: Optional[str] = None) -> List[str]:
    """The validation command reading `report` instead of any --report it had (and --pipeline-source)."""
    out, skip = [], False
    for part in cmd:
        if skip:
            skip = False
            continue
        if part in ("--report", "--pipeline-source"):
            skip = True
            continue
        out.append(part)
    return out + ["--report", report] + (["--pipeline-source", pipeline_source] if pipeline_source else [])


def run_blocking(cmd: List[str], env: Dict[str, str], cwd: Optional[str], timeout: float,
                 cancelled: threading.Event, started=lambda p: None) -> Tuple[int, str]:
    """Run one extractor process for a review: (exit code, output). Stops it when the review is left or too slow."""
    import subprocess
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    started(p)
    chunks: List[bytes] = []
    reader = threading.Thread(target=lambda: chunks.append(p.stdout.read()), daemon=True)
    reader.start()
    end = time.monotonic() + timeout
    try:
        while p.poll() is None:
            if cancelled.is_set():
                raise LiveError("Review cancelled.")
            if time.monotonic() > end:
                raise LiveError(f"Extracting the pipelines from StreamSets took longer than {int(timeout)}s "
                                f"(streamsets_extractor.run_timeout_seconds)")
            time.sleep(0.5)
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()
        reader.join(timeout=5)
    return p.returncode, b"".join(chunks).decode("utf-8", errors="replace")
