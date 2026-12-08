import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client";
import { missingSections, SECTION_LABEL, type ArchiveIndexRow, type DashboardArchive } from "../api/archive";

/** ISO 시각 → "10/15 08:31 KST" */
export function kstShort(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const v = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${v("month")}/${v("day")} ${v("hour")}:${v("minute")} KST`;
}

/** ISO 시각의 한국 날짜 YYYY-MM-DD */
export function kstDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const DAY_KO = ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseYmd(s: string): Date | null {
  if (!DATE_RE.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
}

/**
 * 저장 요일(getUTCDay: 0=일 … 6=토). from 이 그 날짜 이하인 가장 늦은 줄을 쓴다 — backend config/archive.yaml 의 snapshot_weekdays 와 같은 규칙이다.
 * 2026-11-21 부터 화~토(한국 화~토 아침 = 미국 월~금 종가 직후), 그 전은 월~금.
 */
export const SCHEDULE: { from: string; days: number[] }[] = [
  { from: "0000-00-00", days: [1, 2, 3, 4, 5] },
  { from: "2026-11-21", days: [2, 3, 4, 5, 6] },
];

/** Daily Snapshot 을 만들지 않는 요일인가 — 2026-11-21 부터 일·월, 그 전은 토·일. */
export function isOffDay(s: string): boolean {
  const d = parseYmd(s);
  if (!d) return false;
  const rule = [...SCHEDULE].reverse().find((r) => r.from <= s) ?? SCHEDULE[0]!;
  return !rule.days.includes(d.getUTCDay());
}

/** ◀ ▶ 는 달력의 전날·다음날이 아니라 '이전·다음 저장 snapshot' 으로 움직인다(저장이 없는 요일은 저절로 건너뛴다). */
export function prevSaved(dates: string[], cur: string | null): string | undefined {
  const asc = [...dates].sort();
  if (!cur) return asc[asc.length - 1];
  return asc.filter((d) => d < cur).pop();
}

export function nextSaved(dates: string[], cur: string | null): string | undefined {
  if (!cur) return undefined;
  return [...dates].sort().find((d) => d > cur);
}

export type DateCheck =
  | { kind: "ok"; date: string }
  | { kind: "invalid"; text: string }
  | { kind: "offday" | "missing"; date: string; dayKo: string; prev?: string; next?: string };

/** 날짜 검색 — 형식 · 저장 요일 · 저장 여부. 없는 날짜는 지금 값으로 대신하지 않고 앞뒤 저장일을 알려 준다. */
export function checkDate(text: string, dates: string[]): DateCheck {
  const s = text.trim();
  const d = parseYmd(s);
  if (!d) return { kind: "invalid", text: s };
  const dayKo = DAY_KO[d.getUTCDay()]!;
  const near = { prev: prevSaved(dates, s), next: nextSaved(dates, s) };
  if (dates.includes(s)) return { kind: "ok", date: s };
  if (isOffDay(s)) return { kind: "offday", date: s, dayKo, ...near };
  return { kind: "missing", date: s, dayKo, ...near };
}

interface Props {
  archive: DashboardArchive | null;
  rows: ArchiveIndexRow[] | null;
  /** LIVE 화면의 날짜(스냅샷 기준 시각의 한국 날짜) */
  liveDate: string | null;
  onSelect: (date: string) => Promise<void>;
  onLive: () => void;
  /** 저장 목록을 받지 못했을 때의 이유 — '저장된 화면 없음' 과 구분한다(2026-12-08 분리 배포) */
  rowsError?: string | null;
  onRetryRows?: () => void;
}

/**
 * 상단 바 날짜 탐색 — 데스크톱 [◀] [2026-10-21 ▾] [▶] [LIVE], 좁은 화면 [2026-10-21 ▾] [LIVE].
 * 펼치면 날짜 검색(YYYY-MM-DD) · 달력(저장된 날짜만 선택, 저장 요일이 아닌 날은 비활성) · 저장 목록.
 */
export function ArchiveControl({ archive, rows, liveDate, onSelect, onLive, rowsError, onRetryRows }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<DateCheck | { kind: "error"; text: string; date: string } | null>(null);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const dates = useMemo(() => (rows ?? []).map((r) => r.date), [rows]);
  const status = useMemo(() => Object.fromEntries((rows ?? []).map((r) => [r.date, r.archive_status ?? ""])), [rows]);
  const cur = archive?.snapshot_date ?? null;
  const shown = cur ?? liveDate ?? dates[0] ?? null;
  const [month, setMonth] = useState<string>(() => (shown ?? "2026-10-01").slice(0, 7));

  useEffect(() => { if (shown) setMonth(shown.slice(0, 7)); }, [shown]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // 펼침 창을 날짜 버튼의 어느 쪽에 붙일지 — 오른쪽 끝에 맞추면 화면 왼쪽 밖으로 나갈 때(머리줄이 접혀 버튼이 왼쪽에 올 때)는 왼쪽 끝에 맞춘다
  const [side, setSide] = useState<"left" | "right">("right");

  const go = async (date: string) => {
    const c = checkDate(date, dates);
    if (c.kind !== "ok") { setMsg(c); return; }
    setBusy(date); setMsg(null);
    try {
      await onSelect(date);
      setOpen(false);
    } catch (e) {
      setOpen(true); // ◀ ▶ 로 고른 날짜가 실패해도 이유 · 다시 시도가 보이게 펼친다
      if (e instanceof ApiError && e.status === 404) setMsg({ kind: "missing", date, dayKo: DAY_KO[parseYmd(date)!.getUTCDay()]!, prev: prevSaved(dates, date), next: nextSaved(dates, date) });
      else setMsg({ kind: "error", date, text: `${date} 저장본을 불러오지 못했습니다 — ${e instanceof ApiError ? e.message : "네트워크 오류"}` });
    } finally {
      setBusy(null);
    }
  };

  // LIVE 에서 ◀ 는 LIVE 날짜보다 앞선 가장 최근 저장일
  const older = prevSaved(dates, cur ?? liveDate);
  const newer = cur ? nextSaved(dates, cur) : undefined;
  const partial = archive?.archive_status === "PARTIAL";

  return (
    <div className="arc" ref={box} data-testid="archive-control">
      <button type="button" className="arc-step mono" disabled={!older || busy !== null} onClick={() => older && go(older)} data-testid="archive-older" aria-label="이전 저장일" title={older ? `이전 저장일 ${older}` : "이전 저장일 없음"}>◀</button>
      <button type="button" className={`arc-btn mono${archive ? " on" : ""}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { setSide(popSide(box.current)); setOpen((o) => !o); setMsg(null); }} data-testid="archive-toggle"
        title="날짜별 저장 화면 — 검색 · 달력">
        <span className="arc-date" data-testid="archive-date">{shown ?? "날짜"}</span>
        <span aria-hidden="true">▾</span>
      </button>
      <button type="button" className="arc-step mono" disabled={!newer || busy !== null} onClick={() => newer && go(newer)} data-testid="archive-newer" aria-label="다음 저장일" title={newer ? `다음 저장일 ${newer}` : "다음 저장일 없음"}>▶</button>
      {archive ? (
        <button type="button" className={`arc-mode mono on${partial ? " partial" : ""}`} onClick={onLive} data-testid="archive-mode" title="과거 화면 — 누르면 LIVE 로">
          ARCHIVE{partial ? " · PARTIAL" : ""}
        </button>
      ) : (
        <span className="arc-mode mono" data-testid="archive-mode" title="현재 데이터"><span className="arc-live-dot" aria-hidden="true" />LIVE</span>
      )}
      {open ? (
        <>
          <div className="arc-scrim" onClick={() => setOpen(false)} aria-hidden="true" />
          <div className={`arc-pop${side === "left" ? " arc-pop-l" : ""}`} role="dialog" aria-label="날짜별 저장 화면" data-testid="archive-pop" data-side={side}>
            <div className="arc-pop-h">
              <span className="ai-k mono">Daily Snapshot · 화~토 07:30 KST</span>
              <span className="arc-pop-note">그날 저장된 데이터 그대로 · 다시 계산하지 않음</span>
            </div>
            <form className="arc-search" role="search" onSubmit={(e) => { e.preventDefault(); void go(query); }}>
              <input id="archive-search" className="arc-input mono" inputMode="numeric" placeholder="YYYY-MM-DD" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="날짜 검색" data-testid="archive-search" />
              <button type="submit" className="arc-nav-b mono" data-testid="archive-search-go" aria-label="검색">🔍</button>
            </form>
            {msg ? <DateMessage msg={msg} onPick={(d) => void go(d)} /> : null}
            <Calendar month={month} setMonth={setMonth} dates={dates} status={status} selected={cur} live={liveDate} busy={busy} onPick={(d) => void go(d)} />
            <button type="button" className={`arc-row arc-row-live${archive ? "" : " cur"}`} onClick={() => { onLive(); setOpen(false); }} data-testid="archive-live">
              <span className="mono"><span className="arc-live-dot" aria-hidden="true" />LIVE</span><span>{liveDate ? `현재 데이터 · ${liveDate}` : "현재 데이터"}</span>
            </button>
            <div className="arc-list" role="list">
              {rowsError ? (
                <div className="arc-empty" role="alert" data-testid="archive-rows-error">
                  저장 목록을 불러오지 못했습니다 — {rowsError}
                  {onRetryRows ? <> <button type="button" className="arc-nav-b mono" onClick={onRetryRows} data-testid="archive-rows-retry">다시 시도</button></> : null}
                </div>
              ) : rows === null ? <div className="arc-empty">저장 목록을 불러오는 중…</div>
                : rows.length === 0 ? <div className="arc-empty">저장된 화면이 아직 없습니다. 화~토 07:30 KST 에 저장됩니다.</div>
                : rows.map((r) => (
                  <button key={r.date} type="button" role="listitem" className={`arc-row${r.date === cur ? " cur" : ""}`} onClick={() => go(r.date)} disabled={busy !== null} data-testid="archive-row" data-date={r.date}>
                    <span className="mono arc-row-d">{r.date}</span>
                    <span className="arc-row-m">데이터 {kstShort(r.source_asof)}</span>
                    <span className={`arc-chip mono${r.archive_status === "PARTIAL" ? " partial" : ""}`}>{busy === r.date ? "…" : r.archive_status ?? "?"}</span>
                  </button>
                ))}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function DateMessage({ msg, onPick }: { msg: DateCheck | { kind: "error"; text: string; date: string }; onPick: (d: string) => void }) {
  if (msg.kind === "ok") return null;
  const near = msg.kind === "offday" || msg.kind === "missing" ? [msg.prev && ["이전", msg.prev], msg.next && ["다음", msg.next]].filter(Boolean) as [string, string][] : [];
  return (
    <div className="arc-missing" role="status" data-testid="archive-missing">
      <b>
        {msg.kind === "invalid" ? `"${msg.text}" — YYYY-MM-DD 형식으로 입력하세요.`
          : msg.kind === "error" ? msg.text
          : msg.kind === "offday" ? `${msg.date}은 ${msg.dayKo}로 Daily Snapshot 생성 대상이 아닙니다.`
          : `${msg.date} 저장 화면이 없습니다.`}
      </b>
      {msg.kind === "error" ? (
        <span className="arc-missing-btns">
          <button type="button" className="arc-nav-b mono" onClick={() => onPick(msg.date)} data-testid="archive-retry">다시 시도</button>
        </span>
      ) : null}
      {near.length ? (
        <span className="arc-missing-btns">
          {near.map(([k, d]) => <button key={d} type="button" className="arc-nav-b mono" onClick={() => onPick(d)} data-testid={`archive-near-${k === "이전" ? "prev" : "next"}`}>{k}: {d}</button>)}
        </span>
      ) : null}
    </div>
  );
}

/** 달력 — 저장된 날짜만 고를 수 있다. 저장 요일이 아닌 날(11/21 부터 일·월, 그 전은 토·일)은 흐리게, 저장이 없는 날은 비활성 + 빈 표시. */
function Calendar({ month, setMonth, dates, status, selected, live, busy, onPick }: {
  month: string; setMonth: (m: string) => void; dates: string[]; status: Record<string, string>; selected: string | null; live: string | null; busy: string | null; onPick: (d: string) => void;
}) {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7; // 월요일 시작
  const set = new Set(dates);
  const shift = (k: number) => { const d = new Date(Date.UTC(y, m - 1 + k, 1)); setMonth(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`); };
  const cells: (string | null)[] = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)];
  return (
    <div className="arc-cal" data-testid="archive-calendar">
      <div className="arc-cal-h">
        <button type="button" className="arc-nav-b mono" onClick={() => shift(-1)} aria-label="이전 달">‹</button>
        <span className="mono">{y}.{String(m).padStart(2, "0")}</span>
        <button type="button" className="arc-nav-b mono" onClick={() => shift(1)} aria-label="다음 달">›</button>
      </div>
      <div className="arc-cal-g" role="grid">
        {["월", "화", "수", "목", "금", "토", "일"].map((d, i) => <span key={d} className={`arc-cal-w${i === 6 ? " we" : ""}`}>{d}</span>)}
        {cells.map((c, i) => {
          if (!c) return <span key={`b${i}`} />;
          const we = isOffDay(c);
          const has = set.has(c);
          const cls = ["arc-cal-d", we ? "we" : "", has ? "has" : "", c === selected ? "sel" : "", c === live ? "live" : "", status[c] === "PARTIAL" ? "partial" : ""].filter(Boolean).join(" ");
          return (
            <button key={c} type="button" className={cls} disabled={!has || busy !== null} onClick={() => onPick(c)} data-testid="archive-day" data-date={c}
              title={has ? `${c} 저장 화면${status[c] === "PARTIAL" ? " · PARTIAL" : ""}` : we ? "Daily Snapshot 생성 대상 아님 (11/21 부터 일·월, 그 전은 토·일)" : `${c} 저장 화면 없음`}>
              {Number(c.slice(8))}
            </button>
          );
        })}
      </div>
      <div className="arc-cal-k mono"><span className="arc-cal-dot has" />저장 <span className="arc-cal-dot partial" />PARTIAL <span className="arc-cal-dot none" />없음 · 화~토 저장(11/21 전은 월~금)</div>
    </div>
  );
}

/** 과거 화면임을 알리는 작은 띠. 경고색으로 덮지 않는다. */
export function ArchiveBanner({ archive, onLive }: { archive: DashboardArchive; onLive: () => void }) {
  const miss = missingSections(archive);
  const origin = (archive.meta?.archive_origin as string | undefined) ?? null;
  return (
    <div className="arc-banner" role="status" data-testid="archive-banner">
      <span className="arc-banner-k mono">ARCHIVE{archive.archive_status === "PARTIAL" ? " · PARTIAL" : ""} · {archive.snapshot_date}</span>
      <span className="arc-banner-m">과거 화면 · 데이터 기준 {kstShort(archive.meta?.source_asof)}{archive.cutoff ? ` · cutoff ${kstShort(String(archive.cutoff))}` : ""}{origin === "historical_backfill" ? " · 그 시점 데이터로 재구성" : ""} · 저장된 판정·점수·문구 그대로(다시 계산하지 않음)</span>
      {miss.length ? <span className="arc-banner-miss" data-testid="archive-missing-sections">이 날짜에 없는 섹션: {miss.map((s) => SECTION_LABEL[s] ?? s).join(" · ")} — 지금 값으로 채우지 않음</span> : null}
      <button type="button" className="arc-nav-b mono" onClick={onLive} data-testid="archive-back-live">LIVE로 돌아가기</button>
    </div>
  );
}

/** 저장본에 없는 탭을 열었을 때 — '불러오는 중' 대신 없다고 말한다. */
export function NotArchivedPanel({ what }: { what: string }) {
  return (
    <div className="grid">
      <section className="panel span-3" data-testid="not-archived">
        <div className="panel-body" style={{ color: "var(--muted)" }}>
          <b className="mono" style={{ color: "var(--ink)" }}>DATA UNAVAILABLE FOR THIS DATE</b> · {what} 은(는) 이 날짜 저장본에 없습니다(NOT ARCHIVED). 지금 데이터로 대신 보여 주지 않습니다.
        </div>
      </section>
    </div>
  );
}

/** 펼침 창(폭 320px)이 화면 안에 들어오는 쪽. 버튼 오른쪽 끝 기준으로 왼쪽 밖으로 나가면 "left"(버튼 왼쪽 끝 기준). */
export function popSide(el: HTMLElement | null, popWidth = 320, margin = 8): "left" | "right" {
  if (!el) return "right";
  const r = el.getBoundingClientRect();
  return r.right - popWidth < margin ? "left" : "right";
}
