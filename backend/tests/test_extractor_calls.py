"""The StreamSets extractor only asks Control Hub for what the report needs, and only opens SSH to the
Data Collectors it has to read a resource file from."""
import importlib.util
import json
import re
from collections import Counter
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "DQ_IT_Validation" / "Streamsets" / "Simplified_extractor.py"


def stage(name, inst, lib, conf, ui=None, stype='SOURCE'):
    return {"instanceName": inst, "stageName": name, "library": lib, "configuration": [{"name": k, "value": v} for k, v in conf.items()],
            "uiInfo": {"stageType": stype, "label": inst, **(ui or {})}, "outputLanes": [], "inputLanes": []}

FRAG_COMMIT = {"commitId": "fc1", "pipelineId": "frag:1", "name": "frag", "version": "2",
               "pipelineDefinition": json.dumps({"stages": [stage("com_streamsets_pipeline_stage_processor_fieldrenamer_FieldRenamerDProcessor", "Rename1", "basic", {}, stype='PROCESSOR')]})}

def pdef(n, with_frag):
    stages = [stage("com_streamsets_pipeline_stage_origin_jdbc_table_TableJdbcDSource", f"JDBC{n}", "streamsets-datacollector-jdbc-lib",
                    {"hikariConfigBean.connectionString": "${DB_URL}", "hikariConfigBean.username": "${DB_USER}",
                     "tableJdbcConfigBean.tableConfigs": [{"schema": "dbo", "tablePattern": "T%"}]}),
              stage("com_streamsets_pipeline_stage_destination_snowflake_SnowflakeDTarget", f"SF{n}", "streamsets-datacollector-snowflake-lib",
                    {"config.snowflake.account": "acct", "config.snowflake.user": "u", "config.table": "T"}, stype='TARGET')]
    if with_frag:
        stages.insert(1, stage("com_streamsets_pipeline_stage_processor_fragment_FragmentDProcessor", f"Frag{n}", "basic", {},
                               {"fragmentGroupStage": True, "fragmentInstanceId": f"fi{n}", "pipelineCommitId": "fc1", "fragmentName": "frag"}, 'PROCESSOR'))
    return {"stages": stages, "configuration": [{"name": "constants", "value": [
        {"key": "DB_URL", "value": "jdbc:sqlserver://h:1433;databaseName=LIFT"},
        {"key": "DB_USER", "value": "${runtime:loadResource('lift_user.txt', false)}"}]}]}

PIPES = [{"pipelineId": f"p{n}:x", "name": f"RDH_INSIGHT_P{n}", "title": f"RDH_INSIGHT_P{n}"} for n in range(1, 4)]
SDCS = [{"id": f"sdc{i}", "httpUrl": f"https://sdc{i}.corp:18630", "labels": [], "sdcVersion": "5", "state": "OK", "reported": 1} for i in range(1, 9)]
FILES = {"sdc3.corp": {"lift_user.txt": "SA-LIFT"}}

def install(mod, calls, ssh, files=None, down=()):
    def _request(self, method, endpoint, **kw):
        calls[endpoint.split('?')[0] if 'pipelineCommit/' not in endpoint else 'pipelineCommit'] += 1
        if endpoint == 'pipelinestore/rest/v1/pipelines': return PIPES
        if endpoint == 'jobrunner/rest/v1/sdcs': return SDCS
        m = re.match(r'pipelinestore/rest/v1/pipeline/(p\d):x/latest', endpoint)
        if m: return {"commitId": f"c{m[1]}", "version": "7", "commitTime": 1, "committer": "j"}
        m = re.match(r'pipelinestore/rest/v1/pipelineCommit/(.+)', endpoint)
        if m:
            if m[1] == 'fc1': return FRAG_COMMIT
            n = int(m[1][2:]); return {"commitId": m[1], "pipelineDefinition": json.dumps(pdef(n, n != 3))}
        if endpoint == 'jobrunner/rest/v1/jobs/forPipelineCommit':
            return [{"id": f"j{kw['params']['pipelineCommitId']}", "name": "job", "currentJobStatus": {"status": "INACTIVE", "sdcIds": ["sdc3"]}}]
        if 'metrics' in endpoint: return {"inputRecords": 1}
        return None
    mod.StreamSetsAPIClient._authenticate = lambda self, u, p: None
    mod.StreamSetsAPIClient._request = _request
    def connect(self):
        ssh.append(self.host)
        if self.host in down:
            return False
        self.connected = True
        self.sftp_client = object()
        return True
    mod.SDCClient.connect = connect
    mod.SDCClient.get_resource = lambda self, path: (files or FILES).get(self.host, {}).get(path)
    mod.SDCClient.close = lambda self: None


@pytest.fixture
def extractor(monkeypatch, tmp_path):
    monkeypatch.setenv("STREAMSETS_URL", "https://sch.example")
    monkeypatch.setenv("STREAMSETS_USERNAME", "u")
    monkeypatch.setenv("STREAMSETS_PASSWORD", "p")
    monkeypatch.setenv("STREAMSETS_THREAD_POOL_SIZE", "4")
    spec = importlib.util.spec_from_file_location("_ex_calls", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    def run(files=None, down=()):
        calls, ssh = Counter(), []
        install(mod, calls, ssh, files, down)
        out = tmp_path / "report.json"
        e = mod.StreamSetsExtractor()
        try:
            e.extract_all_insight_pipelines(None, str(out))
        finally:
            e.cleanup()
        return json.loads(out.read_text(encoding="utf-8")), calls, ssh
    return run


def user_of(report):
    return [p["parameters"]["all_definitions"]["DB_USER"].get("resolved_value") for p in report]


def test_control_hub_is_asked_once_for_each_thing(extractor):
    report, calls, _ = extractor()
    assert len(report) == 3
    assert calls["pipelinestore/rest/v1/pipelines"] == 1 and calls["jobrunner/rest/v1/sdcs"] == 1
    assert all(calls[f"pipelinestore/rest/v1/pipeline/p{n}:x/latest"] == 1 for n in (1, 2, 3))
    assert calls["pipelineCommit"] == 4   # 3 pipelines + the fragment they share, each once
    assert not [k for k in calls if "metrics" in k]   # nothing in the report comes from them
    assert sum(calls.values()) == 12


def test_report_still_has_stages_fragments_version_and_jobs(extractor):
    report, _, _ = extractor()
    p1 = next(p for p in report if p["pipeline_name"] == "RDH_INSIGHT_P1")
    assert p1["version_info"]["version"] == "7" and p1["version_info"]["commit_id"] == "cp1"
    frag = p1["pipeline_stages"]["stages"]["processors"][0]["enriched_commit_info"]["pipeline_definition"]["stages"]
    assert frag[0]["instanceName"] == "Rename1"
    assert p1["pipeline_stages"]["pipeline_stage_info"]["commit_id"] == "cp1"
    assert p1["jobs_runtime_info"][0]["runtime_info"]["status"] == "INACTIVE"
    assert p1["summary"]["data_collectors_count"] == 1


def test_ssh_only_to_the_data_collector_the_jobs_run_on(extractor):
    report, _, ssh = extractor()
    assert ssh == ["sdc3.corp"]   # not all 8, and once for the 3 pipelines
    assert user_of(report) == ["SA-LIFT"] * 3


def test_what_a_resource_file_holds_is_never_printed(extractor, capsys):
    extractor(files={"sdc3.corp": {"lift_user.txt": "hunter2-secret"}})
    out = capsys.readouterr().out
    assert "lift_user.txt: ✅ read from" in out and "hunter2" not in out


def test_a_file_on_another_collector_is_still_found_and_dead_hosts_tried_once(extractor):
    report, _, ssh = extractor(files={"sdc6.corp": {"lift_user.txt": "SA-OTHER"}}, down={"sdc1.corp", "sdc2.corp"})
    assert user_of(report) == ["SA-OTHER"] * 3
    assert ssh == ["sdc3.corp", "sdc1.corp", "sdc2.corp", "sdc4.corp", "sdc5.corp", "sdc6.corp"]   # each host once


def test_no_resource_files_means_no_ssh_at_all(extractor):
    orig = pdef

    def plain(n, with_frag):
        d = orig(n, with_frag)
        d["configuration"][0]["value"][1]["value"] = "SA-PLAIN"
        return d
    globals()["pdef"] = plain
    try:
        report, _, ssh = extractor()
    finally:
        globals()["pdef"] = orig
    assert ssh == [] and report


# ------------------------------------------------------------------ the portal's own resource lookups

def test_portal_resource_lookup_goes_to_the_host_that_had_files_and_skips_dead_ones(monkeypatch):
    import sys
    sys.path.insert(0, str(SCRIPT.parents[2] / "backend"))
    import paramiko
    import streamsets_extractor as ssx

    files = {"sdc4": {"a.txt": b"A", "b.txt": b"B"}}
    seen = []

    class Ssh:
        def connect(self, host, *a, **k):
            seen.append(host)
            if host == "sdc2":
                raise OSError("timed out")
            self.host = host

        def open_sftp(self):
            host = self.host

            class Sftp:
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

                def open(self, path, mode):
                    data = files.get(host, {}).get(path.rsplit("/", 1)[-1])
                    if data is None:
                        raise FileNotFoundError(path)
                    return __import__("io").BytesIO(data)
            return Sftp()

        def close(self):
            pass
    monkeypatch.setattr(ssx, "_sdc_hosts", lambda: ["sdc1", "sdc2", "sdc3", "sdc4"])
    monkeypatch.setattr(ssx, "_ssh_client", lambda raw: Ssh())
    monkeypatch.setattr(ssx, "_settings", lambda: {"username": "u", "password": "p"})
    monkeypatch.setattr(ssx, "_config", {})
    monkeypatch.setattr(ssx, "_host_served", {})
    monkeypatch.setattr(ssx, "_host_down", {})
    assert paramiko   # the lookup needs it installed

    assert ssx._read_resource("a.txt")[:2] == ("A", "sdc4")
    assert seen == ["sdc1", "sdc2", "sdc3", "sdc4"]
    seen.clear()
    assert ssx._read_resource("b.txt")[:2] == ("B", "sdc4")
    assert seen == ["sdc4"]   # straight to the host that had a file; sdc2 is skipped while it's down
    seen.clear()
    ssx._host_down["sdc2"] -= ssx.RESOURCE_TTL + 1   # long enough ago: worth another try
    assert ssx._read_resource("c.txt")[0] is None
    assert seen == ["sdc4", "sdc1", "sdc2", "sdc3"]
