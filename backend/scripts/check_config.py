#!/usr/bin/env python3
"""Check SmartHub's config files before the servers start on them.

Checks, when they are there:
  backend/dq_config.json (and the IT Checks validation configs it points at)
  backend/.env and backend/.env.server
  backend/data_validation_config.ini   (or DATA_VALIDATION_CONFIG_PATH)
  backend/ingestion_lab.yaml           (or INGESTION_LAB_CONFIG)
  frontend/.env, .env.local, .env.production, .env.production.local and .env.server

Finds what's wrong, missing or not needed:
  ERROR  the backend won't start, or a feature that is set up won't work
  WARN   probably a mistake: unknown keys (typos, leftovers), example values,
         risky settings, things that don't match each other
  INFO   optional features that are off, defaults in use

Also opens the files the config points at: key files (and their passwords, when
the 'cryptography' package is there), scripts, the Python executable, and every
IT Checks validation config, which gets the same treatment.

Usage:
  python scripts/check_config.py                  # everything above
  python scripts/check_config.py path/to/dq_config.json
  python scripts/check_config.py --frontend D:/apps/frontend   # frontend folder isn't next to backend
  python scripts/check_config.py --no-files       # skip file / key checks (another machine's config)
  python scripts/check_config.py --quiet          # errors and warnings only

Exit code: 0 clean or warnings only, 1 errors, 2 file can't be read as JSON.
Never prints a password, key or secret, only where it is.
"""
import argparse
import ast
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

BACKEND = Path(__file__).resolve().parent.parent

ERROR, WARN, INFO = "ERROR", "WARN", "INFO"
findings = []          # (level, where, message, file)
check_files = True
current_file = ""      # findings are grouped under the file being checked
file_order = []        # files in the order they're checked, for the output
BACKEND_ENV = {}       # backend/.env with backend/.env.server over it (backend.sh exports both to the app)


def report(level, where, msg):
    findings.append((level, where, msg, current_file))


# ── value types ──────────────────────────────────────────────────────────────
# A spec is a dict: {"type": ..., "required": bool, "choices": [...], "min": n, "max": n, "file": bool, ...}
TYPES = {
    "str": str, "bool": bool, "list": list, "dict": dict,
    "int": int, "num": (int, float),
}
SECRET_RE = re.compile(r"(password|secret|token|key$|^key|private_key(?!_path))", re.IGNORECASE)
PLACEHOLDER_RE = re.compile(
    r"example\.(com|org)|abc12345|replace-with|your-|changeme|<[a-z _-]+>|^host(:\d+)?/service$|"
    r"^email@its\.jnj\.com$|^jdbc:[a-z]+://host[:/]", re.IGNORECASE)


def type_name(v):
    return {bool: "true/false", int: "a number", float: "a number", str: "text", list: "a list",
            dict: "an object", type(None): "null"}.get(type(v), type(v).__name__)


def is_type(v, t):
    if t == "int":
        return isinstance(v, int) and not isinstance(v, bool)
    if t == "num":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    if t == "str_or_list":
        return isinstance(v, (str, list))
    if t == "bool_or_str":
        return isinstance(v, (bool, str))
    if t == "any":
        return True
    return isinstance(v, TYPES[t])


def check_value(where, v, spec):
    t = spec.get("type", "str")
    if v is None:
        if spec.get("required"):
            report(ERROR, where, "is null, needs a value")
        return
    if not is_type(v, t):
        hint = ""
        if t in ("int", "num") and isinstance(v, str) and re.fullmatch(r"-?\d+(\.\d+)?", v.strip()):
            hint = f' (write it without quotes: {v.strip()})'
        if t == "bool" and isinstance(v, str) and v.lower() in ("true", "false"):
            hint = f" (write it without quotes: {v.lower()}; some settings read any text as true)"
        expected = {"int": "a whole number", "num": "a number", "bool": "true or false", "str": "text",
                    "list": "a list", "dict": "an object", "str_or_list": "text or a list",
                    "bool_or_str": "true/false or a file path"}[t]
        report(ERROR if spec.get("required") else WARN, where, f"should be {expected}, is {type_name(v)}{hint}")
        return
    if t in ("int", "num"):
        if "min" in spec and v < spec["min"]:
            report(ERROR, where, f"is {v}, must be at least {spec['min']}")
        if "max" in spec and v > spec["max"]:
            report(ERROR, where, f"is {v}, must be at most {spec['max']}")
    if isinstance(v, str):
        s = v.strip()
        if spec.get("required") and not s and not spec.get("may_be_empty"):
            report(ERROR, where, "is empty")
        if v != s and s:
            report(WARN, where, "has spaces at the start or end")
        if "choices" in spec and s and (s.lower() if spec.get("any_case") else s) not in spec["choices"]:
            report(ERROR, where, f"is '{s}', must be one of: {', '.join(spec['choices'])}")
        if s and PLACEHOLDER_RE.search(s):
            report(WARN, where, "still looks like the example value" + ("" if SECRET_RE.search(where.split('.')[-1]) else f": {s}"))
        if s and spec.get("url"):
            check_url(where, s, https=spec.get("https", False))
        if s and spec.get("email"):
            check_email(where, s)
        if s and spec.get("file"):
            check_path(where, s, kind="file")
        if s and spec.get("dir"):
            check_path(where, s, kind="dir")
        if s and spec.get("fqn"):
            parts = [p for p in re.split(r'\.(?=(?:[^"]*"[^"]*")*[^"]*$)', s)]
            if len(parts) != spec["fqn"]:
                report(WARN, where, f"'{s}' should be {['', 'TABLE', 'SCHEMA.TABLE', 'DATABASE.SCHEMA.TABLE'][spec['fqn']]}")
    if t == "list" and "items" in spec:
        for i, item in enumerate(v):
            check_value(f"{where}[{i}]", item, spec["items"])


def check_url(where, s, https=False):
    u = urlparse(s)
    if u.scheme not in ("http", "https") or not u.netloc:
        report(ERROR, where, f"'{s}' isn't a web address (needs http:// or https://)")
    elif https and u.scheme != "https":
        report(WARN, where, f"uses http, not https: {s}")


def check_email(where, s):
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", s):
        report(ERROR, where, f"'{s}' isn't an email address")


def check_path(where, s, kind="file"):
    if not check_files or not isinstance(s, str):   # a wrong type is reported by its spec
        return
    p = Path(os.path.expandvars(os.path.expanduser(s)))
    if kind == "file" and not p.suffix and Path(str(p) + ".exe").is_file():
        return   # Windows finds python.exe from .../python
    if kind == "file" and not p.is_file():
        report(ERROR, where, f"file not found: {s}" + (" (it's a folder)" if p.is_dir() else ""))
    elif kind == "dir" and not p.is_dir():
        report(ERROR, where, f"folder not found: {s}")


def check_section(where, sec, spec, open_keys=False, numbered=None, also_known=(), reader="the backend"):
    """Required keys, value types, and keys this version of the backend doesn't read.
    numbered: keys that may also appear as key_1, key_2... (a set of base names)."""
    if not isinstance(sec, dict):
        report(ERROR, where, f"should be an object {{...}}, is {type_name(sec)}")
        return False
    for key, kspec in spec.items():
        if key in sec:
            check_value(f"{where}.{key}", sec[key], kspec)
        elif kspec.get("required"):
            report(ERROR, f"{where}.{key}", "is missing")
    if open_keys:
        return True
    known = set(spec) | set(also_known)
    for key in sec:
        if key.startswith("_comment") or key in known:
            continue
        m = re.match(r"^(.+?)_?(\d+)$", key)
        if numbered and m and m.group(1) in numbered:
            continue
        close = [k for k in known if _close(k, key)]
        report(WARN, f"{where}.{key}", f"isn't read by {reader}" + (f" - did you mean '{close[0]}'?" if close else
                                                                  " (leftover or typo?)"))
    return True


def _close(a, b):
    """One typo apart (swap, missing, extra or wrong letter), or the same ignoring case / _ / -."""
    if a == b:
        return False
    na, nb = re.sub(r"[_\-]", "", a.lower()), re.sub(r"[_\-]", "", b.lower())
    if na == nb:
        return True
    if abs(len(na) - len(nb)) > 1:
        return False
    if len(na) == len(nb):
        diff = [i for i in range(len(na)) if na[i] != nb[i]]
        return len(diff) == 1 or (len(diff) == 2 and diff[1] == diff[0] + 1 and na[diff[0]] == nb[diff[1]])
    short, long_ = (na, nb) if len(na) < len(nb) else (nb, na)
    return any(long_[:i] + long_[i + 1:] == short for i in range(len(long_)))


# ── specs ────────────────────────────────────────────────────────────────────
def S(**kw):          # text
    return {"type": "str", **kw}


def I(**kw):          # whole number
    return {"type": "int", **kw}


def B(**kw):
    return {"type": "bool", **kw}


SNOWFLAKE_LOGIN = {
    "account": S(required=True), "user": S(required=True),
    "private_key_path": S(required=True, file=True), "private_key_password": S(),
    "role": S(required=True), "warehouse": S(required=True), "database": S(required=True), "schema": S(required=True),
}

SPEC = {
    "denodo_service_account": {
        "username": S(required=True), "password": S(required=True), "base_url": S(required=True, url=True, https=True),
        "verify_ssl": {"type": "bool_or_str"}, "connect_timeout": {"type": "num", "min": 1},
        "read_timeout": {"type": "num", "min": 1}, "search_limit": I(min=1), "cache_ttl_seconds": {"type": "num", "min": 0},
        "server_ids": {"type": "list"}, "selectable_database_ids": {"type": "list"},
        "metadata_database_ids": {"type": "list"}, "native_query_syntax": B(), "known_sources": {"type": "list"},
    },
    "snowflake": {**SNOWFLAKE_LOGIN, "private_key_password": S(required=True),   # the key must be encrypted
                  "table_name": S(required=True)},
    "scripts": {"script_dir": S(required=True, dir=True), "python_path": S(required=True, file=True),
                "it_script_dir": S(dir=True)},
    "ad_groups": {k: {"type": "any"} for k in ("admin", "dqe_righttime_superuser", "it_viewer")},   # check_ad_groups
    "validation": {
        "excluded_columns": {"type": "list", "items": S()}, "revalidate_timeout": I(min=10),
        "oracle_parallel_degree": I(min=0, max=64), "report_paths": {"type": "dict"},   # its keys: check_report_paths
    },
    "ind_cta_dq": {
        "table": S(), "role": S(), "cache_seconds": I(min=0), "conn_id": S(), "login": S(choices=["bdc"]),
        "account": S(), "user": S(), "password": S(), "private_key_path": S(file=True), "private_key_password": S(),
        "warehouse": S(),
    },
    "business_defined_checks": {
        **SNOWFLAKE_LOGIN, "core_schema": S(), "stg_schema": S(),
        "rule_registry_table": S(required=True), "rule_input_table": S(required=True),
        "rule_latest_view": S(required=True), "rule_health_view": S(required=True), "rule_trends_view": S(required=True),
        "date_input_table": S(), "date_range_table_fqn": S(fqn=3),
        "registry_table": S(),   # Email_quarterly_report.py, defaults to CONSOLIDATED_REPORT_REGISTRY
    },
    # when present it replaces the read login outright (no merge), so it needs every login key
    "business_defined_checks_write": SNOWFLAKE_LOGIN,
    "unstructured": {
        **SNOWFLAKE_LOGIN, "rimdocs_table": S(fqn=3), "virtual_regulator_table": S(fqn=3),
        "vr_external_table": S(fqn=3), "vr_external_mapping_table": S(fqn=3), "vr_external_sources": {"type": "list"},
    },
    "postgres_query_runner": {
        "host": S(required=True), "port": I(min=1, max=65535), "user": S(required=True), "password": S(),
        "default_database": S(), "maintenance_database": S(), "database": S(),   # database: HAQ (haq.py)
        "sslmode": S(choices=["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]),
        "connect_timeout_seconds": I(min=1), "statement_timeout_seconds": I(min=1),
        "max_statement_timeout_seconds": I(min=1), "max_concurrent_jobs": I(min=1), "job_ttl_seconds": I(min=60),
        "allow_writes": B(), "default_schema": S(), "label": S(),
        "immbot_chunks_table": S(), "immbot_database": S(), "immbot_table": S(),
        "immbot_chunk_flags_max_age_hours": {"type": "num", "min": 0}, "immbot_chunk_flags_timeout_seconds": I(min=1),
        "immbot_snapshot": B(), "immbot_snapshot_dir": S(dir=True), "immbot_snapshot_memory": S(),
        "immbot_snapshot_threads": I(min=1), "immbot_snapshot_max_age_hours": {"type": "num", "min": 0},
    },
    "snowflake_query_runner": {
        "account": S(), "user": S(), "password": S(), "private_key_path": S(), "private_key_password": S(),
        "role": S(), "roles": {"type": "str_or_list"}, "warehouse": S(), "database": S(), "schema": S(),
        "statement_timeout_seconds": I(min=1), "max_statement_timeout_seconds": I(min=1), "max_concurrent_jobs": I(min=1),
        "job_ttl_seconds": I(min=60), "login_timeout_seconds": I(min=1), "copy_timeout_seconds": I(min=60),
        "allow_writes": B(), "label": S(), "private_key_path_base": S(dir=True), "sqrn_write": {"type": "dict"},
        "write": {"type": "dict"},   # old name of sqrn_write
    },
    "communications": {
        "smtp_host": S(), "smtp_port": I(min=1, max=65535), "smtp_timeout": I(min=1), "sender": S(email=True),
        "reply_to": S(email=True), "default_cc": {"type": "str_or_list"},
        "allowed_domains": {"type": "str_or_list"},   # text is caught in check_communications
        "max_recipients": I(min=1), "max_attachment_mb": {"type": "num", "min": 1},
        "max_attachments": I(min=0), "logo_path": S(file=True), "logo_width": I(min=1), "store_attachments": B(),
        "attachment_retention_days": I(min=0), "max_schedule_days": I(min=1), "scheduler_poll_seconds": I(min=5),
        "tenant_id": S(), "sensitivity_method": S(choices=["Privileged", "Standard"]), "sensitivity_content_bits": I(min=0),
        "default_sensitivity": S(), "sensitivity_guids": {"type": "dict"}, "sensitivity_labels": {"type": "list"},
    },
    "s3_explorer": {
        "region": S(), "access_key_id": S(), "secret_access_key": S(), "session_token": S(), "profile": S(),
        "endpoint_url": S(url=True), "buckets": {"type": "str_or_list"}, "allow_writes": B(), "allow_presign": B(),
        "presign_expiry_seconds": I(min=1, max=604800), "preview_max_bytes": I(min=1), "document_preview_max_bytes": I(min=1),
        "inline_preview_max_bytes": I(min=1), "max_upload_bytes": I(min=1), "search_scan_cap": I(min=1),
        "find_workers": I(min=1, max=64), "accounts": {"type": "list"},
    },
    "streamsets_extractor": {
        "url": S(required=True, url=True, https=True), "username": S(required=True), "password": S(required=True),
        "verify_ssl": B(), "ca_bundle": S(file=True), "request_timeout": I(min=1), "ssh_known_hosts": S(file=True),
        "ssh_host_keys": {"type": "dict"}, "ssh_trust_new_hosts": B(), "ssh_username": S(), "ssh_password": S(), "ssh_port": I(min=1, max=65535),
        "resources_dir": S(), "script_path": S(file=True), "python_path": S(file=True), "thread_pool_size": I(min=1),
        "max_pipelines_per_run": I(min=1), "max_concurrent_runs": I(min=1), "run_timeout_seconds": I(min=60),
    },
    "it_validation": {
        "script_path": S(required=True, file=True), "run_timeout_seconds": I(min=60), "plan_timeout_seconds": I(min=10),
    },
    "data_shuttle": {
        "work_dir": S(dir=True), "min_free_disk_gb": {"type": "num", "min": 0}, "max_concurrent_jobs": I(min=1),
        "max_pg_connections": I(min=2), "max_sf_connections": I(min=2),
    },
    "oracle": {"user": S(required=True), "password": S(required=True), "dsn": S(required=True), "pool_max": I(min=1)},
    "assistant": {   # assistant/router.py _settings; data_api_retrieval reads the embed_* ones too
        "azure_endpoint": S(url=True), "api_key": S(), "api_version": S(), "chat_deployment": S(),
        "embed_endpoint": S(url=True), "embed_api_key": S(), "embed_api_version": S(), "embed_deployment": S(),
        "self_base_url": S(url=True), "retrieval_min_score": {"type": "num", "min": 0, "max": 1},
        "max_history_messages": I(min=1), "action_ack_timeout": {"type": "num", "min": 0},
        "temperature": {"type": "num", "min": 0, "max": 2},
        "tts_endpoint": S(url=True), "tts_api_key": S(), "tts_api_version": S(), "tts_deployment": S(),
        "tts_model": S(), "tts_voice": S(), "tts_speed": {"type": "num", "min": 0.25, "max": 4}, "tts_instructions": S(),
    },
    "postgresql": {"host": S(required=True), "port": I(min=1, max=65535), "database": S(required=True),
                   "user": S(required=True), "password": S()},   # Business Checks admin (bdc_admin.py)
}
REQUIRED_SECTIONS = ("denodo_service_account", "snowflake", "scripts")       # app.py won't start without them
OPEN_SECTIONS = {"ingestion_lab"}        # free-form (legacy): see check_ingestion_lab
OTHER_TOP_LEVEL = {"cors_origins", "api_keys", "oracle_connections"}
AD_ENV = {"admin": "AD_GROUP_ADMIN", "dqe_righttime_superuser": "AD_GROUP_DQE_RIGHTTIME_SUPERUSER",
          "it_viewer": "AD_GROUP_IT_VIEWER"}   # auth._ENV_VAR_BY_ROLE
IT_SOURCES = {"insight7": "oracle", "rimdocs": "oracle", "haq": "mariadb", "lift": "sqlserver"}
PG_NUMBERED = {"host", "port", "user", "password", "default_database", "maintenance_database", "sslmode",
               "allow_writes", "label", "default_schema", "connect_timeout_seconds",
               "statement_timeout_seconds", "max_statement_timeout_seconds"}
SF_NUMBERED = {"user", "password", "private_key", "private_key_path", "private_key_password", "roles", "role",
               "warehouse", "database", "schema", "account", "allow_writes", "label",
               "statement_timeout_seconds", "max_statement_timeout_seconds"}


def all_permissions():
    """ALL_PERMISSIONS from auth.py, read without importing it (no side effects). None if it can't be read."""
    try:
        tree = ast.parse((BACKEND / "auth.py").read_text(encoding="utf-8"))
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == "ALL_PERMISSIONS" for t in node.targets):
                return set(ast.literal_eval(node.value))
    except (OSError, SyntaxError, ValueError):
        return None
    return None


def is_abs(p):
    """Absolute on Windows or here: C:/..., C:\\..., \\\\server\\share, /..."""
    return isinstance(p, str) and (bool(re.match(r"^([A-Za-z]:[\\/]|\\\\|/)", p)) or Path(p).is_absolute())


def under(base, p):
    return str(Path(base) / p) if isinstance(base, str) and base and isinstance(p, str) and not is_abs(p) else p


def check_key_file(where, path, password, base=None, encrypted=False):
    """The key file opens with its password (when the 'cryptography' package is there).
    encrypted: the code reading it always decrypts (password.encode()), so a plain key fails there."""
    if not check_files or not path or not isinstance(path, str):
        return
    p = Path(under(base, path))
    if not p.is_file():
        return   # already reported as missing
    try:
        from cryptography.hazmat.primitives import serialization
    except ImportError:
        return
    data = p.read_bytes()
    try:
        serialization.load_pem_private_key(data, password=password.encode() if password else None)
    except TypeError as e:
        msg = str(e).lower()
        if "password was not given" in msg:
            report(ERROR, where, f"key file {p.name} is encrypted but no private_key_password is set")
        elif "password was given" in msg:
            if encrypted:
                report(ERROR, where, f"key file {p.name} isn't encrypted, but this login only works with an encrypted key")
            else:
                report(WARN, where, f"key file {p.name} isn't encrypted; private_key_password is set but not needed")
        else:
            report(ERROR, where, f"key file {p.name} can't be read: {e}")
    except ValueError:
        report(ERROR, where, f"key file {p.name} can't be opened: wrong private_key_password, or not a PEM private key")
    except Exception as e:  # noqa: BLE001 - e.g. UnsupportedAlgorithm; it's reported, not hidden
        report(ERROR, where, f"key file {p.name} can't be read: {type(e).__name__}")


# ── section checks beyond the spec ───────────────────────────────────────────
def check_snowflake_login(where, sec, encrypted=False):
    if isinstance(sec, dict) and sec.get("private_key_path"):
        check_key_file(f"{where}.private_key_path", sec["private_key_path"], sec.get("private_key_password"),
                       encrypted=encrypted)
    if isinstance(sec, dict) and isinstance(sec.get("account"), str) and ".snowflakecomputing.com" in sec["account"]:
        report(WARN, f"{where}.account", "give the account name only, without .snowflakecomputing.com")


def check_cors(cfg):
    v = cfg.get("cors_origins")
    if not v:
        env = (BACKEND_ENV.get("CORS_ORIGINS") or os.environ.get("CORS_ORIGINS") or "").strip()
        if not env:
            report(ERROR, "cors_origins", "not set, and no CORS_ORIGINS in backend/.env: the backend won't start "
                                          "(unless CORS_ORIGINS is set in the server's own environment)")
        return
    if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
        report(ERROR, "cors_origins", "should be a list of web addresses")
        return
    seen = set()
    for i, o in enumerate(v):
        w = f"cors_origins[{i}]"
        if o == "*":
            report(WARN, w, "'*' lets any web site call the backend from a signed-in browser")
            continue
        u = urlparse(o)
        if u.scheme not in ("http", "https") or not u.netloc:
            report(ERROR, w, f"'{o}' isn't an origin like https://smarthub.example.com")
        elif u.path not in ("", "/") or u.query:
            report(ERROR, w, f"'{o}' has a path; an origin is scheme://host[:port] only")
        elif o.endswith("/"):
            report(ERROR, w, f"'{o}' ends with '/'; browsers send the origin without it, so it never matches")
        if o.lower() in seen:
            report(WARN, w, f"'{o}' is listed twice")
        seen.add(o.lower())
        if PLACEHOLDER_RE.search(o):
            report(WARN, w, f"still the example value: {o}")


def check_api_keys(cfg):
    v = cfg.get("api_keys")
    if v is None:
        return
    if not isinstance(v, dict):
        report(ERROR, "api_keys", "should be an object of name: {key, permissions}")
        return
    perms = all_permissions()
    keys_seen = {}
    for name, entry in v.items():
        w = f"api_keys.{name}"
        if entry and not isinstance(entry, dict):   # a "_comment" in here counts too
            report(ERROR, w, "should be an object {key, permissions}: the backend won't start")
            continue
        if not isinstance(entry, dict) or not entry.get("key"):
            report(WARN, w, "has no key: it's skipped")
            continue
        if not check_section(w, entry, {"key": S(required=True), "permissions": {"type": "list", "required": True}}):
            continue
        key = entry.get("key") or ""
        if isinstance(key, str) and key:
            if len(key) < 32:
                report(WARN, f"{w}.key", f"is only {len(key)} characters; use 32 or more random characters")
            if key in keys_seen:
                report(ERROR, f"{w}.key", f"is the same key as api_keys.{keys_seen[key]}")
            keys_seen[key] = name
        ps = entry.get("permissions")
        if isinstance(ps, list):
            if not ps:
                report(WARN, f"{w}.permissions", "is empty: the key can't do anything")
            for p in ps:
                if not isinstance(p, str):
                    report(ERROR, f"{w}.permissions", f"{p!r} isn't a permission name: the backend won't start")
                elif perms is not None and p not in perms:
                    close = [k for k in perms if _close(k, str(p))]
                    report(ERROR, f"{w}.permissions", f"unknown permission '{p}': the backend won't start"
                                                      + (f" - did you mean '{close[0]}'?" if close else ""))


def check_oracle(cfg):
    conns = cfg.get("oracle_connections")
    if conns is not None:
        if not isinstance(conns, dict):
            report(ERROR, "oracle_connections", "should be an object of name: {user, password, dsn}")
        else:
            for name, c in conns.items():
                if name.startswith("_comment"):
                    continue
                check_section(f"oracle_connections.{name}", c, SPEC["oracle"])
                check_dsn(f"oracle_connections.{name}.dsn", (c or {}).get("dsn") if isinstance(c, dict) else None)
            names = [n.upper() for n in conns if not n.startswith("_comment")]
            for a in names:
                for b in names:
                    if a != b and a in b:
                        report(WARN, f"oracle_connections.{a}", f"'{a}' is part of '{b}': a database containing "
                                                                f"'{b}' may pick {a}'s login (matching is by name)")
    if "oracle" in cfg:
        check_section("oracle", cfg["oracle"], SPEC["oracle"])
        check_dsn("oracle.dsn", (cfg["oracle"] or {}).get("dsn") if isinstance(cfg["oracle"], dict) else None)
    if conns is None and "oracle" not in cfg:
        report(INFO, "oracle_connections", "not set: Re-validate on IT Checks is off for Insight7 / RIMDocs")


def check_dsn(where, dsn):
    if isinstance(dsn, str) and dsn and not dsn.startswith("(") and not re.fullmatch(r"[^:/\s]+(:\d+)?(/[^\s]+|:[^\s]+)?", dsn):
        report(WARN, where, f"'{dsn}' doesn't look like host:port/service")


def check_numbered(where, sec, bases):
    """user_1 / user_2 ... entries: each number needs a user. Values get the plain key's checks."""
    nums = {}
    spec = SPEC.get(where, {})
    for k, val in sec.items():
        m = re.match(r"^(.+?)_?(\d+)$", k)
        if m and m.group(1) in bases and k not in spec:
            check_value(f"{where}.{k}", val, {**spec.get(m.group(1), S()), "required": False})
            nums.setdefault(int(m.group(2)), {})[m.group(1)] = val
    for n, entry in sorted(nums.items()):
        if not entry.get("user"):
            report(WARN, f"{where}.*_{n}", f"has {', '.join(sorted(entry))}_{n} but no user_{n}: entry {n} is ignored")
    return nums


def check_pgqr(cfg):
    sec = cfg.get("postgres_query_runner")
    if not isinstance(sec, dict):
        return
    nums = check_numbered("postgres_query_runner", sec, PG_NUMBERED)
    for n, e in nums.items():
        if "port" in e and not (isinstance(e["port"], int) and 0 < e["port"] < 65536):
            report(ERROR, f"postgres_query_runner.port_{n}", "should be a port number 1-65535")
        if "sslmode" in e and e["sslmode"] not in SPEC["postgres_query_runner"]["sslmode"]["choices"]:
            report(ERROR, f"postgres_query_runner.sslmode_{n}", f"'{e['sslmode']}' isn't a Postgres sslmode")
    a, b = sec.get("statement_timeout_seconds"), sec.get("max_statement_timeout_seconds")
    if isinstance(a, int) and isinstance(b, int) and a > b:
        report(ERROR, "postgres_query_runner.statement_timeout_seconds", f"{a} is above max_statement_timeout_seconds ({b})")


def check_sfqr(cfg):
    sec = cfg.get("snowflake_query_runner")
    if not isinstance(sec, dict):
        return
    fallback_key = cfg["snowflake"].get("private_key_path") if isinstance(cfg.get("snowflake"), dict) else None
    if sec.get("password") and sec.get("private_key_path"):
        report(WARN, "snowflake_query_runner", "has both password and private_key_path: the key is used, the password ignored")
    elif sec.get("password") and fallback_key:
        report(WARN, "snowflake_query_runner.password", "is ignored: with no private_key_path here, the 'snowflake' "
                                                        "section's key file is used, and a key wins over a password")
    base = sec.get("private_key_path_base")
    if sec.get("private_key_path"):
        p = sec["private_key_path"]
        full = under(base, p)
        check_path("snowflake_query_runner.private_key_path", full)
        check_key_file("snowflake_query_runner.private_key_path", full, sec.get("private_key_password"))
    nums = check_numbered("snowflake_query_runner", sec, SF_NUMBERED)
    for n, e in nums.items():
        key = e.get("private_key") or e.get("private_key_path")
        if key:
            full = under(base, key)
            check_path(f"snowflake_query_runner.private_key_{n}", full)
            check_key_file(f"snowflake_query_runner.private_key_{n}", full,
                           e.get("private_key_password") if "private_key_password" in e else sec.get("private_key_password"))
        elif e.get("user") and not e.get("password") and not sec.get("password") and not sec.get("private_key_path"):
            if fallback_key:
                report(WARN, f"snowflake_query_runner.user_{n}", f"has no private_key_{n} or password_{n}: it signs "
                                                                 "in with the 'snowflake' section's key file")
            else:
                report(ERROR, f"snowflake_query_runner.user_{n}", f"has no private_key_{n} or password_{n} to sign in with")
    blocks = [k for k in ("sqrn_write", "write") if isinstance(sec.get(k), dict) and sec[k]]
    if len(blocks) == 2:
        report(WARN, "snowflake_query_runner.write", "is ignored: sqrn_write is used (write is its old name)")
    w = sec[blocks[0]] if blocks else None
    if isinstance(w, dict):
        check_section(f"snowflake_query_runner.{blocks[0]}", w, {
            "user": S(), "password": S(), "private_key_path": S(file=True), "private_key_password": S(), "role": S(),
            "warehouse": S(), "database": S(), "schema": S(), "account": S()})
        if w.get("private_key_path"):
            check_key_file(f"snowflake_query_runner.{blocks[0]}.private_key_path", w["private_key_path"], w.get("private_key_password"))
    if not nums and not sec.get("user") and not cfg.get("snowflake"):
        report(ERROR, "snowflake_query_runner", "has no user and there is no 'snowflake' section to fall back on")


S3_ACCOUNT_KEYS = ("region", "access_key_id", "secret_access_key", "session_token", "profile", "endpoint_url",
                   "buckets", "allow_writes", "allow_presign", "presign_expiry_seconds")   # s3_explorer._named_connection


def check_s3(cfg):
    sec = cfg.get("s3_explorer")
    if not isinstance(sec, dict):
        return
    accts = sec.get("accounts")
    if accts and (sec.get("access_key_id") or sec.get("buckets")):
        report(WARN, "s3_explorer", "has accounts and also top-level access_key_id / buckets: with accounts, the "
                                    "top-level only gives defaults; leave its credentials and buckets blank")
    if bool(sec.get("access_key_id")) != bool(sec.get("secret_access_key")):
        report(ERROR, "s3_explorer", "access_key_id and secret_access_key go together; one is missing")
    if isinstance(accts, list):
        names = set()
        for i, a in enumerate(accts):
            w = f"s3_explorer.accounts[{i}]"
            if not check_section(w, a, {
                    **{k: SPEC["s3_explorer"][k] for k in S3_ACCOUNT_KEYS},
                    "name": S(), "label": S(), "bucket": {"type": "str_or_list"}}):
                continue
            n = str(a.get("name") or a.get("label") or f"account{i + 1}").strip()
            if n in names:
                report(WARN, f"{w}.name", f"'{n}' is used by another account: this one shows as '{n}-{i + 1}'")
            names.add(n)
            if n and not re.fullmatch(r"[A-Za-z0-9_.-]+", n):
                report(WARN, f"{w}.name", f"'{n}' has spaces or symbols; it goes in the page address")
            if bool(a.get("access_key_id")) != bool(a.get("secret_access_key")):
                report(ERROR, w, "access_key_id and secret_access_key go together; one is missing")
    if sec.get("allow_writes") is True:
        report(INFO, "s3_explorer.allow_writes", "is on: uploads and deletes are allowed")


def check_unstructured(cfg):
    sec = cfg.get("unstructured")
    if not isinstance(sec, dict):
        return
    check_snowflake_login("unstructured", sec)
    src = sec.get("vr_external_sources")
    if isinstance(src, list):
        ids = {}
        for i, s in enumerate(src):
            w = f"unstructured.vr_external_sources[{i}]"
            # vr_external.py: label defaults to the id; a bad id or table drops the source
            if not check_section(w, s, {"id": S(required=True), "label": S(), "table": S(required=True, fqn=3),
                                        "order_by": S()}):
                continue
            sid, tbl = s.get("id"), s.get("table")
            if not isinstance(sid, str) or not sid:
                continue
            if sid == "press_releases":
                report(ERROR, f"{w}.id", "'press_releases' is taken by the built-in press releases: this source is skipped")
            elif not re.fullmatch(r"[A-Za-z0-9_-]+", sid):
                report(ERROR, f"{w}.id", f"'{sid}' may only have letters, digits, _ and -: this source is skipped")
            if isinstance(tbl, str) and tbl and not re.fullmatch(r"[A-Za-z0-9_$.]+", tbl):
                report(ERROR, f"{w}.table", f"'{tbl}' may only have letters, digits, _, $ and dots: this source is skipped")
            if sid in ids:
                report(WARN, f"{w}.id", f"'{sid}' is also vr_external_sources[{ids[sid]}]: the two are merged into one "
                                        f"source and this one's values win")
            ids.setdefault(sid, i)


def check_streamsets(cfg):
    sec = cfg.get("streamsets_extractor")
    if not isinstance(sec, dict):
        return
    if sec.get("verify_ssl") is False and not sec.get("ca_bundle"):
        report(WARN, "streamsets_extractor.verify_ssl", "is off: the Control Hub's certificate isn't checked")
    keys = sec.get("ssh_host_keys")
    if isinstance(keys, dict):
        for host, fp in keys.items():
            if not (isinstance(fp, str) and re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", fp)):
                report(ERROR, f"streamsets_extractor.ssh_host_keys.{host}", "should be a fingerprint like SHA256:abc... "
                       "exactly as ssh-keygen -lf prints it (no '=' at the end); otherwise the host is refused")
    if sec.get("ssh_trust_new_hosts") is False and not sec.get("ssh_known_hosts") and not keys:
        report(INFO, "streamsets_extractor", "no ssh_known_hosts or ssh_host_keys: the server's own known_hosts is used")


def check_report_paths(cfg):
    rp = (cfg.get("validation") or {}).get("report_paths") if isinstance(cfg.get("validation"), dict) else None
    if isinstance(rp, dict):   # app._pipeline_transformations: the StreamSets report Re-validate takes renames from
        check_section("validation.report_paths", rp, {"path": S(file=True)})


def _text(v):
    return v if isinstance(v, str) else ""


def check_scripts(cfg):
    sc = cfg.get("scripts")
    if not isinstance(sc, dict):
        return
    d = _text(sc.get("script_dir"))
    it_script = _text((cfg.get("it_validation") or {}).get("script_path")) if isinstance(cfg.get("it_validation"), dict) else ""
    if check_files and d and Path(d).is_dir() and not (Path(d) / "src" / "dqe" / "main.py").is_file():
        report(ERROR if "business_defined_checks" in cfg else WARN, "scripts.script_dir",
               "has no src/dqe/main.py: Business Checks runs (python -m src.dqe.main) can't start")
    if sc.get("it_script_dir") and it_script:
        report(WARN, "scripts.it_script_dir", "is ignored: the StreamSets Extractor uses the folder of it_validation.script_path")
    ss = cfg.get("streamsets_extractor")
    if check_files and isinstance(ss, dict) and ss.get("url") and not ss.get("script_path"):
        it_dir = os.path.dirname(it_script) or _text(sc.get("it_script_dir"))
        found = [p for p in (Path(x) / "Streamsets" / "Simplified_extractor.py" for x in (it_dir, d) if x) if p.is_file()]
        if not found:
            report(ERROR, "streamsets_extractor.script_path", "isn't set and Streamsets/Simplified_extractor.py isn't next "
                                                              "to the IT validation script or in scripts.script_dir")


def check_ingestion_lab(cfg):
    if "ingestion_lab" not in cfg:
        return
    path = os.environ.get("INGESTION_LAB_CONFIG") or str(BACKEND / "ingestion_lab.yaml")
    if Path(path).is_file():
        report(WARN, "ingestion_lab", f"is ignored: the Ingestion Lab reads {Path(path).name}; delete this section")
    else:
        report(WARN, "ingestion_lab", f"is the old place for these settings: move them to {Path(path).name}")


def check_sensitivity(cfg):
    sec = cfg.get("communications")
    if not isinstance(sec, dict):
        return
    labels = sec.get("sensitivity_labels")
    if not labels:   # the built-in Outlook set
        try:
            tree = ast.parse((BACKEND / "communication_center.py").read_text(encoding="utf-8"))
            labels = next(ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.AnnAssign)
                          and getattr(n.target, "id", "") == "DEFAULT_SENSITIVITY_LABELS")
        except (OSError, SyntaxError, ValueError, StopIteration):
            return
    guids = sec.get("sensitivity_guids") if isinstance(sec.get("sensitivity_guids"), dict) else {}
    leaves, ids = set(), set()

    def walk(items, where):
        if not isinstance(items, list):
            return
        for i, it in enumerate(items):
            w = f"{where}[{i}]"
            if not isinstance(it, dict):
                report(WARN, w, "isn't an object {id, label}: it's dropped")
                continue
            ident, label = str(it.get("id") or "").strip(), str(it.get("label") or "").strip()
            if not ident or not label:
                report(WARN, w, "needs an id and a label: it's dropped")
                continue
            if ident in ids:
                report(WARN, w, f"id '{ident}' is used twice: the second one is dropped")
                continue
            ids.add(ident)
            g = str(it.get("guid") or guids.get(ident) or "").strip().strip("{}")
            if g and not re.fullmatch(r"[0-9a-fA-F-]{36}", g):
                report(WARN, f"{w}.guid", f"'{g}' isn't a GUID: the label goes out unstamped")
            if it.get("children"):
                walk(it["children"], f"{w}.children")
            else:
                leaves.add(ident)
    walk(labels, "communications.sensitivity_labels")
    for k in guids:
        if k not in ids:
            report(WARN, f"communications.sensitivity_guids.{k}", "isn't the id of any sensitivity label")
    d = str(sec.get("default_sensitivity") or "").strip()
    if d and d not in leaves:
        report(WARN, "communications.default_sensitivity", f"'{d}' isn't a label you can pick (unknown, or it has sub-labels): ignored")


def check_ind_cta(cfg):
    sec = cfg.get("ind_cta_dq")
    if not isinstance(sec, dict):
        return
    t = sec.get("table")
    if isinstance(t, str) and t.strip() and not re.fullmatch(
            r'("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(\.("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)){2}', ".".join(p.strip() for p in t.split("."))):
        report(ERROR, "ind_cta_dq.table", f"'{t}' isn't DATABASE.SCHEMA.VIEW: the IND/CTA page won't load")
    if sec.get("account"):   # its own login, used before anything else
        if not sec.get("user"):
            report(ERROR, "ind_cta_dq.user", "is missing: account is set, so this page signs in with its own login")
        if not sec.get("password") and not sec.get("private_key_path"):
            report(ERROR, "ind_cta_dq", "has account but no password or private_key_path to sign in with")
        if sec.get("login") == "bdc":
            report(WARN, "ind_cta_dq.login", "is ignored: account is set, so the page uses its own login")
    elif sec.get("login") == "bdc" and "business_defined_checks" not in cfg:
        report(ERROR, "ind_cta_dq.login", "is 'bdc' but there is no business_defined_checks section")
    elif sec.get("conn_id") not in (None, ""):
        ids = {m.group(2).lstrip("0") or "0" for k, v in (cfg.get("snowflake_query_runner") or {}).items()
               if (m := re.match(r"^(user)_?(\d+)$", k)) and v}
        if str(sec["conn_id"]).lstrip("0") not in ids:
            report(ERROR, "ind_cta_dq.conn_id", f"'{sec['conn_id']}' isn't a numbered snowflake_query_runner login "
                                                f"(user_{sec['conn_id']})")


def check_ad_groups(cfg):
    ad = cfg.get("ad_groups")
    if not isinstance(ad, dict):
        return
    seen = {}
    for role, group in ad.items():   # in auth.py's order: a later role takes a shared group
        if role.startswith("_comment"):
            continue
        if isinstance(group, (list, dict)):
            report(ERROR, f"ad_groups.{role}", "should be one group name (text): the backend won't start")
            continue
        if not isinstance(group, str) or not group.strip():
            continue
        if group != group.strip():
            report(WARN, f"ad_groups.{role}", "has spaces at the start or end: it must match the AD group name exactly")
        if group in seen:
            report(WARN, f"ad_groups.{role}", f"is the same group as ad_groups.{seen[group]}: its members get "
                                              f"{role} only, not {seen[group]}")
        seen[group] = role


def check_communications(cfg):
    sec = cfg.get("communications")
    if not isinstance(sec, dict):
        return
    if isinstance(sec.get("allowed_domains"), str):
        report(ERROR, "communications.allowed_domains", 'should be a list like ["jnj.com"], not text: as text, sends get refused')
    domains = [d.lower() for d in sec.get("allowed_domains") or [] if isinstance(d, str)] \
        if isinstance(sec.get("allowed_domains"), list) else []
    for d in domains:
        if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", d):
            report(ERROR, "communications.allowed_domains", f"'{d}' isn't a domain like jnj.com")
    cc = sec.get("default_cc") or []
    if not isinstance(cc, (str, list)):
        cc = []   # the spec reports the type; the app ignores it
    cc = re.split(r"[,;\n\r]+", cc) if isinstance(cc, str) else [c for c in cc if isinstance(c, str)]
    cc = [c.strip().strip("<>") for c in cc if c.strip()]
    for c in cc:
        if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", c):
            report(WARN, "communications.default_cc", f"'{c}' isn't an email address; it's dropped")
    if len({c.lower() for c in cc}) != len(cc):
        report(WARN, "communications.default_cc", "lists the same address twice")


def check_it_validation(cfg):
    sec = cfg.get("it_validation")
    if sec is None:
        report(INFO, "it_validation", "not set: IT Checks can't run validations")
        return
    if not isinstance(sec, dict):
        return
    if "run_timeout_seconds" in sec and not (BACKEND / "pipeline_validation.py").is_file():
        report(WARN, "it_validation.run_timeout_seconds", "isn't read here: only Pipeline Studio uses it, "
                                                         "and it isn't installed")
    script = sec.get("script_path")
    if (check_files and isinstance(script, str) and Path(script).is_file()
            and not (Path(script).parent / "source_connectors.py").is_file()):
        report(ERROR, "it_validation.script_path", "source_connectors.py isn't next to the script: HAQ and Lift won't run")
    for db, entry in sec.items():
        if db.startswith("_comment") or db in SPEC["it_validation"]:
            continue
        w = f"it_validation.{db}"
        if db not in IT_SOURCES:
            hint = " - it was renamed to 'haq'" if db == "mariadb" else ""
            report(WARN, w, f"isn't a source IT Checks knows ({', '.join(IT_SOURCES)}){hint}")
            continue
        if not check_section(w, entry, {"config_path": S(required=True, file=True), "report_path": S(file=True),
                                        "streamsets": {"type": "dict"}, "auto_add": B()}):
            continue
        live = check_it_streamsets(w, entry.get("streamsets"), cfg)
        if not live and not isinstance(cfg.get("streamsets_extractor"), dict):
            report(WARN, w, "validates the report file's saved copy of its pipelines, which can be old: without the "
                            "streamsets_extractor section their current version can't be read")
        path = entry.get("config_path")
        if check_files and isinstance(path, str) and Path(path).is_file():
            check_validation_config(f"{w} → {Path(path).name}", Path(path), IT_SOURCES[db], db, live,
                                    reads=cfg.get("snowflake") if isinstance(cfg.get("snowflake"), dict) else None)
    missing = [db for db in IT_SOURCES if db not in sec]
    if missing:
        report(INFO, "it_validation", f"not set up: {', '.join(missing)} (shown as not set up on IT Checks)")


SCRIPT = "the validation script"
VAL_SNOWFLAKE = {
    "account": S(required=True), "user": S(required=True), "private_key_path": S(required=True, file=True),
    "private_key_password": S(required=True),   # the script always decrypts the key
    "role": {"type": "str_or_list", "required": True}, "warehouse": S(required=True),
    "database": S(),   # the database comes from each pipeline's report
}
VAL_SOURCE = {
    "oracle": {"username": S(required=True), "password": S(required=True), "dsn": S(required=True)},
    "mariadb": {"user": S(required=True), "password": S(required=True), "jdbc_url": S(), "host": S(),
                "port": I(min=1, max=65535), "ssl": B()},
    "sqlserver": {"user": S(), "password": S(), "domain": S(), "jdbc_url": S(), "host": S(), "port": I(min=1, max=65535),
                  "database": S(), "databases": {"type": "list", "items": S()}, "instance": S(), "driver": S(choices=["pymssql", "jdbc"], any_case=True), "driver_jar": S(file=True),
                  "trusted": B(), "encrypt": B()},
}


def check_it_streamsets(where, spec, cfg):
    """it_validation.<db>.streamsets: the source's pipelines, read live from StreamSets (it_streamsets.py).
    True when it's set and usable."""
    if spec is None:
        return False
    w = f"{where}.streamsets"
    ok = True
    for key, required in (("include", True), ("exclude", False)):
        value = spec.get(key)
        if value is None and not required:
            continue
        if not isinstance(value, list) or not all(isinstance(x, str) and x.strip() for x in value) or (required and not value):
            report(ERROR, f"{w}.{key}", "must be a list of pipeline names, name patterns (* and ?) or pipeline ids")
            ok = False
    for key in spec:
        if key not in ("include", "exclude") and not key.startswith("_comment"):
            report(WARN, f"{w}.{key}", "isn't a setting here (include, exclude)")
    if not isinstance(cfg.get("streamsets_extractor"), dict):
        report(ERROR, w, "needs the streamsets_extractor section: the pipelines are extracted with it")
        ok = False
    elif "report_path" in (cfg.get("it_validation") or {}).get(where.split(".")[-1], {}):
        report(INFO, f"{where}.report_path", "isn't used: the pipelines come from StreamSets (streamsets)")
    return ok


def _account(a) -> str:
    """Snowflake account as it compares: lower case, without .snowflakecomputing.com."""
    return str(a or "").strip().lower().removesuffix(".snowflakecomputing.com")


def check_validation_config(where, path, kind, db, live=False, reads=None):
    """reads: dq_config.json's 'snowflake' section, the account and table the IT Checks page reads,
    which runs and Pipeline Studio write to."""
    """One IT Checks validation config (it_validation.<db>.config_path)."""
    cfg = load_json(path, where)
    if cfg is None:
        return
    sources = [k for k in VAL_SOURCE if k in cfg]
    if kind not in sources:
        report(ERROR, where, f"has no '{kind}' section; {db} reads {kind}")
    rank = {"oracle": 0, "mariadb": 1, "sqlserver": 2}   # the script reads sqlserver, else mariadb, else oracle
    for other in sources:
        if other == kind:
            continue
        if rank[other] > rank[kind]:
            report(ERROR, f"{where}.{other}", f"shouldn't be here: it makes the script read {other} instead of {kind}")
        else:
            report(WARN, f"{where}.{other}", f"isn't read for {db} (it reads {kind}); remove it")
    if kind in cfg:
        check_section(f"{where}.{kind}", cfg[kind], VAL_SOURCE[kind], reader=SCRIPT)
        s = cfg[kind] if isinstance(cfg[kind], dict) else {}
        if kind == "sqlserver":
            if not s.get("trusted") and not s.get("user"):
                report(ERROR, f"{where}.sqlserver.user", "is missing: needed unless trusted is true")
            if not s.get("password") and not s.get("trusted"):
                report(ERROR, f"{where}.sqlserver", "needs a password, or trusted: true")
            url = _text(s.get("jdbc_url"))
            if url and not url.lower().startswith("jdbc:sqlserver://"):
                report(ERROR, f"{where}.sqlserver.jdbc_url", "should start with jdbc:sqlserver://")
            if not url and not s.get("host"):
                report(WARN, f"{where}.sqlserver", "no jdbc_url or host: Re-validate can't reach SQL Server (runs use the pipeline's URL)")
            if str(s.get("driver") or "").lower() == "jdbc" and not s.get("driver_jar"):
                report(ERROR, f"{where}.sqlserver.driver_jar", "is needed when driver is jdbc")
        if kind == "mariadb":
            url = _text(s.get("jdbc_url"))
            if url and not re.match(r"jdbc:(mariadb|mysql)://", url, re.IGNORECASE):
                report(ERROR, f"{where}.mariadb.jdbc_url", "should start with jdbc:mariadb:// or jdbc:mysql://")
            if not url and not s.get("host"):
                report(WARN, f"{where}.mariadb", "no jdbc_url or host: Re-validate can't reach MariaDB (runs use the pipeline's URL)")
        if kind == "oracle":
            check_dsn(f"{where}.oracle.dsn", s.get("dsn"))
    if check_section(f"{where}.snowflake", cfg.get("snowflake", {}), VAL_SNOWFLAKE, reader=SCRIPT) and cfg.get("snowflake"):
        sf = cfg["snowflake"]
        check_key_file(f"{where}.snowflake.private_key_path", sf.get("private_key_path"), sf.get("private_key_password"),
                       encrypted=True)
    if "snowflake" not in cfg:
        report(ERROR, f"{where}.snowflake", "is missing")
    if "snowflake_save" not in cfg:
        report(ERROR, f"{where}.snowflake_save", "is missing: runs can't save their results")
    elif check_section(f"{where}.snowflake_save", cfg["snowflake_save"], {
            **{k: v for k, v in VAL_SNOWFLAKE.items() if k not in ("role", "database")}, "role": S(required=True),
            "database": S(required=True),
            "stg_schema": S(required=True), "core_schema": S(required=True)}, reader=SCRIPT):
        ss = cfg["snowflake_save"]
        check_key_file(f"{where}.snowflake_save.private_key_path", ss.get("private_key_path"), ss.get("private_key_password"),
                       encrypted=True)
        if reads and reads.get("account") and ss.get("account") and _account(reads["account"]) != _account(ss["account"]):
            table = ".".join(str(reads.get(k) or "?") for k in ("database", "schema", "table_name"))
            report(WARN, f"{where}.snowflake_save.account",
                   f"'{ss['account']}' isn't the account IT Checks reads ('{reads['account']}'): runs write to {table} "
                   f"in '{ss['account']}', so they won't show on the page")
    v = cfg.get("validation")
    if v is None:
        report(ERROR, f"{where}.validation", "is missing")
    elif check_section(f"{where}.validation", v, {
            "database_name": S(required=True), "report_path": S(file=True), "excluded_columns": {"type": "list"},
            "parallel_execution": B(), "max_parallel_tables": I(min=1), "max_parallel_pipelines": I(min=1),
            "connection_pool_size": I(min=1), "table_timeout": I(min=5), "max_timeout_retries": I(min=0),
            "oracle_parallel_degree": I(min=0, max=64), "validate_all_tables": B(), "max_tables_to_validate": I(min=1)}, reader=SCRIPT):
        name = str(v.get("database_name") or "")
        expect = {"insight7": "insight", "rimdocs": "rimdocs", "haq": "haq", "lift": "lift"}[db]
        if name and expect not in name.lower():
            report(WARN, f"{where}.validation.database_name", f"'{name}' doesn't contain '{expect.upper()}': the IT Checks "
                                                               f"page groups tables by this name, so they'd show under another source")
        if not v.get("report_path") and not live:
            report(WARN, f"{where}.validation.report_path", "isn't set: runs need it unless it_validation."
                                                            f"{db}.report_path or it_validation.{db}.streamsets is set")
        a, b = v.get("max_parallel_tables"), v.get("connection_pool_size")
        if isinstance(a, int) and isinstance(b, int) and b < a:
            report(WARN, f"{where}.validation.connection_pool_size", f"{b} is below max_parallel_tables ({a}); tables wait for connections")
    for key in cfg:
        if key.startswith("_comment") or key in ("snowflake", "snowflake_save", "validation") or key in VAL_SOURCE:
            continue
        report(WARN, f"{where}.{key}", "isn't read by the validation script")


# ── loading ──────────────────────────────────────────────────────────────────
def load_json(path, where):
    """Parsed JSON, or None after reporting why not. Repeated keys are reported (JSON keeps only the last)."""
    def no_dupes(pairs):
        seen = {}
        for k, v in pairs:
            if k in seen:
                report(ERROR, where, f"key '{k}' appears twice in the same object; only the last one is used")
            seen[k] = v
        return seen
    try:
        text = Path(path).read_text(encoding="utf-8-sig")
    except OSError as e:
        report(ERROR, where, f"can't be read: {e.strerror or e}")
        return None
    try:
        data = json.loads(text, object_pairs_hook=no_dupes)
    except json.JSONDecodeError as e:
        line = text.splitlines()[e.lineno - 1] if 0 < e.lineno <= len(text.splitlines()) else ""
        report(ERROR, where, f"isn't valid JSON: {e.msg} at line {e.lineno}, column {e.colno}: {line.strip()[:80]}")
        return None
    if not isinstance(data, dict):
        report(ERROR, where, "should hold one object {...} at the top")
        return None
    return data


def check(cfg):
    for name in REQUIRED_SECTIONS:
        if name not in cfg:
            report(ERROR, name, "is missing: the backend won't start without it")
    for name, spec in SPEC.items():
        if name == "oracle" or name not in cfg:
            continue
        check_section(name, cfg[name], spec, open_keys=(name == "it_validation"),   # its source keys: check_it_validation
                      numbered={"postgres_query_runner": PG_NUMBERED, "snowflake_query_runner": SF_NUMBERED}.get(name))
    for name in ("snowflake", "business_defined_checks"):
        if isinstance(cfg.get(name), dict):
            check_snowflake_login(name, cfg[name], encrypted=(name == "snowflake"))   # app.get_private_key
    bw = cfg.get("business_defined_checks_write")
    if isinstance(bw, dict) and bw.get("private_key_path"):
        check_key_file("business_defined_checks_write.private_key_path", bw["private_key_path"], bw.get("private_key_password"))
    if isinstance(cfg.get("ind_cta_dq"), dict) and cfg["ind_cta_dq"].get("private_key_path"):
        check_key_file("ind_cta_dq.private_key_path", cfg["ind_cta_dq"]["private_key_path"], cfg["ind_cta_dq"].get("private_key_password"))
    for name in OPEN_SECTIONS:
        if name in cfg and not isinstance(cfg[name], dict):
            report(ERROR, name, f"should be an object {{...}}, is {type_name(cfg[name])}")
    v = (cfg.get("denodo_service_account") or {}).get("verify_ssl") if isinstance(cfg.get("denodo_service_account"), dict) else None
    if isinstance(v, str) and v.strip():
        check_path("denodo_service_account.verify_ssl", v)   # a CA bundle
    check_cors(cfg)
    check_api_keys(cfg)
    check_oracle(cfg)
    check_pgqr(cfg)
    check_sfqr(cfg)
    check_s3(cfg)
    check_unstructured(cfg)
    check_streamsets(cfg)
    check_communications(cfg)
    check_ind_cta(cfg)
    check_report_paths(cfg)
    check_scripts(cfg)
    check_ingestion_lab(cfg)
    check_sensitivity(cfg)
    check_ad_groups(cfg)
    check_it_validation(cfg)

    ad = cfg.get("ad_groups")
    if (ad is None or (isinstance(ad, dict) and not any(v for k, v in ad.items() if not k.startswith("_comment")))) \
            and not any(BACKEND_ENV.get(k) for k in AD_ENV.values()):
        report(WARN, "ad_groups", "no AD groups mapped here or in backend/.env (AD_GROUP_*): users get only what "
                                  "User Management gives them")
    known = set(SPEC) | OPEN_SECTIONS | OTHER_TOP_LEVEL
    for key in cfg:
        if key.startswith("_comment") or key in known:
            continue
        close = [k for k in known if _close(k, key)]
        report(WARN, key, "isn't read by the backend" + (f" - did you mean '{close[0]}'?" if close else " (leftover or typo?)"))
    not_set = {
        "business_defined_checks": "Business Defined Checks off",
        "unstructured": "Unstructured Explorer and GRA Data Domains off",
        "postgres_query_runner": "Postgres tabs and explorers off, unless PGQR_* environment variables are set",
        "snowflake_query_runner": "Data Studio (Snowflake) signs in with the 'snowflake' section's login",
        "s3_explorer": "S3 Explorer off, unless S3X_* or AWS_REGION environment variables are set",
        "streamsets_extractor": "StreamSets Extractor off",
        "data_shuttle": "Data Shuttle uses its defaults",
        "api_keys": "no API keys (machine callers)",
    }
    for k, what in not_set.items():
        if k not in cfg:
            report(INFO, k, f"not set: {what}")
    if "postgresql" not in cfg and "business_defined_checks" in cfg:
        report(INFO, "postgresql", "not set: the Business Checks admin can't list PostgreSQL databases, schemas or tables")
    if "communications" not in cfg:
        report(INFO, "communications", "not set: Communication Center uses its built-in defaults (SMTP on localhost:25)")


# ── what the code reads from the environment (worked out from the source, so it stays in sync) ──
REPO = BACKEND.parent
ENV_NAME_RE = re.compile(r"""["']([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["']""")
_code_cache = {}


def _py_files():
    for top in (BACKEND, REPO / "DQ_IT_Validation", REPO / "Email_reports"):
        for p in top.rglob("*.py"):
            parts = set(p.parts)
            if not parts & {"venv", ".venv", "env", "node_modules", "tests", "__pycache__", "site-packages"} \
                    and p.name != "check_config.py":   # this file names variables it checks, not ones the app reads
                yield p


def code_info():
    """Env var names the Python code mentions, typed reads, and env vars dq_config.json overrides."""
    if _code_cache:
        return _code_cache
    names, typed, overrides, azure = set(), {}, {}, set()
    files = list(_py_files())
    for p in files:
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        names.update(ENV_NAME_RE.findall(text))
        if 'f"AZURE_OPENAI_' in text:   # names built as AZURE_OPENAI_<x> / AZURE_OPENAI_EMBED_<x>
            azure.update(re.findall(r"""["']([A-Z][A-Z_]{2,})["']""", text))
        if not re.search(r"env_int|env_bool|environ|getenv|_cfg_value", text):
            continue
        try:
            tree = ast.parse(text)
        except SyntaxError:
            continue
        parent = {id(c): p for p in ast.walk(tree) for c in ast.iter_child_nodes(p)}
        in_function = {id(x) for f in ast.walk(tree) if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))
                       for x in ast.walk(f) if x is not f}
        for n in ast.walk(tree):
            if not isinstance(n, ast.Call):
                continue
            when = "when it's used" if id(n) in in_function else "at startup"
            fn = ast.unparse(n.func)
            args = [a.value if isinstance(a, ast.Constant) else None for a in n.args]
            kw = {k.arg: k.value.value for k in n.keywords if isinstance(k.value, ast.Constant)}
            if fn in ("_env_int", "env_int") and args and isinstance(args[0], str):
                lo = args[2] if len(args) > 2 else kw.get("minimum", kw.get("low", 1))
                hi = args[3] if len(args) > 3 else kw.get("maximum", kw.get("high", 1_000_000))
                typed[args[0]] = ("int", lo, hi, fn == "_env_int", when)   # _env_int takes an empty value as "default"
            elif fn in ("_env_bool", "env_bool") and args and isinstance(args[0], str):
                typed[args[0]] = ("bool", None, None, fn == "_env_bool", when)
            elif fn in ("os.environ.get", "os.getenv") or "cfg_value" in fn:
                env = next((a for a in args if isinstance(a, str) and ENV_NAME_RE.fullmatch(f'"{a}"')), None)
                if not env:
                    continue
                # climb to the int()/float() that converts it; "x or default" before that means empty is fine
                empty_ok, node = "cfg_value" in fn, n   # _cfg_value only returns a non-empty env value
                while id(node) in parent:
                    up = parent[id(node)]
                    if isinstance(up, ast.BoolOp) and up.values[-1] is not node:
                        empty_ok = True
                    if isinstance(up, ast.Call) and node in up.args:
                        if ast.unparse(up.func) in ("int", "float"):
                            typed.setdefault(env, (ast.unparse(up.func), None, None, empty_ok, when))
                        break
                    node = up
    # dq_config.json wins over these env vars (each module's _cfg_value(key, ENV) looks in the config first)
    section_of = {"postgres_query_runner.py": "postgres_query_runner", "haq.py": "postgres_query_runner",
                  "postgres_studio.py": "postgres_query_runner", "snowflake_query_runner.py": "snowflake_query_runner",
                  "s3_explorer.py": "s3_explorer"}
    for p in files:
        sec = section_of.get(p.name)
        if not sec or p.parent != BACKEND:
            continue
        text = p.read_text(encoding="utf-8", errors="ignore")
        for fn, key, env in re.findall(r"""(_cfg_value|_raw_cfg_value|_cfg_list|_write_cfg_value|\bv)\(\s*"([a-z_]+)"\s*,\s*"([A-Z0-9_]+)\"""", text):
            overrides.setdefault(env, ("sqrn_write" if fn == "_write_cfg_value" else sec, key, fn == "_cfg_list"))
    for x in azure:
        names.update({f"AZURE_OPENAI_{x}", f"AZURE_OPENAI_EMBED_{x}"})
    _code_cache.update(names=names, typed=typed, overrides=overrides, found=bool(files))
    return _code_cache


def shell_names(*paths):
    """Variables a shell script or server.mjs reads."""
    out = set()
    for p in paths:
        try:
            text = Path(p).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        out.update(re.findall(r"\$\{?([A-Z_][A-Z0-9_]*)", text))
        out.update(re.findall(r"\benv\.([A-Z_][A-Z0-9_]*)", text))
        out.update(re.findall(r"""env(?:\.get)?\(\s*["']([A-Z_][A-Z0-9_]*)["']""", text))
        out.update(re.findall(r"""(?:readInteger|_integer)\(\s*env\s*,\s*["']([A-Z_][A-Z0-9_]*)["']""", text))
    return out


def int_rules(*paths):
    """NAME -> (low, high) from readInteger(env, 'NAME', d, low, high) / _integer(env, "NAME", d, low, high)."""
    out = {}
    for p in paths:
        try:
            text = Path(p).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for name, lo, hi in re.findall(r"""(?:readInteger|_integer)\(\s*env\s*,\s*["']([A-Z_0-9]+)["']\s*,\s*[^,]+,\s*([\d_]+)\s*,\s*([\d_]+)""", text):
            out[name] = (int(lo.replace("_", "")), int(hi.replace("_", "")))
    return out


# ── reading env files ────────────────────────────────────────────────────────
def read_dotenv(path, vite=False):
    """{name: value} the way python-dotenv (and Vite's dotenv) reads it; reports lines it can't read and repeats.
    vite: Vite expands $NAME and ${NAME}; python-dotenv only ${NAME}. Neither touches 'single-quoted' values."""
    try:
        raw = Path(path).read_bytes()
    except OSError as e:
        report(ERROR, Path(path).name, f"can't be read: {e.strerror or e}")
        return {}
    if raw.startswith(b"\xef\xbb\xbf"):
        report(ERROR, "(file)", "starts with a byte-order mark, so the first setting's name is wrong and it's lost; "
                                "save the file as UTF-8 without BOM")
    text = raw.decode("utf-8", errors="replace").lstrip("\ufeff")
    values, lines = {}, {}
    try:
        from dotenv.parser import parse_stream
    except ImportError:
        parse_stream = None
    if parse_stream:
        import io
        for b in parse_stream(io.StringIO(text)):
            line = b.original.line
            if b.error:
                report(ERROR, f"line {line}", f"can't be read and is skipped: {b.original.string.strip()[:60]}")
                continue
            if b.key is None:
                continue
            if b.key in lines:
                report(WARN, b.key, f"is set twice (lines {lines[b.key]} and {line}): the last one is used")
            lines[b.key] = line
            values[b.key] = b.value or ""
            after = b.original.string.split("=", 1)[-1].strip()
            dollar = r"(?<!\\)\$(\{|[A-Za-z_])" if vite else r"(?<!\\)\$\{"
            if not after.startswith("'") and re.search(dollar, b.value or ""):
                report(WARN, b.key, "has a $ that gets replaced by another variable's value; "
                                    "put the value in 'single quotes'")
    else:
        for i, row in enumerate(text.splitlines(), 1):
            line = row.strip()
            if not line or line.startswith("#"):
                continue
            line = line.removeprefix("export ").strip()
            if "=" not in line or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", line.split("=", 1)[0].strip()):
                report(ERROR, f"line {i}", f"can't be read and is skipped: {line[:60]}")
                continue
            k, v = (x.strip() for x in line.split("=", 1))
            if k in lines:
                report(WARN, k, f"is set twice (lines {lines[k]} and {i}): the last one is used")
            lines[k] = i
            values[k] = v[1:-1] if len(v) > 1 and v[0] == v[-1] and v[0] in "\"'" else v
    return values


def read_shell_env(path):
    """KEY=value lines a bash script sources (set -a; source .env.server). Checks bash can read them."""
    try:
        raw = Path(path).read_bytes()
    except OSError as e:
        report(ERROR, Path(path).name, f"can't be read: {e.strerror or e}")
        return {}
    if b"\r\n" in raw:
        report(ERROR, "(file)", "has Windows line endings: bash keeps the \\r in every value (paths break); "
                                "convert it with dos2unix")
    values, lines = {}, {}
    for i, row in enumerate(raw.decode("utf-8", errors="replace").replace("\r", "").splitlines(), 1):
        line = row.strip()
        if not line or line.startswith("#"):
            continue
        line = line.removeprefix("export ").strip()
        m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)", line)
        if not m:
            report(ERROR, f"line {i}", f"bash can't read this as NAME=value, so the script stops: {line[:60]}")
            continue
        k, v = m.group(1), m.group(2)
        if v[:1] in "\"'":
            if len(v) < 2 or v[-1] != v[0]:
                report(ERROR, k, "has a quote that isn't closed: the script stops")
                continue
            if v[0] == '"' and re.search(r"(?<!\\)[$`]", v[1:-1]):
                report(WARN, k, "has $ or ` inside \"double quotes\": bash still replaces them; use 'single quotes'")
            v = v[1:-1]
        else:
            v = re.split(r"\s+#", v, maxsplit=1)[0]
            if re.search(r"[\s;&|<>()`]", v):
                report(ERROR, k, "has spaces or ; & | < > ( ) ` without quotes: bash runs part of it as a command. "
                                 'Put the value in "quotes"')
                continue
            if "$" in v:
                report(WARN, k, "has a $ without quotes: bash replaces it with a variable; use 'single quotes'")
        if k in lines:
            report(WARN, k, f"is set twice (lines {lines[k]} and {i}): the last one is used")
        lines[k] = i
        values[k] = v
    return values


def _check_env_value(name, v, rule):
    kind, lo, hi, empty_ok, when = rule
    fails = "startup fails" if when == "at startup" else "it fails when it's used"
    s = v.strip()
    if not s:
        if not empty_ok and kind in ("int", "float", "bool"):
            report(ERROR, name, f"is empty, and an empty value isn't taken as the default here: {fails}; "
                                "remove the line or give a value")
        return
    if kind == "int":
        if not re.fullmatch(r"-?\d+", s):
            report(ERROR, name, f"'{s}' isn't a whole number: {fails}")
        elif lo is not None and hi is not None and not lo <= int(s) <= hi:
            report(ERROR, name, f"is {s}, must be from {lo} to {hi}: {fails}")
    elif kind == "float" and not re.fullmatch(r"-?\d+(\.\d+)?", s):
        report(ERROR, name, f"'{s}' isn't a number: {fails}")
    elif kind == "bool" and s.lower() not in ("1", "0", "true", "false", "yes", "no") + (("on", "off") if empty_ok else ()):
        report(ERROR, name, f"'{s}' isn't true or false: {fails}")


def _check_env_common(env, known, label):
    """Unknown names, typed values, web addresses, files, example values."""
    info = code_info()
    for k, v in env.items():
        if known is not None and k not in known and not k.startswith("RAG_SECRET_"):
            close = sorted(x for x in known if _close(x, k))
            report(WARN, k, f"isn't read by {label}" + (f" - did you mean '{close[0]}'?" if close else " (leftover or typo?)"))
        if k in info["typed"]:
            _check_env_value(k, v, info["typed"][k])
        s = v.strip()
        if not s:
            continue
        if PLACEHOLDER_RE.search(s) or s.upper() == "CHANGE_ME":
            report(WARN, k, "still looks like the example value" + ("" if SECRET_RE.search(k) else f": {s}"))
        if k.endswith("_ENDPOINT") or (k.endswith("_URL") and s.lower().startswith(("http:", "https:"))):
            check_url(k, s)
        if re.search(r"(_PATH|_JAR|_CERT|_KEY_FILE|^TLS_KEY|_BIN)$", k) and not k.endswith("KEY_PATH_BASE"):
            check_path(k, s)


def check_tls(server, who):
    """TLS_CERT / TLS_KEY: both or neither, a cert and the key that goes with it, not expired."""
    cert, key = (server.get("TLS_CERT") or "").strip(), (server.get("TLS_KEY") or "").strip()
    if bool(cert) != bool(key):
        report(ERROR, "TLS_CERT", f"and TLS_KEY go together (or both empty for http): the {who} won't start")
        return
    if not cert or not check_files or not (Path(cert).is_file() and Path(key).is_file()):
        return   # missing files are reported by the path check
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import serialization
    except ImportError:
        return
    try:
        c = x509.load_pem_x509_certificate(Path(cert).read_bytes())
    except ValueError:
        report(ERROR, "TLS_CERT", f"isn't a PEM certificate: the {who} won't start")
        return
    try:
        k = serialization.load_pem_private_key(Path(key).read_bytes(), password=None)
    except TypeError:
        report(ERROR, "TLS_KEY", f"has a passphrase: the {who} can't open it; use an unencrypted key file")
        return
    except ValueError:
        report(ERROR, "TLS_KEY", f"isn't a PEM private key: the {who} won't start")
        return
    raw = serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    if c.public_key().public_bytes(*raw) != k.public_key().public_bytes(*raw):
        report(ERROR, "TLS_KEY", f"isn't the key for TLS_CERT: the {who} won't start")
    import datetime
    end = getattr(c, "not_valid_after_utc", None) or c.not_valid_after.replace(tzinfo=datetime.timezone.utc)
    days = (end - datetime.datetime.now(datetime.timezone.utc)).days
    if days < 0:
        report(ERROR, "TLS_CERT", f"expired on {end:%Y-%m-%d}: browsers refuse the {who}")
    elif days < 30:
        report(WARN, "TLS_CERT", f"expires on {end:%Y-%m-%d} ({days} days)")


# ── backend/.env ─────────────────────────────────────────────────────────────
def check_backend_env(cfg, dotenv, server):
    info = code_info()
    known = info["names"] if info["found"] else None
    _check_env_common(dotenv, known, "the backend")
    tenant = (server.get("AZURE_TENANT_ID") or dotenv.get("AZURE_TENANT_ID") or "").strip()
    if not tenant:
        report(ERROR, "AZURE_TENANT_ID", "isn't set: every sign-in is refused")
    else:
        for t in (x.strip() for x in tenant.split(",") if x.strip()):
            if not re.fullmatch(r"[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}", t):
                report(WARN, "AZURE_TENANT_ID", f"'{t}' isn't a tenant GUID: sign-ins from it are refused")
    dsn = (BACKEND_ENV.get("SMARTHUB_DB_DSN") or BACKEND_ENV.get("DATA_API_METADATA_DSN") or "").strip()
    if not dsn:
        report(ERROR, "SMARTHUB_DB_DSN", "isn't set: the portal database (RBAC, audit log, history...) can't be reached")
    elif "://" not in dsn and not re.search(r"\bhost=", dsn):
        report(WARN, "SMARTHUB_DB_DSN", "has no host=: it connects over the local socket")
    schema = (BACKEND_ENV.get("SMARTHUB_DB_SCHEMA") or "").strip()
    if schema and not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", schema):
        report(ERROR, "SMARTHUB_DB_SCHEMA", "must be a lowercase SQL name (a-z, 0-9, _): startup fails")
    cors = (BACKEND_ENV.get("CORS_ORIGINS") or "").strip()
    if cors and cfg and cfg.get("cors_origins"):
        report(WARN, "CORS_ORIGINS", "is ignored: dq_config.json has cors_origins, which wins")
    elif cors:
        for o in (x.strip() for x in cors.split(",") if x.strip()):
            u = urlparse(o)
            if o != "*" and (u.scheme not in ("http", "https") or not u.netloc or u.path not in ("",)):
                report(ERROR, "CORS_ORIGINS", f"'{o}' isn't an origin like https://host:port (no path, no '/' at the end)")
    if cfg:
        for env_name, (sec, key, is_list) in info["overrides"].items():
            if not BACKEND_ENV.get(env_name):
                continue
            if sec == "sqrn_write":
                sq = cfg.get("snowflake_query_runner") if isinstance(cfg.get("snowflake_query_runner"), dict) else {}
                section = next((sq[b] for b in ("sqrn_write", "write") if isinstance(sq.get(b), dict) and sq[b]), None)
            else:
                section = cfg.get(sec)
            if isinstance(section, dict) and (key in section and section[key] is not None if is_list
                                              else section.get(key) not in (None, "")):
                where = f"snowflake_query_runner.sqrn_write.{key}" if sec == "sqrn_write" else f"{sec}.{key}"
                report(WARN, env_name, f"is ignored: dq_config.json sets {where}, which wins")
        ad = cfg.get("ad_groups") if isinstance(cfg.get("ad_groups"), dict) else {}
        for role, env_name in AD_ENV.items():
            if BACKEND_ENV.get(env_name) and ad.get(role):
                report(WARN, env_name, f"is ignored: dq_config.json sets ad_groups.{role}, which wins")
        a = cfg.get("assistant") if isinstance(cfg.get("assistant"), dict) else {}
        if not (a.get("azure_endpoint") or BACKEND_ENV.get("AZURE_OPENAI_ENDPOINT")):
            report(INFO, "AZURE_OPENAI_ENDPOINT", "not set (here or in dq_config assistant): the assistant can't answer")
    for k in dotenv:
        if k in server and server[k] != dotenv[k]:
            report(WARN, k, "is also in .env.server with another value: .env.server wins (backend.sh exports it)")


def check_backend_server_env(server):
    scripts = [BACKEND / "scripts" / "backend.sh", BACKEND / "scripts" / "supervise.py"]
    names = shell_names(*scripts) | code_info()["names"]
    _check_env_common(server, names if all(p.is_file() for p in scripts) else None, "backend.sh or the backend")
    for k, (lo, hi) in int_rules(*scripts).items():
        if k in server:
            _check_env_value(k, server[k], ("int", lo, hi, True, "at startup"))
    if "START_TIMEOUT" in server and not re.fullmatch(r"\d+", server["START_TIMEOUT"].strip() or "0"):
        report(ERROR, "START_TIMEOUT", "isn't a whole number of seconds")
    check_tls(server, "backend")


# ── frontend ─────────────────────────────────────────────────────────────────
FRONTEND_ENV_FILES = (".env", ".env.local", ".env.production", ".env.production.local")   # what `vite build` reads


def frontend_names(fe):
    out = set()
    try:
        out.update(re.findall(r"%(VITE_[A-Z0-9_]+)%", (fe / "index.html").read_text(encoding="utf-8", errors="ignore")))
    except OSError:
        pass
    for p in (fe / "src").rglob("*"):
        if p.suffix in (".js", ".jsx", ".ts", ".tsx", ".mjs") and "node_modules" not in p.parts:
            try:
                out.update(re.findall(r"import\.meta\.env\.(VITE_[A-Z0-9_]+)", p.read_text(encoding="utf-8", errors="ignore")))
            except OSError:
                pass
    return out


def check_frontend_env(fe, env, files, cfg):
    known = frontend_names(fe) if (fe / "src").is_dir() else None
    for k, v in env.items():
        if not k.startswith("VITE_"):
            report(WARN, k, "isn't seen by the app: only VITE_ names reach the browser code")
            continue
        if known is not None and k not in known:
            close = sorted(x for x in known if _close(x, k))
            report(WARN, k, "isn't read by the frontend" + (f" - did you mean '{close[0]}'?" if close else " (leftover or typo?)"))
        s = v.strip()
        if s and k.endswith("_URL"):
            check_url(k, s)
            if s.endswith("/"):
                report(WARN, k, "ends with '/': calls become //api/... ; leave the '/' off")
        if s and (PLACEHOLDER_RE.search(s) or s.upper() == "CHANGE_ME"):
            report(WARN, k, f"still looks like the example value: {s}")
    if known is not None:
        for k in sorted(known):
            if k in env and env[k].strip():
                continue
            if k in ("VITE_MSAL_CLIENT_ID", "VITE_MSAL_AUTHORITY"):
                report(ERROR, k, "isn't set: sign-in can't work")
            elif k == "VITE_API_BASE_URL" and k not in env:
                report(ERROR, k, "isn't set: the pages don't know where the backend is")
    cid = (env.get("VITE_MSAL_CLIENT_ID") or "").strip()
    if cid and not re.fullmatch(r"[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}", cid):
        report(ERROR, "VITE_MSAL_CLIENT_ID", "isn't an application (client) ID GUID: sign-in fails")
    auth = (env.get("VITE_MSAL_AUTHORITY") or "").strip()
    if auth:
        m = re.match(r"https://login\.microsoftonline\.com/([^/]+)/?$", auth)
        if not m:
            report(WARN, "VITE_MSAL_AUTHORITY", "isn't like https://login.microsoftonline.com/<tenant id>")
        else:
            tenants = {t.strip().lower() for t in (BACKEND_ENV.get("AZURE_TENANT_ID") or "").split(",") if t.strip()}
            t = m.group(1).lower()
            if t in ("common", "organizations", "consumers"):
                report(WARN, "VITE_MSAL_AUTHORITY", f"is /{t}: people from other tenants get the sign-in page, then the "
                                                    "backend refuses them; use your tenant ID")
            elif tenants and re.fullmatch(r"[0-9a-f-]{36}", t) and t not in tenants:
                report(ERROR, "VITE_MSAL_AUTHORITY", f"tenant {m.group(1)} isn't in the backend's AZURE_TENANT_ID: "
                                                     "the backend refuses every sign-in")
    if "VITE_API_BASE_URL" in env and not env["VITE_API_BASE_URL"].strip():
        report(WARN, "VITE_API_BASE_URL", "is empty: API calls go to the frontend's own address, which only works "
                                          "behind a proxy that forwards them to the backend")
    rag = env.get("VITE_RAG_NATIVE_ENABLED")
    if rag is not None and rag.strip() not in ("true", "false", ""):
        report(WARN, "VITE_RAG_NATIVE_ENABLED", f"'{rag}' counts as true: only the exact text false turns it off")
    # the menus the browser shows should match what the server grants
    ad = cfg.get("ad_groups") if cfg and isinstance(cfg.get("ad_groups"), dict) else {}
    for role, env_name in AD_ENV.items():
        fe_v = (env.get("VITE_" + env_name) or "").strip()
        be_v = str(ad.get(role) or BACKEND_ENV.get(env_name) or "").strip()
        if fe_v and be_v and fe_v != be_v:
            report(WARN, "VITE_" + env_name, f"is '{fe_v}' but the backend maps {role} to '{be_v}': the page shows "
                                              "roles the server doesn't grant (or the other way round)")
    # values are baked in when the app is built
    built = fe / "dist" / "index.html"
    if built.is_file() and files:
        newest = max(files, key=lambda p: p.stat().st_mtime)
        if newest.stat().st_mtime > built.stat().st_mtime:
            report(WARN, f"(file {newest.name})", "changed after the last build: run npm run build, or the site keeps the old values")
    # the backend has to accept calls from where the frontend is served
    api = (env.get("VITE_API_BASE_URL") or "").strip()
    bserver = BACKEND_ENV
    if api and "://" in api and (BACKEND / ".env.server").is_file():
        u = urlparse(api)
        scheme = "https" if bserver.get("TLS_CERT") else "http"
        port = str(bserver.get("PORT") or "8000")
        if (u.hostname in ("localhost", "127.0.0.1") or u.port) and \
                (u.scheme != scheme or str(u.port or (443 if u.scheme == "https" else 80)) != port):
            report(WARN, "VITE_API_BASE_URL", f"is {u.scheme}://...:{u.port or ''} but backend/.env.server serves "
                                              f"{scheme} on port {port} (fine only behind a proxy)")


def check_frontend_server_env(fe, server, fenv):
    scripts = [fe / "scripts" / "frontend.sh", fe / "server.mjs"]
    names = shell_names(*scripts)
    _check_env_common({k: v for k, v in server.items() if not k.startswith("VITE_")},
                      names if all(p.is_file() for p in scripts) else None, "frontend.sh or server.mjs")
    for k, (lo, hi) in int_rules(*scripts).items():
        if k in server:
            _check_env_value(k, server[k], ("int", lo, hi, True, "at startup"))
    check_tls(server, "frontend")
    for k in server:
        if k.startswith("VITE_"):
            report(WARN, k, "does nothing here: VITE_ values are built in from frontend/.env by npm run build")
    if not (fe / "dist" / "index.html").is_file():
        report(WARN, "dist", "has no index.html: run npm run build before starting the server")
    # the backend has to allow the frontend's origin
    origins = []
    if isinstance(_dq_cfg.get("cors_origins"), list):
        origins = [o for o in _dq_cfg["cors_origins"] if isinstance(o, str)]
    elif BACKEND_ENV.get("CORS_ORIGINS"):
        origins = [o.strip() for o in BACKEND_ENV["CORS_ORIGINS"].split(",")]
    if origins and "*" not in origins:
        scheme = "https" if server.get("TLS_CERT") else "http"
        port = (server.get("PORT") or "3000").strip()
        ports = {str(urlparse(o).port or (443 if urlparse(o).scheme == "https" else 80)) for o in origins
                 if urlparse(o).scheme == scheme}
        if port not in ports:
            report(WARN, "PORT", f"the frontend serves {scheme} on port {port}, but no CORS origin is {scheme}://...:{port}: "
                                 "the browser blocks every API call (fine only if users reach it through a proxy)")


# ── data_validation_config.ini ───────────────────────────────────────────────
DV_ENVS = ("dev", "qa", "prod")
_ORACLE = {"user": "IT_CHECKS_ORACLE_USER", "password": "IT_CHECKS_ORACLE_PASSWORD", "dsn": "IT_CHECKS_ORACLE_DSN"}
DV_KEYS = {   # data_validation_connectors.py, per source: required key -> env var that can stand in for it
    "insight7": _ORACLE, "rimdocs": _ORACLE,
    "target": {"account": "IT_CHECKS_SNOWFLAKE_ACCOUNT", "user": "IT_CHECKS_SNOWFLAKE_USER",
                  "private_key_path": "IT_CHECKS_SNOWFLAKE_KEY_PATH", "role": "IT_CHECKS_SNOWFLAKE_ROLE",
                  "warehouse": "IT_CHECKS_SNOWFLAKE_WAREHOUSE"},
    "postgresql": {"host": "IT_CHECKS_PG_HOST", "user": "IT_CHECKS_PG_USER", "password": "IT_CHECKS_PG_PASSWORD"},
    "docubridge": {"host": "IT_CHECKS_DOCUBRIDGE_HOST", "user": "IT_CHECKS_DOCUBRIDGE_USER",
                   "password": "IT_CHECKS_DOCUBRIDGE_PASSWORD"},
    "denodo": {"driver_jar": "IT_CHECKS_DENODO_DRIVER_JAR", "jdbc_url": "IT_CHECKS_DENODO_URL",
               "user": "IT_CHECKS_DENODO_USER", "password": "IT_CHECKS_DENODO_PASSWORD"},
    "sqlserver": {"driver_jar": "IT_CHECKS_SQLSERVER_DRIVER_JAR", "jdbc_url": "IT_CHECKS_SQLSERVER_URL",
                  "user": "IT_CHECKS_SQLSERVER_USER", "password": "IT_CHECKS_SQLSERVER_PASSWORD"},
    "grail": {"driver_jar": "IT_CHECKS_GRAIL_DRIVER_JAR", "jdbc_url": "IT_CHECKS_GRAIL_URL",
              "user": "IT_CHECKS_GRAIL_USER", "password": "IT_CHECKS_GRAIL_PASSWORD"},
    "databricks": {"driver_jar": "IT_CHECKS_DATABRICKS_DRIVER_JAR", "jdbc_url": "IT_CHECKS_DATABRICKS_URL",
                   "token": "IT_CHECKS_DATABRICKS_TOKEN"},
}
DV_OPTIONAL = {"oracle": set(), "snowflake": {"private_key_password"},
               "postgresql": {"port", "maintenance_database", "connect_timeout", "sslmode", "sslrootcert", "sslcert", "sslkey"},
               "denodo": {"driver_class", "known_tables"}, "sqlserver": {"driver_class"}, "databricks": {"driver_class"}}
DV_KIND = {"insight7": "oracle", "rimdocs": "oracle", "snowflake": "snowflake", "target": "snowflake",
           "postgresql": "postgresql", "docubridge": "postgresql", "denodo": "denodo", "sqlserver": "sqlserver",
           "grail": "sqlserver", "databricks": "databricks"}
JDBC_PREFIX = {"denodo": "jdbc:denodo://", "sqlserver": "jdbc:sqlserver://", "grail": "jdbc:sqlserver://",
               "databricks": ("jdbc:spark://", "jdbc:databricks://")}


def check_data_validation_ini(path):
    import configparser
    parser = configparser.ConfigParser(interpolation=None)
    try:
        with open(path, encoding="utf-8") as fh:
            parser.read_file(fh)
    except (configparser.Error, UnicodeDecodeError) as e:
        report(ERROR, "(file)", f"can't be read, so the Data Validation page has no sources: {str(e).splitlines()[0]}")
        return
    except OSError as e:
        report(ERROR, "(file)", f"can't be read: {e.strerror or e}")
        return
    seen = {}
    for section in parser.sections():
        name = section.strip()
        base, env = (name.rsplit(".", 1) if "." in name else (name, "default"))
        base, env = base.strip().lower(), env.strip().lower()
        w = f"[{section}]"
        if (base, env) in seen:
            report(WARN, w, f"is the same as [{seen[(base, env)]}] (names are case-insensitive): the last one is used")
        seen[(base, env)] = section
        kind = DV_KIND.get(base)
        if kind is None:
            close = [k for k in DV_KIND if _close(k, base)]
            report(WARN, w, f"'{base}' isn't a source the page knows ({', '.join(DV_KIND)})"
                            + (f" - did you mean '{close[0]}'?" if close else ""))
            continue
        if env != "default" and env not in DV_ENVS:
            report(WARN, w, f"'{env}' isn't dev, qa or prod: this section is never used")
            continue
        sec = parser[section]
        own = {k for k in sec if k not in parser.defaults()}
        required = DV_KEYS.get(base) or DV_KEYS["target"]   # [snowflake] reads what [target] does
        for key, env_var in required.items():
            if not (sec.get(key) or "").strip() and not (BACKEND_ENV.get(env_var) or os.environ.get(env_var)):
                report(ERROR, f"{w} {key}", f"is missing or empty (and no {env_var}): this source can't connect")
        for key in own - set(required) - DV_OPTIONAL.get(kind, set()):
            close = [k for k in set(required) | DV_OPTIONAL.get(kind, set()) if _close(k, key)]
            report(WARN, f"{w} {key}", "isn't read" + (f" - did you mean '{close[0]}'?" if close else " (leftover or typo?)"))
        for key in own:
            v = (sec.get(key) or "").strip()
            if v and (v.upper() == "CHANGE_ME" or PLACEHOLDER_RE.search(v) or "/path/to/" in v):
                report(WARN, f"{w} {key}", "still has the example value" + ("" if SECRET_RE.search(key) else f": {v}"))
        if kind == "oracle":
            check_dsn(f"{w} dsn", sec.get("dsn"))
        if kind == "postgresql":
            for key in ("port", "connect_timeout"):
                if (sec.get(key) or "").strip() and not sec[key].strip().isdigit():
                    report(ERROR, f"{w} {key}", "isn't a whole number: this source can't connect")
            mode = (sec.get("sslmode") or "").strip()
            if mode and mode not in SPEC["postgres_query_runner"]["sslmode"]["choices"]:
                report(ERROR, f"{w} sslmode", f"'{mode}' isn't a Postgres sslmode: this source can't connect")
            for key in ("sslrootcert", "sslcert", "sslkey"):
                if (sec.get(key) or "").strip():
                    check_path(f"{w} {key}", sec[key].strip())
        if kind == "snowflake" and (sec.get("private_key_path") or "").strip():
            check_path(f"{w} private_key_path", sec["private_key_path"].strip())
            check_key_file(f"{w} private_key_path", sec["private_key_path"].strip(), sec.get("private_key_password"))
        if "driver_jar" in required and (sec.get("driver_jar") or "").strip():
            check_path(f"{w} driver_jar", sec["driver_jar"].strip())
        url = (sec.get("jdbc_url") or "").strip()
        prefix = JDBC_PREFIX.get(base)
        if url and prefix and not url.lower().startswith(prefix):
            report(ERROR, f"{w} jdbc_url", f"should start with {prefix if isinstance(prefix, str) else ' or '.join(prefix)}")
        if base == "databricks" and url and (sec.get("driver_class") or ""):
            want = "com.databricks.client.jdbc.Driver" if url.lower().startswith("jdbc:databricks://") else "com.simba.spark.jdbc.Driver"
            if sec["driver_class"].strip() != want:
                report(ERROR, f"{w} driver_class", f"should be {want} for this jdbc_url")


# ── ingestion_lab.yaml ───────────────────────────────────────────────────────
def check_ingestion_lab_file(path):
    """Read with the Ingestion Lab's own loader, so the rules are exactly the page's."""
    try:
        import yaml
    except ImportError:
        report(INFO, "(file)", "not checked: PyYAML isn't installed in this Python")
        return
    try:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as e:
        report(ERROR, "(file)", f"isn't valid YAML, so the Lab keeps its last good steps: {str(e).splitlines()[0]}")
        return
    data = {} if data is None else data
    if not isinstance(data, dict):
        report(ERROR, "(file)", "should hold settings at the top (servers:, steps:): the Lab keeps its last good steps")
        return
    sys.path.insert(0, str(BACKEND))
    try:
        import logging
        logging.disable(logging.CRITICAL)
        import ingestion_lab
        lab = ingestion_lab._Config()
        lab.load(data)
    except Exception as e:  # noqa: BLE001 - the Lab's module needs the backend's packages
        report(INFO, "(file)", f"YAML is fine, but the Lab's own checks didn't run here ({type(e).__name__}: "
                               f"{str(e)[:80]}); run this with the backend's Python")
        return
    finally:
        logging.disable(logging.NOTSET)
    for e in lab.errors:
        report(ERROR, "steps/servers", e)
    if not lab.steps:
        report(WARN, "steps", "none are usable: the Lab has nothing to run")


# ── Email_reports ────────────────────────────────────────────────────────────
def check_email_reports(cfg):
    er = REPO / "Email_reports"
    own = er / "dq_config.json"   # the scripts' default --config
    if own.is_file() and not (cfg and own.resolve() == Path(_dq_path).resolve()):
        global current_file
        saved, current_file = current_file, os.path.relpath(own, REPO)
        file_order.append(current_file)
        ecfg = load_json(own, own.name)
        if isinstance(ecfg, dict):
            if "business_defined_checks" not in ecfg:
                report(ERROR, "business_defined_checks", "is missing: the email reports stop at once")
            used = {"business_defined_checks": {**SNOWFLAKE_LOGIN, "rule_latest_view": S(required=True),
                                                "rule_input_table": S(required=True), "core_schema": S(),
                                                "registry_table": S()},   # what Email_*_report.py read
                    "business_defined_checks_write": SNOWFLAKE_LOGIN}
            for name, spec in used.items():
                if name in ecfg:
                    check_section(name, ecfg[name], spec, open_keys=True)
                    check_snowflake_login(name, ecfg[name])
            if cfg:
                for name in ("business_defined_checks", "business_defined_checks_write"):
                    a, b = (cfg.get(name) or {}), (ecfg.get(name) or {})
                    diff = sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k) and not k.startswith("_comment"))
                    if a and b and diff:
                        report(WARN, name, f"differs from backend/dq_config.json ({', '.join(diff[:6])}): the reports "
                                           "and the portal may read different tables")
        current_file = saved
    elif (er / "delta_wrapper.sh").is_file() and not own.is_file() and cfg and "business_defined_checks" in cfg:
        report(INFO, "Email_reports", "has no dq_config.json of its own: the wrappers run the reports without --config, "
                                      "so they stop until one is there (a copy or a link to backend/dq_config.json)")
    # the key the wrappers send has to be one the backend accepts, with runBDCOperations
    key_file = er / ".api_key"
    if key_file.is_file() and cfg is not None:
        key = key_file.read_text(encoding="utf-8", errors="ignore").replace("\r", "").replace("\n", "")
        keys = cfg.get("api_keys") if isinstance(cfg.get("api_keys"), dict) else {}
        match = [n for n, e in keys.items() if isinstance(e, dict) and e.get("key") == key]
        env_key = (BACKEND_ENV.get("SMARTHUB_API_KEY") or "").strip()
        if not match and not (not any(isinstance(e, dict) and e.get("key") for e in keys.values()) and env_key == key):
            report(ERROR, "Email_reports/.api_key", "isn't one of the backend's api_keys: the report runs get 401")
        elif match and "runBDCOperations" not in (keys[match[0]].get("permissions") or []):
            report(ERROR, "Email_reports/.api_key", f"is api_keys.{match[0]}, which lacks runBDCOperations: the report runs get 403")
    for w in ("delta_wrapper.sh", "quarterly_wrapper.sh"):
        try:
            m = re.search(r'^BACKEND_HOST="([^"]+)"', (er / w).read_text(encoding="utf-8", errors="ignore"), re.MULTILINE)
        except OSError:
            continue
        if m and BACKEND_ENV.get("PORT"):
            u = urlparse(m.group(1))
            want = ("https" if BACKEND_ENV.get("TLS_CERT") else "http", BACKEND_ENV["PORT"].strip())
            if (u.scheme, str(u.port or (443 if u.scheme == "https" else 80))) != want:
                report(WARN, f"Email_reports/{w}", f"calls {m.group(1)}, but backend/.env.server serves {want[0]} on "
                                                   f"port {want[1]}")


# ── putting it together ──────────────────────────────────────────────────────
_dq_path = ""
_dq_cfg = {}


def check_everything(dq_path, fe):
    global current_file
    dv = Path(os.environ.get("DATA_VALIDATION_CONFIG_PATH") or BACKEND / "data_validation_config.ini")
    il = Path(os.environ.get("INGESTION_LAB_CONFIG") or BACKEND / "ingestion_lab.yaml")

    def rel(p):
        return os.path.relpath(p, REPO) if str(p).startswith(str(REPO)) else str(p)

    benv_path, bsrv_path = BACKEND / ".env", BACKEND / ".env.server"
    fe_files = [fe / n for n in FRONTEND_ENV_FILES if (fe / n).is_file()] or [fe / ".env"]
    file_order.extend(rel(p) for p in (dq_path, benv_path, bsrv_path, dv, il, *fe_files, fe / ".env.server"))
    current_file = rel(benv_path)
    dotenv = read_dotenv(benv_path) if benv_path.is_file() else {}
    current_file = rel(bsrv_path)
    server = read_shell_env(bsrv_path) if bsrv_path.is_file() else {}
    BACKEND_ENV.update(dotenv)
    BACKEND_ENV.update(server)

    global _dq_path
    _dq_path = str(dq_path)
    current_file = rel(dq_path)
    cfg = load_json(dq_path, Path(dq_path).name)
    if cfg is not None:
        _dq_cfg.update(cfg)
        check(cfg)

    current_file = rel(benv_path)
    if benv_path.is_file():
        check_backend_env(cfg, dotenv, server)
    elif not (os.environ.get("AZURE_TENANT_ID") and os.environ.get("SMARTHUB_DB_DSN")):
        report(ERROR, "(file)", "not found: AZURE_TENANT_ID and SMARTHUB_DB_DSN have to come from somewhere "
                                "(fine only if the server's environment sets them)")
    current_file = rel(bsrv_path)
    if bsrv_path.is_file():
        check_backend_server_env(server)
    elif (REPO / "start_backend.sh").is_file():
        report(ERROR, "(file)", "not found, and start_backend.sh refuses to start without it")
    else:
        report(INFO, "(file)", "not found: backend.sh uses its defaults (port 8000, http); only needed on the Linux server")

    if BACKEND_ENV.get("DATA_VALIDATION_CONFIG_PATH") and not os.environ.get("DATA_VALIDATION_CONFIG_PATH"):
        dv = Path(BACKEND_ENV["DATA_VALIDATION_CONFIG_PATH"])
        file_order.insert(3, rel(dv))
    current_file = rel(dv)
    if dv.is_file():
        check_data_validation_ini(dv)
    else:
        report(INFO, "(file)", "not found: the Data Validation page has no sources")

    if BACKEND_ENV.get("INGESTION_LAB_CONFIG") and not os.environ.get("INGESTION_LAB_CONFIG"):
        il = Path(BACKEND_ENV["INGESTION_LAB_CONFIG"])
        file_order.insert(4, rel(il))
    current_file = rel(il)
    if il.is_file():
        check_ingestion_lab_file(il)
    elif not (cfg or {}).get("ingestion_lab"):
        report(INFO, "(file)", "not found: the Ingestion Lab has no steps")

    current_file = "Email_reports"
    file_order.append(current_file)
    check_email_reports(cfg)

    current_file = rel(fe)
    if not (fe / "package.json").is_file():
        report(INFO, "(folder)", "not found: frontend not checked (use --frontend PATH)")
        return cfg
    files = [fe / n for n in FRONTEND_ENV_FILES if (fe / n).is_file()]
    fenv = {}
    for p in files:   # later files win, as in Vite
        current_file = rel(p)
        fenv.update(read_dotenv(p, vite=True))
    current_file = rel(fe / ".env")
    if files:
        check_frontend_env(fe, fenv, files, cfg)
    else:
        report(ERROR, "(file)", "no .env (or .env.local / .env.production): the built site has no backend address or sign-in settings")
    fsrv = fe / ".env.server"
    current_file = rel(fsrv)
    if fsrv.is_file():
        check_frontend_server_env(fe, read_shell_env(fsrv), fenv)
    elif (REPO / "start_frontend.sh").is_file():
        report(ERROR, "(file)", "not found, and start_frontend.sh refuses to start without it")
    else:
        report(INFO, "(file)", "not found: frontend.sh uses its defaults (port 3000, http); only needed on the Linux server")
    return cfg


def main():
    global check_files
    ap = argparse.ArgumentParser(description="Check SmartHub's config files for missing, wrong and unused settings.")
    ap.add_argument("path", nargs="?", default=str(BACKEND / "dq_config.json"), help="dq_config.json to check")
    ap.add_argument("--frontend", default=str(REPO / "frontend"), help="the frontend folder (default: next to backend)")
    ap.add_argument("--no-files", action="store_true", help="don't check that files and folders exist, or open key files")
    ap.add_argument("--quiet", "-q", action="store_true", help="errors and warnings only")
    args = ap.parse_args()
    check_files = not args.no_files

    cfg = check_everything(Path(args.path).resolve(), Path(args.frontend).resolve())

    order = {ERROR: 0, WARN: 1, INFO: 2}
    shown = [f for f in findings if not (args.quiet and f[0] == INFO)]
    unique = list(dict.fromkeys(shown))   # same finding twice (a spec and a cross-check): keep one
    files = list(dict.fromkeys(file_order + [f[3] for f in findings]))
    print("Checked:" + ("" if check_files else " (files not checked)"))
    for name in files:
        mine = sorted((f for f in unique if f[3] == name), key=lambda f: (order[f[0]], f[1]))
        if not mine:
            if (REPO / name).exists() or Path(name).exists():
                print(f"\n{name}: OK")
            continue
        print(f"\n{name}")
        for level, where, msg, _ in mine:
            print(f"  {level:<5}  {where}: {msg}")
    n = {lvl: sum(1 for f in unique if f[0] == lvl) for lvl in order}
    print(f"\n{n[ERROR]} error(s), {n[WARN]} warning(s)" + ("" if args.quiet else f", {n[INFO]} note(s)"))
    if cfg is None:
        return 2
    return 1 if n[ERROR] else 0


if __name__ == "__main__":
    sys.exit(main())