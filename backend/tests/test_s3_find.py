import json

import boto3
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

moto = pytest.importorskip("moto")

import auth
import s3_explorer


def _events(body: str):
    out = []
    for block in body.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in block.splitlines())
        out.append((lines["event"], json.loads(lines["data"])))
    return out


@pytest.fixture
def client():
    with moto.mock_aws():
        s3 = boto3.client("s3", region_name="us-east-1")
        s3.create_bucket(Bucket="find-test")
        for key in [
            "data/2024/01/report.csv", "data/2024/02/report.csv", "data/2024/02/other.txt",
            "data/2025/x/y/z/deep_Report.CSV", "data/notes.md", "elsewhere/report.csv",
            "data/2024/",  # folder marker, never a match
            "odd/a b+c&d <1>.csv",
        ]:
            s3.put_object(Bucket="find-test", Key=key, Body=b"x")

        s3_explorer.set_s3_dependencies({"region": "us-east-1", "access_key_id": "k", "secret_access_key": "s"})
        app = FastAPI()
        app.include_router(s3_explorer.s3_router)
        app.dependency_overrides[auth.require_auth] = lambda: {
            "user": {"email": "t@example.com"}, "permissions": {s3_explorer.PERM: True},
        }
        yield TestClient(app)


def _find(client, **params):
    resp = client.get("/api/s3/find/stream", params={"bucket": "find-test", **params})
    assert resp.status_code == 200, resp.text
    events = _events(resp.text)
    keys = sorted(f["key"] for kind, data in events if kind == "matches" for f in data["files"])
    return keys, events[-1]


def test_contains_is_scoped_to_prefix_and_ignores_case(client):
    keys, (kind, done) = _find(client, prefix="data", name="report")
    assert kind == "done" and not done["partial"]
    assert keys == ["data/2024/01/report.csv", "data/2024/02/report.csv", "data/2025/x/y/z/deep_Report.CSV"]


def test_exact_name(client):
    keys, _ = _find(client, prefix="data/", name="REPORT.csv", exact=True)
    assert keys == ["data/2024/01/report.csv", "data/2024/02/report.csv"]


def test_wildcard_and_folders_never_match(client):
    keys, _ = _find(client, name="*.md")
    assert keys == ["data/notes.md"]
    keys, _ = _find(client, name="2024")
    assert keys == []


def test_exact_path_hit_is_not_duplicated(client):
    keys, _ = _find(client, prefix="elsewhere", name="report.csv")
    assert keys == ["elsewhere/report.csv"]


def test_limit_stops_early(client):
    keys, (_, done) = _find(client, name="report", limit=1)
    assert len(keys) == 1 and done["stopped_because"] == "limit"


def test_odd_characters_survive_the_fast_parse(client):
    keys, _ = _find(client, prefix="odd", name="a b+c&d")
    assert keys == ["odd/a b+c&d <1>.csv"]


def test_browse_listing_still_uses_full_parse(client):
    _find(client, name="report")   # builds the find client with its hook
    resp = client.get("/api/s3/objects", params={"bucket": "find-test", "prefix": "data/2024/01/"})
    assert [f["key"] for f in resp.json()["files"]] == ["data/2024/01/report.csv"]


def test_full_scan_ignores_the_key_cap(client, monkeypatch):
    for i in range(150):
        boto3.client("s3", region_name="us-east-1").put_object(Bucket="find-test", Key=f"bulk/f{i:03d}.txt", Body=b"x")
    s3_explorer._config["search_scan_cap"] = 100
    _, (_, capped) = _find(client, prefix="bulk", name="f149", scan_cap=100)
    assert capped["stopped_because"] == "cap"
    keys, (_, full) = _find(client, prefix="bulk", name="f149", full_scan=True)
    assert keys == ["bulk/f149.txt"] and full["stopped_because"] is None and full["scanned"] == 150


def _find_list(client, **body):
    resp = client.post("/api/s3/find/list/stream", json={"bucket": "find-test", **body})
    assert resp.status_code == 200, resp.text
    events = _events(resp.text)
    files = [f for kind, data in events if kind == "matches" for f in data["files"]]
    return files, events[-1]


def test_list_finds_names_with_or_without_extension_and_reports_missing(client):
    files, (kind, done) = _find_list(
        client, prefix="data",
        names="notes\nREPORT.csv\ns3://find-test/x/other.txt\nnope.pdf\nnotes",
    )
    assert kind == "done"
    assert sorted((f["key"], f["matched"]) for f in files) == [
        ("data/2024/01/report.csv", "REPORT.csv"),
        ("data/2024/02/other.txt", "other.txt"),
        ("data/2024/02/report.csv", "REPORT.csv"),
        ("data/notes.md", "notes"),
    ]
    assert done["found"] == 3 and done["missing"] == ["nope.pdf"] and done["partial"] is False


def test_list_stops_once_every_name_is_found(client):
    _, (_, done) = _find_list(client, names=["notes.md"])
    assert done["stopped_because"] == "all_found" and done["missing"] == [] and done["partial"] is False


def test_list_needs_names(client):
    resp = client.post("/api/s3/find/list/stream", json={"bucket": "find-test", "names": " \n "})
    assert resp.status_code == 400


def test_in_path_matches_folders_too(client):
    keys, (_, done) = _find(client, prefix="data", name="2024/02", in_path=True)
    assert keys == ["data/2024/02/other.txt", "data/2024/02/report.csv"] and not done["partial"]


def test_blank_query_is_a_400(client):
    resp = client.get("/api/s3/find/stream", params={"bucket": "find-test", "name": "   "})
    assert resp.status_code == 400


def test_list_has_no_match_limit(client):
    s3 = boto3.client("s3", region_name="us-east-1")
    for i in range(30):
        s3.put_object(Bucket="find-test", Key=f"many/dup{i:02d}/same.txt", Body=b"x")
    # A missing name keeps the scan going to the end, so every copy comes back.
    files, (_, done) = _find_list(client, prefix="many", names=["same", "absent"])
    assert len(files) == 30 and done["missing"] == ["absent"]


def test_list_tolerates_junk_input(client):
    _, (_, done) = _find_list(client, names=["notes.md"], scan_cap="lots", full_scan="no")
    assert done["missing"] == []
    resp = client.post("/api/s3/find/list/stream", json={"bucket": "find-test", "names": {"a": 1}})
    assert resp.status_code == 400


def test_orphaned_workers_stop_on_their_own():
    import queue as q
    import threading

    stop, out, work = threading.Event(), q.Queue(), q.PriorityQueue()

    class Paginator:
        def paginate(self, **_):
            yield {"FastContents": [("a/b.txt", b"")], "CommonPrefixes": []}

    class Client:
        def get_paginator(self, _):
            return Paginator()

    s3_explorer._find_list_folder(Client(), "b", "a/", 9, lambda k: True, stop, out, work,
                                  lambda n: None, alive=[0.0])   # last read at the epoch
    assert stop.is_set() and out.empty()


def test_presign_bad_expiry_and_delete_bad_keys(client):
    resp = client.post("/api/s3/object/presign", json={"bucket": "find-test", "key": "data/notes.md", "expires_in": "soon"})
    assert resp.status_code == 200 and resp.json()["expires_in"] >= 60
    s3_explorer._config["allow_writes"] = True
    resp = client.post("/api/s3/object/delete", json={"bucket": "find-test", "keys": "data/notes.md"})
    assert resp.status_code == 400


def test_upload_round_trip(client):
    s3_explorer._config["allow_writes"] = True
    resp = client.post("/api/s3/object/upload", params={"bucket": "find-test", "prefix": "up", "filename": "hello.txt"},
                       content=b"hello")
    assert resp.status_code == 200 and resp.json()["key"] == "up/hello.txt"
    got = boto3.client("s3", region_name="us-east-1").get_object(Bucket="find-test", Key="up/hello.txt")
    assert got["Body"].read() == b"hello"
