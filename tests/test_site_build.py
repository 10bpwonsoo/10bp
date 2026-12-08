"""분리형 배포본 빌더(tools/site/build_site.py) — 저장본은 바뀌지 않고, 순서가 어긋나면 게시할 파일을 만들지 않는다."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def load(tmp: pathlib.Path):
    spec = importlib.util.spec_from_file_location("build_site_t", ROOT / "tools" / "site" / "build_site.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    data = tmp / "marketpulse" / "data"
    m.DATA, m.ARCH, m.REGISTRY = data, data / "archive", data / "site" / "registry.json"
    m.DIST = tmp / "dist"
    m.ROOT = tmp
    (m.DIST).mkdir(parents=True)
    (m.DIST / "index-x.js").write_text("console.log(1)")
    (m.DIST / "index-x.css").write_text("body{}")
    (data / "history").mkdir(parents=True)
    (data / "history" / "market_regime.json").write_text(json.dumps({"tab_id": "market_regime", "note": "n", "snapshots": [
        {"snapshot_date": "2025-12-30", "state": "A"}, {"snapshot_date": "2026-01-02", "state": "B"}]}))
    (data / "policy_events").mkdir()
    (data / "memory_history" / "dram").mkdir(parents=True)
    return m


def doc(date: str, status="COMPLETE", n=1) -> dict:
    return {"schema_version": "3", "snapshot_date": date, "archive_status": status, "generated_at": f"{date}T00:00:00Z",
            "meta": {"source_asof": f"{date}T00:00:00Z"}, "snapshot": {"as_of": f"{date}T00:00:00Z", "n": n}, "cockpit": {}, "daily_history": {}}


def put(m, date: str, status="COMPLETE", n=1) -> None:
    p = m.ARCH / date[:4] / date[5:7] / f"{date}.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(doc(date, status, n)))
    ixp = m.ARCH / "index.json"
    ix = json.loads(ixp.read_text()) if ixp.exists() else {"entries": []}
    ix["entries"] = [e for e in ix["entries"] if e["date"] != date] + [{"date": date, "archive_status": status, "generated_at": f"{date}T00:00:00Z"}]
    ixp.write_text(json.dumps(ix))


def upload_all(m, out: pathlib.Path) -> None:
    """자산 업로드 흉내 — 업로드 결과의 sha256 은 올린 파일 바이트의 sha256."""
    for i, d in enumerate(sorted({e["date"] for e in m.archive_entries()})):
        f = out / m.snapshot_rel(d)
        reg = m.load_registry()
        cur = m.current(reg, d)
        if cur and cur["file_sha256"] == hashlib.sha256(f.read_bytes()).hexdigest():
            continue
        aid = hashlib.md5(f.read_bytes()).hexdigest()
        assert m.cmd_register(d, aid, hashlib.sha256(f.read_bytes()).hexdigest(), out) == 0


@pytest.fixture()
def env(tmp_path):
    m = load(tmp_path)
    out = tmp_path / "site"
    for d in ("2026-01-02", "2026-01-03"):
        put(m, d)
    return m, out


def test_full_order_builds_latest_manifest_and_html_without_data(env):
    m, out = env
    assert m.cmd_prepare(out) == 0
    upload_all(m, out)
    assert m.cmd_build("메모", out, False) == 0
    latest = json.loads((out / "data" / "latest.json").read_text())
    man = json.loads((out / "data" / "manifest.json").read_text())
    assert latest["date"] == "2026-01-03" and latest["build_id"] == man["build_id"]
    assert latest["url"].startswith("/_blob/")
    rows = json.loads((out / "data" / "index" / "2026.json").read_text())["rows"]
    assert [r["date"] for r in rows] == ["2026-01-03", "2026-01-02"]
    html = (out / "index.html").read_text()
    assert "2026-01-03" not in html and '"snapshot"' not in html and len(html) < 20000  # 데이터는 HTML 에 없다
    assert "data/snapshots/2026/01/03.json" not in m.publish_files(out)  # 날짜별 저장본은 자산 — 버전 파일에 넣지 않는다
    # history 는 연도별로 나뉜다
    assert (out / "data" / "history" / "regime_history" / "2025.json").exists() and (out / "data" / "history" / "regime_history" / "2026.json").exists()


def test_payload_roundtrip_is_byte_identical(env):
    m, out = env
    m.cmd_prepare(out)
    text = m.decode_payload((out / m.snapshot_rel("2026-01-02")).read_bytes())
    assert json.loads(text) == doc("2026-01-02")


def test_build_is_idempotent(env):
    m, out = env
    m.cmd_prepare(out)
    upload_all(m, out)
    m.cmd_build("메모", out, False)
    first = {p: p.read_bytes() for p in out.rglob("*") if p.is_file()}
    m.cmd_prepare(out)
    m.cmd_build("메모", out, False)
    assert {p: p.read_bytes() for p in out.rglob("*") if p.is_file()} == first


def test_partial_never_becomes_latest(env):
    m, out = env
    put(m, "2026-01-06", status="PARTIAL")
    m.cmd_prepare(out)
    upload_all(m, out)
    m.cmd_build("메모", out, False)
    latest = json.loads((out / "data" / "latest.json").read_text())
    man = json.loads((out / "data" / "manifest.json").read_text())
    assert latest["date"] == "2026-01-03" and man["counts"]["partial"] == 1


def test_unregistered_date_stops_the_build_and_keeps_the_previous_files(env):
    m, out = env
    m.cmd_prepare(out)
    upload_all(m, out)
    m.cmd_build("메모", out, False)
    before = (out / "data" / "latest.json").read_bytes()
    put(m, "2026-01-07")
    m.cmd_prepare(out)  # 업로드 · 등록 전에 build — 실패해야 한다
    with pytest.raises(SystemExit):
        m.cmd_build("메모", out, False)
    assert (out / "data" / "latest.json").read_bytes() == before


def test_register_checks_sha_and_is_idempotent(env):
    m, out = env
    m.cmd_prepare(out)
    f = out / m.snapshot_rel("2026-01-02")
    good = hashlib.sha256(f.read_bytes()).hexdigest()
    with pytest.raises(SystemExit):
        m.cmd_register("2026-01-02", "a" * 32, "0" * 64, out)
    assert m.cmd_register("2026-01-02", "a" * 32, good, out) == 0
    assert m.cmd_register("2026-01-02", "b" * 32, good, out) == 0  # 같은 내용 — 그대로 둔다
    assert [r["asset_id"] for r in m.load_registry()["snapshots"]["2026-01-02"]] == ["a" * 32]


def test_confirmed_snapshot_changed_without_correction_is_refused(env):
    m, out = env
    m.cmd_prepare(out)
    upload_all(m, out)
    put(m, "2026-01-02", n=2)  # superseded 기록 없이 확정본을 고쳤다
    assert m.cmd_prepare(out) == 1
    with pytest.raises(SystemExit):
        m.cmd_build("메모", out, False)


def test_correction_adds_a_version_and_keeps_the_old_one(env):
    m, out = env
    m.cmd_prepare(out)
    upload_all(m, out)
    old = m.ARCH / "2026" / "01" / "2026-01-02.json"
    sup = m.ARCH / "superseded"
    sup.mkdir()
    (sup / "2026-01-02.20260105T000000Z.json").write_bytes(old.read_bytes())  # archive correct 가 하는 일
    put(m, "2026-01-02", n=2)
    m.cmd_prepare(out)
    upload_all(m, out)
    m.cmd_build("메모", out, False)
    rows = {r["date"]: r for r in json.loads((out / "data" / "index" / "2026.json").read_text())["rows"]}
    r = rows["2026-01-02"]
    assert r["data_version"] == 2 and len(r["corrections"]) == 1 and r["previous_versions"][0]["data_version"] == 1
    assert len(m.load_registry()["snapshots"]["2026-01-02"]) == 2
