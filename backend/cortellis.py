"""Virtual Regulator -> External -> Cortellis.

Cortellis tables live in DEV_RAW.POC_CORE as RDH_*_PILL4R_DATA. Everything Cortellis
lives in this file (and CortellisExplorer.jsx on the page), so changes here don't
touch the other explorers. Same Snowflake connection + cache as unstructured.py.

Each table has a spec in TABLES saying which columns matter:
  title    - main text column for a record
  facets   - low-cardinality columns, become the charts + filters
  split    - facets that hold comma lists ("Oncology,CNS"), counted per item
  date     - column for the by-year chart (+ optional Snowflake date format)
  year     - use this numeric year column instead of a date
  grid     - default columns for the Records grid (All columns shows everything)
  search   - columns the search box looks in (all of them is too slow on 500k rows)
  text     - long text shown first in the record drawer
  url      - link column
  recent   - date column for "latest" / last 12 months when `date` isn't one (defaults to date)
  cross    - two facets for the heatmap (rows, columns)
  leaders  - high-cardinality column for the "top N" list (sponsor, company...), (col, label, split?)
  measures - numeric columns for the distribution cards, (col, label, unit)

Tables are big (RP_TRIALS ~570k rows) so filtering, search, sort and paging
all happen in Snowflake.
"""
from __future__ import annotations

import json
import logging
import re
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse

from auth import require_permission
from unstructured import _cache_get, _cache_key, _cache_set, _render_sql_for_display, _run, _to_json_safe

logger = logging.getLogger(__name__)

DB, SCHEMA = "DEV_RAW", "POC_CORE"
MAX_PAGE = 200
CELL_CUT = 600        # grid cells get cut, the drawer loads the full row
ROW_BATCH = 20        # grid rows per streamed line
TOP_VALUES = 12
YEAR_MIN, YEAR_MAX = 1950, 2040

_cortellis = lambda table, label, blurb: {  # noqa: E731  RWE + approval packages share a shape
    "label": label, "table": table, "blurb": blurb,
    "title": "title", "date": ("publishedOn", None), "url": None, "text": "abstract", "key": "id",
    "facets": ["docTypes", "source", "country", "versions", "ReasonForUpdate", "therapeuticArea"],
    "split": ["versions", "therapeuticArea"],
    "grid": ["number", "title", "docTypes", "source", "country", "products", "therapeuticArea",
             "indication", "publishedOn", "lastUpdatedDate"],
    "search": ["title", "products", "keywords", "indication", "number"],
    "cross": ("docTypes", "country"),
    "leaders": ("products", "Top products", True),
    "extract": "externalUrl",   # link column that has extracted text in Postgres
}

TABLES: Dict[str, Dict[str, Any]] = {
    "rp_trials": {
        "label": "RP Trials", "table": "RDH_RP_TRIALS_PILL4R_DATA",
        "cross": ("trialPhase", "trialStatus"),
        "leaders": ("trialSponsors", "Top sponsors", True),
        "measures": [("trailInfo_trialTargetAccrual", "Target accrual", "patients"),
                     ("trailInfo_trialTiming_totalTrialDuration", "Total trial duration", "months")],
        "blurb": "Clinical trials from TrialTrove",
        "title": "trialTitle", "date": ("trailInfo_trialStartDate", None), "url": "recordUrl",
        "text": "trailInfo_trialObjective", "key": "id",
        "facets": ["trialPhase", "trialStatus", "name", "trailInfo_trialRecordType",
                   "trailInfo_trialPatientCriteria_gender", "trailInfo_trialPatientCriteria_ageGroup"],
        "split": ["trailInfo_trialPatientCriteria_ageGroup"],
        "labels": {"name": "Therapeutic area", "trailInfo_trialRecordType": "Record type",
                   "trailInfo_trialPatientCriteria_gender": "Gender",
                   "trailInfo_trialPatientCriteria_ageGroup": "Age group"},
        "grid": ["trialId", "trialTitle", "trialPhase", "trialStatus", "name", "diseases",
                 "trialSponsors", "trialCountries", "startDate", "primaryCompletion", "recordUrl"],
        "search": ["trialTitle", "diseases", "trialSponsors", "trialId", "mechanismsOfAction"],
    },
    "rp_products": {
        "label": "RP Products", "table": "RDH_RP_PRODUCTS_PILL4R_DATA",
        "cross": ("origin", "developmentStatus"),
        "leaders": ("originatorName", "Top originators", False),
        "measures": [("molecularWeight", "Molecular weight", "g/mol"), ("firstLaunchYear", "First launch year", "year")],
        "blurb": "Drug pipeline from Pharmaprojects",
        "title": "drugPrimaryName", "year": "firstLaunchYear", "recent": ("latestChangeDate", None), "url": "recordUrl",
        "text": "overview", "key": "id",
        "facets": ["globalStatus", "developmentStatus", "origin", "originatorCountry", "orphanDrug", "nce"],
        "labels": {"nce": "New chemical entity", "firstLaunchYear": "First launch"},
        "grid": ["drugId", "drugPrimaryName", "globalStatus", "developmentStatus", "originatorName",
                 "indication", "mechanismsOfAction", "drugTherapeuticClasses", "firstLaunchYear",
                 "latestChangeDate", "recordUrl"],
        "search": ["drugPrimaryName", "drugNameSynonyms", "originatorName", "indication", "mechanismsOfAction"],
        "stereo": "globalStatus",  # (+)/(-) single-hand drugs; the column holds each drug's status
    },
    "cortellis_rwe": _cortellis("RDH_CORTELLIS_RWE_PILL4R_DATA", "Cortellis Real World Evidence",
                                "Approval packages flagged as real world evidence"),
    "rp_reg_milestone": {
        "label": "RP Regulatory Milestone", "table": "RDH_RP_REG_MILESTONE_PILL4R_DATA",
        "cross": ("eventPhase", "therapeuticArea"),
        "leaders": ("companyLead", "Top companies", False),
        "measures": [("likelihoodOfApproval", "Likelihood of approval", "%")],
        "blurb": "Regulatory events from BioMedtracker",
        "title": "brandName", "date": ("eventDate", None), "url": "recordUrl",
        "text": "eventAnalysis", "key": "id",
        "facets": ["eventType", "eventPhase", "drugPhase", "drugClassification", "therapeuticArea", "companyLeadType"],
        "grid": ["eventDate", "brandName", "genericName", "eventType", "eventPhase", "indication",
                 "companyLead", "therapeuticArea", "likelihoodOfApproval", "recordUrl"],
        "search": ["brandName", "genericName", "companyLead", "indication", "eventType"],
    },
    "rp_pmrc": {
        "label": "RP PMRC", "table": "RDH_RP_PRED_PMRC_PILL4R_DATA",
        "cross": ("status", "CDER_OR_CBER"),
        "leaders": ("APPLICANT", "Top applicants", False),
        "blurb": "Postmarketing requirements and commitments",
        "title": "PRODUCT", "date": ("NDA_BLA_APPROVAL_DATE", "MM/DD/YY"), "url": None,
        "text": "CMT_DESC", "key": "id",
        "facets": ["status", "CDER_OR_CBER", "SUBPART_FLAG", "CMT_DOC_TYPE"],
        "labels": {"CDER_OR_CBER": "Center", "SUBPART_FLAG": "Subpart", "CMT_DOC_TYPE": "Doc type",
                   "NDA_BLA_APPROVAL_DATE": "Approval date"},
        "grid": ["NDA_NUMBER", "PRODUCT", "APPLICANT", "status", "CMT_NUMBER", "CMT_DESC",
                 "NDA_BLA_APPROVAL_DATE", "FINAL_REPORT_DUE_DATE", "CDER_OR_CBER"],
        "search": ["PRODUCT", "APPLICANT", "CMT_DESC", "NDA_NUMBER"],
    },
    "reg_pred_meeting": {
        "label": "Reg Pred Meeting", "table": "RDH_REG_PRED_MEETING_PILL4R_DATA",
        "cross": ("CommitteeName", "VoteApproval"),
        "leaders": ("CompanyName", "Top companies", False),
        "blurb": "FDA advisory committee meetings and votes",
        "title": "ProductName", "date": ("ADCOMMDate", None), "url": None,
        "text": "FDALetterStatement", "key": "id",
        "facets": ["CommitteeName", "FDAActionName", "VoteApproval", "ApplicationType", "ReviewType1", "therapeuticArea"],
        "split": ["therapeuticArea"],
        "labels": {"CommitteeName": "Committee", "FDAActionName": "FDA action", "ReviewType1": "Review type",
                   "ADCOMMDate": "AdComm date"},
        "grid": ["ADCOMMDate", "ProductName", "ActiveIngredients", "CompanyName", "CommitteeName",
                 "ApplicationType", "VoteApproval", "VoteEfficacy", "VoteSafety", "FDAActionName", "FDADecisionDate"],
        "search": ["ProductName", "ActiveIngredients", "CompanyName", "Indication", "CommitteeName"],
    },
    "rp_safety_warnings": {
        "label": "RP Products Safety Warnings", "table": "RDH_RP_PRODUCTS_SAFETY_WARNINGS_PILL4R_DATA",
        "cross": ("origin", "globalStatus"),
        "leaders": ("originatorName", "Top originators", False),
        "blurb": "Regulatory safety warnings on launched drugs",
        "title": "drugPrimaryName", "date": ("eventDate", None), "url": "recordUrl",
        "text": "eventDetails", "key": "id",
        "facets": ["globalStatus", "origin", "originatorCountry", "developmentStatus", "deliveryMediums"],
        "grid": ["eventDate", "drugPrimaryName", "eventDetails", "originatorName", "indication",
                 "globalStatus", "mechanismsOfAction", "recordUrl"],
        "search": ["drugPrimaryName", "eventDetails", "originatorName", "indication"],
        "stereo": None,
    },
    "hanews": {
        "label": "HA News", "table": "RDH_HANEWS_PILL4R_DATA",
        "cross": ("region", "document_type"),
        "leaders": ("country", "Top countries", False),
        "measures": [("confidenceLevel", "ML confidence", "%")],
        "blurb": "Health authority news, guidance and legislation",
        "title": "title", "date": ("publishedOn", None), "url": "externalUrl",
        "text": "summary", "key": "id",
        "facets": ["agency", "region", "document_type", "categories", "source", "docTypes"],
        "split": ["categories"],
        "labels": {"document_type": "Document type", "docTypes": "Doc types"},
        "grid": ["publishedOn", "title", "agency", "country", "region", "document_type", "categories",
                 "summary", "externalUrl"],
        "search": ["title", "summary", "agency", "keywords", "country"],
    },
    "cortellis_approval": _cortellis("RDH_CORTELLIS_APPROVAL_PACKAGE_PILL4R_DATA", "Cortellis Approval Package",
                                     "FDA, EMA and PMDA approval packages"),
}

cortellis_router = APIRouter(prefix="/api/cortellis", tags=["Cortellis"])
PERM = require_permission("viewUnstructured")


# ------------------------------------------------------------------ helpers

def _fq(spec) -> str:
    return f"{DB}.{SCHEMA}.{spec['table']}"


def _q(col: str) -> str:
    return '"' + col.replace('"', '""') + '"'


def _spec(tid: str):
    if tid not in TABLES:
        raise HTTPException(status_code=404, detail=f"Unknown Cortellis table '{tid}'")
    return TABLES[tid]


def _run_or_fail(sql, params, what):
    try:
        return _run(sql, params)
    except HTTPException:
        raise
    except FileNotFoundError as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        logger.error(f"Cortellis {what} failed: {e}")
        raise HTTPException(status_code=500, detail="Couldn't load this data. Please try again.")


def _merge(payload, part):
    # "rows+" style keys append to a list, the rest replace. page does the same
    for k, v in part.items():
        if k.endswith("+"):
            payload.setdefault(k[:-1], []).extend(v)
        else:
            payload[k] = v


def _stream(name, args, bypass, parts):
    """NDJSON, one line per finished piece so the page draws as data lands
    instead of waiting on the slowest query. cache hit = one line."""
    key = _cache_key(name, args)
    hit = None if bypass else _cache_get(key)

    def gen():
        if hit is not None:
            yield json.dumps({**hit, "cached": True}, default=str) + "\n"
            return
        payload = {}
        try:
            for part in parts():
                _merge(payload, part)
                yield json.dumps(part, default=str) + "\n"
        except HTTPException as e:
            yield json.dumps({"error": e.detail}) + "\n"
            return
        except Exception as e:
            logger.error(f"Cortellis {name} stream failed: {e}")
            yield json.dumps({"error": "Couldn't load this data. Please try again."}) + "\n"
            return
        _cache_set(key, payload)  # only whole payloads get cached

    # X-Accel-Buffering: stop nginx holding the lines back
    return StreamingResponse(gen(), media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def _columns(spec, bypass: bool) -> List[str]:
    key = _cache_key("cortellis-cols", {"t": spec["table"]})
    hit = None if bypass else _cache_get(key)
    if hit is not None:
        return hit
    res = _run_or_fail(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
        "WHERE TABLE_SCHEMA = %(s)s AND TABLE_NAME = %(t)s ORDER BY ORDINAL_POSITION",
        {"s": SCHEMA, "t": spec["table"]}, "columns")
    cols = [r[0] for r in res.rows]
    _cache_set(key, cols)
    return cols


def _year_sql(spec):
    if spec.get("year"):
        expr = f"TRY_TO_NUMBER({_q(spec['year'])})"
    elif spec.get("date"):
        col, fmt = spec["date"]
        expr = (f"YEAR(TRY_TO_DATE({_q(col)}, '{fmt}'))" if fmt
                else f"YEAR(TRY_TO_TIMESTAMP_NTZ(REPLACE({_q(col)}, 'Z', '')))")
    else:
        return None
    return expr


def _date_sql(spec):
    col, fmt = spec.get("recent") or spec.get("date") or (None, None)
    if not col:
        return None
    return (f"TRY_TO_DATE({_q(col)}, '{fmt}')" if fmt
            else f"TO_DATE(TRY_TO_TIMESTAMP_NTZ(REPLACE({_q(col)}, 'Z', '')))")


def _stack_facet(spec, cols):
    # first plain facet colours the year chart
    return next((c for c in spec["facets"] if c in cols and c not in spec.get("split", [])), None)


# ------------------------------------------------------------------ single-hand (chiral) drugs
# Drug names like "(-)-pantoprazole, Sunovion" carry the optical rotation prefix:
# (-) / (+) is one mirror-image form developed on its own, (+/-) a 50/50 mix.
# It is read from the name, so it works on the live table with no extra data.
STEREO = "__stereo"
STEREO_LABEL = "Stereo form"
ST_MINUS, ST_PLUS, ST_RS, ST_MIX, ST_NONE = "Single hand (−)", "Single hand (+)", "Single hand (R/S)", "Mixture (±)", "Not marked"
STEREO_ORDER = [ST_MINUS, ST_PLUS, ST_RS, ST_MIX, ST_NONE]

# The prefixes Cortellis uses, checked in this order (a mixture written "(R,S)" wins over
# a single R/S form). Both notations name one mirror-image form: (+)/(-) by how it turns
# light, (R)/(S) or (2R,4S) by its 3D arrangement. Isotopes like "(18)F" and codes like
# "(E1)" match none of these, so they stay "Not marked".
_CENTRE = r"([0-9]+'?[RS]|[RS])"
STEREO_PATTERNS = [
    (ST_MIX, r"^\((±|\+/-|\+-|rac|RAC|Rac|RS|SR|R/S|S/R|R-S|S-R|R,S|S,R|R\*,S\*)\)[- ]"),
    (ST_MINUS, r"^\((-|−|l)\)[- ]"),
    (ST_PLUS, r"^\((\+|d)\)[- ]"),
    (ST_RS, rf"^\({_CENTRE}( *, *{_CENTRE})*\)[- ]"),
]
STEREO_PREFIX = r"^\((±|\+/-|\+-|rac|RAC|Rac|RS|SR|R/S|S/R|R-S|S-R|R,S|S,R|R\*,S\*|-|−|\+|l|d|" + _CENTRE + r"( *, *" + _CENTRE + r")*)\)[- ] *"


_STEREO_RES = [(label, re.compile(pat)) for label, pat in STEREO_PATTERNS]
_STEREO_PREFIX_RE = re.compile(STEREO_PREFIX)


def _has_stereo(spec) -> bool:
    return "stereo" in spec


def _sql_lit(v: str) -> str:
    return "'" + v.replace("\\", "\\\\").replace("'", "''") + "'"


def _stereo_sql(spec) -> str:
    n = f"TRIM({_q(spec['title'])}::STRING)"
    # REGEXP_LIKE matches the whole string, hence the trailing .*
    whens = " ".join(f"WHEN REGEXP_LIKE({n}, {_sql_lit(pat + '.*')}, 's') THEN '{label}'" for label, pat in STEREO_PATTERNS)
    return f"CASE {whens} ELSE '{ST_NONE}' END"


def _stereo_base_sql(spec) -> str:
    # "(-)-pantoprazole, Sunovion" -> "pantoprazole": prefix off, developer/place after the comma off
    n = f"TRIM({_q(spec['title'])}::STRING)"
    return f"LOWER(TRIM(REGEXP_REPLACE(REGEXP_REPLACE({n}, {_sql_lit(STEREO_PREFIX)}, ''), ',.*$', '')))"


def stereo_kind(name: str) -> str:
    n = (name or "").strip()
    for label, rx in _STEREO_RES:
        if rx.match(n):
            return label
    return ST_NONE


def stereo_base(name: str) -> str:
    s = _STEREO_PREFIX_RE.sub("", (name or "").strip())
    return s.split(",")[0].strip().lower()


GREEK = {"α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon", "ζ": "zeta", "η": "eta",
         "θ": "theta", "ι": "iota", "κ": "kappa", "λ": "lambda", "μ": "mu", "ν": "nu", "ξ": "xi",
         "ο": "omicron", "π": "pi", "ρ": "rho", "σ": "sigma", "τ": "tau", "υ": "upsilon", "φ": "phi",
         "χ": "chi", "ψ": "psi", "ω": "omega"}


def _greek_variants(q: str) -> List[str]:
    """The search text with Greek letters spelled out, and with spelled-out ones as letters."""
    words = q
    for ch, word in GREEK.items():
        words = words.replace(ch, word).replace(ch.upper(), word)
    letters = re.sub(r"(?i)(?<![a-z])(" + "|".join(sorted(GREEK.values(), key=len, reverse=True)) + r")(?![a-z])",
                      lambda m: next(ch for ch, w in GREEK.items() if w == m.group(1).lower()), q)
    out = [words, letters]
    if "β" in letters:  # beta is also stored as "ß", and garbled as "Ã" + U+009F
        out += [letters.replace("β", "ß"), letters.replace("β", "Ã\u009f")]
    return out


def _sort_name_sql(col: str) -> str:
    """Sort key for a name column: Greek letters read as words, so "β-sitosterol" sorts
    with the B's (as "beta-sitosterol") instead of after Z, where Unicode puts it."""
    expr = f"LOWER({_q(col)}::STRING)"
    # beta also arrives as the German "ß" and, garbled upstream, as "Ã" + CHR(159)
    expr = f"REPLACE(REPLACE({expr}, 'ã' || CHR(159), 'beta'), 'ß', 'beta')"
    for ch, word in GREEK.items():
        expr = f"REPLACE({expr}, '{ch}', '{word}')"
    return expr


def _like_escape(v: str) -> str:
    return v.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _split_sql(col):
    # "a, b,c" -> ",a,b,c," so one value can be matched with LIKE '%,v,%'
    return f"(',' || REGEXP_REPLACE({_q(col)}, '\\\\s*,\\\\s*', ',') || ',')"


def _where(spec, filters: Dict[str, List[str]], q: str, years, params: Dict[str, Any], skip=None) -> str:
    """Filters are {facet: [values]} (OR inside a facet, AND across facets).
    skip leaves one facet out so its own chart still shows the other options."""
    parts = []
    split = set(spec.get("split", []))
    for fi, (col, vals) in enumerate(filters.items()):
        if col == skip or not vals:
            continue
        ors = []
        for vi, v in enumerate(vals):
            p = f"f{fi}_{vi}"
            if col == STEREO:
                params[p] = v
                ors.append(f"{_stereo_sql(spec)} = %({p})s")
            elif col in split:
                params[p] = f"%,{_like_escape(v)},%"
                ors.append(f"{_split_sql(col)} LIKE %({p})s ESCAPE '\\\\'")
            else:
                params[p] = v
                ors.append(f"TRIM({_q(col)}::STRING) = %({p})s")
        parts.append("(" + " OR ".join(ors) + ")")
    if q:
        # "beta-sitosterol" also finds "β-sitosterol" and the other way round
        variants = [q] + [v for v in _greek_variants(q) if v != q]
        ors = []
        for i, v in enumerate(variants[:5]):
            name = "q" if i == 0 else f"q{i}"
            params[name] = f"%{_like_escape(v)}%"
            ors += [f"{_q(c)}::STRING ILIKE %({name})s ESCAPE '\\\\'" for c in spec["search"]]
        parts.append("(" + " OR ".join(ors) + ")")
    ysql = _year_sql(spec)
    if years and ysql:
        params["y0"], params["y1"] = years
        parts.append(f"{ysql} BETWEEN %(y0)s AND %(y1)s")
    return (" WHERE " + " AND ".join(parts)) if parts else ""


def _parse_filters(spec, raw: str) -> Dict[str, List[str]]:
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail="filters must be JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="filters must be an object")
    out = {}
    for col, vals in data.items():
        if col not in spec["facets"] and not (col == STEREO and _has_stereo(spec)):
            # old / hand-edited link, just skip it rather than break the page
            logger.info(f"Cortellis {spec['label']}: ignoring unknown filter '{col}'")
            continue
        if isinstance(vals, list) and vals:
            out[col] = [str(v)[:300] for v in vals[:50]]
    return out


def _parse_years(raw: str):
    if not raw:
        return None
    try:
        a, b = (int(x) for x in raw.split("-"))
    except ValueError:
        return None  # bad value from a link, show all years
    if not (1000 <= a <= 9999 and 1000 <= b <= 9999):
        return None
    return (min(a, b), max(a, b))


def _label(spec, col):
    return spec.get("labels", {}).get(col)


# ------------------------------------------------------------------ routes

@cortellis_router.get("/sources")
def get_sources(bypass_cache: bool = Query(False), auth: dict = Depends(PERM)):
    def parts():
        # cards straight away from config, counts follow
        yield {"sources": [{"id": tid, "label": s["label"], "blurb": s.get("blurb"), "table": _fq(s)}
                           for tid, s in TABLES.items()]}
        # ROW_COUNT from metadata, no COUNT(*) over 500k rows
        counts = {}
        try:
            names = ", ".join(f"'{s['table']}'" for s in TABLES.values())
            res = _run(f"SELECT TABLE_NAME, ROW_COUNT, LAST_ALTERED FROM {DB}.INFORMATION_SCHEMA.TABLES "
                       f"WHERE TABLE_SCHEMA = '{SCHEMA}' AND TABLE_NAME IN ({names})", {})
            counts = {r[0]: (_to_json_safe(r[1]), _to_json_safe(r[2])) for r in res.rows}
        except Exception as e:
            logger.warning(f"Cortellis row counts failed: {e}")
        out = []
        for tid, s in TABLES.items():
            rows, altered = counts.get(s["table"], (None, None))
            out.append({"id": tid, "label": s["label"], "blurb": s.get("blurb"), "table": _fq(s),
                        "rows": rows, "updated": altered})
        yield {"sources": out}
    return _stream("cortellis-sources", {}, bypass_cache, parts)


@cortellis_router.get("/meta/{tid}")
def get_meta(tid: str, bypass_cache: bool = Query(False), auth: dict = Depends(PERM)):
    """What the page needs to lay out a table: facets, labels, grid columns."""
    spec = _spec(tid)
    cols = _columns(spec, bypass_cache)
    labels = {c: _label(spec, c) for c in cols if _label(spec, c)}
    if _has_stereo(spec):
        labels[STEREO] = STEREO_LABEL
    return {
        "id": tid, "label": spec["label"], "blurb": spec.get("blurb"), "table": _fq(spec),
        "facets": [f for f in spec["facets"] if f in cols] + ([STEREO] if _has_stereo(spec) and spec["title"] in cols else []),
        "grid": ([EXT_COL] if _has_extract(spec, cols) else []) + [c for c in spec["grid"] if c in cols],
        "columns": cols, "labels": {**labels, **({EXT_COL: "Extracted text"} if _has_extract(spec, cols) else {})},
        "title": spec["title"], "text": spec.get("text"), "url": spec.get("url"), "key": spec.get("key"),
        "search": spec["search"],
        "extract": spec.get("extract"),
        "has_years": bool(_year_sql(spec)),
        "year_label": _label(spec, spec.get("year") or (spec.get("date") or [None])[0]) or "Year",
    }


@cortellis_router.get("/overview/{tid}")
def get_overview(
    tid: str,
    filters: str = Query(""),
    q: str = Query("", max_length=200),
    years: str = Query(""),
    bypass_cache: bool = Query(False),
    auth: dict = Depends(PERM),
):
    spec = _spec(tid)
    f = _parse_filters(spec, filters)
    yrs = _parse_years(years)
    args = {"tid": tid, "f": f, "q": q.strip(), "y": yrs}

    def parts():
        t = _fq(spec)
        cols = set(_columns(spec, bypass_cache))
        params: Dict[str, Any] = {}
        total = _run_or_fail(f"SELECT COUNT(*) FROM {t}{_where(spec, f, args['q'], yrs, params)}",
                             params, "overview count").rows[0][0]
        yield {"id": tid, "total": total}

        # every facet in one round trip. each one skips its own filter so the
        # chart still shows what else you could tick.
        selects, params = [], {}
        split = set(spec.get("split", []))
        for i, col in enumerate(c for c in spec["facets"] if c in cols):
            w = _where(spec, f, args["q"], yrs, params, skip=col)
            if col in split:
                src = f"(SELECT TRIM(s.value) v FROM {t} x, LATERAL SPLIT_TO_TABLE(x.{_q(col)}, ',') s{w})"
            else:
                src = f"(SELECT TRIM({_q(col)}::STRING) v FROM {t}{w})"
            selects.append(
                f"SELECT * FROM (SELECT {i} i, v, COUNT(*) n FROM {src} "
                f"WHERE NULLIF(TRIM(v), '') IS NOT NULL GROUP BY v ORDER BY n DESC LIMIT {TOP_VALUES + 1})")
        facets = {}
        if selects:
            names = [c for c in spec["facets"] if c in cols]
            for i, v, n in _run_or_fail(" UNION ALL ".join(selects), params, "overview facets").rows:
                facets.setdefault(names[i], []).append({"value": v, "count": n})
        out_facets = []
        for col in [c for c in spec["facets"] if c in cols]:
            vals = sorted(facets.get(col, []), key=lambda x: -x["count"])
            out_facets.append({"column": col, "label": _label(spec, col), "values": vals[:TOP_VALUES],
                               "more": len(vals) > TOP_VALUES})
        if _has_stereo(spec) and spec["title"] in cols:
            params = {}
            w = _where(spec, f, args["q"], yrs, params, skip=STEREO)
            got = {v: n for v, n in _run_or_fail(f"SELECT {_stereo_sql(spec)} v, COUNT(*) FROM {t}{w} GROUP BY 1",
                                                  params, "overview stereo").rows}
            # only worth a filter when some names actually carry a prefix
            if any(got.get(k) for k in (ST_MINUS, ST_PLUS, ST_RS, ST_MIX)) or f.get(STEREO):
                out_facets.append({"column": STEREO, "label": STEREO_LABEL, "more": False,
                                   "values": [{"value": k, "count": got.get(k, 0)} for k in STEREO_ORDER if got.get(k)]})
        yield {"facets": out_facets}

        # by year, split by the top 5 values of the first plain facet
        trend, stack = [], None
        ysql = _year_sql(spec)
        scol = _stack_facet(spec, cols)
        if ysql:
            params = {}
            w = _where(spec, f, args["q"], None, params)  # whole range, so you can see where you are
            w = (w + " AND " if w else " WHERE ") + f"{ysql} BETWEEN {YEAR_MIN} AND {YEAR_MAX}"
            sv = f"TRIM({_q(scol)}::STRING)" if scol else "NULL"
            sql = (f"WITH base AS (SELECT {ysql} y, {sv} v FROM {t}{w}), "
                   f"top AS (SELECT v FROM base WHERE NULLIF(v, '') IS NOT NULL GROUP BY v ORDER BY COUNT(*) DESC LIMIT 5) "
                   f"SELECT y, CASE WHEN v IN (SELECT v FROM top) THEN v ELSE 'Other' END s, COUNT(*) n "
                   f"FROM base GROUP BY 1, 2 ORDER BY 1")
            years_map, totals = {}, {}
            for y, sv_, n in _run_or_fail(sql, params, "overview trend").rows:
                if y is None:
                    continue
                row = years_map.setdefault(int(y), {"year": int(y), "count": 0, "by": {}})
                row["count"] += n
                row["by"][sv_] = row["by"].get(sv_, 0) + n
                totals[sv_] = totals.get(sv_, 0) + n
            trend = [years_map[y] for y in sorted(years_map)]
            order = sorted((k for k in totals if k != "Other"), key=lambda k: -totals[k])
            if "Other" in totals:
                order.append("Other")
            stack = {"column": scol, "label": _label(spec, scol) if scol else None, "values": order}
        yield {"trend": trend, "stack": stack}

        # last 12 months vs the 12 before, plus newest / oldest date
        kpis = {}
        latest = []
        dsql = _date_sql(spec)
        if dsql:
            params = {}
            w = _where(spec, f, args["q"], yrs, params)
            sane = f"d <= DATEADD(day, 1, CURRENT_DATE()) AND YEAR(d) >= {YEAR_MIN}"
            r = _run_or_fail(
                "SELECT COUNT_IF(d >= DATEADD(month, -12, CURRENT_DATE())), "
                "COUNT_IF(d >= DATEADD(month, -24, CURRENT_DATE()) AND d < DATEADD(month, -12, CURRENT_DATE())), "
                f"MAX(d), MIN(d) FROM (SELECT {dsql} d FROM {t}{w}) WHERE {sane}", params, "overview kpis").rows[0]
            kpis = {"last_12m": r[0], "prior_12m": r[1], "newest": _to_json_safe(r[2]), "oldest": _to_json_safe(r[3])}
            yield {"kpis": kpis}

            tags = [c for c in spec["facets"] if c in cols][:2]
            pick = [spec["title"], spec.get("key"), spec.get("url")]
            sel = ", ".join(f"{_q(c)}::STRING" if c and c in cols else "NULL" for c in pick + tags)
            res = _run_or_fail(
                f"SELECT * FROM (SELECT {sel}, {dsql} d FROM {t}{w}) x WHERE {sane} "
                f"ORDER BY d DESC NULLS LAST LIMIT 8", params, "overview latest")
            for row in res.rows:
                row = [_to_json_safe(v) for v in row]
                latest.append({"title": (row[0] or "")[:300], "key": row[1], "url": row[2],
                               "tags": [{"column": c, "value": v} for c, v in zip(tags, row[3:3 + len(tags)]) if v],
                               "date": row[-1]})

        yield {"kpis": kpis, "latest": latest}

    return _stream("cortellis-overview", args, bypass_cache, parts)


@cortellis_router.get("/insights/{tid}")
def get_insights(
    tid: str,
    filters: str = Query(""),
    q: str = Query("", max_length=200),
    years: str = Query(""),
    bypass_cache: bool = Query(False),
    auth: dict = Depends(PERM),
):
    """The heavier extras: heatmap, top-N list, number distributions, completeness.
    Separate from /overview so the main charts show first."""
    spec = _spec(tid)
    f = _parse_filters(spec, filters)
    yrs = _parse_years(years)
    args = {"tid": tid, "f": f, "q": q.strip(), "y": yrs}

    def parts():
        t = _fq(spec)
        cols = set(_columns(spec, bypass_cache))
        out: Dict[str, Any] = {"id": tid}

        # heatmap: top 8 rows x top 6 columns
        a, b = spec.get("cross") or (None, None)
        if a in cols and b in cols:
            params = {}
            w = _where(spec, f, args["q"], yrs, params)
            sql = (f"WITH base AS (SELECT TRIM({_q(a)}::STRING) a, TRIM({_q(b)}::STRING) b FROM {t}{w}), "
                   f"ta AS (SELECT a FROM base WHERE NULLIF(a, '') IS NOT NULL GROUP BY a ORDER BY COUNT(*) DESC LIMIT 8), "
                   f"tb AS (SELECT b FROM base WHERE NULLIF(b, '') IS NOT NULL GROUP BY b ORDER BY COUNT(*) DESC LIMIT 6) "
                   f"SELECT a, b, COUNT(*) n FROM base WHERE a IN (SELECT a FROM ta) AND b IN (SELECT b FROM tb) GROUP BY 1, 2")
            cells = [{"row": r, "col": c_, "count": n} for r, c_, n in _run_or_fail(sql, params, "insights cross").rows]
            tot_r, tot_c = {}, {}
            for c_ in cells:
                tot_r[c_["row"]] = tot_r.get(c_["row"], 0) + c_["count"]
                tot_c[c_["col"]] = tot_c.get(c_["col"], 0) + c_["count"]
            out["cross"] = {"rows_col": a, "cols_col": b,
                            "rows": sorted(tot_r, key=lambda k: -tot_r[k]), "cols": sorted(tot_c, key=lambda k: -tot_c[k]),
                            "cells": cells}
            yield {"id": tid, "cross": out["cross"]}

        # top N of a high-cardinality column
        lead = spec.get("leaders")
        if lead and lead[0] in cols:
            col, label, split = lead
            params = {}
            w = _where(spec, f, args["q"], yrs, params)
            src = (f"(SELECT TRIM(s.value) v FROM {t} x, LATERAL SPLIT_TO_TABLE(x.{_q(col)}, ',') s{w})" if split
                   else f"(SELECT TRIM({_q(col)}::STRING) v FROM {t}{w})")
            res = _run_or_fail(f"SELECT v, COUNT(*) n FROM {src} WHERE NULLIF(v, '') IS NOT NULL "
                               f"AND v NOT IN ('N/A', '(N/A)', 'NA', 'null', 'undefined') GROUP BY v ORDER BY n DESC LIMIT 10",
                               params, "insights leaders")
            out["leaders"] = {"column": col, "label": label, "values": [{"value": v, "count": n} for v, n in res.rows]}
            yield {"leaders": out["leaders"]}

        # number columns: percentiles + a 20 bucket histogram between p1 and p99
        measures = []
        for col, label, unit in spec.get("measures", []):
            if col not in cols:
                continue
            params = {}
            w = _where(spec, f, args["q"], yrs, params)
            x = f"TRY_TO_DOUBLE({_q(col)}::STRING)"
            keep = f"x IS NOT NULL{' AND x > 0' if unit == 'year' else ''}"
            r = _run_or_fail(
                f"SELECT COUNT(*), AVG(x), APPROX_PERCENTILE(x, 0.01), APPROX_PERCENTILE(x, 0.25), APPROX_PERCENTILE(x, 0.5), "
                f"APPROX_PERCENTILE(x, 0.75), APPROX_PERCENTILE(x, 0.9), APPROX_PERCENTILE(x, 0.99) "
                f"FROM (SELECT {x} x FROM {t}{w}) WHERE {keep}", params, "insights measure").rows[0]
            n, avg, p1, p25, p50, p75, p90, p99 = [_to_json_safe(v) for v in r]
            m = {"column": col, "label": label, "unit": unit, "count": n, "avg": avg,
                 "p25": p25, "median": p50, "p75": p75, "p90": p90, "lo": p1, "hi": p99, "bins": []}
            if n and p1 is not None and p99 is not None and p99 > p1:
                params2 = dict(params)
                hist = _run_or_fail(
                    f"SELECT WIDTH_BUCKET(x, {float(p1)}, {float(p99)}, 20) b, COUNT(*) FROM (SELECT {x} x FROM {t}{w}) "
                    f"WHERE {keep} AND x BETWEEN {float(p1)} AND {float(p99)} GROUP BY 1 ORDER BY 1", params2, "insights hist").rows
                step = (p99 - p1) / 20
                by = {int(bk): c_ for bk, c_ in hist}
                m["bins"] = [{"from": p1 + (i - 1) * step, "to": p1 + i * step, "count": by.get(i, 0) + (by.get(21, 0) if i == 20 else 0)}
                             for i in range(1, 21)]
            measures.append(m)
            yield {"measures": list(measures)}
        yield {"id": tid, "measures": measures}

        # chiral switches: single-hand drugs that have an original (plain or mixture) record
        if _has_stereo(spec) and spec["title"] in cols:
            out["chiral"] = _chiral_pairs(spec, cols, bypass_cache)
            yield {"chiral": out["chiral"]}

        # how full the key columns are
        grid = [c for c in spec["grid"] if c in cols]
        if grid:
            params = {}
            w = _where(spec, f, args["q"], yrs, params)
            parts = ", ".join(f"COUNT(NULLIF(TRIM({_q(c)}::STRING), ''))" for c in grid)
            r = _run_or_fail(f"SELECT COUNT(*), {parts} FROM {t}{w}", params, "insights completeness").rows[0]
            total = r[0] or 0
            out["completeness"] = {"total": total, "columns": [{"column": c, "filled": r[i + 1],
                                   "pct": round(100 * r[i + 1] / total, 1) if total else 0} for i, c in enumerate(grid)]}
            yield {"completeness": out["completeness"]}

    return _stream("cortellis-insights", args, bypass_cache, parts)



LAUNCHED_RE = "launch|marketed|registered"
STOPPED_RE = "no development|discontinued|suspended|withdrawn|terminated"
CHIRAL_EXAMPLES = 24


def _chiral_pairs(spec, cols, bypass: bool = False) -> Dict[str, Any]:
    """Single-hand drugs paired with their original (plain-named or mixture) record by name.
    Whole table on purpose: the original is often outside the current filters. Each single
    hand is paired once, with the original that got furthest (a launched one first)."""
    cache_key = _cache_key("cortellis-chiral", {"t": spec["table"]})
    if not bypass:
        hit = _cache_get(cache_key)
        if hit is not None:
            return hit
    t = _fq(spec)
    status = spec.get("stereo") if spec.get("stereo") in cols else None
    key = spec.get("key") if spec.get("key") in cols else None
    title = _q(spec["title"])
    st = f"TRIM({_q(status)}::STRING)" if status else "NULL"
    k = f"{_q(key)}::STRING" if key else f"TRIM({title}::STRING)"
    is_l = lambda col: f"REGEXP_LIKE(COALESCE({col}, ''), {_sql_lit('.*(' + LAUNCHED_RE + ').*')}, 'is')"
    is_s = lambda col: f"REGEXP_LIKE(COALESCE({col}, ''), {_sql_lit('.*(' + STOPPED_RE + ').*')}, 'is')"
    sql = (
        f"WITH r AS (SELECT {k} k, TRIM({title}::STRING) n, {st} s, {_stereo_sql(spec)} kind, {_stereo_base_sql(spec)} b "
        f"FROM {t} WHERE NULLIF(TRIM({title}::STRING), '') IS NOT NULL), "
        f"p AS (SELECT x.k xk, x.n xn, x.s xs, x.kind xkind, o.k ok, o.n onm, o.s os FROM r x JOIN r o "
        f"ON o.b = x.b AND o.b <> '' AND x.kind IN ('{ST_MINUS}', '{ST_PLUS}', '{ST_RS}') AND o.kind IN ('{ST_NONE}', '{ST_MIX}') "
        f"QUALIFY ROW_NUMBER() OVER (PARTITION BY x.k ORDER BY IFF({is_l('o.s')}, 0, 1), o.n) = 1) "
        f"SELECT xk, xn, xs, xkind, ok, onm, os, COUNT(*) OVER () n, "
        f"SUM(IFF({is_l('os')}, 1, 0)) OVER () ol, SUM(IFF({is_l('xs')}, 1, 0)) OVER () xl, SUM(IFF({is_s('xs')}, 1, 0)) OVER () xs_stop "
        f"FROM p ORDER BY IFF({is_l('os')}, 0, 1), IFF({is_s('xs')}, 0, 1), xn LIMIT {CHIRAL_EXAMPLES}"
    )
    rows = _run_or_fail(sql, {}, "insights chiral").rows
    n = rows[0][7] if rows else 0
    pct = lambda c: round(100 * (c or 0) / n) if n else 0
    out = {
        "pairs": n,
        "original_launched_pct": pct(rows[0][8]) if rows else 0,
        "single_launched_pct": pct(rows[0][9]) if rows else 0,
        "single_stopped_pct": pct(rows[0][10]) if rows else 0,
        "has_status": bool(status),
        "examples": [{"single": {"key": _to_json_safe(r[0]), "name": r[1], "status": r[2], "kind": r[3]},
                      "original": {"key": _to_json_safe(r[4]), "name": r[5], "status": r[6]}} for r in rows],
    }
    _cache_set(cache_key, out)
    return out


@cortellis_router.get("/mirror/{tid}")
def get_mirror(tid: str, key: str = Query(..., min_length=1, max_length=100), bypass_cache: bool = Query(False),
               auth: dict = Depends(PERM)):
    """Other records of the same molecule: the other hand, the mixture, the original.
    Matched on the name without its (+)/(-) prefix and without the part after the comma."""
    spec = _spec(tid)
    if not _has_stereo(spec):
        return {"base": None, "forms": []}
    cols = _columns(spec, bypass_cache)
    k = spec.get("key")
    if spec["title"] not in cols or k not in cols:
        return {"base": None, "forms": []}
    cache_key = _cache_key("cortellis-mirror", {"tid": tid, "key": key})
    if not bypass_cache:
        hit = _cache_get(cache_key)
        if hit is not None:
            return hit
    me = _run_or_fail(f"SELECT TRIM({_q(spec['title'])}::STRING) FROM {_fq(spec)} WHERE {_q(k)}::STRING = %(k)s LIMIT 1",
                      {"k": key}, "mirror self").rows
    base = stereo_base(me[0][0]) if me and me[0][0] else ""
    out = {"base": base, "forms": []}
    if len(base) >= 3:
        status = spec.get("stereo") if spec.get("stereo") in cols else None
        smiles = next((c for c in cols if c.lower() in ("chemicalstructure", "smiles", "structure")), None)
        sel = [f"{_q(k)}::STRING", f"TRIM({_q(spec['title'])}::STRING)", _stereo_sql(spec),
               f"TRIM({_q(status)}::STRING)" if status else "NULL", f"{_q(smiles)}::STRING" if smiles else "NULL"]
        res = _run_or_fail(f"SELECT {', '.join(sel)} FROM {_fq(spec)} WHERE {_stereo_base_sql(spec)} = %(b)s "
                           f"AND {_q(k)}::STRING <> %(k)s LIMIT 20", {"b": base, "k": key}, "mirror forms")
        out["forms"] = [{"key": r[0], "name": r[1], "kind": r[2], "status": r[3], "smiles": r[4]} for r in res.rows]
    _cache_set(cache_key, out)
    return out



def stereo_twin_names(name: str) -> List[str]:
    """Spellings of the other hand: "(+)-calanolide A" -> ["(-)-calanolide A", "(−)-calanolide A", "(l)-calanolide A"]."""
    n = (name or "").strip()
    kind = stereo_kind(n)
    rest = _STEREO_PREFIX_RE.sub("", n).split(",")[0].strip()
    if not rest:
        return []
    if kind == ST_PLUS:
        return [f"(-)-{rest}", f"(−)-{rest}", f"(l)-{rest}"]
    if kind == ST_MINUS:
        return [f"(+)-{rest}", f"(d)-{rest}"]
    if kind == ST_RS:
        desc = re.match(r"^\(([^)]*)\)", n).group(1).replace(" ", "")
        flipped = desc.translate(str.maketrans("RS", "SR"))
        return [f"({flipped})-{rest}"]
    return []


# shared by every request: at most 4 table searches at once, so one busy drawer can't
# flood the warehouse or the connection
_ELSEWHERE_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="cortellis-elsewhere")
ELSEWHERE_WAIT = 75  # seconds; the Snowflake statement timeout is 60


@cortellis_router.get("/mirror-elsewhere/{tid}")
def get_mirror_elsewhere(tid: str, key: str = Query(..., min_length=1, max_length=100), bypass_cache: bool = Query(False),
                         auth: dict = Depends(PERM)):
    """Look for the molecule (and especially its other hand) in every Cortellis table,
    not just this one: trials, milestones, approvals and news mention drugs too.
    One query per table, side by side, each capped at 25 rows."""
    spec = _spec(tid)
    k = spec.get("key")
    cache_key = _cache_key("cortellis-mirror-elsewhere", {"tid": tid, "key": key})
    if not bypass_cache:
        hit = _cache_get(cache_key)
        if hit is not None:
            return hit
    me = _run_or_fail(f"SELECT TRIM({_q(spec['title'])}::STRING) FROM {_fq(spec)} WHERE {_q(k)}::STRING = %(k)s LIMIT 1",
                      {"k": key}, "elsewhere self").rows
    name = me[0][0] if me and me[0][0] else ""
    rest = _STEREO_PREFIX_RE.sub("", name.strip()).split(",")[0].strip()
    twins = stereo_twin_names(name)
    out = {"name": rest, "twin": twins[0] if twins else None, "tables": []}
    if len(rest) < 4:  # too short to search for without drowning in noise
        _cache_set(cache_key, out)
        return out

    def one(tid2):
        sp = TABLES[tid2]
        cols = set(_columns(sp, bypass_cache))
        look = [c for c in sp["search"] if c in cols]
        if not look or sp.get("key") not in cols or sp["title"] not in cols:
            return None
        params = {"base": f"%{_like_escape(rest)}%"}
        where = " OR ".join(f"{_q(c)}::STRING ILIKE %(base)s ESCAPE '\\\\'" for c in look)
        twin_sql = "FALSE"
        if twins:
            ors = []
            for i, tw in enumerate(twins):
                params[f"tw{i}"] = f"%{_like_escape(tw)}%"
                ors += [f"{_q(c)}::STRING ILIKE %(tw{i})s ESCAPE '\\\\'" for c in look]
            twin_sql = " OR ".join(ors)
        mine = ""
        if tid2 == tid:
            params["self"] = key
            mine = f" AND {_q(sp['key'])}::STRING <> %(self)s"
        sql = (f"SELECT {_q(sp['key'])}::STRING, TRIM({_q(sp['title'])}::STRING), ({twin_sql}) tw, COUNT(*) OVER () n "
               f"FROM {_fq(sp)} WHERE ({where}){mine} ORDER BY tw DESC LIMIT 25")
        rows = _run_or_fail(sql, params, f"elsewhere {tid2}").rows
        if not rows:
            return None
        return {"id": tid2, "label": sp["label"], "mentions": rows[0][3],
                "twin_hits": [{"key": r[0], "title": r[1]} for r in rows if r[2]],
                "examples": [{"key": r[0], "title": r[1]} for r in rows if not r[2]][:5]}

    futures = {tid2: _ELSEWHERE_POOL.submit(one, tid2) for tid2 in TABLES}
    deadline = time.time() + ELSEWHERE_WAIT
    incomplete = False
    for tid2, fut in futures.items():
        try:
            r = fut.result(timeout=max(0.1, deadline - time.time()))
        except (HTTPException, FutureTimeout):
            r, incomplete = None, True  # one table failing or timing out must not hide the others
        except Exception as e:
            logger.warning(f"Cortellis elsewhere {tid2} failed: {e}")
            r, incomplete = None, True
        if r:
            out["tables"].append(r)
    out["incomplete"] = incomplete
    out["tables"].sort(key=lambda t: (-len(t["twin_hits"]), -t["mentions"]))
    if not incomplete:  # don't keep a partial answer for 5 minutes
        _cache_set(cache_key, out)
    return out


@cortellis_router.get("/table/{tid}")
def get_table(
    tid: str,
    page: int = Query(1, ge=1),
    size: int = Query(50, ge=1, le=MAX_PAGE),
    q: str = Query("", max_length=200),
    filters: str = Query(""),
    years: str = Query(""),
    sort: str = Query(""),
    desc: bool = Query(True),
    all_columns: bool = Query(False),
    bypass_cache: bool = Query(False),
    auth: dict = Depends(PERM),
):
    spec = _spec(tid)
    cols = _columns(spec, bypass_cache)
    if not cols:
        raise HTTPException(status_code=404, detail=f"{_fq(spec)} has no columns (missing or no access)")
    f = _parse_filters(spec, filters)
    yrs = _parse_years(years)
    args = {"tid": tid, "page": page, "size": size, "q": q.strip(), "f": f, "y": yrs,
            "sort": sort, "desc": desc, "all": all_columns}
    xfiles = _extracted_files(bypass_cache) if _has_extract(spec, cols) else None
    if xfiles is not None:
        args["xv"] = len(xfiles)   # new extractions land -> new cache entry

    def parts():
        show = cols if all_columns else [c for c in spec["grid"] if c in cols]
        key = spec.get("key")
        if key in cols and key not in show:
            show = show + [key]   # drawer needs it to load the full row
        params = {"limit": size, "offset": (page - 1) * size}
        where = _where(spec, f, args["q"], yrs, params)
        d = "DESC" if desc else "ASC"
        if sort in cols and sort == spec["title"]:
            tie = f", {_q(key)}" if key and key in cols else ""  # same name twice: keep pages stable
            order = f" ORDER BY {_sort_name_sql(sort)} {d} NULLS LAST, {_q(sort)} {d}{tie}"
        else:
            order = f" ORDER BY {_q(sort)} {d} NULLS LAST" if sort in cols else ""
        select = ", ".join(_q(c) for c in show)
        if xfiles is not None:
            # docs with text in Postgres go first, then whatever sort the page asked for
            params["xfiles"] = ",".join(xfiles)
            flag = (f"IFF({_q(spec['extract'])} IN (SELECT URL FROM {STATUS_TABLE} "
                    f"WHERE ARRAY_CONTAINS(SPLIT_PART(S3_PATH, '/', -1)::VARIANT, SPLIT(%(xfiles)s, ','))), TRUE, FALSE)")
            select = f"{flag} AS {_q(EXT_COL)}, {select}"
            order = f" ORDER BY {_q(EXT_COL)} DESC" + (", " + order[len(" ORDER BY "):] if order else "")
        sql = f"SELECT {select} FROM {_fq(spec)}{where}{order} LIMIT %(limit)s OFFSET %(offset)s"
        res = _run_or_fail(sql, params, f"/table/{tid}")

        def cell(v):
            v = _to_json_safe(v)
            return v[:CELL_CUT] + "…" if isinstance(v, str) and len(v) > CELL_CUT else v

        yield {
            "id": tid, "label": spec["label"], "table": _fq(spec),
            "columns": [str(c) for c in res.columns], "rows": [],
            "page": page, "size": size, "sql": _render_sql_for_display(sql, params),
        }
        for i in range(0, len(res.rows), ROW_BATCH):
            yield {"rows+": [[cell(v) for v in r] for r in res.rows[i:i + ROW_BATCH]]}
        # count is the slow bit on filtered 500k rows, grid is already up by now
        yield {"total": _run_or_fail(f"SELECT COUNT(*) FROM {_fq(spec)}{where}", params, f"/table/{tid} count").rows[0][0]}

    return _stream("cortellis-table", args, bypass_cache, parts)


@cortellis_router.get("/record/{tid}")
def get_record(tid: str, key: str = Query(..., min_length=1, max_length=100), auth: dict = Depends(PERM)):
    """Full row for the drawer, grid cells are cut short."""
    spec = _spec(tid)
    k = spec.get("key")
    if not k:
        raise HTTPException(status_code=400, detail="This table has no record key")
    res = _run_or_fail(f"SELECT * FROM {_fq(spec)} WHERE {_q(k)}::STRING = %(k)s LIMIT 1", {"k": key}, "record")
    if not res.rows:
        raise HTTPException(status_code=404, detail="Record not found")
    return {"columns": [str(c) for c in res.columns], "row": [_to_json_safe(v) for v in res.rows[0]]}

# ------------------------------------------------------------------ extracted content
# Approval package / RWE externalUrl looks like /api/v1/no-token/cortellis-download/425512.
# PILLAR_DOCS_STATUS_S3 maps that URL to the S3 pdf, and the chunker wrote that pdf's
# text to Postgres regulatory.rimdocs_extracts_core.doc_chunks_cortellis (file_path = S3 path).

STATUS_TABLE = f"{DB}.{SCHEMA}.PILLAR_DOCS_STATUS_S3"
PG_DATABASE = "regulatory"
PG_TABLE = "rimdocs_extracts_core.doc_chunks_cortellis"
LOG_TABLE = "rimdocs_extracts_core.ingestion_log_cortellis"
MAX_CHUNKS = 1000

_pg_config: Dict[str, Any] | None = None
_pg_pool = None
_pg_cols: List[str] | None = None


def set_cortellis_pg(config):
    """app.py hands over the postgres_query_runner section, database is forced to regulatory."""
    global _pg_config
    _pg_config = config
    if not config:
        logger.warning("postgres_query_runner config missing - Cortellis extracted content is off")


def _pg_connect():
    import psycopg2
    c = _pg_config or {}
    try:
        return psycopg2.connect(
            host=c.get("host"), port=int(c.get("port") or 5432), user=c.get("user"),
            password=c.get("password") or "", dbname=PG_DATABASE,
            sslmode=c.get("sslmode") or "prefer",
            connect_timeout=int(c.get("connect_timeout_seconds") or 10),
            application_name="dqe_cortellis_extract",
        )
    except Exception as e:
        logger.error(f"Cortellis extract Postgres connect failed: {e}")
        raise HTTPException(status_code=502, detail="Couldn't reach the extracted content database.")


def _pg_run(sql, params=None):
    global _pg_pool
    if not _pg_config:
        raise HTTPException(status_code=503, detail="Extracted content isn't set up on this server.")
    if _pg_pool is None:
        from postgres_query_runner import PgConnectionPool
        _pg_pool = PgConnectionPool(_pg_connect, "CORTELLIS_EXTRACT")
    try:
        return _pg_pool.run(sql, params)
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Cortellis extract query failed: {e}")
        raise HTTPException(status_code=500, detail="Couldn't load the extracted content.")


def _pg_columns() -> List[str]:
    # everything but the embedding, that's ~1k floats per chunk nobody reads
    global _pg_cols
    if _pg_cols is None:
        schema, table = PG_TABLE.split(".")
        _, rows = _pg_run(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = %s "
            "AND udt_name <> 'vector' AND column_name NOT ILIKE '%%vector%%' AND column_name NOT ILIKE '%%embedding%%' "
            "ORDER BY ordinal_position", (schema, table))
        _pg_cols = [r[0] for r in rows]
    return _pg_cols


def _pg_json(v):
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, (list, dict)):
        return v
    return str(v)


EXT_COL = "extracted_text"
_xfiles: Dict[str, Any] = {"at": 0.0, "files": None}
XFILES_TTL = 600


def _has_extract(spec, cols) -> bool:
    return bool(spec.get("extract")) and spec["extract"] in cols and bool(_pg_config)


def _extracted_files(bypass: bool = False):
    """pdf names that have chunks in Postgres. Cached 10 min, None if Postgres is down
    (the grid then just loads without the extracted-first sort)."""
    if not bypass and _xfiles["files"] is not None and time.time() - _xfiles["at"] < XFILES_TTL:
        return _xfiles["files"]
    try:
        _, rows = _pg_run(f"SELECT DISTINCT file_name FROM {PG_TABLE} WHERE file_name IS NOT NULL")
    except HTTPException as e:
        logger.warning(f"Cortellis extracted file list unavailable: {e.detail}")
        return _xfiles["files"]
    files = sorted(r[0] for r in rows if r[0] and "," not in r[0])
    _xfiles.update(at=time.time(), files=files)
    return files


@cortellis_router.get("/extract/{tid}")
def get_extract(tid: str, url: str = Query(..., min_length=1, max_length=500),
                bypass_cache: bool = Query(False), auth: dict = Depends(PERM)):
    """Extracted chunks for one Cortellis document, looked up by its externalUrl."""
    spec = _spec(tid)
    if not spec.get("extract"):
        raise HTTPException(status_code=400, detail="This table has no extracted content")
    url = url.strip()
    key = _cache_key("cortellis-extract", {"u": url})
    hit = None if bypass_cache else _cache_get(key)
    if hit is not None:
        return {**hit, "cached": True}

    res = _run_or_fail(f"SELECT S3_PATH, STATUS FROM {STATUS_TABLE} WHERE URL = %(u)s LIMIT 1", {"u": url}, "extract status")
    if not res.rows:
        return {"url": url, "found": False, "reason": "This document hasn't been downloaded yet.", "chunks": []}
    s3_path, status = res.rows[0][0], res.rows[0][1]
    out = {"url": url, "s3_path": s3_path, "status": status, "chunks": [], "columns": []}
    if not s3_path:
        return {**out, "found": False, "reason": f"Download status is {status or 'unknown'}, no file to read."}

    cols = _pg_columns()
    select = ", ".join('"' + c.replace('"', '""') + '"' for c in cols)
    order = ' ORDER BY "chunk_index"' if "chunk_index" in cols else ""
    names, rows = _pg_run(f"SELECT {select} FROM {PG_TABLE} WHERE file_path = %s{order} LIMIT {MAX_CHUNKS}", (s3_path,))
    if not rows and "file_name" in cols:
        # path prefix can differ between envs, the file name is a uuid so it's safe on its own
        names, rows = _pg_run(f"SELECT {select} FROM {PG_TABLE} WHERE file_name = %s{order} LIMIT {MAX_CHUNKS}",
                              (s3_path.rsplit("/", 1)[-1],))
    out["columns"] = list(names)
    out["chunks"] = [{n: _pg_json(v) for n, v in zip(names, r)} for r in rows]
    out["found"] = bool(rows)
    if rows:
        _cache_set(key, out)
        return out
    # no chunks yet, the ingestion log says why (RUNNING, FAILED + error)
    out["reason"] = "Downloaded, but not extracted yet."
    try:
        _, log = _pg_run(f"SELECT status, error_message, updated_at FROM {LOG_TABLE} WHERE file_name = %s "
                         "ORDER BY updated_at DESC NULLS LAST LIMIT 1", (s3_path.rsplit("/", 1)[-1],))
    except HTTPException:
        log = []
    if log:
        st, err, when = log[0]
        out["ingestion"] = {"status": st, "error": err, "updated_at": _pg_json(when)}
        u = str(st or "").upper()
        if u in ("RUNNING", "PENDING", "QUEUED", "PROCESSING"):
            out["reason"] = "Extraction is still running for this document. Check back later."
        elif u in ("FAILED", "ERROR"):
            out["reason"] = "Extraction failed for this document."
        else:
            out["reason"] = f"Extraction status is {st}, but no text was saved."
    else:
        out["reason"] = "Downloaded, but extraction hasn't started yet."
    return out   # not cached, it'll change once ingestion finishes
