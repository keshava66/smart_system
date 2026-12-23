"""Centralised StreamSets ingestion validator: pick a pipeline -> extract it -> validate source vs Snowflake ->
show the result, and optionally append the report to Snowflake so the IT Checks page shows it.

Sources: Oracle, MariaDB/MySQL and SQL Server (from the pipeline's JDBC URL or origin type), read by JDBC Multitable /
Query, SQL Server CDC / Change Tracking, Oracle CDC or MySQL binlog origins. Target: Snowflake.
The pipeline's processors are read too (pipeline_transforms.py): differences they cause on purpose - columns added,
removed or renamed, values rewritten, rows filtered - are reported as expected instead of as problems.
Reads only, on source and target. The one write is opt-in ("Write to Snowflake"): CREATE TABLE IF NOT EXISTS
+ a single INSERT into the table the IT Checks page reads (dq_config.json snowflake database.schema.table_name;
without one, {snowflake_save.database}.{core_schema}.DQ_IT_VALIDATION_REPORT) - no updates, no deletes.

This one file is both:
  - the FastAPI router (imported by app.py)
  - the validation runner (the router starts it as `python pipeline_validation.py --script ... --output ...`)
The runner part sits at the top with stdlib imports only and exits before the web imports,
so the validation Python (scripts.python_path) doesn't need fastapi installed.
"""
import argparse
import importlib.util
import json
import os
import re
import sys
import time
import traceback
from datetime import datetime


# ═══════════════════════════════════════════════════════════════════════════════
# Sources beyond Oracle (MariaDB / MySQL, SQL Server) and table discovery: one copy, in
# DQ_IT_Validation/source_connectors.py, which the IT Checks run uses as well.
# ═══════════════════════════════════════════════════════════════════════════════
# app.py puts it_validation.script_path's folder on sys.path first; the repo's own folder is the fallback.
_IT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "DQ_IT_Validation")
if _IT_DIR not in sys.path:
    sys.path.append(_IT_DIR)
from source_connectors import (LABELS, SUPPORTED, driver_kind, origin_family, FAMILY_KIND,  # noqa: E402
                               FAMILY_LABEL, source_stage, normalize_origin, sqlserver_connector,
                               _mariadb_connector, _source_of, _shared_connection, _prepare, _follow_table_switch,
                               prepare_sqlserver, prepare_mariadb, parse_sqlserver_url, sqlserver_settings,
                               sqlserver_databases, mariadb_settings)
import pipeline_transforms as ptx  # noqa: E402


# ═══════════════════════════════════════════════════════════════════════════════
# Runner: validate an extracted report with Src_to_Trgt_Validation_Script, no Snowflake save
# ═══════════════════════════════════════════════════════════════════════════════
_ORACLE_WORD = re.compile(r"\bOracle\b")


def _neutral(obj):
    """For this page: any leftover 'oracle' key or the word 'Oracle' in the script's text becomes 'source' /
    'Source', since the source may be MariaDB. The report fields themselves are already source_*."""
    if isinstance(obj, dict):
        own = obj.get("_own_error")   # our own messages say "Oracle" on purpose; only the script's get renamed
        keep = lambda k: (own and k in ("error", "problems")) or k in ("type", "source_type")   # "Oracle" here names the database
        return {k.replace("oracle", "source"): (x if keep(k) else _neutral(x))
                for k, x in obj.items() if k != "_own_error"}
    if isinstance(obj, list):
        return [_neutral(x) for x in obj]
    return _ORACLE_WORD.sub("Source", obj) if isinstance(obj, str) else obj


def _oracle_dsn(conn: str):
    """What a user types for Oracle -> an oracledb DSN. Accepts host:port/service, host:port:SID,
    jdbc:oracle:thin:@... (any of those) or a full (DESCRIPTION=...). None if it isn't an Oracle connection."""
    c = (conn or "").strip()
    if c.lower().startswith("jdbc:"):
        if not c.lower().startswith("jdbc:oracle:"):
            return None
        c = c.split("@", 1)[1] if "@" in c else ""
    c = c.lstrip("/")
    sid = re.fullmatch(r"([^:/()\s]+):(\d+):([\w$#.]+)", c)
    if sid:   # SID form isn't valid easy-connect syntax
        return f"(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST={sid[1]})(PORT={sid[2]}))(CONNECT_DATA=(SID={sid[3]})))"
    return c or None


def _with_source(config, kind, src):
    """Swap the config's source login for the one the user typed or captured (this run only). Returns (config, error)."""
    conn = (src.get("connection") or "").strip()
    if kind == "oracle":
        dsn = _oracle_dsn(conn) if conn else (config.get("oracle") or {}).get("dsn")
        if not dsn:
            return config, ("Enter the Oracle connection (host:port/service, host:port:SID or jdbc:oracle:thin:@...)"
                            if not conn else "That connection isn't an Oracle one, this pipeline's source is Oracle")
        return {**config, "oracle": {"username": src["user"], "password": src["password"], "dsn": dsn}}, None
    if kind == "sqlserver":
        m = {**(config.get("sqlserver") or {}), "user": src["user"], "password": src["password"]}
        if conn:
            if driver_kind(conn) != "sqlserver":
                return config, "That connection isn't a SQL Server one, use jdbc:sqlserver://host:1433;databaseName=DB"
            m["jdbc_url"] = conn
            for k in ("host", "port", "instance", "database", "domain"):
                m.pop(k, None)   # the typed URL decides; a domain in it (domain=NA) still applies
        return {**config, "sqlserver": m}, None
    m = {**(config.get("mariadb") or {}), "user": src["user"], "password": src["password"]}
    if conn:
        if not re.match(r"jdbc:(mariadb|mysql)://", conn, re.I):
            return config, "That connection isn't a MariaDB one, use jdbc:mariadb://host:3306/database"
        m["jdbc_url"] = conn
        m.pop("host", None), m.pop("port", None)
    return {**config, "mariadb": m}, None


def _kind_for(pipeline, config, source):
    """Which database the source is: the pipeline's URL, else its origin type (CDC origins name it), else the
    connection typed/captured for this run, else the one source section the validation config has."""
    kind, url, user = _source_of(pipeline)
    s = source_stage(pipeline)
    if s and _shared_connection(s.get("configuration") or {}):
        print("ℹ️  The source uses a shared StreamSets connection, its URL isn't in the pipeline, so the connection "
              "comes from the validation config (or the one entered / captured for this run)")
    typed = driver_kind((source or {}).get("connection", ""))
    if not url and typed:
        kind = typed
    if not kind:
        have = [k for k in SUPPORTED if k in config]
        kind = have[0] if len(have) == 1 else "oracle"   # several or none: the original Oracle behaviour
    return kind, url, user


def _setup(v, pipeline, config, index, conns, source=None):
    """Everything before the comparison: which source, which login, which tables. Shared by the review (--plan)
    and the validation, so what the user confirms is exactly what gets validated.
    conns: {'oracle': cls, 'mariadb': cls, 'sqlserver': cls}.
    Returns {"error": result} or {"p": prepared pipeline, "cfg": config to validate with, "label": "Oracle"/...}."""
    pipeline = normalize_origin(pipeline)   # CDC / CT / binlog table settings -> tables discovered from the source
    kind, url, report_user = _kind_for(pipeline, config, source)
    label = LABELS.get(kind, kind)
    fail = lambda msg, st: (print(f"❌ {msg}"), {"error": {"pipeline_name": pipeline.get("pipeline_name"), "pipeline_number": index,
                                                           "status": "ERROR", "error": msg, "validation_results": None,
                                                           "source_type": st, "_own_error": True}})[1]
    if kind not in SUPPORTED:
        return fail(f"Source '{kind}' isn't supported yet, only Oracle, MariaDB/MySQL and SQL Server sources can be validated", kind)
    s = source_stage(pipeline)
    fam = origin_family((s or {}).get("type"))
    if fam not in ("multitable", "query", "other"):
        print(f"ℹ️  Origin: {FAMILY_LABEL[fam]}")
    if source:
        config, err = _with_source(config, kind, source)
        if err:
            return fail(err, label)
        typed = (source.get("connection") or "").strip()
        if kind == "sqlserver" and typed and parse_sqlserver_url(typed).get("database"):
            url = typed   # a database typed for this run beats the pipeline's own
        print(f"🔑 Using the source login entered for this run ({source['user']})")
    if kind == "oracle":
        v.OracleConnector = conns["oracle"]
        if not (config.get("oracle") or {}).get("password"):
            return fail("Source is Oracle but there's no Oracle login, the validation config has no 'oracle' section", label)
        p = _prepare(_follow_table_switch(_prepare(pipeline, None), conns["oracle"], config.get("oracle")), None)
        return {"p": p, "cfg": config, "label": label}

    prepare, hint = ((prepare_sqlserver, " - or pick the LIFT option, or enter / capture the login") if kind == "sqlserver"
                     else (prepare_mariadb, " - or pick the MariaDB option"))
    r = prepare(pipeline, config, url, report_user, conns[kind], hint)
    if "error" in r:
        return fail(r["error"], label)
    v.OracleConnector = r["cls"]
    return {"p": r["p"], "cfg": r["cfg"], "label": label}


def _validate(v, pipeline, config, index, conns, source=None):
    st = _setup(v, pipeline, config, index, conns, source)
    if "error" in st:
        return st["error"]
    tx = ptx.analyze(st["p"])
    ptx.use_renames(v, tx)   # columns a Field Renamer renamed are compared under their Snowflake name
    for line in ptx.describe(tx):
        print(f"🔧 {line}")
    try:
        result = v.validate_single_pipeline(st["p"], st["cfg"], index)
    finally:
        ptx.use_renames(v, None)
    result["source_type"] = st["label"]
    return ptx.apply(result, tx)


def _first_role(role):
    return role[0] if isinstance(role, list) and role else role


def _plan(v, pipeline, config, index, conns, source=None):
    """What a validation would compare, for the user to confirm: source and Snowflake details, both logins tested,
    and every source table with the Snowflake table it's checked against. Reads only."""
    name = pipeline.get("pipeline_name")
    st = _setup(v, pipeline, config, index, conns, source)
    if "error" in st:
        return {"pipeline_name": name, "ok": False, "error": st["error"]["error"], "problems": [st["error"]["error"]],
                "source_type": st["error"]["source_type"], "_own_error": True}
    p, cfg, label = st["p"], st["cfg"], st["label"]
    cl = v.ConfigLoader(p)
    fmt = cl.get_format_type()
    ora, sfc = cfg.get("oracle") or {}, cfg.get("snowflake") or {}
    sf_report = cl.get_snowflake_config()
    sf_schema, prefix = cl.get_snowflake_schema_and_prefix()
    sf_db = sf_report.get("database") or sfc.get("database")
    schema = cl.get_oracle_schema()
    unread = v.unread_parameters(p, source_schema=schema, Snowflake_database=sf_db, Snowflake_schema=sf_schema)
    if unread:   # a ${PARAMETER} isn't a name to look for
        print(f"❌ {unread}")
        return {"pipeline_name": name, "ok": False, "error": unread, "problems": [unread], "source_type": label, "_own_error": True}
    plan = {"pipeline_name": name, "ok": True, "format": fmt, "excluded_columns": (cfg.get("validation") or {}).get("excluded_columns") or [],
            "source": {"type": label, "connection": ora.get("dsn"), "user": ora.get("username"), "schema": schema},
            "transformations": ptx.describe_steps(ptx.analyze(p)),
            "target": {"account": sfc.get("account"), "user": sfc.get("user"), "role": _first_role(sfc.get("role")),
                       "roles": sfc.get("role") if isinstance(sfc.get("role"), list) else None, "warehouse": sfc.get("warehouse"),
                       "database": sf_db, "schema": sf_schema, "login": "user/password" if sfc.get("private_key_path") == PASSWORD_LOGIN else "key-pair"}}

    so = getattr(v.OracleConnector, "opts", None) if label == "SQL Server" else None
    if so:
        plan["source"]["connection"] = f"{ora.get('dsn')}/{so.get('database') or ''}"
        plan["source"]["user"] = v.OracleConnector(ora.get("username"), "", "", "")._login_name()
    # test both logins (connect + disconnect, nothing else)
    src = v.OracleConnector(ora.get("username"), ora.get("password"), ora.get("dsn"), schema or "")
    plan["source"]["login_ok"] = bool(src.connect())
    tgt = v.SnowflakeConnector(sfc.get("account"), sfc.get("user"), sfc.get("private_key_path"), sfc.get("private_key_password"),
                               plan["target"]["role"], sfc.get("warehouse"), sf_db, sf_schema)
    plan["target"]["login_ok"] = bool(tgt.connect())
    try:
        if fmt == "query_based":
            plan["query"] = cl.get_sql_query()
            plan["tables"] = [{"source": cl.get_oracle_table_from_query() or "(query)", "target": cl.get_snowflake_target_table()}]
        else:
            tables = cl.get_table_list()
            if not tables and getattr(cl, "table_pattern", "") == "%" and plan["source"]["login_ok"]:
                tables = src.get_all_tables()   # same as the script: empty list + '%' = every table in the schema
            use_prefix = cl.should_use_prefix()
            mapping = cl.create_table_mapping(tables) if cl.has_explicit_snowflake_list() and not use_prefix else {}
            home = so.get("database") if so else None
            plan["tables"] = [{"source": t, "target": mapping.get(t) or (f"{prefix or ''}{t}" if use_prefix else t),
                               # a Lift table read from another database than the pipeline's (sqlserver.databases)
                               **({"database": d} if (d := v.table_home(v.OracleConnector, t, home)) else {})}
                              for t in tables]
    finally:
        src.disconnect()
        tgt.disconnect()
    # every check a run depends on; each failure is listed so the page (and Auto mode) can say exactly why it stopped
    problems = []
    if not plan["source"]["login_ok"]:
        problems.append(f"Source login failed ({plan['source']['type']}, user {plan['source']['user']}), see the log")
    if not plan["target"]["login_ok"]:
        problems.append(f"Snowflake login failed (user {plan['target']['user']}, role {plan['target']['role']}), see the log")
    if not plan["target"]["database"] or not plan["target"]["schema"]:
        problems.append("The pipeline doesn't say which Snowflake database/schema it loads")
    if not plan["tables"]:
        problems.append("No tables to validate were found")
    unnamed = [t["source"] for t in plan["tables"] if not t["target"]]
    if unnamed:
        problems.append(f"{len(unnamed)} table(s) have no Snowflake table name: {', '.join(unnamed[:5])}{' ...' if len(unnamed) > 5 else ''}")
    plan["ok"] = not problems
    plan["problems"] = problems
    plan["_own_error"] = True   # every message in a plan is ours
    if problems:
        plan["error"] = problems[0] if len(problems) == 1 else f"{len(problems)} problems, see below"
    return plan


REPORT_TABLE = "DQ_IT_VALIDATION_REPORT"   # CORE table when dq_config.json names no IT Checks table


def _core_table(save: dict, report_table: str = None) -> str:
    """Where 'Write to Snowflake' appends: the table the IT Checks page reads (dq_config.json 'snowflake'),
    else <snowflake_save.database>.<core_schema>.DQ_IT_VALIDATION_REPORT. The write runs in the worker
    process, which gets the IT Checks table on its command line (report_table); the server passes its own."""
    return report_table or f"{save['database']}.{save['core_schema']}.{REPORT_TABLE}"
PASSWORD_LOGIN = "<password-login>"         # in private_key_path: sign in to Snowflake with user/password instead


def _allow_password_login(v):
    """The script only knows key-pair sign-in. A Snowflake login captured from a pipeline is user/password, so
    connectors whose key path is PASSWORD_LOGIN sign in with the password (kept in private_key_password, which
    the script already leaves out of every log)."""
    key_pair = v.SnowflakeConnector.connect

    def connect(self):
        if self.private_key_path != PASSWORD_LOGIN:
            return key_pair(self)
        try:
            self.conn = v.snowflake.connector.connect(user=self.user, account=self.account, password=self.private_key_password,
                                                      warehouse=self.warehouse, database=self.database, schema=self.schema,
                                                      role=self.role)
            self.last_activity = time.time()
            return True
        except Exception as e:
            v.log_detailed_error("Snowflake Connection Failed", e, {"Account": self.account, "User": self.user, "Role": self.role,
                                                                    "Warehouse": self.warehouse, "Login": "user/password"})
            return False
    v.SnowflakeConnector.connect = connect


def _consolidated(v, results, seconds):
    """Same report shape save_report_to_snowflake() writes, so the IT Checks page reads it unchanged."""
    ok = [r for r in results if r.get("status") == "SUCCESS" and r.get("validation_results")]
    total = lambda key: sum(r["validation_results"]["summary"].get(key, 0) for r in ok)
    return {
        "report_metadata": {"generated_timestamp": datetime.now(v.EASTERN).isoformat(), "total_pipelines": len(results),
                            "total_execution_time": round(seconds, 2), "source_report": None,
                            # Pipeline Studio extracts the pipeline from StreamSets for each review
                            "pipeline_source": {"kind": "streamsets", "selection": "Pipeline Studio",
                                                "matched": len(results), "extracted": len(results),
                                                "pipelines": [{"id": r.get("pipeline_id"), "name": r.get("pipeline_name")} for r in results],
                                                "not_extracted": []},
                            "generated_by": "pipeline_validation"},
        "overall_summary": {"successful_pipelines": len(ok), "failed_pipelines": len(results) - len(ok),
                            "total_tables_validated": total("total_validations"), "total_passed": total("passed"),
                            "total_critical": total("critical"), "total_warnings": total("warnings"), "total_errors": total("errors"),
                            "total_not_found": total("not_found"), "total_faulty": total("faulty")},
        "pipeline_results": results,
        "faulty_tables_summary": [{"pipeline_name": r["pipeline_name"], "pipeline_number": r.get("pipeline_number"),
                                   "faulty_tables": r["validation_results"]["faulty_tables"]}
                                  for r in ok if r["validation_results"].get("faulty_tables")],
    }


def _write_report(v, config, results, database_name, seconds, report_table=None):
    """Append one report row to CORE for the IT Checks page. Append-only: CREATE TABLE IF NOT EXISTS + one INSERT.
    No STG copy and no trimming (the scheduled IT run still trims its own database as before)."""
    ok = [r for r in results if r.get("status") == "SUCCESS" and r.get("validation_results")]
    if not ok:
        return {"written": False, "reason": "Nothing to write, validation didn't complete for any pipeline"}
    sf = v.load_snowflake_save_config(config)   # raises with the missing key's name
    if report_table and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){2}", report_table):
        return {"written": False, "reason": f"'{report_table}' isn't a database.schema.table name (dq_config.json snowflake)"}
    table = _core_table(sf, report_table)
    report = _consolidated(v, ok, seconds)
    load_date = datetime.now(v.EASTERN).strftime("%Y-%m-%d %H:%M:%S.%f")   # Eastern, like the script
    conn = v.create_snowflake_connection(sf)
    try:
        cur = conn.cursor()
        cur.execute(f"""CREATE TABLE IF NOT EXISTS {table} (
                            report_data VARIANT NOT NULL, run_timestamp TIMESTAMP_NTZ NOT NULL,
                            load_date TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP(), database VARCHAR(255))""")
        cur.execute(f"""INSERT INTO {table} (report_data, run_timestamp, load_date, database)
                        SELECT PARSE_JSON(%s), TO_TIMESTAMP_NTZ(%s), TO_TIMESTAMP_NTZ(%s), %s""",
                    (json.dumps(report, default=str), report["report_metadata"]["generated_timestamp"], load_date, database_name))
        if cur.rowcount != 1:
            raise RuntimeError(f"Snowflake reported {cur.rowcount} rows inserted, expected 1")
        cur.close()
    finally:
        conn.close()
    print(f"✅ Written to {table} (database '{database_name}', load_date {load_date}) - IT Checks will show it")
    return {"written": True, "table": table, "database": database_name, "load_date": load_date,
            "pipelines": [r["pipeline_name"] for r in ok]}


def _runner_main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", required=True)
    ap.add_argument("--config", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--write", action="store_true", help="append the report to Snowflake CORE for IT Checks")
    ap.add_argument("--database-name", default="", help="'database' column value (IT Checks groups by it)")
    ap.add_argument("--core-table", default="", help="database.schema.table the IT Checks page reads; written to")
    ap.add_argument("--overrides", help="JSON file with the logins typed for this run; read once, then deleted")
    ap.add_argument("--plan", action="store_true", help="don't validate: work out and test what would be compared")
    a = ap.parse_args()
    overrides = {}
    if a.overrides:
        try:
            with open(a.overrides, encoding="utf-8") as f:
                overrides = json.load(f)
        finally:
            os.remove(a.overrides)   # secrets live on disk only until this process has them
    started = time.time()

    sys.path.insert(0, os.path.dirname(os.path.abspath(a.script)))
    spec = importlib.util.spec_from_file_location("src_to_trgt", a.script)
    v = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(v)   # the script has a __main__ guard, so nothing runs on import
    _print = v.print_safe   # script logs say "Oracle"; the page says "Source"
    v.print_safe = lambda *xs, **kw: _print(*(_ORACLE_WORD.sub("Source", str(x)) for x in xs), **kw)

    config = v.load_config_file(a.config)
    pipelines = v.load_pipeline_report(a.report)
    if not pipelines:
        print("❌ Extracted report has no pipelines")
        return 1

    # ponytail: one at a time (connector swap is module-wide); the page sends one pipeline
    # a Snowflake login typed for this run is for reading only; writing below keeps the config's snowflake_save
    read_config = config
    t = overrides.get("target")
    if t:
        if "password" in t:   # captured from the pipeline: user/password
            _allow_password_login(v)
            t = {**{k: val for k, val in t.items() if k != "password"}, "private_key_path": PASSWORD_LOGIN, "private_key_password": t["password"]}
        read_config = {**config, "snowflake": {**(config.get("snowflake") or {}), **t}}
        print(f"🔑 Using a Snowflake login for this run ({t['user']}, role {read_config['snowflake'].get('role') or '?'})")
    conns = {"oracle": v.OracleConnector, "mariadb": _mariadb_connector(v), "sqlserver": sqlserver_connector(v)}
    if a.plan:
        plans = _neutral([_plan(v, p, read_config, i, conns, overrides.get("source")) for i, p in enumerate(pipelines, 1)])
        tmp = a.output + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"plan": plans}, f, default=str)
        os.replace(tmp, a.output)
        print(f"✅ Review ready for {len(plans)} pipeline(s)")
        return 0
    raw = [_validate(v, p, read_config, i, conns, overrides.get("source")) for i, p in enumerate(pipelines, 1)]
    print(f"✅ Validation finished for {len(raw)} pipeline(s)")

    write = None
    if a.write:
        # the saved report keeps the script's field names (source_*, as the IT Checks page reads them)
        try:
            write = _write_report(v, config, raw, a.database_name or None, time.time() - started, a.core_table or None)
        except Exception as e:   # validation results still go back to the page
            print(f"❌ Couldn't write to Snowflake: {type(e).__name__}: {e}")
            write = {"written": False, "reason": f"{type(e).__name__}: {e}"}
        if not write["written"]:
            print(f"⚠️  Not written to Snowflake: {write['reason']}")

    tmp = a.output + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"results": _neutral(raw), "write": write}, f, default=str)
    os.replace(tmp, a.output)
    return 0


if __name__ == "__main__":
    _code = 1
    try:
        _code = _runner_main()
    except SystemExit as e:   # the script calls sys.exit on bad config
        _code = e.code if isinstance(e.code, int) else 1
    except Exception as e:
        print(f"❌ {type(e).__name__}: {e}")
        traceback.print_exc()
    sys.stdout.flush()
    # hard exit like the original script: timed-out query threads would keep the process alive
    os._exit(_code)


# ═══════════════════════════════════════════════════════════════════════════════
# API (imported by app.py)
# ═══════════════════════════════════════════════════════════════════════════════
import asyncio
import logging
import shutil
import subprocess
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional

import secrets
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from audit import write_audit_event
from auth import require_permission
import pipeline_runs as pr            # runs live in the portal database, so they outlive the browser tab and the session
import streamsets_extractor as ssx   # reuse its Control Hub client + extractor settings, no edits there

logger = logging.getLogger(__name__)

pipeline_validation_router = APIRouter(prefix="/api/pipeline-validation", tags=["Pipeline Validation (sandbox)"])

RUNNER = os.path.abspath(__file__)
# which validation config to use (it_validation.<id>.config_path), the same ones IT Checks runs with:
# haq = a config with a 'mariadb' section, lift = one with a 'sqlserver' section
DBS = {"insight7": "Insight7", "rimdocs": "RIMDocs", "haq": "MariaDB", "lift": "LIFT"}
HEARTBEAT = 15

_it: Dict[str, Any] = {}
_scripts: Dict[str, Any] = {}
_runs = threading.BoundedSemaphore(2)   # ponytail: 2 runs per server, raise it if Oracle/Snowflake can take more
# One run per pipeline across every server. The pv_runs table (pipeline_runs.py) holds that, not this process.
REVIEW_TTL = 30 * 60     # a review that checked out waits this long for "Confirm & validate"
_live_work: set = set()  # pv_ folders runs on this server are using right now
_TASKS: set = set()      # strong refs, so running runs aren't garbage-collected
SAVE_KEYS = ("account", "user", "private_key_path", "private_key_password", "role", "warehouse", "database", "stg_schema", "core_schema")   # what the script's load_snowflake_save_config requires


def set_pipeline_validation_dependencies(it_validation: Optional[Dict[str, Any]], scripts: Optional[Dict[str, Any]],
                                         report_connect=None, report_table: Optional[str] = None):
    """report_connect / report_table: how to read the IT Checks report table (History tab and last results)."""
    global _it, _scripts, _report_connect, _report_table
    _it = dict(it_validation or {})
    _scripts = dict(scripts or {})
    _report_connect, _report_table = report_connect, report_table
    _latest_cache.clear()
    _purge_orphans()   # tidy anything a previous server process left behind


def _sse(ev: Dict[str, Any]) -> str:
    return f"data: {json.dumps(ev, default=str, ensure_ascii=False)}\n\n"


def _validation_settings(db: str) -> Dict[str, Any]:
    if db not in DBS:
        raise HTTPException(400, f"db must be one of: {', '.join(DBS)}")
    script = _it.get("script_path")
    config = (_it.get(db) or {}).get("config_path")
    if not script or not config:
        raise HTTPException(503, f"Set it_validation.script_path and it_validation.{db}.config_path in dq_config.json")
    for p in (script, config):
        if not os.path.isfile(p):
            raise HTTPException(503, f"Not found on server: {p}")
    return {"script": script, "config": config,
            "python": _scripts.get("python_path") or sys.executable,
            "timeout": int(_it.get("run_timeout_seconds") or 3600)}


def _write_target(db: str, config_path: str) -> Dict[str, Any]:
    """Where 'Write to Snowflake' would append, read from the validation config's snowflake_save section
    (the same one the scheduled IT run writes with). Only names go to the browser, never credentials."""
    try:
        with open(config_path, encoding="utf-8-sig") as f:
            cfg = json.load(f)
    except (OSError, ValueError) as e:
        return {"can_write": False, "write_reason": f"Validation config can't be read: {e}"}
    save = cfg.get("snowflake_save") or {}
    missing = [k for k in SAVE_KEYS if not save.get(k)]
    if missing:
        return {"can_write": False, "write_reason": f"Add snowflake_save ({', '.join(missing)}) to the validation config to enable writing"}
    return {"can_write": True, "write_reason": None,
            "table": _core_table(save, _report_table),
            "database_name": (cfg.get("validation") or {}).get("database_name") or DBS[db]}


@pipeline_validation_router.get("/setup")
def setup(auth: dict = Depends(require_permission("runITChecks"))):
    """Is everything configured? The page shows the reasons if not."""
    dbs = []
    for k, label in DBS.items():
        try:
            val = _validation_settings(k)
            dbs.append({"id": k, "label": label, "ready": True, "reason": None, **_write_target(k, val["config"])})
        except HTTPException as e:
            dbs.append({"id": k, "label": label, "ready": False, "reason": e.detail, "can_write": False, "write_reason": e.detail})
    return {"extractor": ssx._extractor_status(ssx._settings()), "databases": dbs, "can_capture": _can_capture(auth)}


def _audit_sync(action: str, user: str, target: str, details: str):
    try:
        write_audit_event(action=action, performed_by=user, target=target, details=details)
    except Exception:   # noqa: BLE001 - a run must not fail because the audit DB hiccuped; it's still in the app log
        logger.exception("Couldn't write audit event %s for %s", action, target)


async def _audit(action: str, user: str, target: str, details: str):
    await asyncio.to_thread(_audit_sync, action, user, target, details)


# ── past validations, read from the table the IT Checks page reads (scheduled runs and this page's writes) ──
_report_connect = None
_report_table: Optional[str] = None
LATEST_DAYS = 90          # "last result" badges only look this far back
LATEST_TTL = 5 * 60       # ...and are cached this long; a write from this page clears it
_latest_cache: Dict[str, Any] = {}


def _overall(status: Optional[str], summary: Dict[str, Any]) -> str:
    """One word for a pipeline's run, worst first - the same order the IT Checks badges use."""
    if status and status != "SUCCESS":
        return "ERROR"
    for key, word in (("critical", "CRITICAL"), ("errors", "ERROR"), ("faulty", "FAULTY"), ("warnings", "WARNING"),
                      ("not_found", "TABLE_NOT_FOUND")):
        if summary.get(key):
            return word
    return "PASSED"


def _variant(v) -> Dict[str, Any]:
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            return {}
    return v if isinstance(v, dict) else {}


def _report_rows(sql: str, args: tuple) -> list:
    if not _report_connect or not _report_table:
        raise HTTPException(503, "The IT Checks report table isn't configured (snowflake section in dq_config.json)")
    conn = _report_connect()
    try:
        cur = conn.cursor()
        cur.execute(sql.format(table=_report_table), args)
        return cur.fetchall()
    finally:
        conn.close()


@pipeline_validation_router.get("/history")
def history(pipeline_name: str = Query(..., min_length=1, max_length=400), limit: int = Query(25, ge=1, le=100),
            auth: dict = Depends(require_permission("viewITChecks"))):
    """Every stored validation of one pipeline, newest first."""
    rows = _report_rows("""
        SELECT r.load_date, r.run_timestamp, r.database, r.report_data:report_metadata:generated_by::string,
               p.value:status::string, p.value:validation_results:summary, p.value:error::string
        FROM {table} r, LATERAL FLATTEN(input => r.report_data:pipeline_results) p
        WHERE p.value:pipeline_name::string = %s
        ORDER BY r.load_date DESC
        LIMIT %s""", (pipeline_name, limit))
    fmt = lambda d: d.strftime("%Y-%m-%d %H:%M:%S.%f")[:23] if d else None
    runs = []
    for load_date, run_ts, database, by, status, summary, error in rows:
        sm = _variant(summary)
        runs.append({"load_date": fmt(load_date), "run_timestamp": fmt(run_ts), "database": database,
                     "source": "page" if by == "pipeline_validation" else "scheduled", "status": _overall(status, sm),
                     "tables": sm.get("total_validations", 0), "passed": sm.get("passed", 0), "error": error})
    return {"runs": runs}


@pipeline_validation_router.get("/latest")
def latest(auth: dict = Depends(require_permission("viewITChecks"))):
    """Newest result per pipeline name (last LATEST_DAYS days) for the badges in the pipeline list."""
    hit = _latest_cache.get("v")
    if hit and time.time() - hit[0] < LATEST_TTL:
        return hit[1]
    rows = _report_rows("""
        SELECT p.value:pipeline_name::string, r.load_date, p.value:status::string, p.value:validation_results:summary
        FROM {table} r, LATERAL FLATTEN(input => r.report_data:pipeline_results) p
        WHERE r.load_date >= DATEADD(day, -%s, CURRENT_TIMESTAMP())
        QUALIFY ROW_NUMBER() OVER (PARTITION BY p.value:pipeline_name::string ORDER BY r.load_date DESC) = 1""", (LATEST_DAYS,))
    out = {"pipelines": {name: {"status": _overall(status, _variant(summary)),
                                "load_date": load_date.strftime("%Y-%m-%d %H:%M:%S.%f")[:23] if load_date else None}
                         for name, load_date, status, summary in rows if name}}
    _latest_cache["v"] = (time.time(), out)
    return out


@pipeline_validation_router.get("/pipelines")
def pipelines(refresh: bool = Query(False), auth: dict = Depends(require_permission("runITChecks"))):
    return ssx._pipelines(refresh)


# ── which pipelines can be validated (greyed out on the page otherwise) ──
_support_cache: Dict[str, Dict[str, Any]] = {}   # commit id -> verdict; commits never change


_conn_cache: Dict[str, Optional[str]] = {}       # shared connection id -> driver kind (or None)
_url_cache: Dict[str, Optional[str]] = {}        # resource-file URL setting -> driver kind (or None)
_NAME_HINTS = (("sqlserver", r"sql_?svr|sql_?server|mssql|\blift\b"), ("mariadb", r"maria|mysql|\bhaq\b"),
               ("oracle", r"orcl|oracle|\bora\b|insight7|rimdocs"))


def _kind_from_text(text: str) -> Optional[str]:
    """Best guess at the database from a name: Orcl/Oracle, MariaDB/MySQL, SqlSvr/SQL Server (and the systems we know)."""
    t = re.sub(r"[^a-z0-9]+", "_", (text or "").lower())
    t = f"_{t}_".replace("_", " ")
    return next((k for k, rx in _NAME_HINTS if re.search(rx, t)), None)


def _connection_kind(conn_id: str) -> Optional[str]:
    """What a shared Control Hub connection points at: its JDBC URL first, then its type, then its name."""
    if conn_id in _conn_cache:
        return _conn_cache[conn_id]
    kind = None
    try:
        c = ssx._get(f"connection/rest/v1/connection/{conn_id}") or {}
        d = c.get("connectionDefinition")
        d = json.loads(d) if isinstance(d, str) else d or {}
        url = next((str(x.get("value")) for x in d.get("configuration") or []
                    if isinstance(x, dict) and str(x.get("name", "")).endswith("connectionString") and x.get("value")), "")
        kind = driver_kind(url) or _kind_from_text(c.get("connectionType", "")) or _kind_from_text(c.get("name", ""))
    except Exception as e:   # noqa: BLE001 - no access to connections: fall back to the name hints
        logger.info("Couldn't read StreamSets connection %s: %s", conn_id, e)
    _conn_cache[conn_id] = kind
    return kind


def _url_kind(value: str, constants: Dict[str, str]) -> Optional[str]:
    """Driver from a connection string that is a ${PARAM} or a runtime resource file."""
    if value in _url_cache:
        return _url_cache[value]
    try:
        url, _, _ = _resolve(value, constants)
    except Exception:   # noqa: BLE001 - SFTP to the Data Collectors failed: decided at run time
        url = None
    _url_cache[value] = driver_kind(url or "")
    return _url_cache[value]


# ── "Config" logins: what the validation config signs in with, for the page to show (never a secret) ──

def _oracle_parts(dsn: str) -> List[List[str]]:
    """host:port/service, host:port:SID or (DESCRIPTION=...) -> [[label, value]]."""
    d = (dsn or "").strip()
    d = _oracle_dsn(d) or d   # jdbc:oracle:thin:@... and host:port:SID read like the run reads them
    if d.startswith("("):
        kv = lambda k: (re.search(rf"\(\s*{k}\s*=\s*([^)]+)\)", d, re.I) or [None, None])[1]
        parts = [["Host", kv("HOST")], ["Port", kv("PORT")], ["Service", kv("SERVICE_NAME")], ["SID", kv("SID")]]
    else:
        m = re.fullmatch(r"/*([^:/\s]+)(?::(\d+))?(?:([/:])(.+))?", d)
        parts = ([["Host", m[1]], ["Port", m[2]], ["SID" if m[3] == ":" else "Service", m[4]]] if m
                 else [["Connection", d]])
    return [[k, x.strip()] for k, x in parts if x]


def _row(label, value, note=None):
    return {"label": label, "value": value, **({"note": note} if note else {})}


def _secret(cfg: dict, key: str) -> str:
    return "set" if cfg.get(key) else "missing"


def _config_logins(cfg: dict) -> Dict[str, Any]:
    """{source: {kind: {label, rows, problem}}, target: {...}} from a validation config. Names, hosts and whether a
    password is set; never a password, key or passphrase. A section the config doesn't have is left out."""
    report_user = (cfg.get("oracle") or {}).get("username")   # SQL Server / MariaDB fall back to it, like the run
    source = {}
    if "oracle" in cfg:
        o = cfg["oracle"] or {}
        rows = [_row(k, x) for k, x in _oracle_parts(o.get("dsn"))] + [
            _row("User", o.get("username") or "-"), _row("Password", _secret(o, "password"))]
        source["oracle"] = {"label": LABELS["oracle"], "rows": rows,
                            "problem": None if o.get("dsn") and o.get("username") and o.get("password")
                            else "Needs dsn, username and password in the 'oracle' section"}
    if "sqlserver" in cfg:
        m = cfg["sqlserver"] or {}
        o = sqlserver_settings(m)
        dbs = sqlserver_databases(m, o["database"])
        user = m.get("user") or report_user
        rows = [_row("Host", (o["host"] or "-") + (f"\\{o['instance']}" if o["instance"] else "")),
                _row("Port", str(o["port"])),
                _row("Database", o["database"] or (dbs[0] if dbs else "login default"),
                     "used when the pipeline names none, a pipeline's own database comes first"),
                *([_row("Also looks in", ", ".join(x for x in dbs if x.lower() != (o["database"] or dbs[0]).lower()),
                        "for tables that aren't in the pipeline's database")] if len(dbs) > 1 else []),
                _row("Login", "Windows account the portal runs as" if o["trusted"] else
                     (f"{o['domain']}\\{user}" if o["domain"] else (user or "-")),
                     "Windows (NTLM)" if o["domain"] and not o["trusted"] else None),
                *([] if o["trusted"] else [_row("Password", _secret(m, "password"))]),
                _row("Encrypted", "yes" if o["encrypt"] else "no"),
                _row("Driver", o["driver"] + (f" ({os.path.basename(o['driver_jar'])})" if o["driver"] == "jdbc" and o["driver_jar"] else ""))]
        problem = (None if (m.get("password") or o["trusted"]) and o["host"] else
                   "Needs user and password (or trusted: true) in the 'sqlserver' section" if o["host"] else
                   "No host, runs use the pipeline's own URL, Re-validate needs jdbc_url")
        source["sqlserver"] = {"label": LABELS["sqlserver"], "rows": rows, "problem": problem}
    if "mariadb" in cfg:
        m = cfg["mariadb"] or {}
        host, port, ssl = mariadb_settings(m)
        rows = [_row("Host", host or "-"), _row("Port", str(port)),
                _row("Database", "the pipeline's own", "MariaDB pipelines name their schema"),
                _row("User", m.get("user") or report_user or "-"), _row("Password", _secret(m, "password")),
                _row("SSL", "yes" if ssl else "no")]
        source["mariadb"] = {"label": LABELS["mariadb"], "rows": rows,
                             "problem": None if m.get("password") and host else
                             "Needs user and password in the 'mariadb' section" if host else
                             "No host, runs use the pipeline's own URL"}
    sf = cfg.get("snowflake") or {}
    role = sf.get("role")
    roles = [r for r in (role if isinstance(role, list) else [role]) if r]
    target = None
    if sf:
        login = ("key pair · " + os.path.basename(str(sf["private_key_path"]).replace("\\", "/"))) if sf.get("private_key_path") else "missing"
        target = {"label": "Snowflake", "rows": [
            _row("Account", sf.get("account") or "-"), _row("User", sf.get("user") or "-"),
            _row("Role", ", then ".join(roles) or "-", "the first one that can read the tables" if len(roles) > 1 else None),
            _row("Warehouse", sf.get("warehouse") or "user default"),
            *([_row("Database", sf["database"])] if sf.get("database") else []),
            _row("Login", login)],
            "problem": None if sf.get("account") and sf.get("user") and sf.get("private_key_path") else
            "Needs account, user and private_key_path in the 'snowflake' section"}
    return {"source": source, "target": target}


@pipeline_validation_router.get("/config-logins")
def config_logins(db: str = Query(..., max_length=40), auth: dict = Depends(require_permission("runITChecks"))):
    """What 'Config' signs in with for this validation config: hosts, databases, users, whether a password is set."""
    path = _validation_settings(db)["config"]
    try:
        with open(path, encoding="utf-8-sig") as f:
            cfg = json.load(f)
    except (OSError, ValueError) as e:
        raise HTTPException(503, f"Validation config can't be read: {e}")
    return {"db": db, "file": os.path.basename(path), **_config_logins(cfg)}


def _verdict(pipeline_id: str, commit_id: Optional[str], name: str = "") -> Dict[str, Any]:
    """Same rules the run applies, read from the pipeline definition (no extraction):
    Snowflake target + JDBC table/query origin + an oracle/mariadb/mysql/sqlserver source. The source is read from
    the URL, a shared connection, a parameter or resource file, or the stage inside a fragment; failing all of
    those it is guessed from the pipeline and connection names (guessed: True)."""
    if not commit_id:
        commit_id = ssx._latest(pipeline_id, False)["commitId"]
    if commit_id in _support_cache:
        return _support_cache[commit_id]
    pdef = ssx._definition(ssx._get_commit(commit_id))
    constants = ssx._constants(pdef)
    frag = lambda st: bool((st.get("uiInfo") or {}).get("fragmentGroupStage"))
    stages = [s for s in ssx._raw_stages(pdef) if isinstance(s, dict) and not frag(s)]   # fragments opened up
    targets = [s for s in stages if ssx._kind(s) == "TARGET"]
    origins = [s for s in stages if ssx._kind(s) == "SOURCE"]

    def no(reason, source=None):
        return {"ok": False, "reason": reason, "source": source}

    if not targets and not origins:
        v = {"ok": True, "reason": None, "source": None}   # fragments we couldn't open: decided at run time
    elif not any(ssx._technology(t) == "Snowflake" for t in targets):
        v = no("Target isn't Snowflake")
    elif not origins:
        v = no("No source stage")
    else:
        o = origins[0]
        fam = origin_family(o.get("stageName"))
        if fam not in FAMILY_LABEL:   # JDBC Multitable / Query, SQL Server CDC / CT, Oracle CDC, MySQL binlog
            v = no(f"Source is {ssx._type_name(o.get('stageName') or '')}", ssx._technology(o))
        else:
            cfg = {c.get("name"): c.get("value") for c in o.get("configuration") or [] if isinstance(c, dict)}
            conn = next((val for key, val in cfg.items() if key and key.endswith("connectionSelection") and val not in (None, "", "MANUAL")), None)
            url = "" if conn else next((str(val) for key, val in cfg.items() if key and key.endswith("connectionString") and val), "")
            driver = FAMILY_KIND.get(fam) or (_connection_kind(str(conn)) if conn else
                                              driver_kind(url) or (_url_kind(url, constants) if "${" in url else None))
            guessed = False
            if not driver:   # still unknown: the names usually say it (RDH_HAQ_MariaDB_..., ..._Orcl_to_Snow_...)
                driver = _kind_from_text(" ".join(filter(None, [name, o.get("uiInfo", {}).get("label"), str(conn or "")])))
                guessed = bool(driver)
            if driver in SUPPORTED:
                v = {"ok": True, "reason": None, "source": LABELS[driver], **({"guessed": True} if guessed else {})}
            elif driver:
                v = no(f"Source '{driver}' isn't supported yet", driver)
            else:   # nothing to go on: the run will find out
                v = {"ok": True, "reason": None, "source": None}
    _support_cache[commit_id] = v
    return v


@pipeline_validation_router.get("/support")
def support(auth: dict = Depends(require_permission("runITChecks"))):
    """{pipeline_id: {ok, reason, source}} for every pipeline. First call reads each definition (in parallel);
    after that only new commits are read."""
    listed = ssx._pipelines()["pipelines"]

    def one(p):
        try:
            return p["id"], _verdict(p["id"], p.get("commit_id"), p.get("name") or "")
        except Exception as e:   # noqa: BLE001 - one bad pipeline mustn't hide the rest; let it be tried
            return p["id"], {"ok": True, "reason": None, "source": None, "warning": f"Couldn't check: {e}"}

    with ThreadPoolExecutor(max_workers=8) as pool:   # ponytail: 8 parallel Control Hub reads; raise if it's slow
        return dict(pool.map(one, listed))


# ── "From pipeline" logins: read the source / Snowflake logins the pipeline itself uses ──
CAPTURE_PERM = "viewStreamsetsSecrets"   # the same people who may already see these secrets in Data Studio
_PARAM_REF = re.compile(r"^\$\{\s*([A-Za-z_][\w.]*)\s*\}$")


def _can_capture(auth: dict) -> bool:
    return (auth.get("permissions") or {}).get(CAPTURE_PERM) is True


def _resolve(value, constants: Dict[str, str], origin: str = "pipeline setting", depth: int = 0):
    """A setting's real value: literal, ${PARAM} (pipeline parameter) or ${runtime:loadResource("f", x)} (file on
    the Data Collectors). Returns (value, where it came from, why not)."""
    v = "" if value is None else str(value).strip()
    if not v:
        return None, origin, "not set in the pipeline"
    if depth > 3:
        return None, origin, "parameters refer to each other too deeply"
    res = ssx.LOAD_RESOURCE_RE.search(v)
    if res and v.startswith("${runtime:"):
        text, host, tried = ssx._read_resource(res.group(1))
        if text is None:
            return None, f"resource file {res.group(1)}", f"not found on the Data Collectors ({', '.join(tried) or 'none registered'})"
        return text, f"resource file {res.group(1)}", None
    ref = _PARAM_REF.match(v)
    if ref:
        name = ref.group(1)
        if name not in constants:
            return None, f"parameter {name}", "the pipeline doesn't define this parameter (set at job level?)"
        return _resolve(constants[name], constants, f"parameter {name}", depth + 1)
    if "${" in v:   # credential:get(...), str: functions...: only StreamSets can work these out at run time
        return None, origin, "uses an expression StreamSets resolves at run time, can't be captured"
    return v, origin, None


def _settings_of(stage: Dict[str, Any]) -> Dict[str, Any]:
    """Stage settings by their last name segment (hikariConfigBean.connectionString -> connectionstring)."""
    out = {}
    for c in stage.get("configuration") or []:
        if isinstance(c, dict) and c.get("name"):
            out.setdefault(str(c["name"]).split(".")[-1].lower(), c.get("value"))
    return out


def _sf_account(account: str, region: Optional[str]) -> str:
    """Snowflake stage keeps the account locator and region apart; the connector wants them together."""
    if not region or "." in account or region.upper() in ("OTHER", "CUSTOM"):
        return account
    cloud, _, rest = region.upper().partition("_")
    r = rest.lower().replace("_", "-")
    if cloud == "AWS":
        return account if r == "us-west-2" else f"{account}.{r}"   # us-west-2 is Snowflake's default
    return f"{account}.{r}.{cloud.lower()}" if cloud in ("AZURE", "GCP") else account


def _capture(pipeline_id: str, commit_id: Optional[str] = None) -> Dict[str, Any]:
    """Logins the pipeline uses, from one exact commit. Returns {"public": shown to the user (no secret values),
    "secret": {"source": {...}, "target": {...}} kept on the server}."""
    latest = ssx._latest(pipeline_id, True)
    commit_id = commit_id or latest["commitId"]
    pdef = ssx._definition(ssx._get_commit(commit_id))
    constants = ssx._constants(pdef)
    stages = list(ssx._raw_stages(pdef))
    public = {"pipeline_id": pipeline_id, "commit_id": commit_id, "version": latest.get("version"),
              "is_latest": commit_id == latest["commitId"]}
    secret: Dict[str, Any] = {}

    def field(cfg, key, constants):
        val, where, why = _resolve(cfg.get(key), constants)
        return val, {"value": val, "from": where, "error": why}

    # source: the JDBC origin
    o = next((st for st in stages if ssx._kind(st) == "SOURCE" and origin_family(st.get("stageName")) in FAMILY_LABEL), None)
    if not o:
        public["source"] = {"ok": False, "reason": "No JDBC source stage in this pipeline"}
    else:
        cfg = _settings_of(o)
        sel = cfg.get("connectionselection")
        if sel and sel != "MANUAL":
            public["source"] = {"ok": False, "reason": f"Signs in through a shared Control Hub connection ({sel}), its logins aren't in the pipeline"}
        else:
            url, url_f = field(cfg, "connectionstring", constants)
            if url:   # a password can ride in the URL itself (…?password=x / user/pw@host): never show it
                url_f["value"] = re.sub(r"((?:password|pwd)=)[^&;]*", r"\1********", re.sub(r"(//[^/:@]+:)[^@/]+@", r"\1********@", url), flags=re.I)
            user, user_f = field(cfg, "username", constants)
            pw, pw_f = field(cfg, "password", constants)
            kind = LABELS.get(driver_kind(url))
            missing = [n for n, f in (("connection", url_f), ("username", user_f), ("password", pw_f)) if f["error"]]
            reason = "; ".join(f"{n}: {f['error']}" for n, f in (("connection", url_f), ("username", user_f), ("password", pw_f)) if f["error"])
            if url and not kind:
                missing, reason = missing + ["connection"], (reason + "; " if reason else "") + "the connection isn't Oracle, MariaDB/MySQL or SQL Server"
            public["source"] = {"ok": not missing, "reason": reason or None, "kind": kind, "stage": o.get("uiInfo", {}).get("label"),
                                "connection": url_f, "user": user_f,
                                "password": {"found": pw is not None, "from": pw_f["from"], "error": pw_f["error"]}}
            if not missing:
                secret["source"] = {"user": user, "password": pw, "connection": url}

    # target: the Snowflake destination
    t = next((st for st in stages if ssx._kind(st) == "TARGET" and ssx._technology(st) == "Snowflake"), None)
    if not t:
        public["target"] = {"ok": False, "reason": "No Snowflake destination in this pipeline"}
    else:
        cfg = _settings_of(t)
        sel = cfg.get("snowflakeconnectionselection")
        auth_m = str(cfg.get("snowflakeauthenticationmethod") or "CREDENTIALS").upper()
        if sel and sel != "MANUAL":
            public["target"] = {"ok": False, "reason": f"Signs in through a shared Control Hub connection ({sel}), its logins aren't in the pipeline"}
        elif auth_m != "CREDENTIALS":
            public["target"] = {"ok": False, "reason": f"Signs in with {auth_m}, only user/password logins can be captured"}
        else:
            acc, acc_f = field(cfg, "account", constants)
            user, user_f = field(cfg, "user", constants)
            pw, pw_f = field(cfg, "password", constants)
            wh, wh_f = field(cfg, "warehouse", constants)
            role, role_f = field(cfg, "role", constants)
            region, _, _ = _resolve(cfg.get("snowflakeregion"), constants)
            if acc:
                acc_f["value"] = acc = _sf_account(acc, region)
            req = (("account", acc_f), ("user", user_f), ("password", pw_f), ("warehouse", wh_f))
            missing = [n for n, f in req if f["error"]]
            public["target"] = {"ok": not missing, "reason": "; ".join(f"{n}: {f['error']}" for n, f in req if f["error"]) or None,
                                "stage": t.get("uiInfo", {}).get("label"), "account": acc_f, "user": user_f, "warehouse": wh_f,
                                "role": role_f if role else {"value": None, "from": None, "error": None},
                                "password": {"found": pw is not None, "from": pw_f["from"], "error": pw_f["error"]}}
            if not missing:
                secret["target"] = {"account": acc, "user": user, "password": pw, "warehouse": wh, "role": role}
    return {"public": public, "secret": secret}


class CaptureRequest(BaseModel):
    pipeline_id: str = Field(..., min_length=1, max_length=300)


class RevealRequest(BaseModel):
    pipeline_id: str = Field(..., min_length=1, max_length=300)
    commit_id: str = Field(..., min_length=1, max_length=300)
    side: str = Field(..., pattern="^(source|target)$")


def _need_capture_perm(auth: dict):
    if not _can_capture(auth):
        raise HTTPException(403, f"Using the pipeline's own logins needs the {CAPTURE_PERM} permission")


@pipeline_validation_router.post("/capture")
async def capture(body: CaptureRequest, auth: dict = Depends(require_permission("runITChecks"))):
    """The logins the pipeline uses (latest version), for the user to check before a run. Passwords are only
    reported as found / where from; /capture/reveal shows one, audited."""
    _need_capture_perm(auth)
    ssx._check_id(body.pipeline_id)
    try:
        got = await asyncio.to_thread(_capture, body.pipeline_id)
    except ssx._NotFound:
        raise HTTPException(404, "Pipeline not found in StreamSets")
    await _audit("pipeline_validation_logins_captured", auth["user"]["email"], body.pipeline_id,
                 f"commit={got['public']['commit_id']} source={'ok' if got['public']['source']['ok'] else 'no'} "
                 f"snowflake={'ok' if got['public']['target']['ok'] else 'no'}")
    return got["public"]


@pipeline_validation_router.post("/capture/reveal")
async def capture_reveal(body: RevealRequest, response: Response, auth: dict = Depends(require_permission("runITChecks"))):
    """One captured password, for someone allowed to see pipeline secrets. Fail closed: no audit row, no value."""
    _need_capture_perm(auth)
    ssx._check_id(body.pipeline_id)
    response.headers["Cache-Control"] = "no-store"
    got = await asyncio.to_thread(_capture, body.pipeline_id, body.commit_id)
    value = (got["secret"].get(body.side) or {}).get("password")
    if value is None:
        raise HTTPException(404, "No password was captured for that side")
    try:
        await asyncio.to_thread(write_audit_event, action="pipeline_validation_secret_viewed", performed_by=auth["user"]["email"],
                                target=body.pipeline_id, details=f"Viewed captured {body.side} password (commit {body.commit_id})")
    except Exception:
        logger.exception("Couldn't audit a captured-password reveal")
        raise HTTPException(503, "Couldn't record the audit entry, so the password wasn't shown. Try again")
    return {"side": body.side, "value": value}


async def _run_step(cmd: List[str], cwd: Optional[str], env: Dict[str, str], deadline: float, procs: list):
    """Run one subprocess. Yields ('log', line), ('ping', None), ('timeout', None), then ('exit', code)."""
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    procs.append(proc)
    loop = asyncio.get_running_loop()
    q: asyncio.Queue = asyncio.Queue()

    # thread reader, not asyncio subprocess: those break on Windows' SelectorEventLoop (same as the IT runner)
    def pump():
        try:
            for raw in iter(proc.stdout.readline, b""):
                loop.call_soon_threadsafe(q.put_nowait, raw)
        except (ValueError, OSError):
            pass
        finally:
            try:
                loop.call_soon_threadsafe(q.put_nowait, None)
            except RuntimeError:
                pass   # request already gone
    threading.Thread(target=pump, daemon=True).start()

    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            proc.kill()
            yield "timeout", None
            break
        try:
            raw = await asyncio.wait_for(q.get(), timeout=min(HEARTBEAT, left))
        except asyncio.TimeoutError:
            yield "ping", None
            continue
        if raw is None:
            break
        line = raw.decode("utf-8", errors="replace").rstrip()
        if line:
            yield "log", line
    yield "exit", await asyncio.to_thread(proc.wait)


def _scrub(line: str, hidden: List[str]) -> str:
    for x in hidden:
        line = line.replace(x, "********")
    return line


def _stop_procs(procs: list):
    """Ask every process still running to stop now; one that hasn't after 5 seconds is killed (off the loop)."""
    alive = [p for p in list(procs) if p.poll() is None]
    for p in alive:
        try:
            p.terminate()
        except OSError:
            pass

    def reap():
        for p in alive:
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            except OSError:
                pass
    if alive:
        threading.Thread(target=reap, name="pv-stop", daemon=True).start()


class SourceLogin(BaseModel):
    """Source login typed for one run (Oracle, MariaDB or SQL Server). connection is optional: blank = the config's/pipeline's."""
    user: str = Field(..., min_length=1, max_length=128)
    password: str = Field(..., min_length=1, max_length=1024)
    connection: str = Field("", max_length=2048, description="host:port/service, host:port:SID, jdbc:oracle:thin:@..., jdbc:mariadb://...")


class TargetLogin(BaseModel):
    """Snowflake key-pair login typed for one run. Used for reading only; writes keep the config's service account."""
    account: str = Field(..., min_length=1, max_length=256)
    user: str = Field(..., min_length=1, max_length=256)
    role: str = Field(..., min_length=1, max_length=256)
    warehouse: str = Field(..., min_length=1, max_length=256)
    private_key: str = Field(..., min_length=1, max_length=16384, description="PEM text")
    private_key_password: str = Field("", max_length=1024)


class CapturedLogins(BaseModel):
    """Use the logins captured from the pipeline (the commit the user checked). Resolved again on the server."""
    commit_id: str = Field(..., min_length=1, max_length=300)
    source: bool = False
    target: bool = False
    target_role: str = Field("", max_length=256, description="when the pipeline names no Snowflake role; blank = config's")


class RunRequest(BaseModel):
    pipeline_id: str = Field(..., min_length=1, max_length=300)
    db: str = Field(..., description="insight7 | rimdocs | mariadb | lift - picks the validation config")
    write: bool = Field(False, description="append the report to Snowflake CORE so IT Checks shows it")
    source: Optional[SourceLogin] = None
    target: Optional[TargetLogin] = None
    captured: Optional[CapturedLogins] = None
    token: Optional[str] = Field(None, max_length=100, description="from /prepare: validate the extract the user reviewed")
    auto: bool = Field(False, description="/prepare only: when the checks pass, validate (and write) in the same run")


def _key_for_script(pem: str, passphrase: str):
    """The script loads its key from a file and always passes a passphrase, so: check the pasted key opens,
    then re-encrypt it with a one-off passphrase. Returns (pem bytes, passphrase) or raises 400."""
    from cryptography.hazmat.primitives import serialization
    try:
        key = serialization.load_pem_private_key(pem.strip().encode(), password=passphrase.encode() if passphrase else None)
    except TypeError:   # passphrase given for an unencrypted key, or none for an encrypted one
        raise HTTPException(400, "The Snowflake private key " + ("isn't encrypted, leave the passphrase empty"
                                                                 if passphrase else "is encrypted, enter its passphrase"))
    except Exception:   # bad PEM, wrong passphrase, unsupported key type
        raise HTTPException(400, "The Snowflake private key couldn't be read, paste the whole PEM and check the passphrase")
    one_off = secrets.token_urlsafe(24)
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.BestAvailableEncryption(one_off.encode())), one_off


def _write_private(path: str, data: bytes):
    """Create a file only this account can read (0600 on POSIX; the temp folder is per-user on Windows)."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)


SSE_HEADERS = {"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no"}


@pipeline_validation_router.post("/run")
async def run(body: RunRequest, auth: dict = Depends(require_permission("runITChecks"))):
    """POST (logins never go in a URL). Starts the validation on this server and streams it as SSE (data JSON):
    run {run}, start, step {step, state}, log {step, message}, extract {report}, plan {plan}, result {result},
    write {written, table, database, load_date | reason}, error {message}, done {ok, seconds, status}.
    Every event after `run` carries seq and ts.

    The run belongs to the server, not to this request. Closing the tab, losing the connection or an expired
    session only stops the watching. GET /runs/{id}/stream picks it up again (from any server); POST
    /runs/{id}/stop stops it. If the pipeline is already being validated the stream says busy {run} instead.

    A run refused before it starts (bad key, unknown pipeline, write not allowed...) comes back as an
    error + done event with HTTP 200, carrying the original status: EventSource-style clients can't read
    the body of a 4xx, so the reason would otherwise be lost."""
    return await _refusable(_start_run(body, auth, "run"))


@pipeline_validation_router.post("/prepare")
async def prepare(body: RunRequest, auth: dict = Depends(require_permission("runITChecks"))):
    """Step 1 of 2: extract the pipeline and work out what a validation would compare - source and Snowflake
    details, both logins tested, every table pair - without comparing anything. Streams like /run; ends with
    plan {token, plan, expires_in}. Pass the token to /run (with the same logins) once the user has checked it.
    With auto=true the same run goes straight on to validate (and write) when every check passes."""
    return await _refusable(_start_run(body, auth, "prepare"))


@pipeline_validation_router.get("/runs")
async def runs(pipeline_id: Optional[str] = Query(None, max_length=300), active: bool = Query(False),
               limit: int = Query(50, ge=1, le=200), auth: dict = Depends(require_permission("runITChecks"))):
    """Runs started from Pipeline Studio by anyone, newest first (running ones too, on any server)."""
    try:
        return {"runs": await pr.list_runs(pipeline_id, active, limit, _email(auth))}
    except Exception:   # noqa: BLE001 - a driver error can carry SQL; the reason goes to the log
        logger.exception("Couldn't list Pipeline Studio runs")
        raise HTTPException(503, "Couldn't read the validation runs. Try again shortly")


@pipeline_validation_router.get("/runs/{run_id}/stream")
async def run_stream(run_id: str, after: int = Query(0, ge=0, description="resume after this seq"),
                     auth: dict = Depends(require_permission("runITChecks"))):
    """Watch any run, live or finished, from the start or from `after`. Never starts one."""
    _check_run_id(run_id)
    return StreamingResponse(pr.watch(run_id, after, _email(auth)), media_type="text/event-stream", headers=SSE_HEADERS)


@pipeline_validation_router.post("/runs/{run_id}/stop")
async def stop_run(run_id: str, auth: dict = Depends(require_permission("runITChecks"))):
    """Ask the server running it to stop. Its watchers then see the run end as stopped."""
    _check_run_id(run_id)
    who = _display_name(auth)
    try:
        row = await pr.request_stop(run_id, who)
    except Exception:   # noqa: BLE001
        logger.exception("Couldn't ask Pipeline Studio run %s to stop", run_id)
        raise HTTPException(503, "Couldn't reach the run to stop it. Try again")
    if row is None:
        raise HTTPException(404, "That validation isn't running any more")
    await _audit("pipeline_validation_stop_requested", _email(auth), row["pipeline_id"], f"run={run_id}")
    return {"stopping": True, "run_id": run_id}


def _check_run_id(run_id: str):
    if not re.fullmatch(r"[0-9a-f]{32}", run_id or ""):
        raise HTTPException(400, "Not a run id")


def _email(auth: dict) -> str:
    return (auth.get("user") or {}).get("email") or "unknown"


def _display_name(auth: dict) -> str:
    """'Doe, Jane [JRDUS NON-J&J]' -> 'Doe, Jane' (the e-mail when there's no name)."""
    user = auth.get("user") or {}
    name = re.sub(r"\s*\[[^\]]*\]", "", user.get("name") or "").strip()
    return name or user.get("email") or "a user"


async def _refusable(started):
    try:
        return await started
    except HTTPException as e:
        if e.status_code in (401, 403):
            raise
        events = [_sse({"type": "error", "message": e.detail, "status": e.status_code}), _sse({"type": "done", "ok": False})]
        return StreamingResponse(iter(events), media_type="text/event-stream", headers=SSE_HEADERS)


ORPHAN_AGE = 6 * 3600   # a pv_ folder this old belongs to no live run (e.g. left by a server restart)


def _purge_orphans():
    """Remove pv_ work folders no run on this server is using that a crash or restart left behind."""
    now = time.time()
    tmp = tempfile.gettempdir()
    try:
        names = [n for n in os.listdir(tmp) if n.startswith("pv_")]
    except OSError:
        return
    for n in names:
        path = os.path.join(tmp, n)
        try:
            if path not in _live_work and now - os.path.getmtime(path) > ORPHAN_AGE:
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


def _fingerprint(body: "RunRequest") -> str:
    """Which logins a run uses, without any secret: a review only holds for the same choice of logins."""
    import hashlib
    t = body.target
    parts = {"db": body.db,
             "source": body.source and {"user": body.source.user.strip(), "connection": body.source.connection.strip()},
             "target": t and {"account": t.account.strip().lower(), "user": t.user.strip(), "role": t.role.strip(), "warehouse": t.warehouse.strip(),
                              "key": hashlib.sha256(t.private_key.strip().encode()).hexdigest()},
             "captured": body.captured and {"commit": body.captured.commit_id, "source": body.captured.source,
                                            "target": body.captured.target, "role": body.captured.target_role.strip()}}
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def _busy(run: Dict[str, Any]):
    return _sse_once({"type": "busy", "run": run,
                      "message": f"This pipeline is already being validated by {run.get('started_by') or 'someone'}"},
                     {"type": "done", "ok": False})


async def _running_for(pipeline_id: str, viewer: str) -> Optional[Dict[str, Any]]:
    try:
        runs = await pr.list_runs(pipeline_id, True, 1, viewer)
    except Exception:   # noqa: BLE001 - only used to explain a refusal
        return None
    return runs[0] if runs else None


def _sse_once(*events):
    return StreamingResponse(iter([_sse(e) for e in events]), media_type="text/event-stream", headers=SSE_HEADERS)


async def _start_run(body: RunRequest, auth: dict, phase: str):
    """Check everything that can be checked up front, record the run, start it on this server and return a
    watcher's stream of it. Raises HTTPException for a run that can't start (turned into events by _refusable)."""
    pipeline_id, db = body.pipeline_id, body.db
    auto = bool(body.auto) and phase == "prepare"
    write = body.write and (phase == "run" or auto)
    _purge_orphans()
    ssx._check_id(pipeline_id)
    if body.token and phase != "run":
        raise HTTPException(400, "A review token only goes with /run")
    ext = ssx._settings()
    st = ssx._extractor_status(ext)
    if not st["ready"]:
        raise HTTPException(503, st["reason"])
    val = _validation_settings(db)
    target = _write_target(db, val["config"]) if write else None
    if write and not target["can_write"]:
        raise HTTPException(400, target["write_reason"])
    names = {p["id"]: p["name"] for p in (await asyncio.to_thread(ssx._pipelines))["pipelines"]}
    if pipeline_id not in names:
        names = {p["id"]: p["name"] for p in (await asyncio.to_thread(ssx._pipelines, True))["pipelines"]}
    if pipeline_id not in names:
        raise HTTPException(404, "Pipeline not found in StreamSets")
    user = _email(auth)

    # logins for this run: config (nothing here), typed (body.source / body.target) or captured from the pipeline
    cap = body.captured if body.captured and (body.captured.source or body.captured.target) else None
    if cap and ((cap.source and body.source) or (cap.target and body.target)):
        raise HTTPException(400, "Pick one login per side: the pipeline's or your own")
    src_login = body.source.model_dump() if body.source else None
    sf_password_login = None
    if cap:
        _need_capture_perm(auth)
        got = await asyncio.to_thread(_capture, pipeline_id, cap.commit_id)
        if not got["public"]["is_latest"]:
            raise HTTPException(409, "The pipeline has changed since its logins were checked, capture and confirm them again")
        for side, wanted in (("source", cap.source), ("target", cap.target)):
            if wanted and side not in got["secret"]:
                raise HTTPException(400, f"The pipeline's {'source' if side == 'source' else 'Snowflake'} login can't be used: "
                                         f"{got['public'][side].get('reason') or 'not captured'}")
        if cap.source:
            src_login = dict(got["secret"]["source"])
        if cap.target:
            sf_password_login = {k: v for k, v in got["secret"]["target"].items() if v}
            if cap.target_role.strip() and not sf_password_login.get("role"):
                sf_password_login["role"] = cap.target_role.strip()

    key_pem, key_pass = _key_for_script(body.target.private_key, body.target.private_key_password) if body.target else (None, None)
    # every secret in play is scrubbed from every log line before it is stored or shown as a second
    # guard, since the scripts already leave passwords out of their logs
    hidden = [x for x in ((src_login or {}).get("password"), body.target and body.target.private_key_password, key_pass,
                          (sf_password_login or {}).get("password")) if x and len(x) >= 3]
    if body.target:
        hidden += [ln.strip() for ln in body.target.private_key.splitlines() if len(ln.strip()) >= 16]
    scrub = (lambda line: _scrub(line, hidden)) if hidden else (lambda line: line)
    fingerprint = _fingerprint(body)

    # ── a slot on this server, then the pipeline (one run per pipeline, every server) ──
    if not _runs.acquire(blocking=False):
        going = await _running_for(pipeline_id, user)   # full here, but if this pipeline is running, show that run
        if going:
            return _busy(going)
        raise HTTPException(429, "Two validations are already running on this server. Try again shortly")
    run_id = pr.new_id()
    meta = {"id": run_id, "pipeline_id": pipeline_id, "pipeline_name": names[pipeline_id], "db": db, "phase": phase,
            "auto": auto, "write": write, "started_by": _display_name(auth), "started_by_email": user}
    try:
        busy = await pr.claim(meta)
        if busy and not busy.get("id"):   # the other run ended just now, so the pipeline is free
            busy = await pr.claim(meta)
    except Exception:   # noqa: BLE001
        _runs.release()
        logger.exception("Couldn't record a Pipeline Studio run")
        raise HTTPException(503, "Couldn't start the validation (the portal database didn't answer). Try again")
    if busy and not busy.get("id"):
        _runs.release()
        raise HTTPException(409, "The pipeline was busy a moment ago. Try again")
    if busy:
        _runs.release()
        return _busy(busy)

    reviewed = None
    if phase == "run" and body.token:
        try:
            reviewed = await pr.redeem_review(body.token, user, pipeline_id, db, fingerprint)
        except Exception as e:   # noqa: BLE001 - never started: take the row back out
            _runs.release()
            await _forget(run_id)
            if isinstance(e, pr.ReviewError):
                raise HTTPException(e.status, e.message)
            logger.exception("Couldn't read a Pipeline Studio review")
            raise HTTPException(503, "Couldn't read the review (the portal database didn't answer). Try again")

    def overrides_file(work: str) -> Optional[str]:
        if not (src_login or body.target or sf_password_login):
            return None
        data = {}
        if src_login:
            data["source"] = src_login
        if sf_password_login:
            data["target"] = sf_password_login   # 'password' key -> the runner signs in with user/password
        if body.target:
            key_path = os.path.join(work, "sf_key.p8")
            if not os.path.exists(key_path):
                _write_private(key_path, key_pem)
            t = body.target
            account = re.sub(r"^https?://|\.snowflakecomputing\.com.*$", "", t.account.strip(), flags=re.I)   # pasted URL -> account
            data["target"] = {"account": account, "user": t.user.strip(), "role": t.role.strip(),
                              "warehouse": t.warehouse.strip(), "private_key_path": key_path, "private_key_password": key_pass}
        path = os.path.join(work, "overrides.json")
        if os.path.exists(path):
            os.remove(path)
        _write_private(path, json.dumps(data).encode())
        return path

    async def steps(work: str, procs: list):
        report, result_path = os.path.join(work, "report.json"), os.path.join(work, "result.json")
        yield {"type": "start", "pipeline": {"id": pipeline_id, "name": names[pipeline_id]}, "db": db, "phase": phase,
               "auto": auto, "write": write}
        if reviewed:   # the extract the user reviewed, from the database, so any server can carry on with it
            with open(report, "w", encoding="utf-8") as f:
                json.dump(reviewed["report"], f, ensure_ascii=False)
            yield {"type": "extract", "report": reviewed["report"]}
            yield {"type": "step", "step": "extract", "state": "done"}
            yield {"type": "plan", "token": None, "plan": reviewed["plan"], "expires_in": None}
            yield {"type": "step", "step": "review", "state": "done"}
            async for ev in validate_steps(work, procs, report, result_path):
                yield ev
            return

        # ── 1. extract ──
        yield {"type": "step", "step": "extract", "state": "running"}
        # same env as Extract now: also carries SSL verify and the SSH host keys
        env = ssx._script_env(ext, ssx._config or {}, work)
        cmd = [ext["python_path"], ext["script_path"], "--pipeline", pipeline_id, "--output", report]
        code = None
        async for kind, v in _run_step(cmd, os.path.dirname(ext["script_path"]) or None, env,
                                       time.monotonic() + ext["run_timeout"], procs):
            if kind == "log":
                yield {"type": "log", "step": "extract", "message": scrub(v)}
            elif kind in ("ping", "timeout"):
                yield kind
            else:
                code = v
        if code != 0 or not os.path.isfile(report):
            yield {"type": "step", "step": "extract", "state": "failed"}
            yield {"type": "error", "message": f"Extraction failed (exit {code}), see the log"}
            return
        with open(report, encoding="utf-8") as f:
            yield {"type": "extract", "report": json.load(f)}
        yield {"type": "step", "step": "extract", "state": "done"}

        if phase == "prepare":
            # ── 2. review: what would be compared, both logins tested; nothing is compared yet ──
            yield {"type": "step", "step": "review", "state": "running"}
            plan_path = os.path.join(work, "plan.json")
            cmd = [val["python"], RUNNER, "--plan", "--script", val["script"], "--config", val["config"],
                   "--report", report, "--output", plan_path]
            ov = overrides_file(work)
            if ov:
                cmd += ["--overrides", ov]
            code = None
            async for kind, v in _run_step(cmd, os.path.dirname(val["config"]) or None,
                                           {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"},
                                           time.monotonic() + val["timeout"], procs):
                if kind == "log":
                    yield {"type": "log", "step": "review", "message": scrub(v)}
                elif kind in ("ping", "timeout"):
                    yield kind
                else:
                    code = v
            if not os.path.isfile(plan_path):
                yield {"type": "step", "step": "review", "state": "failed"}
                yield {"type": "error", "message": f"Couldn't work out what to compare (exit {code}), see the log"}
                return
            with open(plan_path, encoding="utf-8") as f:
                plan = json.load(f)["plan"]
            ok = bool(plan) and all(x.get("ok") for x in plan)
            if ok and auto:   # Straight through: the same checks a person would confirm, then on to validate
                yield {"type": "plan", "token": None, "plan": plan, "expires_in": None}
                yield {"type": "step", "step": "review", "state": "done"}
                async for ev in validate_steps(work, procs, report, result_path):
                    yield ev
                return
            token = secrets.token_urlsafe(24) if ok else None   # only a review that checked out can be confirmed
            if token:
                await pr.set_review(run_id, token, fingerprint, REVIEW_TTL)
            yield {"type": "plan", "token": token, "plan": plan, "expires_in": REVIEW_TTL if token else None}
            yield {"type": "step", "step": "review", "state": "done" if ok else "failed"}
            if ok:
                yield {"type": "ok"}
            return

        async for ev in validate_steps(work, procs, report, result_path):
            yield ev

    async def validate_steps(work: str, procs: list, report: str, result_path: str):
        # ── validate (this same file, run as a script) ──
        yield {"type": "step", "step": "validate", "state": "running"}
        env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
        cmd = [val["python"], RUNNER, "--script", val["script"], "--config", val["config"],
               "--report", report, "--output", result_path]
        ov = overrides_file(work)
        if ov:
            cmd += ["--overrides", ov]
        if write:
            cmd += ["--write", "--database-name", target["database_name"], "--core-table", target["table"]]
            yield {"type": "step", "step": "write", "state": "pending"}
        code = None
        async for kind, v in _run_step(cmd, os.path.dirname(val["config"]) or None, env,
                                       time.monotonic() + val["timeout"], procs):
            if kind == "log":
                yield {"type": "log", "step": "validate", "message": scrub(v)}
            elif kind in ("ping", "timeout"):
                yield kind
            else:
                code = v
        if not os.path.isfile(result_path):
            yield {"type": "step", "step": "validate", "state": "failed"}
            yield {"type": "error", "message": f"Validation failed (exit {code}), see the log"}
            return
        with open(result_path, encoding="utf-8") as f:
            out = json.load(f)
        result = out["results"]
        ok = bool(result) and all(r.get("status") == "SUCCESS" for r in result)
        yield {"type": "result", "result": result}
        yield {"type": "step", "step": "validate", "state": "done" if ok else "failed"}
        if write:
            w = out.get("write") or {"written": False, "reason": "The validator didn't report a write"}
            yield {"type": "write", **w}
            if w["written"]:
                _latest_cache.clear()
            yield {"type": "step", "step": "write", "state": "done" if w["written"] else "failed"}
            yield {"type": "audit", "action": "pipeline_validation_written" if w["written"] else "pipeline_validation_write_failed",
                   "details": f"{w.get('table') or target['table']} database={target['database_name']}"
                              + (f" load_date={w['load_date']}" if w["written"] else f" reason={w.get('reason')}")}
            ok = ok and w["written"]
        if ok:
            yield {"type": "ok"}

    login = lambda typed, captured: "pipeline" if captured else "custom" if typed else "config"
    what = (f"{names[pipeline_id]} ({pipeline_id}) run={run_id} "
            f"phase={'review' if phase == 'prepare' else 'validate'}{' auto' if auto else ''}"
            f" config={db} write={'yes' if write else 'no'}"
            f" source_login={login(body.source, cap and cap.source)} snowflake_login={login(body.target, cap and cap.target)}"
            + (f" commit={cap.commit_id}" if cap else "") + (f" review={reviewed['review_run']}" if reviewed else ""))
    logger.info("Pipeline validation by %s: %s", user, what)

    try:
        work = tempfile.mkdtemp(prefix="pv_")
    except OSError:
        _runs.release()
        await _forget(run_id)
        logger.exception("Couldn't create a Pipeline Studio work folder")
        raise HTTPException(503, "Couldn't create a work folder on the server. Try again")
    procs: list = []
    owner = pr.Owner(run_id, on_stop=lambda who: _stop_procs(procs))
    _live_work.add(work)
    owner.start()
    task = asyncio.ensure_future(_drive(owner, steps(work, procs), procs, work, user, pipeline_id, what))
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)
    return StreamingResponse(pr.watch(run_id, 0, user), media_type="text/event-stream", headers=SSE_HEADERS)


async def _forget(run_id: str):
    """Take back a run that was recorded but never started."""
    try:
        await pr._db(lambda conn: conn.execute("DELETE FROM pv_runs WHERE id = ?", (run_id,)))
    except Exception:   # noqa: BLE001 - the reaper closes it as lost in a minute
        logger.exception("Couldn't remove unstarted Pipeline Studio run %s", run_id)


async def _drive(owner, agen, procs: list, work: str, user: str, pipeline_id: str, what: str):
    """Run to the end on this server, whoever is watching. Every page event goes to the database."""
    started, ok, status = time.monotonic(), False, "failed"
    try:
        await _audit("pipeline_validation_started", user, pipeline_id, what)
        async for ev in agen:
            if owner.stopped_by:
                break
            if ev == "ping":
                continue
            if ev == "timeout":
                owner.add({"type": "error", "message": "Step timed out"})
                continue
            kind = ev.get("type")
            if kind == "ok":
                ok = True
            elif kind == "audit":
                await _audit(ev["action"], user, pipeline_id, ev["details"])
            else:
                owner.add(ev)
    except asyncio.CancelledError:   # the server is shutting down, pipeline_runs.shutdown closes the run
        _stop_procs(procs)
        raise
    except Exception as e:   # noqa: BLE001 - the run must always end with done
        logger.exception("Pipeline validation crashed")
        owner.add({"type": "error", "message": f"{type(e).__name__}: {e}"})
        ok = False
    try:
        await agen.aclose()
    except Exception:   # noqa: BLE001
        pass
    _stop_procs(procs)
    await asyncio.to_thread(shutil.rmtree, work, True)   # logins and keys never outlive the run
    _live_work.discard(work)
    seconds = round(time.monotonic() - started, 1)
    if owner.stopped_by:
        ok, status = False, "stopped"
        owner.add({"type": "error", "message": f"Stopped by {owner.stopped_by}"})
        await _audit("pipeline_validation_cancelled", user, pipeline_id, f"{what} stopped_by={owner.stopped_by}")
    else:
        status = "success" if ok else "failed"
    owner.add({"type": "done", "ok": ok, "seconds": seconds, "status": status})
    try:
        await owner.finish(ok, seconds, status)
    finally:
        _runs.release()
    await _audit("pipeline_validation_finished", user, pipeline_id, f"{what} ok={ok} status={status} seconds={seconds}")


def shutdown():
    """Server going down. Stop this server's runs and close them, so they don't wait a minute to show as lost."""
    pr.shutdown("The server restarted, so this validation was stopped. Start it again when ready.")
