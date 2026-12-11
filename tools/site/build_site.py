"""분리형 배포본 빌더 (2026-12-08) — HTML 과 데이터를 나눈다.

왜: 예전 build_bundle.py 는 화면 코드(JS·CSS) + 최신 데이터 + 날짜별 저장본(gzip+base64)을 HTML 한 파일에 모두 넣었다.
날짜마다 약 0.33MB 씩 HTML 이 커져 2026-12-08 에 아티팩트 한 파일 한도(16MB)를 넘었고, 최근 40개만 넣는 임시 조치를 했다.

이제:
  GitHub(영구 원본, 바뀌지 않음)  marketpulse/data/archive/YYYY/MM/YYYY-MM-DD.json   확정 저장본(불변) · superseded/ 정정 전 원본
                                  marketpulse/data/history/*.json · policy_events/ · memory_history/   파생 시계열
                                  marketpulse/data/site/registry.json   날짜별 배포 파일(자산) 등록부 — 이 빌더가 쓴다
  배포본(아티팩트)                index.html                     UI · 데이터 로딩 코드만 (데이터 없음)
                                  assets/app.js · assets/app.css  화면 코드
                                  data/latest.json               최신 '확정' 저장본 가리킴(날짜 · 버전 · 주소 · sha256)
                                  data/manifest.json             연도별 색인 · history 파일 목록 · 빌드 ID
                                  data/index/YYYY.json           그해 저장일 목록(상태 · 버전 · 주소 · sha256 · 정정 이력)
                                  data/history/<이름>/YYYY.json   파생 시계열(연도별)
                                  /_blob/<id>                    날짜별 저장본(자산 저장소 — 한 번 올리면 바꾸지 않는다)
  날짜별 저장본은 버전마다 같이 올리는 파일(버전당 511개·256MB 한도)이 아니라 아티팩트 자산 저장소(1GiB·5,000개)에 한 번씩 올린다.
  내용은 build_bundle.py 와 같은 storage_view(저장본) — 화면 숫자는 이전과 글자 하나 다르지 않다.

순서(하루): 저장본 확정(archive) → prepare(배포 파일 생성 · 검증) → 자산 업로드 → register(sha256 대조 후 등록)
           → build(manifest · latest · history · index.html) → 아티팩트 게시(한 번의 게시 = 한 버전, 원자적 전환) → check(게시본 대조)
  중간에 실패하면 게시를 하지 않으므로 이전 확정 버전이 그대로 남는다. 같은 날짜를 다시 돌려도 결과는 같다(멱등).

사용:
  python tools/site/build_site.py prepare [--out DIR]            날짜별 배포 파일 생성 · 등록부와 대조 · 올릴 목록 출력
  python tools/site/build_site.py register DATE ASSET_ID SHA256 [--out DIR]   업로드 결과(sha256)를 파일과 대조해 등록
  python tools/site/build_site.py build "<메모>" [--out DIR] [--local]   index.html · data/* 생성(--local: 자산 대신 상대 경로 — 화면 점검용)
  python tools/site/build_site.py files [--out DIR]               게시에 넘길 files 지도(JSON)
  python tools/site/build_site.py verify [--legacy V141.html]     저장본 ↔ 배포 파일 전수 대조(이전 배포본과도)
"""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import pathlib
import re
import sys
from datetime import datetime, timezone

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DATA = ROOT / "marketpulse" / "data"
ARCH = DATA / "archive"
REGISTRY = DATA / "site" / "registry.json"
DIST = ROOT / "frontend" / "dist" / "assets"
DEFAULT_OUT = ROOT / "build" / "site"

SNAPSHOT_FORMAT = "mp-snapshot/1"
# history 파일 — (배포 이름, 원본 파일). 원본은 append-only(잠긴 행은 다시 쓰지 않는다). mock-* 는 시험용이라 내보내지 않는다.
HISTORY_TABS = {
    "regime_history": "market_regime",
    "ai_sentiment": "ai_sentiment",
    "ai_regime": "ai_regime",
    "rates_regime": "rates_regime",
    "oil_regime": "oil_regime",
    "memory_cycle": "memory_cycle",
    "semiconductor_cycle": "semiconductor_cycle",
}


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def dumps(o) -> bytes:
    return json.dumps(o, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def write_if_changed(p: pathlib.Path, b: bytes) -> bool:
    p.parent.mkdir(parents=True, exist_ok=True)
    if p.exists() and p.read_bytes() == b:
        return False
    p.write_bytes(b)
    return True


# ── 원본 읽기 ──────────────────────────────────────────────────────────────

def archive_entries() -> list[dict]:
    ix = json.loads((ARCH / "index.json").read_text(encoding="utf-8"))
    rows = ix.get("entries") or [r for r in ix.get("dates", []) if isinstance(r, dict)]
    return sorted(rows, key=lambda r: r["date"], reverse=True)


def archive_path(date: str) -> pathlib.Path:
    return ARCH / date[:4] / date[5:7] / f"{date}.json"


def corrections(date: str) -> list[dict]:
    """superseded/ 의 정정 전 원본 — 파일 이름 = <날짜>.<교체 시각>.json. 오래된 것부터."""
    out = []
    for p in sorted((ARCH / "superseded").glob(f"{date}.*.json")):
        stamp = p.name[len(date) + 1:-5]
        out.append({"replaced_at": stamp, "superseded_file": str(p.relative_to(ROOT)), "source_sha256": sha256(p.read_bytes())})
    return out


_mgr = None


def _manager():
    global _mgr
    if _mgr is None:
        sys.path.insert(0, str(ROOT))
        from marketpulse.history.manager import DailySnapshotManager
        from marketpulse.history.store import JsonDirStore
        _mgr = DailySnapshotManager(JsonDirStore(DATA / "history"))
    return _mgr


def snapshot_text(date: str) -> tuple[bytes, bytes]:
    """(원본 파일 바이트, 화면용 JSON 바이트). 화면용 = build_bundle.py 와 같은 storage_view — API 와 같은 기준."""
    sys.path.insert(0, str(ROOT))
    from marketpulse.history.storage_view import doc_as_of, storage_view
    src = archive_path(date).read_bytes()
    doc = json.loads(src)
    view = storage_view(doc, as_of=doc_as_of(doc), manager=_manager())
    return src, dumps(view)


def payload(date: str, version: int, text: bytes) -> bytes:
    z = base64.b64encode(gzip.compress(text, compresslevel=9, mtime=0)).decode("ascii")
    return dumps({"format": SNAPSHOT_FORMAT, "date": date, "data_version": version, "encoding": "gzip+base64",
                  "text_sha256": sha256(text), "text_bytes": len(text), "z": z})


def decode_payload(b: bytes) -> bytes:
    p = json.loads(b)
    assert p.get("format") == SNAPSHOT_FORMAT and p.get("encoding") == "gzip+base64", "모르는 배포 파일 형식"
    text = gzip.decompress(base64.b64decode(p["z"]))
    assert sha256(text) == p["text_sha256"] and len(text) == p["text_bytes"], f"{p.get('date')}: 내용 sha256 불일치"
    return text


def snapshot_rel(date: str) -> str:
    return f"data/snapshots/{date[:4]}/{date[5:7]}/{date[8:10]}.json"


# ── 등록부 ─────────────────────────────────────────────────────────────────

def load_registry() -> dict:
    if REGISTRY.exists():
        return json.loads(REGISTRY.read_text(encoding="utf-8"))
    return {"format": "mp-site-registry/1", "note": "날짜별 배포 파일(아티팩트 자산) 등록부 — 한 번 등록한 줄은 고치지 않는다. 정정은 새 data_version 줄을 덧붙인다.", "snapshots": {}}


def save_registry(reg: dict) -> None:
    REGISTRY.parent.mkdir(parents=True, exist_ok=True)
    REGISTRY.write_text(json.dumps(reg, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def current(reg: dict, date: str) -> dict | None:
    rows = reg["snapshots"].get(date) or []
    return rows[-1] if rows else None


# ── prepare ────────────────────────────────────────────────────────────────

def cmd_prepare(out: pathlib.Path) -> int:
    reg = load_registry()
    todo, ok, problems = [], 0, []
    for e in archive_entries():
        d = e["date"]
        version = len(corrections(d)) + 1
        src, text = snapshot_text(d)
        pb = payload(d, version, text)
        write_if_changed(out / snapshot_rel(d), pb)
        r = current(reg, d)
        if r is None:
            todo.append(d)
        elif r["data_version"] == version and r["source_sha256"] == sha256(src):
            if r["text_sha256"] != sha256(text):
                problems.append(f"{d}: 원본은 그대로인데 화면용 내용이 등록본과 다르다(코드 변화?) — 등록본을 그대로 쓴다")
            ok += 1
        elif r["data_version"] < version:
            todo.append(d)  # archive correct 로 정정된 날짜 — 새 버전을 올린다(이전 자산은 남긴다)
        else:
            problems.append(f"{d}: 확정 저장본이 정정 기록(superseded) 없이 바뀌었다 — 등록 v{r['data_version']} 원본 sha {r['source_sha256'][:12]} ≠ 지금 {sha256(src)[:12]}")
    print(json.dumps({"registered_ok": ok, "upload": [str(out / snapshot_rel(d)) for d in todo], "upload_dates": todo, "problems": problems}, ensure_ascii=False, indent=1))
    return 1 if any("정정 기록" in p for p in problems) else 0


# ── register ───────────────────────────────────────────────────────────────

def cmd_register(date: str, asset_id: str, uploaded_sha: str, out: pathlib.Path) -> int:
    if not re.fullmatch(r"[0-9a-f]{32}", asset_id):
        sys.exit(f"자산 id 형식이 아니다: {asset_id}")
    f = out / snapshot_rel(date)
    pb = f.read_bytes()
    if sha256(pb) != uploaded_sha.lower():
        sys.exit(f"{date}: 올린 파일 sha256({uploaded_sha[:12]}) ≠ 배포 파일({sha256(pb)[:12]}) — 등록하지 않는다")
    p = json.loads(pb)
    text = decode_payload(pb)
    src, text_now = snapshot_text(date)
    if text != text_now:
        sys.exit(f"{date}: 배포 파일이 지금 저장본과 다르다 — prepare 를 다시 돌린다")
    reg = load_registry()
    rows = reg["snapshots"].setdefault(date, [])
    row = {"data_version": p["data_version"], "asset_id": asset_id, "url": f"/_blob/{asset_id}", "file_sha256": sha256(pb), "file_bytes": len(pb),
           "text_sha256": p["text_sha256"], "text_bytes": p["text_bytes"], "source_sha256": sha256(src),
           "registered_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    same = [r for r in rows if r["data_version"] == row["data_version"]]
    if same:
        if same[0]["text_sha256"] == row["text_sha256"]:
            print(f"{date} v{row['data_version']}: 이미 등록됨({same[0]['asset_id']}) — 그대로 둔다")
            return 0
        sys.exit(f"{date} v{row['data_version']}: 다른 내용으로 이미 등록됨 — 확정본은 고치지 않는다(정정은 archive correct)")
    rows.append(row)
    save_registry(reg)
    print(f"{date} v{row['data_version']} → {row['url']} 등록")
    return 0


# ── build ──────────────────────────────────────────────────────────────────

def history_files(out: pathlib.Path) -> list[dict]:
    files = []

    def emit(name: str, year: str, rows: list, extra: dict) -> None:
        rel = f"data/history/{name}/{year}.json"
        body = dumps({"format": "mp-history/1", "name": name, "year": int(year), **extra, "rows": rows})
        write_if_changed(out / rel, body)
        dates = [r.get("snapshot_date") or r.get("date") or r.get("published_at", "")[:10] for r in rows]
        dates = [d for d in dates if d]
        files.append({"name": name, "year": int(year), "path": rel, "rows": len(rows), "first": min(dates) if dates else None,
                      "last": max(dates) if dates else None, "bytes": len(body), "sha256": sha256(body)})

    for name, src in HISTORY_TABS.items():
        p = DATA / "history" / f"{src}.json"
        if not p.exists():
            continue
        d = json.loads(p.read_text(encoding="utf-8"))
        by: dict[str, list] = {}
        for r in d.get("snapshots") or []:
            by.setdefault(str(r.get("snapshot_date", ""))[:4] or "unknown", []).append(r)
        for y, rows in sorted(by.items()):
            emit(name, y, rows, {"source": str(p.relative_to(ROOT)), "note": d.get("note")})
    # 정책 · 일정 이벤트 — 날짜별 수집본(그날 07:30 이전에 알려진 것)
    by = {}
    for p in sorted((DATA / "policy_events").glob("????-??-??.json")):
        by.setdefault(p.stem[:4], []).append({"date": p.stem, **json.loads(p.read_text(encoding="utf-8"))})
    for y, rows in sorted(by.items()):
        emit("event_history", y, rows, {"source": "marketpulse/data/policy_events/"})
    # 메모리 가격 — 품목별 CSV(발표 시각 published_at 기준)
    import csv
    by = {}
    for p in sorted((DATA / "memory_history").glob("*/*.csv")):
        if p.parent.name == "validation":
            continue
        with p.open(encoding="utf-8") as fh:
            for r in csv.DictReader(fh):
                y = (r.get("published_at") or r.get("date") or "")[:4] or "unknown"
                by.setdefault(y, []).append({"series": p.stem, "group": p.parent.name, **r})
    for y, rows in sorted(by.items()):
        emit("memory_price", y, rows, {"source": "marketpulse/data/memory_history/{contract,dram,nand}/*.csv"})
    return sorted(files, key=lambda f: (f["name"], f["year"]))


def cmd_build(note: str, out: pathlib.Path, local: bool) -> int:
    reg = load_registry()
    entries = archive_entries()
    rows, missing = [], []
    for e in entries:
        d = e["date"]
        r = current(reg, d)
        src_sha = sha256(archive_path(d).read_bytes())
        if local and (out / snapshot_rel(d)).exists():  # 화면 점검용 — 자산 대신 prepare 가 만든 파일을 상대 경로로 읽는다
            fb = (out / snapshot_rel(d)).read_bytes()
            p = json.loads(fb)
            r = {"data_version": p["data_version"], "url": None, "text_sha256": p["text_sha256"], "text_bytes": p["text_bytes"], "file_bytes": len(fb), "source_sha256": src_sha}
        if r is None or r["source_sha256"] != src_sha or r["data_version"] != len(corrections(d)) + 1:
            missing.append(d)
            continue
        url = snapshot_rel(d) if local else r["url"]
        rows.append({**{k: e.get(k) for k in ("date", "weekday", "archive_status", "cutoff", "generated_at", "source_asof", "data_mode", "created_by", "missing")},
                     "data_version": r["data_version"], "url": url, "sha256": r["text_sha256"], "bytes": r["text_bytes"], "file_bytes": r["file_bytes"],
                     "corrections": corrections(d),
                     "previous_versions": [{"data_version": x["data_version"], "url": x["url"], "sha256": x["text_sha256"]} for x in (reg["snapshots"].get(d) or []) if x["data_version"] < r["data_version"]]})
    if missing:
        sys.exit(f"등록되지 않았거나 원본과 맞지 않는 날짜 {len(missing)}개: {missing[:8]} — prepare → 업로드 → register 를 먼저 한다(게시하지 않는다)")
    complete = [r for r in rows if r["archive_status"] == "COMPLETE"]
    if not complete:
        sys.exit("확정(COMPLETE) 저장본이 없다")
    latest = complete[0]  # PARTIAL 은 latest 가 되지 않는다(공식 판정 · 최신 화면을 바꾸지 않는다)

    # 연도별 색인
    years: dict[str, list] = {}
    for r in rows:
        years.setdefault(r["date"][:4], []).append(r)
    year_files = []
    for y, rs in sorted(years.items(), reverse=True):
        rel = f"data/index/{y}.json"
        body = dumps({"format": "mp-index/1", "year": int(y), "rows": rs})
        write_if_changed(out / rel, body)
        year_files.append({"year": int(y), "path": rel, "count": len(rs), "first": rs[-1]["date"], "last": rs[0]["date"], "bytes": len(body), "sha256": sha256(body)})
    hist = history_files(out)

    # 화면 코드 — assets/ 로 따로(HTML 은 틀 · 로딩 코드만)
    css = next(DIST.glob("*.css")).read_bytes()
    js = next(DIST.glob("*.js")).read_bytes()
    write_if_changed(out / "assets" / "app.css", css)
    write_if_changed(out / "assets" / "app.js", js)
    code = {"app_js": sha256(js), "app_css": sha256(css)}

    manifest = {"format": "mp-manifest/1", "retention": "permanent — 확정 저장본은 지우거나 고치지 않는다(정정은 새 data_version, 이전 판은 superseded/ 와 previous_versions 에 남긴다)",
                "latest": {"date": latest["date"], "data_version": latest["data_version"]},
                "counts": {"snapshots": len(rows), "complete": len(complete), "partial": len(rows) - len(complete), "first": rows[-1]["date"], "last": rows[0]["date"]},
                "years": year_files, "history": hist, "code": code, "snapshot_format": SNAPSHOT_FORMAT, "storage": "local" if local else "artifact-assets"}
    build_id = sha256(dumps(manifest))[:16]
    manifest = {**manifest, "build_id": build_id}
    latest_doc = {"format": "mp-latest/1", "build_id": build_id, **{k: latest[k] for k in ("date", "data_version", "url", "sha256", "bytes", "archive_status", "source_asof", "generated_at")}}
    write_if_changed(out / "data" / "manifest.json", dumps(manifest))
    write_if_changed(out / "data" / "latest.json", dumps(latest_doc))

    note_html = note.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    tpl = (HERE / "site_template.html").read_text(encoding="utf-8")
    html = (tpl.replace("@@NOTE_JSON@@", json.dumps(note, ensure_ascii=False).replace("</", "<\\/"))
               .replace("@@NOTE_HTML@@", note_html)
               .replace("@@BUILD_ID@@", build_id))
    assert "@@" not in html, "틀 자리표시가 남았다"
    write_if_changed(out / "index.html", html.encode("utf-8"))
    print(json.dumps({"out": str(out), "build_id": build_id, "latest": latest_doc["date"], "snapshots": len(rows), "years": [y["year"] for y in year_files],
                      "history_files": len(hist), "index_html_bytes": len(html.encode()), "app_js": len(js), "app_css": len(css)}, ensure_ascii=False))
    return 0


def publish_files(out: pathlib.Path) -> dict:
    """게시에 넘길 files 지도 — index.html(본문) 은 빼고, 날짜별 저장본(자산)은 넣지 않는다."""
    m = {}
    for p in sorted(out.rglob("*")):
        rel = p.relative_to(out).as_posix()
        if p.is_file() and rel != "index.html" and not rel.startswith("data/snapshots/"):
            m[rel] = str(p)
    return m


def cmd_files(out: pathlib.Path) -> int:
    print(json.dumps(publish_files(out), ensure_ascii=False, indent=1))
    return 0


# ── verify ─────────────────────────────────────────────────────────────────

def cmd_verify(out: pathlib.Path, legacy: str | None) -> int:
    reg = load_registry()
    old = {}
    if legacy:
        h = pathlib.Path(legacy).read_text(encoding="utf-8")
        i = h.index("var ARCHIVE = ") + len("var ARCHIVE = ")
        j = h.index(";\n  var order", i)
        a = json.loads(h[i:j])
        old = {d: gzip.decompress(base64.b64decode(z)) for d, z in a["z"].items()}
        k = h.index("var DATA = ") + len("var DATA = ")
        old_live = json.loads(h[k:h.index(";\n  // Daily Full", k)])
    report = {"dates": 0, "same_as_archive": 0, "same_as_legacy": 0, "legacy_dates": len(old), "not_in_legacy": [], "diff": [], "unregistered": [], "file_missing": []}
    for e in archive_entries():
        d = e["date"]
        report["dates"] += 1
        f = out / snapshot_rel(d)
        if not f.exists():
            report["file_missing"].append(d)
            continue
        text = decode_payload(f.read_bytes())
        _, now = snapshot_text(d)
        if json.loads(text) == json.loads(now) and text == now:
            report["same_as_archive"] += 1
        else:
            report["diff"].append(d)
        r = current(reg, d)
        if r is None or r["text_sha256"] != sha256(text):
            report["unregistered"].append(d)
        if d in old:
            if json.loads(old[d]) == json.loads(text):
                report["same_as_legacy"] += 1
            else:
                report["diff"].append(f"{d}(legacy)")
        else:
            report["not_in_legacy"].append(d)
    if legacy:
        latest = entries[0]["date"] if (entries := archive_entries()) else None
        lt = json.loads(snapshot_text(latest)[1])
        mp = {"snapshots": "snapshot", "news": "news", "investment": "investment", "history": "market_state_history", "scenario_check": "scenario_checks",
              "oil_regime": "oil_regime", "rates_regime": "rates_regime", "ai_regime": "ai_regime", "cockpit": "cockpit", "analyst_views": "analyst_views",
              "daily_history": "daily_history", "semiconductor_cycle": "semiconductor_cycle", "market_overview": "market_overview"}
        report["legacy_live_vs_latest"] = {a: old_live[a]["live"] == lt.get(b) for a, b in mp.items()}
    print(json.dumps(report, ensure_ascii=False, indent=1))
    return 0 if not report["diff"] and not report["file_missing"] else 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for n in ("prepare", "files"):
        s = sub.add_parser(n)
        s.add_argument("--out", default=str(DEFAULT_OUT))
    s = sub.add_parser("register")
    s.add_argument("date"); s.add_argument("asset_id"); s.add_argument("sha256")
    s.add_argument("--out", default=str(DEFAULT_OUT))
    s = sub.add_parser("build")
    s.add_argument("note"); s.add_argument("--out", default=str(DEFAULT_OUT)); s.add_argument("--local", action="store_true")
    s = sub.add_parser("verify")
    s.add_argument("--out", default=str(DEFAULT_OUT)); s.add_argument("--legacy")
    ap.add_argument("--registry", help="등록부 경로(기본 marketpulse/data/site/registry.json — 운영 아티팩트). 스테이징은 따로 둔다")
    a = ap.parse_args(argv)
    if a.registry:
        global REGISTRY
        REGISTRY = pathlib.Path(a.registry)
    out = pathlib.Path(a.out)
    if a.cmd == "prepare":
        return cmd_prepare(out)
    if a.cmd == "register":
        return cmd_register(a.date, a.asset_id, a.sha256, out)
    if a.cmd == "build":
        return cmd_build(a.note, out, a.local)
    if a.cmd == "files":
        return cmd_files(out)
    return cmd_verify(out, a.legacy)


if __name__ == "__main__":
    sys.exit(main())
