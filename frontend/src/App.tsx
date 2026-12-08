import { Fragment, useCallback, useEffect, useState } from "react";
import { fetchArchive, fetchArchiveIndex, fetchInfo, fetchScenarios, staticBundle } from "./api/client";
import { setActiveArchive, type ArchiveIndexRow, type DashboardArchive } from "./api/archive";
import { ArchiveBanner, ArchiveControl, NotArchivedPanel, kstDate } from "./components/ArchiveControl";
import type { ApiInfo, DataMode, ScenarioInfo } from "./api/types";
import { useSnapshot } from "./api/useSnapshot";
import { useStateHistory } from "./api/useStateHistory";
import { useScenarioChecks } from "./api/useScenarioChecks";
import { DataModeBadge } from "./components/DataModeBadge";
import { RefreshButton } from "./components/RefreshButton";
import { ScenarioSwitcher } from "./components/ScenarioSwitcher";
import { scoreColor } from "./components/ScenarioCheckPanel";
import { ScenarioView } from "./components/ScenarioView";
import { useInvestment } from "./api/useInvestment";
import { useOilRegime } from "./api/useOilRegime";
import { useRatesRegime } from "./api/useRatesRegime";
import { useAiRegime } from "./api/useAiRegime";
import { useCockpit } from "./api/useCockpit";
import { useSemiconductorCycle } from "./api/semiconductor";
import { SemiconductorCycleView, SemiconductorNotArchived } from "./components/SemiconductorCycleView";
import { CockpitView } from "./components/CockpitView";
import { MarketOverviewView, type DetailTarget } from "./components/MarketOverviewView";
import { useMarketOverview } from "./api/useMarketOverview";
import { DashboardGrid } from "./layout/DashboardGrid";
import { InvestmentSection } from "./investment/InvestmentSection";

const DATE_Q = /^\d{4}-\d{2}-\d{2}$/;
/** 반도체 사이클 탭(2026-10-23) — 시나리오 점검 탭이 아니라 별도 화면. AI 센티 탭 바로 뒤에 놓는다. */
const SEMI_TAB = "__semiconductor_cycle__";
/** MARKET OVERVIEW · 시장 종합(2026-11-12) — 기존 탭 결과를 읽어 한 화면에서 종합. 탭 줄 맨 앞(2026-11-18 요청)이고 처음 열리는 탭(2026-11-19 요청). MOCK 에는 이 탭이 없어 판정만 탭이 처음이다. */
const OVERVIEW_TAB = "__market_overview__";

/** 주소의 날짜 — ?date=YYYY-MM-DD (예전 링크의 #YYYY-MM-DD 도 읽는다). LIVE 는 date 없음. */
function urlDate(): string | null {
  try {
    const q = new URLSearchParams(location.search).get("date");
    if (q && DATE_Q.test(q)) return q;
    const h = location.hash.replace(/^#/, "");
    return DATE_Q.test(h) ? h : null;
  } catch {
    return null;
  }
}

function writeUrl(date: string | null, push: boolean) {
  try {
    const u = new URL(location.href);
    if (date) u.searchParams.set("date", date); else u.searchParams.delete("date");
    u.hash = "";
    if (push) history.pushState({ date }, "", u.toString()); else history.replaceState({ date }, "", u.toString());
  } catch { /* 주소를 못 바꿔도 화면은 그대로 */ }
}

/**
 * LIVE ↔ ARCHIVE 전환 (2026-10-21). 선택한 날짜(selectedDate)는 앱 최상위 상태 하나다 — 모든 탭이 그 날짜의 저장본 하나만 쓴다.
 * 화면 본체(Dashboard)를 모드별 key 로 다시 마운트해 LIVE 상태가 과거 화면에 섞이지 않게 하고, 과거 화면은 폴링하지 않는다.
 * 선택한 탭(실시간·AI 센티·금리…)은 전환해도 유지한다. 주소 ?date= 로 새로고침·공유·뒤로가기에서도 날짜가 남는다.
 */
export default function App() {
  const [archive, setArchive] = useState<DashboardArchive | null>(null);
  const [checkName, setCheckName] = useState<string | null>(OVERVIEW_TAB);
  const [rows, setRows] = useState<ArchiveIndexRow[] | null>(null);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [rowsTry, setRowsTry] = useState(0);
  const [liveDate, setLiveDate] = useState<string | null>(null);
  const apply = useCallback((a: DashboardArchive | null) => {
    setActiveArchive(a); // 다시 마운트되기 전에 데이터 경로부터 바꾼다
    setArchive(a);
  }, []);
  const select = useCallback(async (date: string, push = true) => {
    const a = await fetchArchive(date);
    apply(a);
    writeUrl(a.snapshot_date, push);
  }, [apply]);
  const live = useCallback((push = true) => {
    apply(null);
    writeUrl(null, push);
  }, [apply]);
  useEffect(() => {
    const c = new AbortController();
    setRowsError(null);
    // 받지 못한 것과 '저장된 화면 없음' 을 구분한다 — 실패는 이유와 '다시 시도' 를 보인다
    fetchArchiveIndex(c.signal).then(setRows).catch((e) => { if ((e as Error)?.name !== "AbortError") setRowsError(e instanceof Error ? e.message : "네트워크 오류"); });
    return () => c.abort();
  }, [rowsTry]);
  useEffect(() => {
    const d = urlDate();
    if (d) select(d, false).catch(() => writeUrl(null, false)); // 없는 날짜면 LIVE — 날짜 탐색에서 가까운 저장일을 고를 수 있다
    const onPop = () => {
      const x = urlDate();
      if (x) select(x, false).catch(() => live(false)); else live(false);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [select, live]);
  return <Dashboard key={archive ? `archive-${archive.snapshot_date}` : "live"} archive={archive} rows={rows} rowsError={rowsError} onRetryRows={() => setRowsTry((n) => n + 1)} liveDate={liveDate} onLiveDate={setLiveDate}
    onSelect={(d) => select(d)} onLive={() => live()} checkName={checkName} setCheckName={setCheckName} />;
}

/** 대시보드 본체. archive 가 있으면 모든 API 호출이 그 저장본에서 답을 받는다(api/archive.ts) — 폴링·'지금 업데이트' 없음. */
function Dashboard({ archive, rows, rowsError, onRetryRows, liveDate, onLiveDate, onSelect, onLive, checkName: pickedTab, setCheckName }: {
  archive: DashboardArchive | null; rows: ArchiveIndexRow[] | null; rowsError: string | null; onRetryRows: () => void; liveDate: string | null; onLiveDate: (d: string | null) => void;
  onSelect: (date: string) => Promise<void>; onLive: () => void; checkName: string | null; setCheckName: (n: string | null) => void;
}) {
  const [mode, setMode] = useState<DataMode | null>(null);
  // MOCK 에는 MARKET OVERVIEW 탭이 없다 — 처음 탭 값이 그것이어도 판정만 탭으로 읽는다
  const checkName = mode === "MOCK" && pickedTab === OVERVIEW_TAB ? null : pickedTab;
  // 탭을 누르면 그 화면의 맨 위부터 보인다(2026-11-19 요청) — 날짜 이동 · 자동 갱신에서는 스크롤을 건드리지 않는다
  const goTab = (n: string | null) => {
    setCheckName(n);
    try { window.scrollTo({ top: 0 }); } catch { /* 스크롤 없어도 된다 */ }
  };
  const [scenario, setScenario] = useState<string | undefined>(undefined);
  const [scenarios, setScenarios] = useState<ScenarioInfo[]>([]);
  // 모드를 알기 전에는 스냅샷을 요청하지 않는다. 시나리오를 붙일지 말지가
  // 모드에 달려 있고, 요청을 띄웠다가 취소하면 느린 실데이터 수집이 매번
  // 처음부터 다시 시작한다.
  const { snapshot, error, loading, lastUpdated, refreshNow, refreshing } = useSnapshot(
    scenario,
    mode !== null,
  );
  const bundle = staticBundle();
  // Market State 한 달 히스토리 — 스냅샷 as_of 가 바뀔 때만 다시 받는다.
  const { history: stateHistory } = useStateHistory(scenario, snapshot?.as_of ?? null, mode !== null);
  // 시나리오 점검 — 모의 탭을 실데이터로 바꾼 것. 데이터를 바꾸지 않고 '지금 시장이 그 시나리오와 얼마나 닮았나' 를 위에 붙인다.
  const { checks } = useScenarioChecks(scenario, snapshot?.as_of ?? null, mode !== null);
  const activeCheck = checkName ? checks.find((c) => c.name === checkName) ?? null : null;
  const semiOpen = checkName === SEMI_TAB;
  const overviewOpen = checkName === OVERVIEW_TAB;
  const { cycle: semiCycle, error: semiError } = useSemiconductorCycle(scenario, snapshot?.as_of ?? null, mode !== null && (semiOpen || overviewOpen) && !(archive && archive.semiconductor_cycle == null));
  // MARKET OVERVIEW 종합 — 저장본에 없으면(11/12 이전) 부르지 않고 '저장되지 않음'. 숫자 칸은 아래 기존 훅(같은 날짜)에서 온다
  const { overview, error: overviewError } = useMarketOverview(scenario, snapshot?.as_of ?? null, mode !== null && overviewOpen && !(archive && archive.market_overview == null));
  // 실시간 탭은 하나(decision cockpit)다 — 2026-10-07 에 기존 그리드 탭을 지우고 이 탭을 '실시간' 으로 불렀다.
  // 기존 대시보드 그리드(Market State → 히트맵 → … → Investment)는 cockpit 의 Details 안에, 그리고 집계를 못 받을 때의 대체 화면으로 남는다.
  const liveLabel = mode === "MOCK" ? "판정만" : "실시간";
  // 시나리오 탭의 반도체·원자재 패널용. 실데이터 탭의 Investment 영역은 자기 훅을 그대로 쓴다.
  const { data: investmentForView } = useInvestment(scenario, mode !== null && activeCheck !== null);
  const { regime: oilRegime } = useOilRegime(scenario, snapshot?.as_of ?? null, mode !== null && (activeCheck?.focus === "oil_regime" || overviewOpen) && !(archive && overviewOpen && archive.oil_regime == null));
  const { regime: ratesRegime } = useRatesRegime(scenario, snapshot?.as_of ?? null, mode !== null && (activeCheck?.focus === "rates_regime" || overviewOpen) && !(archive && overviewOpen && archive.rates_regime == null));
  const { regime: aiRegime } = useAiRegime(scenario, snapshot?.as_of ?? null, mode !== null && (activeCheck?.focus === "ai_regime" || activeCheck?.focus === "ai_regime_full" || overviewOpen) && !(archive && overviewOpen && archive.ai_regime == null));
  // '실시간 2' 탭 — decision cockpit. 집계를 못 받으면 기존 대시보드 그리드로 떨어진다(기능 삭제 아님, 기존 화면은 Details 로도 열린다).
  const { cockpit } = useCockpit(scenario, snapshot?.as_of ?? null, mode !== null && activeCheck === null && !semiOpen);

  // LIVE 화면의 날짜를 위로 알린다 — 과거 화면에서도 'LIVE · 날짜' 를 보이고 ◀ 기준으로 쓴다
  const asOf = snapshot?.as_of ?? null;
  useEffect(() => { if (!archive && asOf) onLiveDate(kstDate(asOf)); }, [archive, asOf, onLiveDate]);

  useEffect(() => {
    const c = new AbortController();
    fetchInfo(c.signal)
      .then(async (info: ApiInfo) => {
        setMode(info.mode);
        // 시나리오는 MOCK 에서만 의미가 있다. 실데이터 모드에서 시나리오를
        // 보내면 무엇을 보고 있는지 화면이 거짓말을 한다.
        if (info.mode !== "MOCK") {
          setScenarios([]);
          return;
        }
        const rows = await fetchScenarios(c.signal);
        setScenarios(rows);
        setScenario((cur) => cur ?? rows.find((r) => r.is_active)?.name);
      })
      .catch(() => {
        // info 조차 실패하면 백엔드가 없는 것이다. 스냅샷을 시도해
        // 에러 배너가 이유를 말하게 한다.
        setMode("MOCK");
        setScenarios([]);
      });
    return () => c.abort();
  }, []);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <strong>Market Pulse AI</strong>
          <span>Market Intelligence</span>
        </div>
        {mode === "MOCK" ? (
          <ScenarioSwitcher
            scenarios={scenarios}
            active={scenario ?? null}
            onSelect={setScenario}
          />
        ) : null}
        {mode !== null ? (
          <div className="sc-tabs" role="group" aria-label="시나리오 점검" data-testid="scenario-tabs">
            {mode !== "MOCK" ? (
              <button type="button" className="sc-tab mono" aria-pressed={overviewOpen} onClick={() => goTab(OVERVIEW_TAB)} data-testid="overview-tab" title="MARKET OVERVIEW — 기존 탭 결과를 읽어 지금 시장을 한 화면에서 종합(판단 → 근거, 상세는 각 탭)">
                MARKET OVERVIEW <span className="mo-tab-ko">시장 종합</span>
              </button>
            ) : null}
            <button type="button" className="sc-tab mono" aria-pressed={checkName === null} onClick={() => goTab(null)} title="decision cockpit — 판정·driver·교차자산 확인·전파·촉매 한 화면 (기존 대시보드 화면은 아래 Details)">
              {liveLabel}
            </button>
            {checks.map((c, i) => (
              <Fragment key={c.name}>
                <button type="button" className="sc-tab mono" aria-pressed={checkName === c.name} onClick={() => goTab(c.name)} title={c.description}>
                  {c.title.split(" — ")[0]}
                  <span className="num" style={{ color: scoreColor(c.match_score) }}>{c.match_score.toFixed(0)}%</span>
                </button>
                {i === semiAfter(checks) ? <SemiTabButton on={semiOpen} onClick={() => goTab(SEMI_TAB)} /> : null}
              </Fragment>
            ))}
            {semiAfter(checks) < 0 ? <SemiTabButton on={semiOpen} onClick={() => goTab(SEMI_TAB)} /> : null}
          </div>
        ) : null}
        {snapshot ? (
          <DataModeBadge health={snapshot.data_health} scenario={snapshot.scenario} />
        ) : null}
        <ArchiveControl archive={archive} rows={rows} rowsError={rowsError} onRetryRows={onRetryRows} liveDate={archive ? liveDate : kstDate(snapshot?.as_of) ?? liveDate} onSelect={onSelect} onLive={onLive} />
        {/* 과거 화면에는 '지금 업데이트' 가 없다 — 저장본은 다시 수집하지 않는다 */}
        {archive ? null : (
          <RefreshButton
            onClick={refreshNow}
            busy={refreshing}
            lastUpdated={lastUpdated}
            mode={mode}
            staticNote={bundle?.collected ?? null}
          />
        )}
      </header>
      {archive ? <ArchiveBanner archive={archive} onLive={onLive} /> : null}

      {error ? (
        <div className="banner" role="alert">
          <span className="tag">연결 오류</span>
          <span>{error}</span>
          <span style={{ color: "var(--muted)" }}>
            {snapshot
              ? "아래 화면은 마지막으로 받은 데이터입니다."
              : bundle ? "배포 데이터 파일을 받지 못했습니다 — 맨 위 줄의 '다시 시도' 를 누르세요. 다른 날짜 데이터로 대신 채우지 않습니다."
              : "백엔드를 실행하세요: uvicorn marketpulse.api.main:app --reload"}
          </span>
        </div>
      ) : null}

      {snapshot ? (
        <>
          {overviewOpen ? (
            <MarketOverviewView cockpit={cockpit} overview={overview} overviewError={overviewError} rates={ratesRegime} oil={oilRegime} ai={aiRegime}
              semi={archive && archive.semiconductor_cycle == null ? null : semiCycle} archived={!!archive} onDetail={(t: DetailTarget) => {
                const by = (f: (c: { focus?: string | null }) => boolean) => checks.find(f)?.name ?? null;
                const next = t === "live" ? null : t === "semi" ? SEMI_TAB : t === "rates" ? by((c) => c.focus === "rates_regime")
                  : t === "oil" ? by((c) => c.focus === "oil_regime") : by((c) => c.focus === "ai_regime_full" || c.focus === "ai_regime");
                goTab(next);
              }} />
          ) : semiOpen ? (
            archive && archive.semiconductor_cycle == null ? <SemiconductorNotArchived />
              : semiCycle ? <SemiconductorCycleView cycle={semiCycle} />
              : <div className="grid"><section className="panel span-3"><div className="panel-body" style={{ color: "var(--muted)" }} data-testid="semi-loading">{semiError ? semiError.message : "반도체 사이클을 불러오는 중…"}</div></section></div>
          ) : activeCheck && archive && archivedTabMissing(archive, activeCheck.focus) ? (
            <NotArchivedPanel what={activeCheck.title.split(" — ")[0] ?? activeCheck.name} />
          ) : activeCheck ? (
            /* 시나리오 탭 — 실데이터 화면을 복제하지 않는다. 그 탭에 어울리는 판정만. */
            <ScenarioView check={activeCheck} snapshot={snapshot} history={stateHistory} investment={investmentForView} oilRegime={oilRegime} ratesRegime={ratesRegime} aiRegime={aiRegime} />
          ) : (
            cockpit ? (
              <CockpitView cockpit={cockpit} snapshot={snapshot} history={stateHistory} scenario={scenario} details={
                <>
                  <DashboardGrid snapshot={snapshot} history={stateHistory} />
                  <InvestmentSection scenario={scenario} enabled={mode !== null} />
                </>
              } />
            ) : (
              <>
                <DashboardGrid snapshot={snapshot} history={stateHistory} />
                {/* 기존 대시보드 아래의 신규 영역. 별도 엔드포인트·캐시라 기존 화면이 먼저 뜬다. */}
                <InvestmentSection scenario={scenario} enabled={mode !== null} />
              </>
            )
          )}
        </>
      ) : (
        <div className="grid">
          <section className="panel span-3">
            <div className="panel-body" style={{ color: "var(--muted)" }}>
              {loading
                ? mode === "MOCK" || mode === null
                  ? "스냅샷을 불러오는 중…"
                  : "실데이터를 수집하는 중… 첫 요청은 공급자 47곳을 도느라 오래 걸립니다."
                : "표시할 데이터가 없습니다."}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

/** 저장본에 그 탭의 데이터가 없으면 참 — '불러오는 중' 대신 NOT ARCHIVED 를 보인다. */
function archivedTabMissing(a: DashboardArchive, focus: string | null | undefined): boolean {
  const need = focus === "oil_regime" ? "oil_regime" : focus === "rates_regime" ? "rates_regime" : focus === "ai_regime" || focus === "ai_regime_full" ? "ai_regime" : null;
  return need !== null && (a[need] === null || a[need] === undefined);
}

/** 반도체 사이클 탭 버튼 — AI 센티(ai_regime*) 탭 바로 뒤. 없으면 시나리오 탭 맨 끝(-1). */
export function semiAfter(checks: { focus?: string | null }[]): number {
  return checks.findIndex((c) => c.focus === "ai_regime" || c.focus === "ai_regime_full");
}

function SemiTabButton({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <button type="button" className="sc-tab mono" aria-pressed={on} onClick={onClick} data-testid="semi-tab" title="반도체 사이클 — 메모리 가격 → Spot Premium → 계약가 → HBM → 수출 → 주가">
      반도체 사이클
    </button>
  );
}
