"""IMMBOT tab - Postgres, regulatory.unstructured_metadata.rimdocs_immbot_palm_approved_metadata.

One row per RIMDocs object per product code (a doc linked to two products shows
up twice), so "documents" here is always COUNT(DISTINCT r_object_id).

Chunks live in a separate, very large table (DEFAULT_CHUNKS_TABLE, up to ~1B
rows) and are only read per document by /chunks, joined on
file_name = r_object_id || '.pdf'. Override with 'immbot_chunks_table'.

Same endpoint shapes ChunkExplorer.jsx already talks to (/summary,
/filter-options, /chart, /rows, /document, /breakdown) so the Data table and
Breakdown tabs work unchanged. Column names go out UPPERCASE like before.

Connection: the 'postgres_query_runner' section of dq_config.json, same as
epod.py / nipo.py. Database defaults to 'regulatory'; override with
'immbot_database' / 'immbot_table' in that section if it ever moves.

Queries run on a local DuckDB copy of the table (see "local snapshot" below),
Postgres only until the first copy is built. Same SQL either way.
"""
from __future__ import annotations

import csv
import glob
import gzip
import io
import json
import logging
import os
import re
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from itertools import chain
from decimal import Decimal
from datetime import date, datetime, time as time_, timedelta
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse

from auth import require_permission
from postgres_query_runner import PgConnectionPool

logger = logging.getLogger(__name__)

immbot_router = APIRouter(prefix="/api/immbot", tags=["IMMBOT"])

DEFAULT_DATABASE = "regulatory"
DEFAULT_TABLE = "unstructured_metadata.rimdocs_immbot_palm_approved_metadata"

# chunks live in a separate table, joined on file_name = r_object_id || '.pdf'
DEFAULT_CHUNKS_TABLE = "rimdocs_extracts_core.doc_chunks_clinical_immbot_second_new"
MAX_CHUNKS = 2000

_config: Optional[Dict[str, Any]] = None
_state = {"database": DEFAULT_DATABASE, "table": DEFAULT_TABLE, "chunks_table": DEFAULT_CHUNKS_TABLE}

# every column in the table; the first five lead the data table, its SQL and downloads
COLUMNS = [
    "product_code", "jj_prod_disp_name", "r_object_id", "edms_number", "r_version_label",
    "jj_region_country", "languages", "language_code", "approved_date", "country", "country_code",
    "jj_product_class", "object_name", "r_object_type", "a_status", "domain", "jj_title",
    "artifact_name", "jj_artifact_short_name", "region", "jj_component_name",
    "jj_application_type", "jj_compound_asset", "study_name",
    "study_type", "i_latest_flag", "a_content_type", "security_model",
]
SOURCE_COLUMNS = [c.upper() for c in COLUMNS]
# HAS_CHUNKS ('Yes'/'No') isn't in the table: it's worked out once per snapshot
# build from the chunks table (see _chunked_ids) and stored in the local copy, so
# no page ever touches the chunks table. NULL when it couldn't be worked out,
# and always NULL on the plain Postgres path (before the first copy is built).
HAS_CHUNKS = "HAS_CHUNKS"
API_COLUMNS = SOURCE_COLUMNS + [HAS_CHUNKS]

FILTER_COLUMNS = [
    HAS_CHUNKS, "JJ_COMPOUND_ASSET", "JJ_PROD_DISP_NAME", "PRODUCT_CODE", "JJ_PRODUCT_CLASS", "DOMAIN",
    "R_OBJECT_TYPE", "ARTIFACT_NAME", "JJ_ARTIFACT_SHORT_NAME", "JJ_COMPONENT_NAME",
    "A_STATUS", "R_VERSION_LABEL", "I_LATEST_FLAG", "JJ_APPLICATION_TYPE", "JJ_REGION_COUNTRY",
    "REGION", "COUNTRY", "LANGUAGES", "STUDY_NAME", "STUDY_TYPE", "A_CONTENT_TYPE", "SECURITY_MODEL",
]
SEARCH_COLUMNS = ["OBJECT_NAME", "JJ_TITLE", "EDMS_NUMBER", "R_OBJECT_ID", "STUDY_NAME", "PRODUCT_CODE"]
DEFAULT_LEVELS = ["JJ_COMPOUND_ASSET", "DOMAIN", "ARTIFACT_NAME"]

MAX_FILTER_VALUES = 500   # per column; the facet lists show at most FACET_CAP
MAX_SEARCH_LEN = 200
MAX_PAGE_SIZE = 250
MAX_PAGE = 100_000
DOWNLOAD_ROWS = 5_000
BLANKS = "('', 'nan', 'none', 'null')"


def set_immbot_dependencies(config: Optional[Dict[str, Any]]):
    """Called from app.py with the 'postgres_query_runner' section."""
    global _config
    _config = config
    if not config:
        logger.warning("postgres_query_runner config missing - IMMBOT endpoints will answer 503")
        return
    db = config.get("immbot_database") or DEFAULT_DATABASE
    table = config.get("immbot_table") or DEFAULT_TABLE
    if not re.fullmatch(r"[A-Za-z0-9_]+", db):
        logger.warning(f"immbot_database '{db}' looks wrong, using {DEFAULT_DATABASE}")
        db = DEFAULT_DATABASE
    if not re.fullmatch(r"[A-Za-z0-9_]+\.[A-Za-z0-9_]+", table):
        logger.warning(f"immbot_table '{table}' looks wrong, using {DEFAULT_TABLE}")
        table = DEFAULT_TABLE
    chunks_table = config.get("immbot_chunks_table") or DEFAULT_CHUNKS_TABLE
    if not re.fullmatch(r"[A-Za-z0-9_]+\.[A-Za-z0-9_]+", chunks_table):
        logger.warning(f"immbot_chunks_table '{chunks_table}' looks wrong, using {DEFAULT_CHUNKS_TABLE}")
        chunks_table = DEFAULT_CHUNKS_TABLE
    _state.update(database=db, table=table, chunks_table=chunks_table)


def _connect():
    import psycopg2

    if not _config:
        raise HTTPException(status_code=503, detail="IMMBOT is not configured (no 'postgres_query_runner' section).")
    try:
        return psycopg2.connect(
            host=_config.get("host"),
            port=int(_config.get("port") or 5432),
            user=_config.get("user"),
            password=_config.get("password") or "",
            dbname=_state["database"],
            sslmode=_config.get("sslmode") or "prefer",
            connect_timeout=int(_config.get("connect_timeout_seconds") or 10),
            application_name="dqe_immbot_explorer",
        )
    except Exception as e:
        logger.error(f"IMMBOT database connection failed: {e}")
        raise HTTPException(status_code=502, detail="Could not connect to the data source. Please try again later.")


_pool = PgConnectionPool(_connect, "IMMBOT")


def _json_safe(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, Decimal):
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, (datetime, date, time_)):
        return v.isoformat()
    if isinstance(v, float):
        return None if v != v or v in (float("inf"), float("-inf")) else v
    if isinstance(v, (timedelta, UUID)):
        return str(v)
    return str(v)


def _run(sql: str, params: List[Any], label: str) -> Tuple[List[str], List[List[Any]]]:
    t0 = time.time()
    con, where = _snap["con"], "snapshot"
    try:
        if con is not None:
            try:
                cols, rows = _duck_run(con, sql, params)
            except Exception as e:
                # a bad copy shouldn't take the page down, Postgres still works
                logger.error(f"IMMBOT {label} failed on the snapshot, trying Postgres: {e}")
                con = None
        if con is None:
            where = "postgres"
            cols, rows = _pool.run(_for_pg(sql), params)
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"IMMBOT {label} failed: {e}")
        raise HTTPException(status_code=500, detail="Couldn't load this data. Please try again.")
    took = time.time() - t0
    # timing per query so a slow screen can be traced from the backend console
    (logger.warning if took > 5 else logger.info)(f"IMMBOT {label}: {took:.1f}s, {len(rows)} rows ({where})")
    return [c.upper() for c in cols], [[_json_safe(v) for v in r] for r in rows]


def _show_sql(sql: str, params: List[Any]) -> str:
    """Params inlined so people can read what ran. Display only."""
    parts = _for_pg(sql).split("%s")
    out = [parts[0]]
    for i, rest in enumerate(parts[1:]):
        v = params[i] if i < len(params) else None
        out.append("NULL" if v is None else str(v) if isinstance(v, (int, float)) else "'" + str(v).replace("'", "''") + "'")
        out.append(rest)
    return re.sub(r"\n\s*\n", "\n", "".join(out)).strip()


BASE = "__IMMBOT_BASE__"


def _base() -> str:
    """Every query reads FROM this. Swapped for the real source in _run: the
    snapshot table, or the Postgres subquery below."""
    return BASE


def _base_select(with_flag: bool = True) -> str:
    """The table with UPPERCASE names, the 0001-01-01 placeholder dates nulled and
    the product-level total row (no r_object_id) left out. The snapshot is a copy
    of exactly this, read with with_flag=False: the copy adds its own HAS_CHUNKS."""
    cols = []
    for c in COLUMNS:
        if c == "approved_date":
            cols.append('CASE WHEN approved_date < DATE \'1900-01-01\' THEN NULL ELSE approved_date END AS "APPROVED_DATE"')
        else:
            cols.append(f'{c} AS "{c.upper()}"')
    if with_flag:
        cols.append(f'CAST(NULL AS TEXT) AS "{HAS_CHUNKS}"')
    return (f"SELECT {', '.join(cols)} FROM {_state['table']} "
            f"WHERE r_object_id IS NOT NULL AND TRIM(r_object_id) <> ''")


def _for_pg(sql: str) -> str:
    return sql.replace(BASE, f"({_base_select()}) b")


def _not_blank(col: str) -> str:
    return f'"{col}" IS NOT NULL AND LOWER(TRIM(CAST("{col}" AS TEXT))) NOT IN {BLANKS}'


# ---------------- filters / search ----------------

def _load_obj(raw: Optional[str]) -> Dict[str, Any]:
    if not raw:
        return {}
    try:
        val = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return val if isinstance(val, dict) else {}


def _where(filters_raw: Optional[str], search_raw: Optional[str]) -> Tuple[str, List[Any]]:
    clauses, params = [], []
    for col, values in _load_obj(filters_raw).items():
        col = str(col).upper()
        if col not in FILTER_COLUMNS or not isinstance(values, list):
            continue
        # dict.fromkeys: same value twice is one parameter; capped so a crafted
        # URL can't send a query with thousands of parameters
        values = list(dict.fromkeys(str(v) for v in values if v not in (None, "") and not isinstance(v, (dict, list))))
        if len(values) > MAX_FILTER_VALUES:
            raise HTTPException(status_code=400, detail=f"Too many values picked for {col} (most is {MAX_FILTER_VALUES}).")
        if values:
            clauses.append(f'CAST("{col}" AS TEXT) IN ({", ".join(["%s"] * len(values))})')
            params.extend(values)
    for col, text in _load_obj(search_raw).items():
        col = str(col).upper()
        text = str(text or "").strip()[:MAX_SEARCH_LEN]
        if col in SEARCH_COLUMNS and text:
            # % and _ typed in a search box mean themselves, not "anything"
            escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            clauses.append(f'"{col}" ILIKE %s ESCAPE \'\\\'')
            params.append(f"%{escaped}%")
    return (f"WHERE {' AND '.join(clauses)}" if clauses else ""), params


def scope_dep(
    filters: Optional[str] = Query(None, description='JSON: {"DOMAIN": ["Clinical"], ...}'),
    search: Optional[str] = Query(None, description='JSON: {"OBJECT_NAME": "1572", ...}'),
):
    where_sql, params = _where(filters, search)
    return {"where": where_sql, "params": params, "key": {"filters": filters or "", "search": search or ""}}


# ---------------- cache ----------------
# Own cache, not unstructured's 5 minute one: the table is a daily load and an
# unfiltered pass over 5M+ rows takes 10s or more, so results are kept 30
# minutes and the no-filter screens are kept warm in the background (_warm).

CACHE_TTL = 30 * 60
CACHE_MAX = 400
_cache: Dict[str, Tuple[float, Any]] = {}
_cache_lock = threading.Lock()
_inflight: Dict[str, threading.Lock] = {}
_inflight_guard = threading.Lock()


def _cache_key(name: str, parts: Dict[str, Any]) -> str:
    # the snapshot path is in the key so a new copy never serves the old one's results
    return json.dumps({"n": name, **parts, **_state, "snap": _snap["path"]}, sort_keys=True, default=str)


def _cached(name: str, key_parts: Dict[str, Any], bypass: bool, build):
    key = _cache_key(name, key_parts)

    def hit():
        with _cache_lock:
            entry = _cache.get(key)
        if entry and time.time() - entry[0] < CACHE_TTL:
            return {**entry[1], "cached": True}
        return None

    if not bypass and (h := hit()):
        return h
    # identical requests arriving together wait for the first instead of all
    # running the same scan
    with _inflight_guard:
        lock = _inflight.setdefault(key, threading.Lock())
    try:
        with lock:
            if not bypass and (h := hit()):
                return h
            payload = build()
            with _cache_lock:
                if len(_cache) >= CACHE_MAX:
                    for k in sorted(_cache, key=lambda k: _cache[k][0])[: CACHE_MAX // 4]:
                        _cache.pop(k, None)
                _cache[key] = (time.time(), payload)
            return {**payload, "cached": False}
    finally:
        with _inflight_guard:
            if _inflight.get(key) is lock and not lock.locked():
                _inflight.pop(key, None)


def _parallel(*calls):
    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        return [f.result() for f in [pool.submit(fn, *args) for fn, *args in calls]]


VIEW = Depends(require_permission("viewUnstructured"))

# Columns that are the same on every row of a document, so one row per document
# (MIN per r_object_id) is enough and a plain COUNT(*) counts documents. That
# avoids COUNT(DISTINCT), which makes Postgres sort the whole table per chart.
# The product columns differ between a document's rows and are counted as
# distinct (document, value) pairs instead.
PRODUCT_COLUMNS = ["PRODUCT_CODE", "JJ_PROD_DISP_NAME", "JJ_COMPOUND_ASSET", "JJ_PRODUCT_CLASS"]
DOC_FACETS = [c for c in FILTER_COLUMNS if c not in PRODUCT_COLUMNS]
OVERVIEW_PRODUCT = "JJ_COMPOUND_ASSET"  # the one product column the Explore page shows by default
FACET_CAP = 1000


def _and(where_sql: str, clause: str) -> str:
    return f"{where_sql} AND {clause}" if where_sql else f"WHERE {clause}"


def _pairs_sql(col: str, where_sql: str) -> str:
    return (f'SELECT v, COUNT(*) AS docs FROM (SELECT DISTINCT "R_OBJECT_ID", CAST("{col}" AS TEXT) AS v '
            f"FROM {_base()} {where_sql}) x GROUP BY v ORDER BY docs DESC, v")


def _blank(v) -> bool:
    return v is None or str(v).strip().lower() in ("", "nan", "none", "null")


# ---------------- overview (Explore page in one go) ----------------

def _overview(scope: dict) -> dict:
    where, params = scope["where"], scope["params"]
    mins = ", ".join(f'MIN(CAST("{c}" AS TEXT)) AS c{i}' for i, c in enumerate(DOC_FACETS))
    keys = ", ".join(f"c{i}" for i in range(len(DOC_FACETS))) + ", m"
    rollup_sql = f"""
        WITH d AS MATERIALIZED (
            SELECT "R_OBJECT_ID", {mins},
                   MIN(DATE_TRUNC('month', "APPROVED_DATE")) AS m,
                   MIN("APPROVED_DATE") AS fd, MAX("APPROVED_DATE") AS ld,
                   MAX(CASE WHEN "A_STATUS" = 'Approved' THEN 1 ELSE 0 END) AS ap,
                   MAX(CASE WHEN "I_LATEST_FLAG" = 1 THEN 1 ELSE 0 END) AS lt,
                   COUNT(*) AS n
            FROM {_base()} {where}
            GROUP BY "R_OBJECT_ID")
        SELECT GROUPING({keys}) AS g, {keys}, COUNT(*), SUM(n), SUM(ap), SUM(lt), MIN(fd), MAX(ld)
        FROM d
        GROUP BY GROUPING SETS ({", ".join(f"(c{i})" for i in range(len(DOC_FACETS)))}, (m), ())
    """
    compound_sql = _pairs_sql(OVERVIEW_PRODUCT, where)
    products_sql = f'SELECT COUNT(*) FROM (SELECT DISTINCT "PRODUCT_CODE" FROM {_base()} {_and(where, _not_blank("PRODUCT_CODE"))}) x'

    (_, rows), (_, compound), (_, products) = _parallel(
        (_run, rollup_sql, params, "/overview"),
        (_run, compound_sql, params, "/overview compounds"),
        (_run, products_sql, params, "/overview products"),
    )

    n_keys = len(DOC_FACETS) + 1  # + month
    facets: Dict[str, List[List[Any]]] = {c: [] for c in DOC_FACETS}
    months: List[List[Any]] = []
    total = [0, 0, 0, 0, None, None]
    for r in rows:
        g, vals, agg = r[0], r[1:1 + n_keys], r[1 + n_keys:]
        if g == (1 << n_keys) - 1:  # the () set: everything
            total = agg
            continue
        # GROUPING() sets a bit for every column NOT grouped; the one clear bit is ours
        i = next(i for i in range(n_keys) if not g & (1 << (n_keys - 1 - i)))
        if i == n_keys - 1:
            if vals[i] is not None:
                months.append([vals[i], agg[0]])
        else:
            facets[DOC_FACETS[i]].append([vals[i], agg[0]])
    for col in facets:
        facets[col] = sorted(facets[col], key=lambda x: (-x[1], str(x[0])))[:FACET_CAP]
    facets[OVERVIEW_PRODUCT] = compound[:FACET_CAP]
    months.sort(key=lambda x: x[0])

    distinct = lambda col: sum(1 for v, _ in facets[col] if not _blank(v))
    return {
        "summary": {
            "documents": total[0] or 0, "rows": int(total[1] or 0),
            "approved_documents": int(total[2] or 0), "latest_documents": int(total[3] or 0),
            "first_approved": total[4], "last_approved": total[5],
            "products": products[0][0] if products else 0,
            "compounds": distinct(OVERVIEW_PRODUCT), "artifacts": distinct("ARTIFACT_NAME"),
            "studies": distinct("STUDY_NAME"),
        },
        "facets": facets,
        "months": months,
        "sql": _show_sql(rollup_sql, params),
        "compound_sql": _show_sql(compound_sql, params),
    }


@immbot_router.get("/overview")
def get_overview(scope: dict = Depends(scope_dep), bypass_cache: bool = Query(False), auth: dict = VIEW):
    """KPIs, every per-document facet count and documents by approval month, for
    the current filters. Three queries instead of one per chart."""
    return _cached("overview", scope["key"], bypass_cache, lambda: _overview(scope))


NO_SCOPE = {"where": "", "params": [], "key": {"filters": "", "search": ""}}


def _doc_facet_sql(col: str, where_sql: str) -> str:
    """Documents per value of a per-document column: one value per document
    (MIN, as /overview does), so a document with several rows counts once."""
    return (f'SELECT v, COUNT(*) AS docs FROM (SELECT MIN(CAST("{col}" AS TEXT)) AS v FROM {_base()} {where_sql} '
            f'GROUP BY "R_OBJECT_ID") x GROUP BY v ORDER BY docs DESC, v')


def _product_facet(col: str, scope: dict, bypass: bool) -> dict:
    """Documents per value of one column for a scope. Product columns count
    (document, value) pairs; the per-document ones one value per document."""
    def build():
        sql = _pairs_sql(col, scope["where"]) if col in PRODUCT_COLUMNS else _doc_facet_sql(col, scope["where"])
        _, rows = _run(sql, scope["params"], f"facet {col}")
        return {"rows": rows[:FACET_CAP], "sql": _show_sql(sql, scope["params"])}

    return _cached("product-facet", {**scope["key"], "column": col}, bypass, build)


@immbot_router.get("/filter-options")
def get_filter_options(
    column: str = Query(...),
    filters: Optional[str] = Query(None, description="the page's filters; the list then counts only matching documents"),
    search: Optional[str] = Query(None),
    bypass_cache: bool = Query(False),
    auth: dict = VIEW,
):
    """Values and document counts for one filter list (cascading filters).

    Counted over the documents that match every OTHER filter and the search
    boxes. The list's own filter is left out, so ticking a second value in it
    still offers the rest. No filters at all: the whole table, from the cached
    no-filter overview, so opening a list is instant."""
    column = column.upper()
    if column not in FILTER_COLUMNS:
        raise HTTPException(status_code=400, detail=f"'{column}' is not a filterable column")
    # called directly (tests), the defaults are FastAPI's Query objects
    filters = filters if isinstance(filters, str) else None
    search = search if isinstance(search, str) else None
    bypass_cache = bypass_cache is True
    given = _load_obj(filters)
    own = any(str(k).upper() == column for k in given)
    if own:
        others = {k: v for k, v in given.items() if str(k).upper() != column}
        scope = scope_dep(json.dumps(others) if others else None, search)
    else:
        # the page's own filter text, so the cache key matches its /overview
        scope = scope_dep(filters, search)
    if not scope["where"]:
        scope = NO_SCOPE
    if (column in DOC_FACETS or column == OVERVIEW_PRODUCT) and not own:
        # same filters as the page: the Explore page's overview already has
        # this list (cached), so no extra query
        rows = get_overview(scope, bypass_cache, {})["facets"][column]
    else:
        rows = _product_facet(column, scope, bypass_cache)["rows"]
    return {"column": column, "values": [{"value": v, "count": n} for v, n in rows if not _blank(v)],
            "filtered": scope is not NO_SCOPE}


@immbot_router.get("/chart/facet")
def chart_facet(
    column: str = Query(...),
    limit: int = Query(15, ge=1, le=100),
    scope: dict = Depends(scope_dep),
    bypass_cache: bool = Query(False),
    auth: dict = VIEW,
):
    """Documents per value of one product column (the per-document ones come with /overview)."""
    column = column.upper()
    if column not in FILTER_COLUMNS:
        raise HTTPException(status_code=400, detail=f"'{column}' can't be charted")
    if column in DOC_FACETS or column == OVERVIEW_PRODUCT:
        o = get_overview(scope, bypass_cache, {})
        return {"rows": o["facets"][column][:limit], "sql": o["compound_sql" if column == OVERVIEW_PRODUCT else "sql"]}
    d = _product_facet(column, scope, bypass_cache)
    return {**d, "rows": d["rows"][:limit]}


def _artifact_years(scope: dict) -> dict:
    # one row per document first (artifact and first approval), so a document
    # with several rows only counts once
    sql = f"""
        SELECT a, y, COUNT(*) AS docs FROM (
            SELECT MIN(CAST("ARTIFACT_NAME" AS TEXT)) AS a,
                   CAST(EXTRACT(YEAR FROM MIN("APPROVED_DATE")) AS INTEGER) AS y
            FROM {_base()} {scope["where"]}
            GROUP BY "R_OBJECT_ID") d
        WHERE y IS NOT NULL
        GROUP BY a, y
        ORDER BY a, y
    """
    _, rows = _run(sql, scope["params"], "/chart/artifact-years")
    return {"rows": [[a, int(y), int(n)] for a, y, n in rows], "sql": _show_sql(sql, scope["params"])}


@immbot_router.get("/chart/artifact-years")
def chart_artifact_years(scope: dict = Depends(scope_dep), bypass_cache: bool = Query(False), auth: dict = VIEW):
    """Documents per artifact per approval year, for the Explore heatmap."""
    return _cached("artifact-years", scope["key"], bypass_cache, lambda: _artifact_years(scope))


# ---------------- data table ----------------

def _chunks_first(sort_col: str, expr: str) -> str:
    """Documents with chunks lead every listing ('Yes' sorts after 'No', so DESC);
    the chosen sort applies within each group. Sorting by HAS_CHUNKS itself
    leaves it to that sort."""
    return "" if sort_col == HAS_CHUNKS else f"{expr} DESC NULLS LAST, "


def _rows_sql(where_sql: str, sort_col: str, sort_dir: str) -> Tuple[str, str]:
    """Every matching document, one row each (MIN of the rest per r_object_id).
    Used for the CSV download; pages go through _page_sql."""
    direction = "ASC" if sort_dir == "asc" else "DESC"
    cols = ", ".join('"R_OBJECT_ID"' if c == "R_OBJECT_ID" else f'MIN("{c}") AS "{c}"' for c in API_COLUMNS)
    first = _chunks_first(sort_col, f'"{HAS_CHUNKS}"')
    data_sql = (f'SELECT {cols} FROM {_base()} {where_sql} '
                f'GROUP BY "R_OBJECT_ID" ORDER BY {first}"{sort_col}" {direction} NULLS LAST, "R_OBJECT_ID"')
    count_sql = f'SELECT COUNT(*) FROM (SELECT DISTINCT "R_OBJECT_ID" FROM {_base()} {where_sql}) x'
    return data_sql, count_sql


def _page_sql(where_sql: str, sort_col: str, sort_dir: str) -> str:
    """One page: pick the page's document ids using only the sort column, then
    read just those documents' rows (index on r_object_id). Grouping every
    column of 5M rows for 50 ids took 9s."""
    direction = "ASC" if sort_dir == "asc" else "DESC"
    key = f'MIN("{sort_col}")'
    cols = ", ".join(f'MIN(b."{c}") AS "{c}"' for c in API_COLUMNS if c != "R_OBJECT_ID")
    first, p_first = _chunks_first(sort_col, "chunk_key"), _chunks_first(sort_col, "p.chunk_key")
    return (f'WITH p AS (SELECT "R_OBJECT_ID", {key} AS sort_key, MAX("{HAS_CHUNKS}") AS chunk_key '
            f'FROM {_base()} {where_sql} '
            f'GROUP BY "R_OBJECT_ID" ORDER BY {first}sort_key {direction} NULLS LAST, "R_OBJECT_ID" LIMIT %s OFFSET %s) '
            f'SELECT p."R_OBJECT_ID", {cols} '
            f'FROM p JOIN (SELECT * FROM {_base()} {where_sql}) b ON b."R_OBJECT_ID" = p."R_OBJECT_ID" '
            f'GROUP BY p."R_OBJECT_ID", p.sort_key, p.chunk_key '
            f'ORDER BY {p_first}p.sort_key {direction} NULLS LAST, p."R_OBJECT_ID"')


def _all_rows_sql(where_sql: str, sort_col: str, sort_dir: str) -> Tuple[str, str]:
    """Every matching row as the table holds it (an object shows once per row)."""
    direction = "ASC" if sort_dir == "asc" else "DESC"
    cols = ", ".join(f'"{c}"' for c in API_COLUMNS)
    first = _chunks_first(sort_col, f'"{HAS_CHUNKS}"')
    data_sql = (f'SELECT {cols} FROM {_base()} {where_sql} '
                f'ORDER BY {first}"{sort_col}" {direction} NULLS LAST, "R_OBJECT_ID", "PRODUCT_CODE"')
    count_sql = f'SELECT COUNT(*) FROM {_base()} {where_sql}'
    return data_sql, count_sql


def _check_sort(sort_col: str, all_rows: bool = False) -> str:
    """Only the table's own columns can sort (all_rows kept for the callers)."""
    sort_col = sort_col.upper()
    return sort_col if sort_col in API_COLUMNS else "OBJECT_NAME"


@immbot_router.get("/rows")
def get_rows(
    page: int = Query(1, ge=1, le=MAX_PAGE),
    page_size: int = Query(50, ge=1, le=MAX_PAGE_SIZE),
    sort_col: str = Query("OBJECT_NAME"),
    sort_dir: str = Query("asc", pattern="^(asc|desc)$"),
    scope: dict = Depends(scope_dep),
    bypass_cache: bool = Query(False),
    auth: dict = VIEW,
    all_rows: bool = Query(False, description="every row as stored, not one per object id"),
):
    """One page of documents (one row per r_object_id), or with all_rows every row."""
    all_rows = all_rows is True  # called directly (warm-up), the default is FastAPI's Query object
    sort_col = _check_sort(sort_col, all_rows)

    def build():
        if all_rows:
            data_sql, count_sql = _all_rows_sql(scope["where"], sort_col, sort_dir)
            data_sql += " LIMIT %s OFFSET %s"
            params = scope["params"] + [page_size, (page - 1) * page_size]
        else:
            _, count_sql = _rows_sql(scope["where"], sort_col, sort_dir)
            data_sql = _page_sql(scope["where"], sort_col, sort_dir)
            # the filter params appear twice (page ids, then their rows)
            params = scope["params"] + [page_size, (page - 1) * page_size] + scope["params"]
        t0 = time.time()
        (cols, rows), (_, count) = _parallel(
            (_run, data_sql, params, "/rows"),
            (_run, count_sql, scope["params"], "/rows count"),
        )
        total = count[0][0] if count else 0
        return {
            "columns": cols, "rows": rows, "total_count": total, "page": page, "page_size": page_size,
            "total_pages": max(1, -(-total // page_size)), "elapsed_ms": int((time.time() - t0) * 1000),
            "sql": _show_sql(data_sql, params), "count_sql": _show_sql(count_sql, scope["params"]),
        }

    key = {**scope["key"], "page": page, "page_size": page_size, "sort_col": sort_col, "sort_dir": sort_dir,
           "all_rows": all_rows}
    return _cached("rows", key, bypass_cache, build)


@immbot_router.get("/rows/download", dependencies=[Depends(require_permission("downloadUnstructuredData"))])
def download_rows(
    sort_col: str = Query("OBJECT_NAME"),
    sort_dir: str = Query("asc", pattern="^(asc|desc)$"),
    scope: dict = Depends(scope_dep),
    auth: dict = VIEW,
    all_rows: bool = Query(False),
):
    """Every matching document (or with all_rows, every row) as CSV, streamed."""
    all_rows = all_rows is True
    rows_sql = _all_rows_sql if all_rows else _rows_sql
    sql, _ = rows_sql(scope["where"], _check_sort(sort_col, all_rows), sort_dir)
    params = scope["params"]

    def write(header, batches):
        buf = io.StringIO()
        csv.writer(buf).writerow(header)
        yield buf.getvalue()
        for batch in batches:
            buf = io.StringIO()
            w = csv.writer(buf)
            for row in batch:
                w.writerow(["" if v is None else _json_safe(v) for v in row])
            yield buf.getvalue()

    def batches(cur):
        while batch := cur.fetchmany(DOWNLOAD_ROWS):
            yield batch

    def generate():
        con = _snap["con"]
        if con is not None:
            cur = con.cursor()
            try:
                cur.execute(_for_duck(sql), params)
                yield from write([d[0] for d in cur.description], batches(cur))
            finally:
                cur.close()
            return
        conn = _connect()
        conn.autocommit = False  # named cursors need a transaction
        try:
            with conn.cursor(name="immbot_download") as cur:
                cur.itersize = DOWNLOAD_ROWS
                cur.execute(_for_pg(sql), params)
                # a named cursor has no description until the first fetch
                first = cur.fetchmany(DOWNLOAD_ROWS)
                yield from write([d[0] for d in cur.description], chain([first], batches(cur)) if first else [])
        finally:
            conn.close()

    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="immbot_{"rows" if all_rows else "documents"}.csv"'})


@immbot_router.get("/document")
def get_document(doc_id: str = Query(..., min_length=1, max_length=200), bypass_cache: bool = Query(False), auth: dict = VIEW):
    """All rows for one object. Products are listed once each: the table can
    hold several rows per object and product that differ only in other columns."""
    def build():
        cols_sql = ", ".join(f'"{c}"' for c in API_COLUMNS)
        sql = f'SELECT {cols_sql} FROM {_base()} WHERE "R_OBJECT_ID" = %s ORDER BY "PRODUCT_CODE" LIMIT 500'
        cols, rows = _run(sql, [doc_id], "/document")
        if not rows:
            raise HTTPException(status_code=404, detail="Document not found")
        products, seen = [], set()
        for r in rows:
            d = dict(zip(cols, r))
            k = (d.get("PRODUCT_CODE"), d.get("JJ_PROD_DISP_NAME"))
            if k not in seen:
                seen.add(k)
                products.append(d)
        return {
            "document": dict(zip(cols, rows[0])),
            "products": products,
            "row_count": len(rows),
            "sql": _show_sql(sql, [doc_id]),
        }

    return _cached("document", {"doc_id": doc_id}, bypass_cache, build)


# ---------------- chunks ----------------
# The chunks table is huge (up to ~1B rows), so the only query allowed against it
# is an exact file_name match, which rides the btree index on file_name. No
# functions on the column, no joins over the metadata table, no counts across it.

CHUNK_COLUMNS = ["chunk_id", "doc_id", "chunk_index", "chunk_total", "chunk_level", "section_title",
                 "page_start", "page_end", "content_types", "chunk_text"]
CHUNKS_TIMEOUT_MS = 20_000
# each request opens its own connection; cap how many run at once so a burst
# of clicks can't open dozens of connections against the big table
_chunk_slots = threading.BoundedSemaphore(4)


def _chunks_sql() -> str:
    # MATERIALIZED pins the plan: filter by the file_name index first, then sort
    # just that document's rows. A plain ORDER BY ... LIMIT could let Postgres
    # walk the doc_id or chunk_id index in order instead, which on a billion
    # rows is a near full scan whenever the file has few or no chunks.
    return (f"WITH c AS MATERIALIZED (SELECT {', '.join(CHUNK_COLUMNS)} FROM {_state['chunks_table']} "
            f"WHERE file_name = %s) "
            f"SELECT * FROM c ORDER BY doc_id, chunk_index, chunk_level, chunk_id LIMIT {MAX_CHUNKS + 1}")


def _fetch_chunks(file_name: str) -> Tuple[List[str], List[Tuple]]:
    """Own short connection so statement_timeout can be SET LOCAL without
    leaking onto the shared pool's autocommit connections."""
    if not _chunk_slots.acquire(timeout=30):
        raise HTTPException(status_code=503, detail="The data source is busy. Please try again in a moment.")
    try:
        return _fetch_chunks_locked(file_name)
    finally:
        _chunk_slots.release()


def _fetch_chunks_locked(file_name: str) -> Tuple[List[str], List[Tuple]]:
    import psycopg2

    t0 = time.time()
    conn = _connect()
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            cur.execute(f"SET LOCAL statement_timeout = {CHUNKS_TIMEOUT_MS}")
            cur.execute(_chunks_sql(), [file_name])
            cols = [d[0] for d in cur.description]
            rows = cur.fetchall()
        conn.rollback()
    except psycopg2.errors.QueryCanceled:
        logger.warning(f"IMMBOT /chunks timed out for {file_name}")
        raise HTTPException(status_code=504, detail="Loading chunks took too long. Please try again.")
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"IMMBOT /chunks failed for {file_name}: {e}")
        raise HTTPException(status_code=500, detail="Couldn't load the chunks. Please try again.")
    finally:
        conn.close()
    logger.info(f"IMMBOT /chunks {file_name}: {time.time() - t0:.1f}s, {len(rows)} rows")
    return cols, rows


@immbot_router.get("/chunks")
def get_chunks(doc_id: str = Query(..., min_length=1, max_length=200), auth: dict = VIEW):
    """Chunks for one object: file_name in the chunks table is r_object_id + '.pdf'.
    Not cached: one doc can be megabytes of text and the lookup is an index hit."""
    doc_id = doc_id.strip()
    if not re.fullmatch(r"[A-Za-z0-9_\-]+", doc_id):
        raise HTTPException(status_code=400, detail="That doesn't look like an object ID.")
    file_name = f"{doc_id}.pdf"

    cols, rows = _fetch_chunks(file_name)
    truncated = len(rows) > MAX_CHUNKS
    chunks = []
    for r in rows[:MAX_CHUNKS]:
        d = {}
        for c, v in zip(cols, r):
            d[c.upper()] = [str(x) for x in v if x is not None] if isinstance(v, (list, tuple)) else _json_safe(v)
        chunks.append(d)
    # the same file ingested more than once shows up under several doc_ids
    ingestions = len({c.get("DOC_ID") for c in chunks})
    return {
        "file_name": file_name,
        "chunks": chunks,
        "count": len(chunks),
        "ingestions": ingestions,
        "truncated": truncated,
        "sql": _show_sql(_chunks_sql(), [file_name]),
    }


# ---------------- breakdown ----------------

@immbot_router.get("/breakdown")
def get_breakdown(
    levels: str = Query(",".join(DEFAULT_LEVELS), description="three comma separated columns"),
    scope: dict = Depends(scope_dep),
    bypass_cache: bool = Query(False),
    auth: dict = VIEW,
):
    """Three-level drill-down, distinct documents per branch (5th column: rows, kept
    so the shape matches the other explorers)."""
    cols = [c.strip().upper() for c in levels.split(",") if c.strip()]
    if len(cols) != 3 or any(c not in FILTER_COLUMNS for c in cols) or len(set(cols)) != 3:
        raise HTTPException(status_code=400, detail=f"levels needs three different columns from {FILTER_COLUMNS}")

    def build():
        a, b, c = (f'CAST("{x}" AS TEXT)' for x in cols)
        # documents per branch without COUNT(DISTINCT): group to (branch, document) first
        sql = (f'SELECT a, b, c, COUNT(*), SUM(n) FROM (SELECT {a} AS a, {b} AS b, {c} AS c, "R_OBJECT_ID", COUNT(*) AS n '
               f'FROM {_base()} {scope["where"]} GROUP BY 1, 2, 3, 4) x '
               f"GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT 20000")
        _, rows = _run(sql, scope["params"], "/breakdown")
        return {"levels": cols, "rows": rows, "sql": _show_sql(sql, scope["params"])}

    return _cached("breakdown", {**scope["key"], "levels": ",".join(cols)}, bypass_cache, build)


# ---------------- local snapshot (DuckDB) ----------------
# Every screen scanned the 5M row Postgres table, so anything filtered, past
# page 1 or searched missed the cache and took 5-10s or more. Now the table is
# copied once into a local DuckDB file and every query runs there. The copy is
# rebuilt when the source table changes (it's a daily load), checked every
# few minutes from the table's insert/delete counters. Postgres answers only
# until the first copy exists, or if a copy can't be read.
#
# Settings, all optional, in the 'postgres_query_runner' section:
#   immbot_chunks_table         schema.table for /chunks (default DEFAULT_CHUNKS_TABLE)
#   immbot_chunk_flags_max_age_hours  rebuild this often while the chunks table changes (default 6)
#   immbot_chunk_flags_timeout_seconds  cap on working out HAS_CHUNKS (default 600)
#   immbot_snapshot             false = always query Postgres (default true)
#   immbot_snapshot_dir         where the copy lives (default backend/immbot_snapshot)
#   immbot_snapshot_memory      DuckDB memory cap (default 2GB)
#   immbot_snapshot_threads     DuckDB threads (default 4)
#   immbot_snapshot_max_age_hours  rebuild at least this often (default 24)

SNAP_TABLE = "immbot"
SNAP_CHECK_SECONDS = 10 * 60
MIN_FREE_GB = 5
SNAP_TYPES = {"I_LATEST_FLAG": "DECIMAL(1,0)", "APPROVED_DATE": "TIMESTAMP"}

_snap: Dict[str, Any] = {"con": None, "path": None, "stamp": None, "chunks_stamp": None, "built_at": 0.0, "rows": None,
                         "building_since": None, "error": None}
_build_lock = threading.Lock()  # one copy at a time, whoever asks


def _setting(key: str, default):
    v = (_config or {}).get(key)
    return default if v in (None, "") else v


def _snapshot_enabled() -> bool:
    if not _config or str(_setting("immbot_snapshot", True)).lower() in ("false", "0", "no", "off"):
        return False
    try:
        import duckdb  # noqa: F401
        return True
    except ImportError:
        logger.warning("duckdb is not installed - IMMBOT queries Postgres directly (slow on the 5M row table)")
        return False


def _snap_dir() -> str:
    d = _setting("immbot_snapshot_dir", os.path.join(os.path.dirname(os.path.abspath(__file__)), "immbot_snapshot"))
    os.makedirs(d, exist_ok=True)
    return d


def _for_duck(sql: str) -> str:
    return sql.replace(BASE, f"{SNAP_TABLE} b").replace("%s", "?")


def _duck_run(con, sql: str, params: List[Any]):
    cur = con.cursor()  # own connection to the same file, so threads don't share one
    try:
        cur.execute(_for_duck(sql), params)
        cols = [d[0] for d in cur.description] if cur.description else []
        return cols, cur.fetchall()
    finally:
        cur.close()


def _duck_open(path: str, read_only: bool):
    import duckdb
    con = duckdb.connect(path, read_only=read_only, config={
        "memory_limit": str(_setting("immbot_snapshot_memory", "2GB")),
        "threads": int(_setting("immbot_snapshot_threads", 4)),
    })
    con.execute("SET enable_progress_bar = false")  # it prints straight to the server console
    return con


def _source_stamp(table: Optional[str] = None) -> Optional[str]:
    """Changes whenever the table is loaded, truncated or recreated. Cheap: no scan."""
    table = table or _state["table"]
    sql = ("SELECT c.oid, c.relfilenode, COALESCE(s.n_tup_ins, 0), COALESCE(s.n_tup_upd, 0), COALESCE(s.n_tup_del, 0) "
           "FROM pg_class c LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid WHERE c.oid = %s::regclass")
    try:
        _, rows = _pool.run(sql, [table])
        return ":".join(str(v) for v in rows[0]) if rows else None
    except Exception as e:
        logger.warning(f"IMMBOT snapshot: couldn't read {table}'s change counters: {e}")
        return None


def _chunked_ids() -> List[str]:
    """Object ids that have at least one chunk. One index probe per distinct
    document (file_name = id || '.pdf'), so the cost follows the ~250K documents,
    not the size of the chunks table: 5.6s for 70K of 249K on 2026-12-11."""
    sql = (f"SELECT m.r_object_id FROM (SELECT DISTINCT r_object_id FROM {_state['table']} "
           f"WHERE r_object_id IS NOT NULL AND TRIM(r_object_id) <> '') m "
           f"WHERE EXISTS (SELECT 1 FROM {_state['chunks_table']} c WHERE c.file_name = m.r_object_id || '.pdf')")
    timeout_ms = int(float(_setting("immbot_chunk_flags_timeout_seconds", 600)) * 1000)
    t0 = time.time()
    conn = _connect()
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            cur.execute(f"SET LOCAL statement_timeout = {timeout_ms}")
            cur.execute(sql)
            ids = [r[0] for r in cur.fetchall()]
        conn.rollback()
    finally:
        conn.close()
    logger.info(f"IMMBOT snapshot: {len(ids):,} documents have chunks ({time.time() - t0:.1f}s)")
    return ids


def _copy_to_csv(path: str):
    """The whole table (as _base_select shapes it) into a gzipped CSV, streamed."""
    conn = _connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SET statement_timeout = 0")
            cur.execute("SET DateStyle = 'ISO, YMD'")
            with gzip.open(path, "wb", compresslevel=1) as f:
                cur.copy_expert(f"COPY ({_base_select(with_flag=False)}) TO STDOUT WITH (FORMAT csv, HEADER true)", f)
    finally:
        conn.close()


def _load_csv(csv_path: str, db_path: str, stamp: Optional[str], chunked: Optional[List[str]] = None) -> int:
    """CSV -> DuckDB file. Sorted by object id so /document reads one block.
    chunked: ids with chunks, for HAS_CHUNKS; None when they couldn't be read."""
    types = ", ".join(f"'{c}': '{SNAP_TYPES.get(c, 'VARCHAR')}'" for c in SOURCE_COLUMNS)
    con = _duck_open(db_path, read_only=False)
    try:
        if chunked is None:
            flag = "CAST(NULL AS VARCHAR)"
        else:
            con.execute("CREATE TEMP TABLE chunked AS SELECT UNNEST(CAST(? AS VARCHAR[])) AS id", [list(chunked)])
            flag = "CASE WHEN \"R_OBJECT_ID\" IN (SELECT id FROM chunked) THEN 'Yes' ELSE 'No' END"
        con.execute(f"""CREATE TABLE {SNAP_TABLE} AS
            SELECT *, {flag} AS "{HAS_CHUNKS}" FROM read_csv('{csv_path.replace("'", "''")}', header = true, columns = {{{types}}},
                                   quote = '"', escape = '"', allow_quoted_nulls = false)
            ORDER BY "R_OBJECT_ID"
        """)
        n = con.execute(f"SELECT COUNT(*) FROM {SNAP_TABLE}").fetchone()[0]
        if not n:
            raise RuntimeError("the copy came back empty")
        # written last: a file without it is a half-built copy
        con.execute("CREATE TABLE snapshot_info (source_table VARCHAR, stamp VARCHAR, built_at DOUBLE, row_count BIGINT)")
        con.execute("INSERT INTO snapshot_info VALUES (?, ?, ?, ?)", [_state["table"], stamp, time.time(), n])
        con.execute("CHECKPOINT")
        return n
    finally:
        con.close()


# How long a replaced copy stays open for queries and downloads already running
# on it. Closing it frees its memory (each copy has its own buffer pool, up to
# immbot_snapshot_memory) and lets Windows delete the file, which it refuses
# while the file is open.
RETIRE_AFTER_SECONDS = 15 * 60


def _use(path: str, stamp: Optional[str], built_at: float):
    con = _duck_open(path, read_only=True)
    rows = con.execute("SELECT row_count FROM snapshot_info").fetchone()[0]
    old_con, old = _snap["con"], _snap["path"]
    _snap.update(con=con, path=path, stamp=stamp, built_at=built_at, rows=rows)
    with _cache_lock:
        _cache.clear()
    if old and old != path:
        _retire(old_con, old)


def _retire(con, path: str):
    def close_and_remove():
        try:
            if con is not None:
                con.close()
        except Exception as e:
            logger.warning(f"IMMBOT snapshot: couldn't close the old copy: {e}")
        _remove(path)

    t = threading.Timer(RETIRE_AFTER_SECONDS, close_and_remove)
    t.daemon = True
    t.name = "immbot-retire-copy"
    t.start()


def _remove(path: str):
    for p in (path, path + ".wal"):
        try:
            os.remove(p)
        except FileNotFoundError:
            pass
        except OSError as e:
            logger.warning(f"IMMBOT snapshot: couldn't delete {p}: {e}")


def _open_existing():
    """After a restart: reuse the newest finished copy of this table, drop the rest."""
    files = sorted(glob.glob(os.path.join(_snap_dir(), "immbot_*.duckdb")), reverse=True)
    for p in glob.glob(os.path.join(_snap_dir(), "load_*.csv.gz")):
        _remove(p)
    for path in files:
        if _snap["path"] is None:
            try:
                con = _duck_open(path, read_only=True)
                info = con.execute("SELECT source_table, stamp, built_at FROM snapshot_info").fetchone()
                cols = [r[0] for r in con.execute(f"DESCRIBE {SNAP_TABLE}").fetchall()]
                con.close()
                # a copy made before a column was added would fail every query
                if info and info[0] == _state["table"] and cols == API_COLUMNS:
                    _use(path, info[1], info[2])
                    logger.info(f"IMMBOT snapshot: using {os.path.basename(path)}")
                    continue
            except Exception as e:
                logger.info(f"IMMBOT snapshot: skipping {os.path.basename(path)}: {e}")
        if path != _snap["path"]:
            _remove(path)


def _build(stamp: Optional[str]):
    d = _snap_dir()
    free_gb = shutil.disk_usage(d).free / 1e9
    if free_gb < MIN_FREE_GB:
        raise RuntimeError(f"only {free_gb:.1f} GB free in {d}, need {MIN_FREE_GB}")
    tag = datetime.now().strftime("%Y%m%d_%H%M%S")
    csv_path = os.path.join(d, f"load_{tag}.csv.gz")
    db_path = os.path.join(d, f"immbot_{tag}.duckdb")
    t0 = time.time()
    try:
        chunks_stamp = _source_stamp(_state["chunks_table"])
        _copy_to_csv(csv_path)
        try:
            chunked = _chunked_ids()
        except Exception as e:
            # the copy is still worth having; HAS_CHUNKS is just blank until the next one
            logger.warning(f"IMMBOT snapshot: couldn't work out which documents have chunks: {e}")
            chunked, chunks_stamp = None, None
        t1 = time.time()
        n = _load_csv(csv_path, db_path, stamp, chunked)
    except BaseException:
        _remove(db_path)
        raise
    finally:
        _remove(csv_path)
    _use(db_path, stamp, time.time())
    _snap["chunks_stamp"] = chunks_stamp
    logger.info(f"IMMBOT snapshot built: {n:,} rows, copy {t1 - t0:.0f}s, load {time.time() - t1:.0f}s")


def _claim_build() -> bool:
    """Take the build slot. False if a build is already running (that one counts)."""
    if not _build_lock.acquire(blocking=False):
        return False
    _snap.update(building_since=time.time(), error=None)
    return True


def _run_claimed_build(stamp: Optional[str], why: str):
    """Build after _claim_build() said yes; always gives the slot back."""
    try:
        logger.info(f"IMMBOT snapshot: building ({why})")
        _build(stamp)
    except Exception as e:
        _snap["error"] = getattr(e, "detail", None) or str(e)
        raise
    finally:
        _snap["building_since"] = None
        _build_lock.release()


def _refresh_due(seen: Dict[str, Any]) -> bool:
    """Rebuild when there is no copy, the copy is too old, or the source changed
    and then stayed the same for one check (so a load in progress finishes first)."""
    if _snap["con"] is None:
        return True
    age = time.time() - _snap["built_at"]
    if age > float(_setting("immbot_snapshot_max_age_hours", 24)) * 3600:
        return True
    # chunks are ingested all day: refresh HAS_CHUNKS every few hours, but only
    # when the chunks table actually changed
    if (age > float(_setting("immbot_chunk_flags_max_age_hours", 6)) * 3600
            and _source_stamp(_state["chunks_table"]) != _snap["chunks_stamp"]):
        logger.info("IMMBOT snapshot: chunks table changed, rebuilding to refresh HAS_CHUNKS")
        return True
    stamp = _source_stamp()
    if not stamp or stamp == _snap["stamp"]:
        seen["stamp"] = None
        return False
    if stamp != seen.get("stamp"):
        seen["stamp"] = stamp
        logger.info("IMMBOT snapshot: source table changed, rebuilding once it settles")
        return False
    return True


def _status() -> dict:
    return {
        "enabled": _snapshot_enabled(),
        "live": _snap["con"] is None,  # no copy yet, pages read Postgres directly
        "built_at": _snap["built_at"] or None,
        "rows": _snap["rows"],
        "building": _snap["building_since"] is not None,
        "building_since": _snap["building_since"],
        "error": _snap["error"],
    }


@immbot_router.get("/snapshot")
def snapshot_status(auth: dict = VIEW):
    """When the copy the page reads was taken, and whether a new one is being made."""
    return _status()


@immbot_router.post("/snapshot/refresh")
def snapshot_refresh(auth: dict = VIEW):
    """Pull live data: copy the table again now instead of waiting for the
    scheduled check. Answers at once; the page polls /snapshot until done."""
    if not _snapshot_enabled():
        return {**_status(), "result": "live"}  # no copy in use, every query is already live
    stamp = _source_stamp()
    # "current" only when neither the table nor the chunks behind HAS_CHUNKS moved
    chunks_current = _source_stamp(_state["chunks_table"]) == _snap["chunks_stamp"]
    if _snap["con"] is not None and stamp and stamp == _snap["stamp"] and chunks_current:
        return {**_status(), "result": "current"}
    if not _claim_build():
        return {**_status(), "result": "building"}
    who = ((auth or {}).get("user") or {}).get("email", "someone")

    def run():
        try:
            _run_claimed_build(stamp, f"requested by {who}")
        except Exception as e:
            logger.warning(f"IMMBOT snapshot build requested by {who} failed: {e}")

    threading.Thread(target=run, name="immbot-pull-live", daemon=True).start()
    return {**_status(), "result": "started"}


# ---------------- keep the no-filter screens warm ----------------

_warm_started = False


def _warm_once():
    """What a person sees first: Explore (with the heatmap), facet lists, Data table page 1, Breakdown."""
    get_overview(NO_SCOPE, True, {})
    chart_artifact_years(NO_SCOPE, True, {})
    get_rows(1, 50, "OBJECT_NAME", "asc", NO_SCOPE, True, {})
    get_breakdown(",".join(DEFAULT_LEVELS), NO_SCOPE, True, {})
    for col in PRODUCT_COLUMNS:
        if col != OVERVIEW_PRODUCT:
            _product_facet(col, NO_SCOPE, True)


def _warm():
    t0 = time.time()
    try:
        _warm_once()
        logger.info(f"IMMBOT cache warmed in {time.time() - t0:.1f}s")
    except Exception as e:
        logger.warning(f"IMMBOT cache warm failed: {e}")


def _warm_loop():
    time.sleep(5)  # let the app finish starting
    snapshot = _snapshot_enabled()
    if snapshot:
        try:
            _open_existing()
        except Exception as e:
            logger.warning(f"IMMBOT snapshot: couldn't look for an existing copy: {e}")
        # no copy of this table yet (first start, or the table was switched):
        # build it before warming. The build takes ~30s; warming from Postgres
        # first takes minutes and is thrown away once the copy lands.
        if _snap["path"] is None:
            try:
                if _claim_build():
                    _run_claimed_build(_source_stamp(), "no copy of this table yet")
            except Exception as e:
                logger.warning(f"IMMBOT snapshot build failed, answering from Postgres for now: {e}")
    _warm()
    warmed_at, warmed_path, checked_at, seen = time.time(), _snap["path"], 0.0, {}
    while True:
        if snapshot and time.time() - checked_at >= SNAP_CHECK_SECONDS:
            checked_at = time.time()
            try:
                if _refresh_due(seen) and _claim_build():
                    _run_claimed_build(_source_stamp(), "scheduled")
                    seen = {}
            except Exception as e:
                logger.warning(f"IMMBOT snapshot build failed, still answering from "
                               f"{'the previous copy' if _snap['con'] else 'Postgres'}: {e}")
        # refresh a bit before entries expire so nobody lands on a cold cache,
        # and right away when a new copy came in (the cache was cleared)
        if _snap["path"] != warmed_path or time.time() - warmed_at > CACHE_TTL - 120:
            _warm()
            warmed_at, warmed_path = time.time(), _snap["path"]
        time.sleep(30)


def start_warming():
    global _warm_started
    if _warm_started or not _config:
        return
    _warm_started = True
    threading.Thread(target=_warm_loop, name="immbot-warm", daemon=True).start()
