"""
Pre-deployment check for the portal database. Read-only: it opens one
transaction to prove it can write and rolls it back.

    cd backend
    python scripts/preflight.py                # one uvicorn worker, as the portal runs
    python scripts/preflight.py --workers 2

Each line is OK, WARN (works, but look at it) or FAIL (fix before going live).
Exit code is 1 if anything failed.
"""

import argparse
import hashlib
import os
import statistics
import sys
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

# The reviewed version of every file this change touched. A mismatch means the
# copy here is older (or newer) than the one that was tested.
EXPECTED = {
    "Readme.md": "ce47eed64f753b09f9a4e32ac43661010330817e365b94da0785b9d8b6283eb9",
    "backend/.env.example": "985d569edef249e8ba6313b95d1b7ee61e3ac4af41015be5f1914bc4abb623a0",
    "backend/app.py": "3ff5321dff0a39eac456f1883b7aaf9171fc52ec255d98040c92aa4409c6243e",
    "backend/assistant/knowledge/portal_overview.md": "57003e943beb4a6a3764f983da6419a8d31eafbbade8d14a4f0ae15e3bf554dd",
    "backend/assistant/memory.py": "d0a96d52e4979156502b11f7b682ed27fbe5c04b29c4ee8dab6e20d32ad22c06",
    "backend/assistant/portal_map.py": "53a822988c9be530a38c281afd6f6ad481a6f337cc88cffc0534c2dc1e616a6d",
    "backend/assistant/tests/test_navigation.py": "0e21b6901cecc71f3ac0ed5542b8a0633415391a63259182e2c7f122eefe57e1",
    "backend/assistant/tests/test_prompt_regression.py": "230f31ed42f1280ff8a4e6cfe6f1d96d1553315cb9627d2999df38013f55f7cc",
    "backend/audit.py": "c0dd9739139c95b7e537f306a3b95951e559a7a001dc7902c9d2130f50a37a05",
    "backend/auth.py": "06769ad13026c823e5fc5bfe0754333c5065e01b76240ed9715b82d0be7c305c",
    "backend/bdc_admin.py": "4c3ed01f29e04fae9c5a45fb977dfcffe796d5f831875e7591faafe44240b873",
    "backend/communication_center.py": "06689457540bde35ff0c96ce9b4cbe597253d729822c0147585a14a32380727a",
    "backend/consolidated_report.py": "5166dabd4c3dcc36aa426a9fc488494e8b48bf7a1b87f87abc746d488964adcf",
    "backend/data_api.py": "9e8ac64aaffdd4c9f9c5e00ef54a65ee105c44bb9f74b2bd1c046796ad0aadeb",
    "backend/data_api_mcp.py": "1e9338966edbc897ccefe9786814cace1128a81ce9e05ce2021a865937b41852",
    "backend/data_api_store.py": "514f39809567e6c057c91d4e81832773af5a1cb7a246bec2c99dd4c8aec87af3",
    "backend/data_shuttle.py": "02856b29faa7de768f5309fe422d83947f17d85d69e9da983dfcd69574faa65a",
    "backend/db.py": "2f57e871e9dc4b14773e57301b729e5ee95fbe3cbeba84239a1979d609d7716a",
    "backend/dq_config.example.json": "ebbff63dab7268748e268877198278902d376f17678633302733d8584f0424dc",
    "backend/fuzzy_search.py": "27580b356e0270860b19558e5d8586c47ab1f6217a0f11d60c07da49e0649327",
    "backend/ingestion_lab.example.yaml": "506b94772b25864fa75be08dd0b5109b41df0ced74481f0296072559879020b0",
    "backend/ingestion_lab.py": "d1138c061106444b711bca47032c5c835d206a8a952e9af81badae24d3b05d90",
    "backend/migrations/smarthub_core/V001__core_schema.sql": "b23ad4e2748c3edd1a69526b8396669a7940aa04dd22a07548c80237765d328f",
    "backend/migrations/smarthub_core/V002__audit_search_index.sql": "a73e0da8586c9ce7fb37a13c20ad9fdc565e63fb91c29299e564996fd0957bec",
    "backend/migrations/smarthub_core/V003__it_validation_runs.sql": "58f912c50226d89b2fb0761e42141bd8926abd60edfdd8cc6cf4a8ec98d07bcd",
    "backend/migrations/smarthub_core/V005__ingestion_lab.sql": "959e43b23fa75687db2539348edc31d02f2fcd8d40e97856a0b2215050d724ff",
    "backend/migrations/smarthub_core/V008__pg_studio_workspace.sql": "9d34d8f0d50678ac34114410205279fc3043e0968be0686125eea79beb1e0ff1",
    "backend/migrations/smarthub_core/V012__system_logs.sql": "7afb01a11e393e66385e95039452a8be021fd48d0bc0ae01d9f30a4cc93f561d",
    "backend/migrations/smarthub_core/V013__system_log_hits.sql": "68b87544b88c78ed2469f642ce4ef68e48aa470095475c672f9766d208963d36",
    "backend/postgres_studio.py": "0dbb0584c1edd8dd72d65ff2df11181d33b70a8b361b5da3ee9e629743f18797",
    "backend/release_notes.py": "f1114f94d9ea1bc740b3048e6e38fc7cff767d6a0adc132a6e1ca38da9d28cb9",
    "backend/scripts/check_timestamps.py": "78f4df3012ea5e75c1d8682497f06b9edd68c80a9d84248d34e3fa12058a94fd",
    "backend/scripts/migrate_sqlite_to_postgres.py": "85c73dc2ae5b83f1dffe1df4ae35766f1011fc79929dfac1742c5308cdedd97e",
    "backend/scripts/retrieval_demo.py": "50f2fddfa35ed2015c7bd45028b79ad594a307da6628e3380455fbb188e98232",
    "backend/sf_pool.py": "f0d0bf1ca599099f5ef131889ae999bae402b57550ab811de2c0671615dd435f",
    "backend/snowflake_copier.py": "d995784d1e6382c66b3ee10871e803aafbdf7df53522efbcf402d390450fef98",
    "backend/snowflake_query_runner.py": "796acc6e6ffb4bac6844b35d2182a4b8433bc5fea9ec096f656dc4559c319da2",
    "backend/snowflake_sql.py": "46287db1b8814d7c65533225d298ec463ac6bdd460e0819e4e29c7f682627c43",
    "backend/system_logs.py": "8288e7426082b9be9aab1570068c8d41241a8711c4423fc521a962a2bf8af946",
    "backend/tests/test_bdc_executive.py": "25137426a5774ed154ab957e954b1d9fc7a493aef120a79e802c4ce109b95fe9",
    "backend/tests/test_data_api_retrieval_pg.py": "213f99c233fd9ba78f975ecca4693dfb0ac42290ceaf19ba8c0c3ef473a96d6c",
    "backend/tests/test_it_checks_api.py": "11f47cd9d5bd64f6d0b1964d36fdda9a6afe678e31987fa655707352e61f44c5",
    "backend/tests/test_sf_pool.py": "78f12e53b04f09242a9ac3f08e3eaf7c220f4962337e51705ef057ca4fe4ddd9",
    "backend/tests/test_system_logs.py": "ddfe968656c46c18a3482e637a2ed1402bc022953c687623f0b0944947b6b505",
    "frontend/src/App.jsx": "c88c0d77274fbd94f4d42d380e65b4014927aa4837894e54002f495a10e727a5",
    "frontend/src/assistant/AssistantAvatar3D.jsx": "1347efbee02f48688a411fa34c56132c65b1d5ce2c7b5f18be7c801b47613308",
    "frontend/src/assistant/FloatingAssistant.jsx": "744c9419ea9303d6926f6ea3f42b53b26d32dd6b0105b09721f8468a6842ccff",
    "frontend/src/assistant/assistantActions.js": "a6658eae310d49e04995229b00905b8c175802dbf2fa755f606533450bd8fa40",
    "frontend/src/assistant/pageTips.js": "e7ce501f8b3109ebd72ac9a4d366c27eb283c6791e7256ed1ab3c6d3c9c42c67",
    "frontend/src/assistant/useAzureVoice.js": "f6876addde93b00a14ac4abb718e693981ba148cbddbee63c7813a3177b428aa",
    "frontend/src/components/Breadcrumbs.jsx": "148695545b25dc30e022b46642f0c28fba52e1a102fa7355bdf0e0a6e9db257e",
    "frontend/src/components/Sidebar.jsx": "b89d23044e662636dab499104a9098a22a6cfb3eaa6745cf8eb05451b8119133",
    "frontend/src/config/tools.js": "5b5e9a3013bb0b2f3c1c76a9b178d6ccac12198294c78f5e475f4fedfbee022c",
    "frontend/src/context/AssistantSettingsContext.jsx": "b8bf6716815128d019fa3e9695fab6f29adcb97aa28d2df97028324f9b525ca8",
    "frontend/src/context/AuthContext.jsx": "e4d34a9322767b746a784ef2585ece4617050f4e2c3f07ec308878939552f7ee",
    "frontend/src/context/RBACContext.jsx": "9b0fd593ba7096ad6b68422387bb73fa8f59af4cbf92f8bd4f569f0d0d2b8a2d",
    "frontend/src/context/SessionTimeoutContext.jsx": "2eae47c1cbff32fdd2e472276308b5c16e57cb8d363999b7b0b6aade5b04b5ba",
    "frontend/src/hooks/usePageTracking.js": "fecb20119a19bc4a099a9e01f770845b173cc989859b6b5f95da5f206f1b83fb",
    "frontend/src/index.css": "c89e06100d0061acf3dedfe4714c726d160779760e933c239eaa58aaef2764c7",
    "frontend/src/main.jsx": "d38717e0a219070563e62dbbbf3e9a7c6c34915a31579b4ada24f8c90f0cf4bd",
    "frontend/src/pages/AuditPage.jsx": "533b9c9c95e572a36f27fe0ba43a8661fd404f88132212abfb23427a59a2ae31",
    "frontend/src/pages/BusinessDefinedChecks.css": "931f0df275af6471073f873804601a08911937ecdc89a1c28c0f2a77b8f5066e",
    "frontend/src/pages/BusinessDefinedChecks.jsx": "e84188494c369efa4b3c6e8b799d7123eda9b76188c2dcedfcf1c219c9b57eb7",
    "frontend/src/pages/DQEngine.jsx": "0ffbc95809e632df763ee5ab05f78e402fbe734e52a2862fd0c2e90321423bc0",
    "frontend/src/pages/ExecutiveView.jsx": "8a22788d6383ac5d7ae0005026edb1aa0fd8518978fba6cddd29e394f725e215",
    "frontend/src/pages/ITChecks.css": "e15e1839fbf0b4c4e149b4a03b20b2a96c1af915a4816e416924c10d99a2334d",
    "frontend/src/pages/ITChecksView.jsx": "eb0b9f69a415474caac5da35f1bae90ac3144cc62914e0982fb5b4eca3769e3e",
    "frontend/src/pages/IngestionLab.jsx": "7b8f6dbe4a41ab35b2250267b02748b618799a4b6b7b587f76158056d08bcd78",
    "frontend/src/pages/SafetyDQ.jsx": "3adda628d720637a7c3f56ce178c9ff8641046d3210e3e00f77d8fdcf5a52358",
    "frontend/src/pages/SystemLogs.css": "25c637907dd67918991abc6b62294abad1cd5fedff8635e2f5d0629001a39b37",
    "frontend/src/pages/SystemLogs.jsx": "2f57a7f938e1e36d33724594aa68faf3ab6acee4f0963269d62ccb970d7bfb67",
    "frontend/src/pages/UserManagement.jsx": "2a6470a4c0ca62cb339782f6b1278a29e9af6d628a979f6a91e05f77ee60b682",
    "frontend/src/pages/components/CommunicationParts.jsx": "fefa6a4930093da06874349d85b8fa8936c4865ff1a8bd06fa4c2e8d2cec6391",
    "frontend/src/pages/dataApi/DataApiTableView.jsx": "5c450f00d221cd2c0d88f7ef60b187fd9c00e5d891d206038ba66e88f96bdaf9",
    "frontend/src/pages/dataApi/dataApiDocs.js": "57dca1cf847121ef4049bdc0d7f5c4f852d06ea691a98b551c962ce98a1e6879",
    "frontend/src/pages/dataStudio/panes.js": "a5251cd9bee298b914b8c4242a943928b8a75cc71c82cb40b7746ba1e835c78a",
    "frontend/src/pages/dataStudio/sf_pg/TableCopier.jsx": "028a80d5657573ac11a428680b1aca1a5c34aebe345eb062483978bfdfb2b446",
    "frontend/src/pages/dataStudio/sf_pg/editor.jsx": "cd6369e0978c3847179414fbddcb8fb9f359586413dfa32c43b9dccd3f9bee80",
    "frontend/src/pages/dataStudio/sf_pg/explorer.jsx": "03be8093eb0d4cb5899f1e8454c4fbe158be116db2c44f09bf82d5bab4f44e20",
    "frontend/src/pages/dataStudio/sf_pg/grid.jsx": "90cede707c3f13202c3dab833e861801608f636c35e130f5f348c5a3f37eee17",
    "frontend/src/pages/dataStudio/sf_pg/paneLib.js": "466939ab17e92c378fce8f64a5d55b76399cbfc3d4a66a70a3281fe728b8918c",
    "frontend/src/pages/dataStudio/sf_pg/paneUi.jsx": "716d31cb1262c96e51b46cf2f2797918be32cb8ed16b1611ee02f32754cd4f90",
    "frontend/src/pages/dataStudio/sf_pg/resultViews.jsx": "67c246136da85190a0c3eb9984766b99b15b4f702a1ec8a13a6840852bfd3830",
    "frontend/src/pages/dataStudio/sf_pg/sf_pg_pane.jsx": "4c3e218914db2f12395e2688ca91201d02738f5a1b201dbb234818d99755a57e",
    "frontend/src/pages/dataStudio/sf_pg/valuePreview.jsx": "bd7cad893e01734a6acad618b46eaa445fec33a4eacfba9b584028c848e92f5c",
    "frontend/src/pages/dataStudio/sf_pg/valueViewer.jsx": "0e72118b93a268384497b5547e971bb78a337723d431056e1c1055fe8275b9d1",
    "frontend/src/pages/dataStudio/shared/studioHelpers.jsx": "6c0bbefcc87e1c872343b57122ad7ab57997dbc16e946c75437d0ec3cea29362",
    "frontend/src/pages/userManagement/access.js": "969cfa01c27ca3839fa8de278a1489092464d1528ef89aff75b18476632b8cd7",
    "frontend/src/utils/apiClient.js": "b9e1f1d4b32b1aae0d542524181583ebc90dd141d615b564af361b2475ffdef3",
    "frontend/src/utils/errorReporter.js": "9c05593ab643a0bd8bffa396ae1f22a3a4e0ecad4cede4ddf343866a51333535",
    "frontend/tests/bdc.test.jsx": "7669097634d82d5b702f3cb97aebf52540a8fa85e3db02912d6c2fc669f610a2",
    "frontend/tests/breadcrumbs.test.jsx": "d84f67955178fe4c542d21765872a98d1fdc3530feca760fcde67b01606f3ee8",
    "frontend/tests/dqe.test.jsx": "18e35557f087914e5ae952ea05f202010f0822c8b1e87a029dd71990188b4924",
    "frontend/tests/itChecks.test.jsx": "8efb8acc867434c0a8c548b6ea4bcfd663b6ce90260279c42237c1e343428d47",
    "frontend/tests/studioExplorer.test.jsx": "0270586122d784c48bcb14741af77d200258fe0a880107dbc5c18dca2d0b4066",
    "frontend/tests/studioProfile.test.jsx": "a0434a660cb1e629b1ef4a1cc25e2c98c9e720e376ec82adaa5ccefd047182f5",
    "frontend/tests/studioTips.test.jsx": "74e09807da8b870efc8cbe3561fc8f8b3c0fd1d09e8d3c2ed122c0bf53ecde4c",
    "frontend/tests/studioValueViewer.test.jsx": "d6c2851fee5b93bad454a64beb2f36dc29ca43c6d30e94da2037e89913d88559",
    "frontend/tests/systemLogs.test.jsx": "a93aab9215009ced220a587dc0b23519eaab832944224076f5e328f4544f3de4",
}

TABLES = [
    "audit_log", "assistant_settings", "rbac_custom_roles", "rbac_user_overrides",
    "rbac_user_permissions", "rbac_meta", "email_templates", "email_history", "email_scheduled",
    "sf_query_history", "sf_saved_queries", "pg_query_history", "pg_saved_queries", "release_notes", "release_note_snapshots",
    "data_apis", "data_api_tables", "data_api_requests", "data_api_rate_windows",
    "data_api_embedding_models", "data_api_vector_registrations", "data_api_contracts",
    "data_api_search_settings", "assistant_user_memory", "schema_migrations",
    "it_runs", "it_run_logs", "ingestion_runs", "ingestion_run_logs",
]

results = []


def report(level, what, detail=""):
    results.append(level)
    print(f"{level:<5} {what}" + (f" — {detail}" if detail else ""))


def file_hash(path: Path) -> str:
    # Same normalisation as the migration checksums: line endings, a byte-order
    # mark and trailing whitespace at the end of the file don't count.
    text = path.read_bytes().decode("utf-8-sig").replace("\r\n", "\n").rstrip()
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def check_files():
    for rel, digest in EXPECTED.items():
        path = BACKEND.parent / rel
        if not path.exists():
            report("FAIL", f"{rel}", "missing")
        elif file_hash(path) != digest:
            report("FAIL", f"{rel}", "differs from the reviewed version - copy the latest one in")
    gone = BACKEND / "migrations" / "data_api_search_pg.sql"
    if gone.exists():
        report("WARN", "migrations/data_api_search_pg.sql", "obsolete, delete it")
    broken = []
    for py in sorted(BACKEND.rglob("*.py")):
        if any(part in (".venv", "venv", "node_modules", "__pycache__") for part in py.parts):
            continue
        try:
            compile(py.read_bytes(), str(py), "exec")
        except SyntaxError as e:
            broken.append(f"{py.relative_to(BACKEND)}: line {e.lineno}: {e.msg}")
    if broken:
        for b in broken:
            report("FAIL", "syntax error", b)
    if not any(level == "FAIL" for level in results):
        report("OK", "code", f"{len(EXPECTED)} changed files match the reviewed version; everything compiles")


def check_env():
    import assistant.env  # noqa: F401  loads backend/.env, as the server does at startup
    import db
    if os.environ.get("AZURE_TENANT_ID", "").strip():
        report("OK", "AZURE_TENANT_ID", "sign-in pinned to the configured tenant")
    else:
        report("FAIL", "AZURE_TENANT_ID", "not set - every sign-in is refused")
    s = db.settings()
    if not s.dsn:
        report("FAIL", "SMARTHUB_DB_DSN", "not set (environment or backend/.env)")
        return False
    dsn = s.dsn.lower()
    local = any(h in dsn for h in ("localhost", "127.0.0.1"))
    if not local and "sslmode=require" not in dsn and "sslmode=verify" not in dsn:
        report("WARN", "SMARTHUB_DB_DSN", "no sslmode=require - add it for RDS")
    else:
        report("OK", "SMARTHUB_DB_DSN", f"schema {s.schema}, pool {s.pool_max}, auto-migrate {s.auto_migrate}")
    stale = [v for v in ("ASSISTANT_PG_DSN", "DATABASE_URL", "PG_HOST", "PG_SCHEMA", "DATA_API_METADATA_DSN")
             if os.environ.get(v)]
    if stale:
        report("WARN", "old variables still set", ", ".join(stale) + " (no longer used; remove)")
    return True


def check_database(workers: int):
    import db
    try:
        raw = db.open_connection(application_name="smarthub-preflight")
    except Exception as e:
        report("FAIL", "connect", str(e))
        return
    try:
        raw.autocommit = True
        cur = raw.cursor()

        cur.execute("SHOW server_version_num")
        version = int(cur.fetchone()[0])
        if version < 120000:
            report("FAIL", "PostgreSQL version", f"{version // 10000} - 12 or newer is required")
        else:
            report("OK", "PostgreSQL version", str(version // 10000))

        times = []
        for _ in range(10):
            t = time.perf_counter()
            cur.execute("SELECT 1")
            cur.fetchone()
            times.append((time.perf_counter() - t) * 1000)
        rtt = statistics.median(times)
        if rtt > 20:
            report("WARN", "round trip to the database", f"{rtt:.1f} ms - the backend should run in the same "
                   "region/VPC as the database (expect ~1 ms)")
        else:
            report("OK", "round trip to the database", f"{rtt:.1f} ms")

        pending = db.pending()
        if pending:
            report("FAIL" if not db.settings().auto_migrate else "WARN", "migrations pending",
                   ", ".join(f"V{m.version:03d}" for m in pending)
                   + ("" if db.settings().auto_migrate else " - run python db.py migrate"))
        else:
            cur.execute(f'SELECT version, checksum FROM "{db.schema()}".schema_migrations')
            applied = dict(cur.fetchall())
            edited = [m for m in db.migrations() if applied.get(m.version) not in m.accepted]
            if edited:
                report("FAIL", "migrations", "applied files differ from the ones here: "
                       + ", ".join(f"V{m.version:03d}" for m in edited))
            else:
                report("OK", "migrations", f"all {len(applied)} applied, checksums match")

        cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = %s", (db.schema(),))
        have = {r[0] for r in cur.fetchall()}
        missing = [t for t in TABLES if t not in have]
        if missing:
            report("FAIL", "tables", "missing: " + ", ".join(missing))
        else:
            report("OK", "tables", f"all {len(TABLES)} present")

        cur.execute("SELECT to_regclass(%s)", (f"{db.schema()}.audit_log_search_trgm_idx",))
        if cur.fetchone()[0] is None:
            report("WARN", "audit search index", "pg_trgm wasn't available, so Audit Log search scans the "
                   "table. Ask the DBA to run CREATE EXTENSION pg_trgm, then CREATE INDEX from "
                   "migrations/smarthub_core/V002")
        else:
            report("OK", "audit search index", "present")

        cur.execute("SELECT has_schema_privilege(%s, 'CREATE'), has_schema_privilege(%s, 'USAGE')",
                    (db.schema(), db.schema()))
        can_create, can_use = cur.fetchone()
        if not can_use:
            report("FAIL", "privileges", f"no USAGE on schema {db.schema()}")
        elif not can_create:
            report("WARN", "privileges", "no CREATE on the schema - future migrations need a role that has it")
        else:
            report("OK", "privileges", "USAGE and CREATE on the schema")

        cur.execute("SHOW max_connections")
        max_conn = int(cur.fetchone()[0])
        cur.execute("SELECT count(*) FROM pg_stat_activity")
        in_use = cur.fetchone()[0]
        per_worker = db.settings().pool_max + 8 + 1          # portal pool + Data API pools + migrator
        need = workers * per_worker
        headroom = max_conn - in_use
        level = "OK" if need <= headroom * 0.8 else ("WARN" if need <= headroom else "FAIL")
        report(level, "connections", f"{workers} workers can open up to {need}; server allows {max_conn}, "
               f"{in_use} in use now")

        cur.execute("SELECT to_char(now() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI'), "
                    "current_setting('TimeZone')")
        eastern, zone = cur.fetchone()
        report("OK" if zone == "America/New_York" else "FAIL", "session time zone", f"{zone}, now {eastern} ET")

        counts = []
        for table in TABLES:
            if table in have:
                cur.execute(f'SELECT count(*) FROM "{db.schema()}"."{table}"')
                counts.append(f"{table}={cur.fetchone()[0]}")
        report("OK", "rows", ", ".join(counts))

        raw.autocommit = False
        cur.execute("INSERT INTO audit_log (id, action, performed_by) VALUES ('preflight', 'preflight', 'preflight')")
        cur.execute("DELETE FROM audit_log WHERE id = 'preflight'")
        raw.rollback()
        report("OK", "write access", "insert/delete work (rolled back)")
    except Exception as e:
        report("FAIL", "database check", f"{type(e).__name__}: {e}")
    finally:
        raw.close()


def check_leftovers():
    old = [n for n in ("audit_log.db", "rbac.db", "communication_center.db", "data_api_exports.db",
                       "snowflake_query_runner.db", "release_notes.db") if (BACKEND / n).exists()]
    if old:
        report("OK", "old SQLite files", f"{', '.join(old)} still here - no longer read; archive after go-live")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workers", type=int, default=1, help="uvicorn workers you will run (the portal runs one)")
    args = parser.parse_args()
    check_files()
    if check_env():
        check_database(args.workers)
    check_leftovers()
    failed = results.count("FAIL")
    print(f"\n{failed} failure(s), {results.count('WARN')} warning(s).")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()