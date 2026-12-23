"""MariaDB (HAQ) and SQL Server (Lift) sources for Src_to_Trgt_Validation_Script.py.

The script talks to its source only through OracleConnector and conn.cursor(). This file builds drop-in
subclasses whose cursors rewrite the script's Oracle-flavoured SQL (derived-table aliases, COUNT_BIG,
no hints / DUAL), plus the table discovery CDC / Change Tracking / binlog origins need.
The validation config picks the source: a 'sqlserver' or 'mariadb' section, else Oracle as before.

Used by the validation script (IT Checks runs), backend/app.py (IT Checks re-validate, found next to
it_validation.script_path) and backend/pipeline_validation.py (Pipeline Studio). This is the only copy.

Stdlib only at import time. Drivers (pymysql / pymssql / jaydebeapi) load when a connection opens.
"""
import json
import math
import re
import time
from collections import Counter
from decimal import Decimal

say = print   # Source() points this at the script's print_safe

# ═══════════════════════════════════════════════════════════════════════════════
# SQL helpers shared by the MariaDB and SQL Server cursors
# ═══════════════════════════════════════════════════════════════════════════════
_SQL_KEYWORDS = {"where", "group", "order", "having", "limit", "union", "join", "left", "right",
                 "inner", "outer", "cross", "on", "for", "window", "except", "intersect", "option"}


def _alias_derived(sql: str) -> str:
    """'FROM (subquery)' with no alias -> 'FROM (subquery) AS _dN' (Oracle allows it, MariaDB/SQL Server don't)."""
    spots = []
    for m in re.finditer(r"\bFROM\s*\(", sql, re.I):
        depth, i = 0, m.end() - 1
        while i < len(sql):
            depth += {"(": 1, ")": -1}.get(sql[i], 0)
            if depth == 0:
                break
            i += 1
        if depth:
            continue   # unbalanced - leave it alone
        nxt = re.match(r"\s*(\w+)", sql[i + 1:])
        if not nxt or nxt.group(1).lower() in _SQL_KEYWORDS:
            spots.append(i + 1)
    for n, at in enumerate(sorted(spots, reverse=True)):   # back to front keeps earlier offsets valid
        sql = f"{sql[:at]} AS _d{n}{sql[at:]}"
    return sql


def _num(x):
    # SUM() can come back as Decimal; the script compares and JSON-dumps plain ints
    return int(x) if isinstance(x, Decimal) and x == x.to_integral_value() else x


def _like(pattern):
    """SQL LIKE pattern (StreamSets table / capture-instance pattern) -> case-insensitive regex."""
    return re.compile("".join(".*" if c == "%" else "." if c == "_" else re.escape(c) for c in pattern) + r"\Z", re.I)


def _tsql(sql: str) -> str:
    """The script's SQL, made safe for SQL Server."""
    sql = re.sub(r"/\*\+.*?\*/\s*", "", sql, flags=re.S)                          # Oracle hints
    sql = re.sub(r"\s+FROM\s+DUAL\b", "", sql, flags=re.I)                         # SELECT 1 FROM DUAL
    sql = re.sub(r"\bCOUNT\s*\(\s*\*\s*\)", "COUNT_BIG(*)", sql, flags=re.I)       # INT overflows past 2.1bn rows
    sql = re.sub(r"\bCOUNT\s*\(\s*DISTINCT\b", "COUNT_BIG(DISTINCT", sql, flags=re.I)
    sql = re.sub(r"\bTHEN\s+1\s+ELSE\s+0\s+END\b", "THEN CAST(1 AS BIGINT) ELSE 0 END", sql, flags=re.I)  # null SUMs too
    return _alias_derived(sql)


# ═══════════════════════════════════════════════════════════════════════════════
# What kind of source a pipeline reads
# ═══════════════════════════════════════════════════════════════════════════════
LABELS = {"oracle": "Oracle", "mariadb": "MariaDB", "sqlserver": "SQL Server"}
SUPPORTED = tuple(LABELS)


def driver_kind(url: str):
    """jdbc:<driver>:... -> 'oracle' / 'mariadb' / 'sqlserver' / the raw driver name / None."""
    u = (url or "").strip().lower()
    if not u.startswith("jdbc:") or ":" not in u[5:]:
        return None
    d = u.split(":")[1]
    return {"mysql": "mariadb", "mariadb": "mariadb", "sqlserver": "sqlserver", "jtds": "sqlserver",
            "oracle": "oracle"}.get(d, d)


def origin_family(stage_type: str) -> str:
    """What a source stage is, from its StreamSets stage name."""
    t = (stage_type or "").lower().replace("_", "")
    if "sqlservercdc" in t or "cdcsqlserver" in t:
        return "sqlserver_cdc"
    if "sqlserverct" in t or "ctsqlserver" in t or "changetracking" in t:
        return "sqlserver_ct"
    if "oraclecdc" in t or "cdcoracle" in t:
        return "oracle_cdc"
    if "originmysql" in t or "mysqldsource" in t or "binlog" in t:
        return "mysql_binlog"
    if "tablejdbc" in t or "jdbctable" in t:
        return "multitable"
    if "jdbc" in t:
        return "query"
    return "other"


FAMILY_KIND = {"sqlserver_cdc": "sqlserver", "sqlserver_ct": "sqlserver", "oracle_cdc": "oracle", "mysql_binlog": "mariadb"}
FAMILY_LABEL = {"sqlserver_cdc": "SQL Server CDC", "sqlserver_ct": "SQL Server Change Tracking", "oracle_cdc": "Oracle CDC",
                "mysql_binlog": "MySQL binlog", "multitable": "JDBC Multitable", "query": "JDBC Query"}
DB_ORIGINS = tuple(FAMILY_LABEL)


def source_stage(pipeline: dict):
    """The extracted source stage that reads a database (first one), or None."""
    for s in (pipeline.get("pipeline_flow") or {}).get("sources") or []:
        if origin_family(s.get("type")) in DB_ORIGINS or s.get("technology") == "JDBC/Database":
            return s
    return None


# ═══════════════════════════════════════════════════════════════════════════════
# Table discovery for every origin: rewrite its table settings into the JDBC Multitable shape the
# validation script reads (Tableconfigs[0]: schema + tablePatternList), marked for discovery
# ═══════════════════════════════════════════════════════════════════════════════
def _json_list(v):
    if isinstance(v, list):
        return v
    try:
        x = json.loads(v) if isinstance(v, str) and v.strip() else []
        return x if isinstance(x, list) else []
    except ValueError:
        return []


def _cfg(cfg: dict, *names):
    """A setting by any of its display names (the extractor title-cases the last name segment)."""
    low = {k.lower().replace(" ", ""): v for k, v in cfg.items()}
    for n in names:
        v = low.get(n.lower().replace(" ", ""))
        if v not in (None, ""):
            return v
    return None


def normalize_origin(pipeline: dict) -> dict:
    """On a copy: CDC / Change Tracking / binlog table settings -> a Tableconfigs entry with '_discover', so the
    tables are read from the source at run time (as StreamSets does). Multitable/query pipelines are untouched."""
    p = json.loads(json.dumps(pipeline))
    s = source_stage(p)
    if not s:
        return p
    fam = origin_family(s.get("type"))
    cfg = s.setdefault("configuration", {})
    tc = None
    if fam == "sqlserver_cdc":
        rules = [{"pattern": e.get("capture_instance") or "%", "exclusion": e.get("tableExclusionPattern") or ""}
                 for e in _json_list(cfg.get("Tableconfigs")) if isinstance(e, dict)]
        if rules:
            # capture instances are named <schema>_<table>: 'dbo_%' -> schema dbo
            schemas = {r["pattern"].split("_")[0] for r in rules if "_" in r["pattern"] and "%" not in r["pattern"].split("_")[0]}
            tc = {"schema": schemas.pop() if len(schemas) == 1 else "", "cdcRules": rules}
    elif fam == "sqlserver_ct":
        ents = [e for e in _json_list(cfg.get("Tableconfigs")) if isinstance(e, dict)]
        if ents:
            tc = {"schema": ents[0].get("schema") or "", "tablePatterns": [e.get("tablePattern") or "%" for e in ents],
                  "exclusions": [e.get("tableExclusionPattern") for e in ents if e.get("tableExclusionPattern")]}
    elif fam == "oracle_cdc":
        ents = [e for e in _json_list(_cfg(cfg, "Schematableconfigs", "Tables")) if isinstance(e, dict)]
        if ents:   # one schema per pipeline: the first one's rules only, so they never match another schema's tables
            schema = ents[0].get("schema") or ""
            own = [e for e in ents if (e.get("schema") or "").upper() == schema.upper()]
            tc = {"schema": schema, "tablePatterns": [e.get("table") or "%" for e in own],
                  "exclusions": [e.get("excludePattern") for e in own if e.get("excludePattern")],
                  "otherSchemas": sorted({e["schema"] for e in ents if e not in own and e.get("schema")})}
    elif fam == "mysql_binlog":
        inc = [x.strip() for x in str(_cfg(cfg, "Includetables", "Include Tables") or "").split(",") if x.strip()]
        ign = [x.strip() for x in str(_cfg(cfg, "Ignoretables", "Ignore Tables") or "").split(",") if x.strip()]
        if inc:
            db = inc[0].split(".")[0] if "." in inc[0] else ""
            tc = {"schema": db, "tablePatterns": [x.split(".", 1)[-1] for x in inc if x.split(".")[0] == db or "." not in x],
                  "exclusions": ["|".join(_like(x.split(".", 1)[-1]).pattern[:-2] for x in ign)] if ign else []}
    if tc is not None:
        tc.update({"_discover": fam, "isTablePatternListProvided": False, "tablePatternList": []})
        cfg["Tableconfigs"] = json.dumps([tc])
        s["technology"] = "JDBC/Database"   # the script only looks for tables in stages of this kind
    return p


def discover_tables(tc: dict, conn) -> "tuple[list, list]":
    """(schema, table) pairs a discovering origin reads, from an open connector. Returns (pairs, notes)."""
    notes = []
    if tc.get("cdcRules"):
        found = conn.get_cdc_tables()   # [(capture_instance, schema, table)]
        pairs = []
        for inst, sch, tbl in found:
            for r in tc["cdcRules"]:
                if _like(r["pattern"]).match(inst) and not (r["exclusion"] and re.fullmatch(r["exclusion"], inst)):
                    pairs.append((sch, tbl))
                    break
        notes.append(f"{len(found)} CDC capture instance(s) on the server, {len(pairs)} match the pipeline")
    else:
        schema = tc.get("schema") or ""
        found = conn.get_all_tables()
        pats = [_like(x) for x in (tc.get("tablePatterns") or [tc.get("tablePattern") or "%"])]
        exc = [re.compile(x) for x in tc.get("exclusions") or [] if x] + \
              ([re.compile(tc["tableExclusionPattern"])] if tc.get("tableExclusionPattern") else [])
        pairs = [(schema, t) for t in found if any(p.match(t) for p in pats) and not any(e.fullmatch(t) for e in exc)]
    seen, out = set(), []
    for sch, tbl in pairs:   # a table can have two capture instances
        if (sch.lower(), tbl.lower()) not in seen:
            seen.add((sch.lower(), tbl.lower()))
            out.append((sch, tbl))
    return out, notes


def pick_schema(pairs, wanted: str = ""):
    """The script validates one schema per pipeline: the one asked for, else the one with most tables."""
    if not pairs:
        return wanted, [], []
    count = Counter(s for s, _ in pairs)
    schema = next((s for s in count if wanted and s.lower() == wanted.lower()), None) or count.most_common(1)[0][0]
    return schema, [t for s, t in pairs if s == schema], sorted(s for s in count if s != schema)


# ═══════════════════════════════════════════════════════════════════════════════
# SQL Server
# ═══════════════════════════════════════════════════════════════════════════════
def parse_sqlserver_url(url: str) -> dict:
    """jdbc:sqlserver://host[\\instance][:port][;k=v...] -> parts. jTDS URLs (jdbc:jtds:sqlserver://host:port/db) too."""
    u = (url or "").strip()
    out = {"host": None, "port": None, "instance": None, "database": None, "props": {}}
    m = re.match(r"jdbc:jtds:sqlserver://([^:/;]+)(?::(\d+))?(?:/([^;]+))?(.*)", u, re.I)
    if not m:
        m = re.match(r"jdbc:sqlserver://([^:;/]*)(?::(\d+))?()(.*)", u, re.I)
    if not m:
        return out
    host, port, db, rest = m.groups()
    if host and "\\" in host:
        host, out["instance"] = host.split("\\", 1)
    props = {}
    for part in (rest or "").split(";"):
        if "=" in part:
            k, val = part.split("=", 1)
            props[k.strip().lower()] = val.strip()
    out.update(host=host or props.get("servername"), port=port or props.get("portnumber"),
               database=db or props.get("databasename") or props.get("database"), props=props)
    out["instance"] = out["instance"] or props.get("instancename")
    return out


def sqlserver_settings(cfg: dict, url: str = "") -> dict:
    """Where and how to connect: the validation config's 'sqlserver' section first, then the pipeline's own URL.
    The database is the exception. A pipeline that names its database reads that one (two Lift pipelines can read LIFT and
    LIFT_INTAKE on the same server), and the config's database is the default for pipelines that don't."""
    s = cfg or {}
    own = parse_sqlserver_url(s.get("jdbc_url") or "")
    pipe = parse_sqlserver_url(url)
    pick = lambda k: own.get(k) or pipe.get(k)
    props = {**pipe["props"], **own["props"]}
    integrated = str(props.get("integratedsecurity", "")).lower() == "true"
    ntlm = str(props.get("authenticationscheme", "")).lower() == "ntlm"
    truthy = lambda v: str(v).lower() in ("true", "1", "yes", "strict", "mandatory")
    return {
        "host": s.get("host") or pick("host"),
        "port": int(s.get("port") or pick("port") or 1433),
        "instance": s.get("instance") or pick("instance"),
        "database": pipe.get("database") or s.get("database") or own.get("database"),
        # Windows (NTLM) login: domain from the config or the URL's domain=...
        "domain": s.get("domain") or (props.get("domain") if (integrated or ntlm) else None),
        "trusted": bool(s.get("trusted")),   # sign in as the account the portal runs under (Windows only)
        "encrypt": bool(s["encrypt"]) if "encrypt" in s else truthy(props.get("encrypt", "false")),
        "driver": (s.get("driver") or "pymssql").lower(),   # pymssql (pip only) or jdbc (needs Java + driver_jar)
        "driver_jar": s.get("driver_jar"),
        "jdbc_url": s.get("jdbc_url") or url,
    }


def sqlserver_databases(cfg: dict, first: str = None) -> list:
    """The databases a pipeline's tables are looked for in, in order: its own database (`first`), then the
    config's 'databases' list (sqlserver.databases, e.g. ["LIFT", "LIFT_INTAKE"]). Case-insensitive, no repeats."""
    out = []
    for d in [first, *((cfg or {}).get("databases") or [])]:
        d = (d or "").strip() if isinstance(d, str) else ""
        if d and d.lower() not in (x.lower() for x in out):
            out.append(d)
    return out


def _bracket(name: str) -> str:
    """[name] for T-SQL, with ] doubled."""
    return "[" + name.replace("]", "]]") + "]"


_LOB = {"text": "CLOB", "ntext": "CLOB", "xml": "CLOB", "image": "BLOB", "geography": "BLOB",
        "geometry": "BLOB", "sql_variant": "BLOB", "hierarchyid": "BLOB"}


def _ss_type(t: str) -> str:
    """SQL Server type as the script sees it: types SQL Server can't COUNT(DISTINCT) or GROUP BY are named
    '<TYPE> (CLOB/BLOB)' so the script leaves them out of statistics and duplicate checks."""
    low = (t or "").lower()
    return f"{low.upper()} ({_LOB[low]})" if low in _LOB else (t or "UNKNOWN").upper()


class _MsCursor:
    def __init__(self, cur, conn):
        self._c, self._conn = cur, conn

    def execute(self, sql, params=None):
        sql = _tsql(sql)
        if params is not None and self._conn.paramstyle == "pyformat":
            sql = sql.replace("?", "%s")   # our own queries are written with ?
        try:
            return self._c.execute(sql, tuple(params)) if params is not None else self._c.execute(sql)
        except Exception as e:
            if self._conn.timeout_ms and re.search(r"time.?out|timed out", str(e), re.I):
                raise TimeoutError("Table time limit reached") from e   # the script reports it as a timeout
            raise

    def fetchone(self):
        row = self._c.fetchone()
        return tuple(_num(x) for x in row) if row else row

    def fetchall(self):
        return [tuple(_num(x) for x in row) for row in self._c.fetchall()]

    @property
    def description(self):
        return self._c.description

    def close(self):
        try:
            self._c.close()
        except Exception:
            pass


class _MsConn:
    """DB-API connection wrapper. Exposes call_timeout so the script's per-table deadline reaches the driver."""

    def __init__(self, raw, paramstyle):
        self._raw, self.paramstyle, self.timeout_ms = raw, paramstyle, 0

    @property
    def call_timeout(self):
        return self.timeout_ms

    @call_timeout.setter
    def call_timeout(self, ms):
        self.timeout_ms = ms or 0
        inner = getattr(self._raw, "_conn", None)   # pymssql: per-connection query timeout, seconds
        if inner is not None and hasattr(inner, "query_timeout"):
            try:
                inner.query_timeout = math.ceil(ms / 1000) if ms else 0
            except Exception:
                pass   # JDBC has no per-query timeout; the caller's deadline is checked between queries

    def cursor(self):
        return _MsCursor(self._raw.cursor(), self)

    def close(self):
        self._raw.close()


def sqlserver_connector(v):
    """Build the SQL Server connector on top of the loaded script's OracleConnector (keeps its retry/reconnect).
    Connection settings live on the class (`opts`, from sqlserver_settings) - one pipeline per run."""

    class SQLServerConnector(v.OracleConnector):
        opts: dict = {}   # sqlserver_settings(); "table_db": {TABLE: database} for tables read from another database

        @classmethod
        def database_name(cls, dsn, schema):
            """The SQL Server database this pipeline's connection opens (the report's source database)."""
            return cls.opts.get("database") or ""

        @classmethod
        def table_database(cls, table):
            """The database a table is read from: its own when it lives in another one, else the pipeline's."""
            return (cls.opts.get("table_db") or {}).get((table or "").upper()) or cls.opts.get("database") or ""

        def _other_db(self, table):
            """The database `table` lives in when that's not the connection's own, else None."""
            return (self.opts.get("table_db") or {}).get((table or "").upper())

        def table_ref(self, table):
            """How the validation queries name the table: "schema"."table", or "database"."schema"."table"."""
            db = self._other_db(table)
            return f'"{db}"."{self.schema}"."{table}"' if db else f'"{self.schema}"."{table}"'

        @classmethod
        def server_name(cls, dsn):
            """host[\\instance]:port, for the report."""
            o = cls.opts
            if not o.get("host"):
                return dsn or ""
            return f"{o['host']}{chr(92) + o['instance'] if o.get('instance') else ''}:{o.get('port') or 1433}"

        def connect(self):
            o = self.opts
            try:
                self.conn = self._open_jdbc(o) if o.get("driver") == "jdbc" else self._open_pymssql(o)
                self.last_activity = time.time()
                return True
            except ImportError as e:
                v.print_safe(f"❌ SQL Server source needs {e.name or 'pymssql'}: "
                             f"{'pip install jaydebeapi JPype1 (and Java)' if o.get('driver') == 'jdbc' else 'pip install pymssql'}"
                             " (in the validation Python)")
                return False
            except Exception as e:
                v.log_detailed_error("SQL Server Connection Failed", e,
                                     {"User": self._login_name(), "Host": f"{o.get('host')}:{o.get('port')}",
                                      "Database": o.get("database"), "Schema": self.schema, "Driver": o.get("driver")})
                return False

        def _login_name(self):
            d = self.opts.get("domain")
            return f"{d}\\{self.user}" if d and self.user and "\\" not in self.user else self.user

        def _open_pymssql(self, o):
            import pymssql
            server = f"{o['host']}\\{o['instance']}" if o.get("instance") else o["host"]
            kw = dict(server=server, database=o.get("database") or "", login_timeout=30, autocommit=True,
                      appname="SmartHub IT Checks")
            if not o.get("instance"):
                kw["port"] = str(o["port"])
            if not o.get("trusted"):
                kw.update(user=self._login_name(), password=self.password)   # DOMAIN\user = NTLM login
            if o.get("encrypt"):
                kw["encryption"] = "require"
            try:
                raw = pymssql.connect(**kw)
            except TypeError:   # pymssql older than 2.3 has no 'encryption' (FreeTDS config decides)
                kw.pop("encryption", None)
                v.print_safe("⚠️  This pymssql can't force encryption - upgrade to pymssql 2.3+ if the server requires it")
                raw = pymssql.connect(**kw)
            c = raw.cursor()
            c.execute("SET QUOTED_IDENTIFIER ON; SET ARITHABORT ON; SET TEXTSIZE 2147483647")   # "schema"."table" works
            c.close()
            return _MsConn(raw, "pyformat")

        def _open_jdbc(self, o):
            import jaydebeapi
            url = o.get("jdbc_url") or f"jdbc:sqlserver://{o['host']}:{o['port']}"
            if o.get("database") and not re.search(r";\s*database(name)?=", url, re.I):
                url += f";databaseName={o['database']}"
            if o.get("domain") and not re.search(r"integratedsecurity=true", url, re.I):
                url += f";integratedSecurity=true;authenticationScheme=NTLM;domain={o['domain']}"
            if not o.get("driver_jar"):
                raise Exception("sqlserver.driver_jar isn't set in the validation config (path to mssql-jdbc .jar)")
            raw = jaydebeapi.connect("com.microsoft.sqlserver.jdbc.SQLServerDriver", url,
                                     [self.user or "", self.password or ""], o["driver_jar"])
            try:
                raw.jconn.setReadOnly(True)   # validation never writes to the source
            except Exception:
                pass
            return _MsConn(raw, "qmark")

        def is_alive(self):
            if not self.conn:
                return False
            try:
                c = self.conn.cursor()
                c.execute("SELECT 1")
                c.fetchone()
                c.close()
                self.last_activity = time.time()
                return True
            except Exception:
                return False

        def _rows(self, sql, params=()):
            if not self.ensure_connected():
                raise Exception("Failed to establish SQL Server connection")
            c = self.conn.cursor()
            try:
                c.execute(sql, params)
                return c.fetchall()
            finally:
                c.close()
                self.last_activity = time.time()

        def get_columns(self, table_name):
            db = self._other_db(table_name)
            rows = self._rows(f"""SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM {_bracket(db) + '.' if db else ''}INFORMATION_SCHEMA.COLUMNS
                                  WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION""",
                              (self.schema, table_name))
            if not rows:
                raise Exception(f"Table {table_name} not found in schema {self.schema}" + (f" of database {db}" if db else ""))
            return [{"name": r[0], "type": _ss_type(r[1]), "nullable": r[2] == "YES"} for r in rows]

        def get_columns_from_query(self, query):
            try:   # real types, so text/xml columns are kept out of DISTINCT / GROUP BY
                if not self.ensure_connected():
                    raise Exception("Failed to establish SQL Server connection")
                c = self.conn.cursor()
                try:
                    # @tsql must be NVARCHAR, so inline it as N'...' rather than trust each driver's param typing
                    c.execute("EXEC sp_describe_first_result_set @tsql = N'" + query.replace("'", "''") + "'")
                    names = [d[0].lower() for d in c.description]
                    rows = c.fetchall()
                finally:
                    c.close()
                ix = lambda n: names.index(n)
                return [{"name": r[ix("name")], "type": _ss_type(re.sub(r"\(.*", "", r[ix("system_type_name")] or "")),
                         "nullable": bool(r[ix("is_nullable")])} for r in rows if not r[ix("is_hidden")]]
            except Exception:
                c = self.conn.cursor()
                try:
                    c.execute(f"SELECT * FROM ({query}) WHERE 1=0")
                    c.fetchall()
                    return [{"name": d[0], "type": "UNKNOWN", "nullable": True} for d in c.description]
                finally:
                    c.close()

        def get_all_tables(self):
            # tables and views, as the Multitable origin reads both
            return [r[0] for r in self._rows("""SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
                                                WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME""", (self.schema,))]

        def get_cdc_tables(self):
            """[(capture_instance, schema, table)] for every CDC-enabled table this login can see."""
            try:
                rows = self._rows("""SELECT ct.capture_instance, s.name, t.name FROM cdc.change_tables ct
                                     JOIN sys.tables t ON t.object_id = ct.source_object_id
                                     JOIN sys.schemas s ON s.schema_id = t.schema_id ORDER BY s.name, t.name""")
            except Exception as e:   # no rights on the cdc schema: CDC-tracked tables, default instance names
                v.print_safe(f"⚠️  Can't read cdc.change_tables ({type(e).__name__}) - using tables marked is_tracked_by_cdc")
                rows = self._rows("""SELECT s.name + '_' + t.name, s.name, t.name FROM sys.tables t
                                     JOIN sys.schemas s ON s.schema_id = t.schema_id
                                     WHERE t.is_tracked_by_cdc = 1 ORDER BY s.name, t.name""")
            return [tuple(r) for r in rows]

        def get_constraints(self, table_name):
            out = {"primary_keys": [], "unique_constraints": [], "check_constraints": [],
                   "not_null_columns": [], "foreign_keys": []}
            db = self._other_db(table_name)
            # a table in another database has its catalog views and object id there
            obj = ("OBJECT_ID(QUOTENAME(?) + '.' + QUOTENAME(?) + '.' + QUOTENAME(?))" if db
                   else "OBJECT_ID(QUOTENAME(?) + '.' + QUOTENAME(?))")
            p = (db, self.schema, table_name) if db else (self.schema, table_name)
            sys_ = f"{_bracket(db)}.sys" if db else "sys"
            ref_name = f"OBJECT_NAME(fk.referenced_object_id, DB_ID('{db.replace(chr(39), chr(39) * 2)}'))" if db \
                else "OBJECT_NAME(fk.referenced_object_id)"
            try:
                # names upper-cased like Oracle's, so they compare with Snowflake's
                out["primary_keys"] = [r[0].upper() for r in self._rows(f"""
                    SELECT c.name FROM {sys_}.indexes i
                    JOIN {sys_}.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                    JOIN {sys_}.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                    WHERE i.object_id = {obj} AND i.is_primary_key = 1 AND ic.is_included_column = 0
                    ORDER BY ic.key_ordinal""", p)]
                uniq = {}
                for name, col in self._rows(f"""
                        SELECT i.name, c.name FROM {sys_}.indexes i
                        JOIN {sys_}.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                        JOIN {sys_}.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                        WHERE i.object_id = {obj} AND i.is_unique = 1 AND i.is_primary_key = 0 AND ic.is_included_column = 0
                        ORDER BY i.name, ic.key_ordinal""", p):
                    uniq.setdefault(name, []).append(col.upper())
                out["unique_constraints"] = [{"name": n, "columns": c} for n, c in uniq.items()]
                out["not_null_columns"] = [r[0].upper() for r in self._rows(
                    f"SELECT name FROM {sys_}.columns WHERE object_id = {obj} AND is_nullable = 0 ORDER BY column_id", p)]
                fks = {}
                for name, col, rt, rc in self._rows(f"""
                        SELECT fk.name, pc.name, {ref_name}, rc.name
                        FROM {sys_}.foreign_keys fk
                        JOIN {sys_}.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
                        JOIN {sys_}.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
                        JOIN {sys_}.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
                        WHERE fk.parent_object_id = {obj} ORDER BY fk.name, fkc.constraint_column_id""", p):
                    fk = fks.setdefault(name, {"columns": [], "referenced_table": rt, "referenced_columns": []})
                    fk["columns"].append(col.upper())
                    fk["referenced_columns"].append(rc.upper())
                out["foreign_keys"] = [{"name": n, **f} for n, f in fks.items()]
                out["check_constraints"] = [{"name": n, "condition": c} for n, c in self._rows(
                    f"SELECT name, definition FROM {sys_}.check_constraints WHERE parent_object_id = {obj}", p)]
            except Exception as e:
                v.log_detailed_error(f"SQL Server - Failed to get constraints for table {table_name}", e,
                                     {"Table": table_name, "Schema": self.schema})
            return out

    return SQLServerConnector



# ═══════════════════════════════════════════════════════════════════════════════
# MariaDB
# ═══════════════════════════════════════════════════════════════════════════════
class _MariaCursor:
    def __init__(self, cur):
        self._c = cur

    def execute(self, sql, params=None):
        return self._c.execute(_alias_derived(sql), params)

    def fetchone(self):
        row = self._c.fetchone()
        return tuple(_num(x) for x in row) if row else row

    def fetchall(self):
        return [tuple(_num(x) for x in row) for row in self._c.fetchall()]

    @property
    def description(self):
        return self._c.description

    def close(self):
        self._c.close()


class _MariaConn:
    def __init__(self, conn):
        self._conn = conn

    def cursor(self):
        return _MariaCursor(self._conn.cursor())

    def close(self):
        self._conn.close()


def _shared_connection(cfg: dict) -> bool:
    """The source stage uses a shared Control Hub connection (Connection = a connection id, not None/MANUAL)."""
    sel = next((str(v).strip() for k, v in cfg.items() if k.replace(" ", "").lower() == "connectionselection"), "")
    return sel not in ("", "MANUAL", "None")


def _source_of(pipeline: dict):
    """(kind, jdbc url, username) from the extracted source stage. kind is 'oracle' / 'mariadb' / 'sqlserver'
    when supported, otherwise a name for the error message ('teradata', 'Amazon S3', ...), or None when the
    pipeline doesn't say (shared connection / runtime resource) - the caller then decides from the login."""
    sources = (pipeline.get("pipeline_flow") or {}).get("sources") or []
    s = source_stage(pipeline)
    if not s:
        return (sources[0].get("technology") or "unknown") if sources else "unknown", "", None   # files, S3, APIs ...
    cfg = s.get("configuration") or {}
    user = (cfg.get("Username") or "").strip() or None
    url = next((v.strip() for v in cfg.values() if isinstance(v, str) and v.strip().lower().startswith("jdbc:")), "")
    if url and _shared_connection(cfg):
        # the stage reads through a shared Control Hub connection: the URL left in the stage is a stale default,
        # not what runs - keep its database type, but take host/database from the config or the typed login
        return driver_kind(url), "", None
    if url:
        return driver_kind(url), url, user
    return FAMILY_KIND.get(origin_family(s.get("type"))), "", user   # CDC origins name their database


def _mariadb_connector(v):
    """Build the MariaDB connector on top of the loaded script's OracleConnector (keeps its retry/reconnect)."""

    class MariaDBConnector(v.OracleConnector):
        use_ssl = False   # set per pipeline from the JDBC URL (useSSL=true) or config 'ssl'

        @classmethod
        def database_name(cls, dsn, schema):
            """In MariaDB the database is the schema."""
            return schema or ""

        @classmethod
        def server_name(cls, dsn):
            return dsn or ""   # host:port
        def __init__(self, user, password, dsn, schema):
            super().__init__(user, password, dsn, schema)
            host, _, port = dsn.rpartition(":")
            self.host, self.port = host, int(port or 3306)

        def connect(self):
            try:
                import pymysql
            except ImportError:
                v.print_safe("❌ MariaDB source needs PyMySQL: pip install pymysql (in the validation Python)")
                return False
            try:
                raw = pymysql.connect(host=self.host, port=self.port, user=self.user, password=self.password,
                                      database=self.schema, charset="utf8mb4", autocommit=True, connect_timeout=30,
                                      init_command="SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')",
                                      # ssl={} = encrypted, server cert not checked (JDBC trustServerCertificate=true)
                                      ssl={} if self.use_ssl else None)
                with raw.cursor() as c:
                    c.execute("SET SESSION TRANSACTION READ ONLY")   # validation never writes to the source
                self.conn = _MariaConn(raw)
                self.last_activity = time.time()
                return True
            except Exception as e:
                v.log_detailed_error("MariaDB Connection Failed", e,
                                     {"User": self.user, "Host": f"{self.host}:{self.port}", "Database": self.schema})
                return False

        def is_alive(self):
            if not self.conn:
                return False
            try:
                c = self.conn.cursor()
                c.execute("SELECT 1")
                c.fetchone()
                c.close()
                self.last_activity = time.time()
                return True
            except Exception:
                return False

        def _rows(self, sql, params):
            if not self.ensure_connected():
                raise Exception("Failed to establish MariaDB connection")
            c = self.conn.cursor()
            try:
                c.execute(sql, params)
                return c.fetchall()
            finally:
                c.close()
                self.last_activity = time.time()

        def get_columns(self, table_name):
            rows = self._rows("""SELECT column_name, UPPER(data_type), is_nullable FROM information_schema.columns
                                 WHERE table_schema = %s AND table_name = %s ORDER BY ordinal_position""",
                              (self.schema, table_name))
            if not rows:
                raise Exception(f"Table {table_name} not found in schema {self.schema}")
            # real MariaDB type. The script skips names containing CLOB/BLOB/LONG (an Oracle limit), so here
            # only LONGTEXT and *BLOB are skipped; TEXT/MEDIUMTEXT get distinct + duplicate checks like VARCHAR
            return [{"name": r[0], "type": r[1], "nullable": r[2] == "YES"} for r in rows]

        def get_columns_from_query(self, query):
            if not self.ensure_connected():
                raise Exception("Failed to establish MariaDB connection")
            c = self.conn.cursor()
            try:
                c.execute(f"SELECT * FROM ({query}) WHERE 1=0")
                c.fetchall()
                from pymysql.constants import FIELD_TYPE   # type codes -> names, so TEXT/BLOB count as LOBs
                names = {code: name for name, code in vars(FIELD_TYPE).items() if name.isupper()}
                # the script calls anything with "LONG" in it a LOB; PyMySQL names INT "LONG" and BIGINT "LONGLONG"
                kind = lambda n: "BLOB" if "BLOB" in n else n.replace("LONGLONG", "BIGINT").replace("LONG", "INT")
                return [{"name": d[0], "type": kind(names.get(d[1], str(d[1]))), "nullable": True} for d in c.description]
            finally:
                c.close()

        def get_all_tables(self):
            return [r[0] for r in self._rows("""SELECT table_name FROM information_schema.tables
                                                WHERE table_schema = %s AND table_type = 'BASE TABLE' ORDER BY table_name""",
                                             (self.schema,))]

        def get_constraints(self, table_name):
            out = {"primary_keys": [], "unique_constraints": [], "check_constraints": [],
                   "not_null_columns": [], "foreign_keys": []}
            p = (self.schema, table_name)
            try:
                # names upper-cased like Oracle's, so they compare with Snowflake's
                out["primary_keys"] = [r[0].upper() for r in self._rows(
                    """SELECT column_name FROM information_schema.key_column_usage
                       WHERE table_schema = %s AND table_name = %s AND constraint_name = 'PRIMARY'
                       ORDER BY ordinal_position""", p)]
                uniq = {}
                # unique indexes from STATISTICS: table_constraints hides rows from SELECT-only users
                for name, col in self._rows(
                        """SELECT index_name, column_name FROM information_schema.statistics
                           WHERE table_schema = %s AND table_name = %s AND non_unique = 0 AND index_name <> 'PRIMARY'
                           ORDER BY index_name, seq_in_index""", p):
                    uniq.setdefault(name, []).append(col.upper())
                out["unique_constraints"] = [{"name": n, "columns": c} for n, c in uniq.items()]
                out["not_null_columns"] = [r[0].upper() for r in self._rows(
                    """SELECT column_name FROM information_schema.columns
                       WHERE table_schema = %s AND table_name = %s AND is_nullable = 'NO'
                       ORDER BY ordinal_position""", p)]
                fks = {}
                for name, col, rt, rc in self._rows(
                        """SELECT constraint_name, column_name, referenced_table_name, referenced_column_name
                           FROM information_schema.key_column_usage
                           WHERE table_schema = %s AND table_name = %s AND referenced_table_name IS NOT NULL
                           ORDER BY constraint_name, ordinal_position""", p):
                    fk = fks.setdefault(name, {"columns": [], "referenced_table": rt, "referenced_columns": []})
                    fk["columns"].append(col.upper())
                    fk["referenced_columns"].append(rc.upper())
                out["foreign_keys"] = [{"name": n, **f} for n, f in fks.items()]
                try:   # CHECK_CONSTRAINTS needs MariaDB 10.2+ / MySQL 8.0.16+
                    out["check_constraints"] = [{"name": n, "condition": c} for n, c in self._rows(
                        """SELECT constraint_name, check_clause FROM information_schema.check_constraints
                           WHERE constraint_schema = %s AND table_name = %s""", p)]
                except Exception:
                    pass
            except Exception as e:
                v.log_detailed_error(f"MariaDB - Failed to get constraints for table {table_name}", e,
                                     {"Table": table_name, "Schema": self.schema})
            return out

    return MariaDBConnector




# ═══════════════════════════════════════════════════════════════════════════════
# Getting an extracted pipeline ready for the script
# ═══════════════════════════════════════════════════════════════════════════════
def _jdbc_database(url):
    """jdbc:mariadb://host:3306/HAQ?x=y -> 'HAQ'."""
    hit = re.match(r"jdbc:(?:mariadb|mysql)://[^/]+/([^?;/]+)", url or "", re.I)
    return hit.group(1) if hit else None


_PLAIN_ID = re.compile(r"[A-Za-z_][A-Za-z0-9_$]*\Z")


def _prepare(pipeline, database, why="from the JDBC URL"):
    """Fill gaps the script expects, on a copy of the extracted pipeline:
    - blank Tableconfigs schema -> `database` (MariaDB pipelines leave it blank; SQL Server defaults to dbo)
    - Snowflake 'Uppercaseschema' on -> upper-case target table names, as StreamSets created them
    - Snowflake database/schema typed in lower case (rid_prod) -> upper case: StreamSets doesn't quote them, so
      Snowflake resolves them in upper case; the script quotes them, so it has to be told the real name"""
    p = json.loads(json.dumps(pipeline))
    flow = p.get("pipeline_flow") or {}
    for s in flow.get("sources") or []:
        cfg = s.get("configuration") or {}
        if database and cfg.get("Tableconfigs"):
            tc = json.loads(cfg["Tableconfigs"])
            for t in tc:
                if not (t.get("schema") or "").strip():
                    t["schema"] = database
                    say(f"ℹ️  Source schema blank in pipeline - using '{database}' {why}")
            cfg["Tableconfigs"] = json.dumps(tc)
    for t in flow.get("targets") or []:
        cfg = t.get("configuration") or {}
        if t.get("technology") != "Snowflake":
            continue
        if str(cfg.get("Uppercaseschema")).lower() == "true" and cfg.get("Table(s)") and "${" not in cfg["Table(s)"]:
            cfg["Table(s)"] = cfg["Table(s)"].upper()
        for k in ("Database", "Schema"):
            if isinstance(cfg.get(k), str) and _PLAIN_ID.match(cfg[k].strip()) and cfg[k] != cfg[k].upper():
                cfg[k] = cfg[k].strip().upper()
    return p


def _follow_table_switch(p, connector_cls, creds):
    """Do what StreamSets does with 'Is Table Pattern List Provided':
    Yes -> validate the list as is.  No -> ignore the list, read every table in the schema matching the
    pattern from the source (read-only), and map each to Snowflake with the pipeline's naming rule."""
    flow = p.get("pipeline_flow") or {}
    src = next((s for s in flow.get("sources") or [] if (s.get("configuration") or {}).get("Tableconfigs")), None)
    if not src:
        return p   # query-based or no table config: nothing to do
    cfg = src["configuration"]
    tcs = json.loads(cfg["Tableconfigs"])
    tc = tcs[0]   # the script only reads the first table config; same here
    if tc.get("isTablePatternListProvided") is not False or not creds:
        return p
    if tc.get("_discover"):
        return _discover(p, src, tcs, connector_cls, creds)
    pattern, schema = tc.get("tablePattern") or "%", tc.get("schema")
    conn = connector_cls(creds["username"], creds["password"], creds["dsn"], schema)
    if not conn.connect():
        tc["tablePatternList"] = []   # never fall back to the stale list; the script reports the connection error
        cfg["Tableconfigs"] = json.dumps(tcs)
        return p
    try:
        found = conn.get_all_tables()
    finally:
        conn.disconnect()
    like = _like(pattern)
    tables = [t for t in found if like.match(t)]
    if tc.get("tableExclusionPattern"):   # StreamSets exclusion is a Java regex
        tables = [t for t in tables if not re.fullmatch(tc["tableExclusionPattern"], t)]
    say(f"ℹ️  'Is Table Pattern List Provided' is No - ignoring the list of {len(tc.get('tablePatternList') or [])}, "
          f"validating all {len(tables)} table(s) matching '{pattern}' in {schema}, as StreamSets does")

    # Snowflake names: learn the prefix from the pairs the pipeline lists (arctic_x -> RDH_HAQ_ARCTIC_X)
    for t in flow.get("targets") or []:
        tcfg = t.get("configuration") or {}
        names = tcfg.get("Table(s)") or ""
        if t.get("technology") != "Snowflake" or not names or "${" in names:
            continue   # an expression like PREFIX${...} already names every table
        listed = [x.strip() for x in names.split("\n") if x.strip()]
        pairs = [sf[:-len(s)].upper() for s in tc.get("tablePatternList") or [] for sf in listed
                 if sf.upper().endswith(s.upper())]
        prefix, hits = Counter(pairs).most_common(1)[0] if pairs else (None, 0)
        if hits * 2 > len(listed):   # the rule has to explain most of the listed names

            tcfg["Table(s)"] = "\n".join(prefix + x for x in tables)
            say(f"   Snowflake names: '{prefix}' + table name")
        else:
            say("   ⚠️  Couldn't work out the Snowflake naming rule - only tables in the pipeline's Snowflake list will match")
    tc["tablePatternList"] = tables
    cfg["Tableconfigs"] = json.dumps(tcs)
    return p


def _discover(p, src, tcs, connector_cls, creds):
    """CDC / Change Tracking / binlog origins: the tables they read come from the source itself (capture instances,
    table patterns), so read them now and write them into the table list + an exact Snowflake name for each."""
    tc, cfg = tcs[0], src["configuration"]
    conn = connector_cls(creds["username"], creds["password"], creds["dsn"], tc.get("schema") or "")
    if not conn.connect():
        tc["tablePatternList"] = []   # the script reports the connection error
        cfg["Tableconfigs"] = json.dumps(tcs)
        return p
    try:
        pairs, notes = discover_tables(tc, conn)
    except Exception as e:
        say(f"❌ Couldn't list the tables this {FAMILY_LABEL.get(tc['_discover'], 'origin')} reads: {type(e).__name__}: {e}")
        pairs, notes = [], []
    finally:
        conn.disconnect()
    for n in notes:
        say(f"ℹ️  {n}")
    schema, tables, others = pick_schema(pairs, tc.get("schema") or "")
    others = sorted({*others, *(tc.get("otherSchemas") or [])})
    if others:   # the script validates one schema per pipeline
        say(f"   ⚠️  The pipeline also reads schema(s) {', '.join(others)} - only {schema} is validated in this run")
    say(f"ℹ️  {FAMILY_LABEL.get(tc['_discover'])}: validating {len(tables)} table(s) in {schema or '?'}")

    flow = p.get("pipeline_flow") or {}
    mapping = {}
    for t in flow.get("targets") or []:
        tcfg = t.get("configuration") or {}
        names = re.sub(r"\s*\(unable to resolve\)\s*$", "", tcfg.get("Table(s)") or "").strip()
        if t.get("technology") != "Snowflake" or not names:
            continue
        upper = str(tcfg.get("Uppercaseschema")).lower() == "true"
        if "${" in names:   # PREFIX${record:attribute('jdbc.cdc.source_name')} -> PREFIX + table name
            prefix = names.split("${")[0].strip()
            mapping = {x: prefix + x for x in tables}
        else:
            listed = {x.strip().upper(): x.strip() for x in names.split("\n") if x.strip()}
            mapping = {x: listed[x.upper()] for x in tables if x.upper() in listed}
            if len(mapping) < len(tables):
                say(f"   ⚠️  {len(tables) - len(mapping)} table(s) aren't in the pipeline's Snowflake table list")
        if upper:
            mapping = {k: val.upper() for k, val in mapping.items()}
        tcfg["Table(s)"] = "\n".join(mapping.values())
        say(f"   Snowflake names: {'prefix + ' if '${' in names and names.split('${')[0].strip() else ''}table name"
              f"{' (upper case)' if upper else ''}")
        break
    p["_other_schemas"] = others
    p["_table_map"] = mapping   # exact names; the script's suffix matching could pick the wrong table
    tc.update(schema=schema, tablePatternList=tables, isTablePatternListProvided=True)
    cfg["Tableconfigs"] = json.dumps(tcs)
    return p


def _jdbc_host_port(url):
    """jdbc:mariadb://host:3306/db?x=y -> ('host', '3306'); (None, None) if it isn't one."""
    hit = re.match(r"jdbc:(?:mariadb|mysql)://([^:/?,;]+)(?::(\d+))?", url or "", re.I)
    return (hit.group(1), hit.group(2)) if hit else (None, None)



# ═══════════════════════════════════════════════════════════════════════════════
# Picking and preparing the source: shared by the IT run (Source below) and Pipeline Studio
# ═══════════════════════════════════════════════════════════════════════════════
def source_kind(config: dict) -> str:
    """'sqlserver' / 'mariadb' when the validation config has that section, else 'oracle'."""
    return next((k for k in ("sqlserver", "mariadb") if config.get(k)), "oracle")


def mariadb_settings(m: dict, url: str = ""):
    """(host, port, use_ssl) from the config's 'mariadb' section, first one set wins:
    its jdbc_url, its host/port, then the pipeline's own JDBC URL."""
    cfg_host, cfg_port = _jdbc_host_port(m.get("jdbc_url"))
    pipe_host, pipe_port = _jdbc_host_port(url)
    host = cfg_host or m.get("host") or pipe_host
    port = cfg_port or m.get("port") or pipe_port or 3306
    ssl_url = m.get("jdbc_url") or url
    use_ssl = bool(m["ssl"]) if "ssl" in m else bool(re.search(r"use_?ssl=true|sslmode=(?!disable)", ssl_url or "", re.I))
    return host, port, use_ssl


def prepare_sqlserver(pipeline: dict, config: dict, url: str, report_user, base, hint: str = "") -> dict:
    """Login, connector and tables for a SQL Server pipeline.
    {"p": pipeline, "cfg": config with the 'oracle' login the script reads, "cls": connector class} or {"error": message}.
    base: sqlserver_connector(v). hint: what the caller's user can do about a missing login."""
    m = config.get("sqlserver") or {}
    o = sqlserver_settings(m, url)
    if not m.get("password") and not o["trusted"]:
        return {"error": "No SQL Server login - set user and password (or trusted: true) in the config's 'sqlserver' section" + hint}
    if not o["host"]:
        return {"error": "SQL Server host unknown - set 'jdbc_url' (jdbc:sqlserver://host:1433;databaseName=DB) "
                         "in the config's 'sqlserver' section" + hint}
    user = m.get("user") or report_user
    dbs = sqlserver_databases(m, o["database"])
    if dbs and not o["database"]:
        o = {**o, "database": dbs[0]}   # no database named anywhere, so the first in the config's list

    def make(db, table_db=None):   # own subclass, so parallel pipelines never share settings
        return type(base.__name__, (base,), {"opts": {**o, "database": db, "table_db": dict(table_db or {})}})
    say(f"  🗄️  SQL Server source: {o['host']}{chr(92) + o['instance'] if o['instance'] else ''}:{o['port']} "
        f"database {o['database'] or '(login default)'} via {o['driver']}"
        f"{', Windows login ' + o['domain'] + chr(92) + str(user) if o['domain'] else ''}{', encrypted' if o['encrypt'] else ''}"
        + (f"; also looks in {', '.join(dbs[1:])}" if len(dbs) > 1 else ""))
    # trusted login sends no user/password; the script still wants both filled in
    cfg = {**config, "oracle": {"username": user or "(trusted)", "password": m.get("password") or "(trusted)",
                                "dsn": f"{o['host']}:{o['port']}"}}
    first = _prepare(pipeline, "dbo", "(SQL Server default)")
    cls = make(o["database"])
    p = _prepare(_follow_table_switch(_prepare(first, None), cls, cfg["oracle"]), None)   # the switch edits in place
    if len(dbs) > 1:
        p, cls = _place_tables(first, p, cls, dbs, make, cfg["oracle"])
    return {"p": p, "cfg": cfg, "cls": cls}


def _table_config(p):
    """(source stage configuration, its table configs) or (None, None) for a query-based pipeline."""
    src = next((x for x in (p.get("pipeline_flow") or {}).get("sources") or [] if (x.get("configuration") or {}).get("Tableconfigs")), None)
    return (src["configuration"], json.loads(src["configuration"]["Tableconfigs"])) if src else (None, None)


def _tables_in(connector_cls, creds, schema):
    """Upper-cased table and view names in `schema` of the connector's database, or None if it can't be reached."""
    conn = connector_cls(creds["username"], creds["password"], creds["dsn"], schema)
    if not conn.connect():
        return None
    try:
        return {t.upper() for t in conn.get_all_tables()}
    except Exception as e:   # e.g. the login can't open that database
        say(f"   ⚠️  Couldn't list tables in {connector_cls.opts.get('database')}: {type(e).__name__}: {e}")
        return None
    finally:
        conn.disconnect()


def _place_tables(first, p, cls, dbs, make, creds):
    """Lift's tables live in more than one database on the same server (LIFT, LIFT_INTAKE). Find each pipeline
    table in the databases listed in sqlserver.databases, in order, when it isn't in the pipeline's own.
    - a pipeline that reads its tables from the source (table pattern, CDC) and finds none in its database moves
      to the first database where it finds some;
    - otherwise each table missing from the pipeline's database is read from the first other database that has it
      (all of them in one other database: the pipeline moves there).
    Tables that are in none of them stay in the list, so the run reports them as not found."""
    _, tcs = _table_config(first)
    if not tcs:
        return p, cls   # query-based, the query says where to read
    reads_source = tcs[0].get("isTablePatternListProvided") is False
    schema = tcs[0].get("schema") or "dbo"
    _, now = _table_config(p)
    tables = (now[0].get("tablePatternList") if now else None) or []
    if reads_source:   # the tables came from the database itself
        if tables:
            return p, cls
        for db in dbs[1:]:
            moved = make(db)
            q = _prepare(_follow_table_switch(_prepare(first, None), moved, creds), None)
            _, qt = _table_config(q)
            if qt and qt[0].get("tablePatternList"):
                say(f"ℹ️  No matching tables in {dbs[0]}. This pipeline's tables are in {db}, reading them there")
                return q, moved
        return p, cls
    if not tables:
        return p, cls
    here = _tables_in(cls, creds, schema) or set()   # can't open it, same as none of the tables being there
    missing = [t for t in tables if t.upper() not in here]
    if not missing:
        return p, cls
    placed = {}
    for db in dbs[1:]:
        if not missing:
            break
        there = _tables_in(make(db), creds, schema)
        for t in list(missing) if there else []:
            if t.upper() in there:
                placed[t.upper()] = db
                missing.remove(t)
    if not placed:
        say(f"   ⚠️  {len(missing)} table(s) aren't in {schema} of {', '.join(dbs)}: {', '.join(missing[:10])}"
            + (" ..." if len(missing) > 10 else ""))
        return p, cls
    homes = set(placed.values())
    if len(placed) == len(tables) and len(homes) == 1:
        (db,) = homes
        say(f"ℹ️  None of this pipeline's tables are in {dbs[0]}. All {len(tables)} are in {db}, reading them there")
        return p, make(db)
    say(f"ℹ️  {len(placed)} of this pipeline's tables aren't in {dbs[0]}, reading them from "
        + ", ".join(f"{db} ({sum(1 for v in placed.values() if v == db)})" for db in sorted(homes)))
    if missing:
        say(f"   ⚠️  {len(missing)} table(s) are in none of {', '.join(dbs)}: {', '.join(missing[:10])}"
            + (" ..." if len(missing) > 10 else ""))
    return p, make(dbs[0], placed)


def prepare_mariadb(pipeline: dict, config: dict, url: str, report_user, base, hint: str = "") -> dict:
    """Same as prepare_sqlserver, for MariaDB / MySQL. base: _mariadb_connector(v)."""
    m = config.get("mariadb") or {}
    if not m.get("password"):
        return {"error": "No MariaDB login - set user and password in the config's 'mariadb' section" + hint}
    host, port, use_ssl = mariadb_settings(m, url)
    if not host:
        return {"error": "MariaDB host unknown - set 'jdbc_url' (jdbc:mariadb://host:3306/db) in the config's 'mariadb' section" + hint}
    cls = type(base.__name__, (base,), {"use_ssl": use_ssl})
    say(f"  🐬 MariaDB source: {host}:{port}, SSL {'on' if use_ssl else 'off'}")
    cfg = {**config, "oracle": {"username": m.get("user") or report_user, "password": m["password"], "dsn": f"{host}:{port}"}}
    database = _jdbc_database(m.get("jdbc_url")) or _jdbc_database(url)
    # fill the schema first (the table lookup needs it), then upper-case the Snowflake names it adds
    p = _prepare(_follow_table_switch(_prepare(pipeline, database), cls, cfg["oracle"]), database)
    return {"p": p, "cfg": cfg, "cls": cls}


def prepare_oracle(pipeline: dict, config: dict, base) -> dict:
    """Same for Oracle. The script reads the login itself, so only the tables need settling."""
    p = _prepare(_follow_table_switch(_prepare(pipeline, None), base, config.get("oracle")), None)
    return {"p": p, "cfg": config, "cls": base}


class Source:
    """The IT run's source. prepare() runs once per pipeline, from parallel threads."""

    def __init__(self, v, kind):
        global say
        say = v.print_safe   # keeps parallel pipelines' lines whole
        self.kind, self.label = kind, LABELS[kind]
        self.base = (v.OracleConnector if kind == "oracle" else
                     sqlserver_connector(v) if kind == "sqlserver" else _mariadb_connector(v))

    def prepare(self, pipeline: dict, config: dict) -> dict:
        """{"p": pipeline, "cfg": config, "cls": connector class} ready for the script, or {"error": message}."""
        pipeline = normalize_origin(pipeline)   # CDC / CT / binlog table settings -> tables read from the source
        kind, url, report_user = _source_of(pipeline)
        if kind in SUPPORTED and kind != self.kind:
            return {"error": f"Pipeline reads {LABELS[kind]} but this validation config is for {self.label}"}
        if kind not in SUPPORTED:
            url = ""   # files / S3 / unknown origin: nothing to take from it, the config decides
        if self.kind == "oracle":
            return prepare_oracle(pipeline, config, self.base)
        prepare = prepare_sqlserver if self.kind == "sqlserver" else prepare_mariadb
        return prepare(pipeline, config, url, report_user, self.base)
