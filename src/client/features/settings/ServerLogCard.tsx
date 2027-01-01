import React, { useCallback, useEffect, useRef, useState } from "react";
import { apiOn } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import { formatNumber, t } from "../../lib/i18n";

type LogKind = "server" | "client" | "app" | "boot";

interface LogReadResult {
  kind?: LogKind;
  date: string;
  dates: string[];
  lines: string[];
  matched: number;
  truncated: boolean;
}

const LOCAL = "local";
const LEVEL_CLASS = /^\S+ (DEBUG|INFO|WARN|ERROR)\b/;

// 이 WAM 또는 연결 컴퓨터의 서버·클라이언트 로그를 날짜·레벨·검색어로 조회하는 관리자 카드.
// 연결 컴퓨터는 federation 중계(/federation/nodes/:id/api)로 같은 조회 API를 호출한다.
// only를 주면 그 컴퓨터의 로그만 본다(#299).
export function ServerLogCard({ nodes, only }: { nodes: ConnectedComputer[]; only?: string | null }): React.ReactElement {
  const [target, setTarget] = useState(only ?? LOCAL);
  const [kind, setKind] = useState<LogKind>("server");
  const [date, setDate] = useState("");
  const [level, setLevel] = useState("info");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [result, setResult] = useState<LogReadResult | null>(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const linesRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true); setStatus("");
    const params = new URLSearchParams({ kind, level, limit: "500" });
    if (date) params.set("date", date);
    if (appliedSearch) params.set("q", appliedSearch);
    try {
      const data = await apiOn(target === LOCAL ? null : target, `/logs/server?${params}`);
      // 옛 버전 WAM 등 형식이 다른 응답에서 카드가 아니라 설정 화면 전체가 깨지지 않도록 형태를 확인한다.
      if (!Array.isArray(data?.lines) || !Array.isArray(data?.dates)) throw new Error(t("로그 조회를 지원하지 않는 WAM 버전입니다."));
      // 이전 버전은 모르는 종류를 서버 로그로 돌려준다. 다른 로그를 잘못 보여주지 않는다(#182).
      if (data.kind && data.kind !== kind) throw new Error(t("이 컴퓨터의 WAM은 앱 기록 조회를 지원하지 않는 이전 버전입니다."));
      setResult(data);
    } catch (error: any) {
      setResult(null);
      setStatus(error?.message || t("로그를 불러오지 못했습니다. 연결 컴퓨터라면 WAM 버전이 로그 조회를 지원하는지 확인하세요."));
    } finally { setLoading(false); }
  }, [target, kind, date, level, appliedSearch]);

  useEffect(() => { void load(); }, [load]);
  // 최신 줄이 맨 아래에 있으므로 새로 불러올 때마다 끝으로 스크롤한다.
  useEffect(() => { if (linesRef.current) linesRef.current.scrollTop = linesRef.current.scrollHeight; }, [result]);

  // 대상 컴퓨터나 로그 종류가 바뀌면 그쪽의 최신 날짜부터 다시 본다.
  function resetDate<T>(setter: (value: T) => void) { return (value: T): void => { setDate(""); setter(value); }; }

  return <article className="card server-log-card"><div className="card-top">{t("서버 로그")}</div>
    <form className="server-log-filters" onSubmit={(event) => { event.preventDefault(); setAppliedSearch(search.trim()); }}>
      {only === undefined && <label>{t("컴퓨터")}<select value={target} onChange={(event) => resetDate(setTarget)(event.target.value)}>
        <option value={LOCAL}>{t("이 WAM")}</option>
        {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
      </select></label>}
      <label>{t("종류")}<select value={kind} onChange={(event) => resetDate(setKind)(event.target.value as LogKind)}><option value="server">{t("서버")}</option><option value="client">{t("클라이언트")}</option><option value="app">{t("앱 (시작·연결 오류)")}</option><option value="boot">{t("앱의 서버 출력")}</option></select></label>
      {(kind === "server" || kind === "client") && <label>{t("날짜")}<select value={date || result?.date || ""} onChange={(event) => setDate(event.target.value)}>
        {(result?.dates.length ? result.dates : [result?.date || ""]).map((item) => <option key={item} value={item}>{item || t("오늘")}</option>)}
      </select></label>}
      <label>{t("레벨")}<select value={level} onChange={(event) => setLevel(event.target.value)}><option value="debug">{t("전체")}</option><option value="info">{t("INFO 이상")}</option><option value="warn">{t("WARN 이상")}</option><option value="error">ERROR</option></select></label>
      <label className="server-log-search">{t("검색")}<input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("경로, IP, 메시지…")} /></label>
      <div className="slack-settings-actions"><button type="submit" className="primary" disabled={loading}>{t("검색")}</button><button type="button" disabled={loading} onClick={() => void load()}>{t("새로고침")}</button></div>
    </form>
    {status && <p className="server-log-status" role="alert">{status}</p>}
    {result && <p className="server-log-summary">{result.truncated ? t("조건에 맞는 {matched}줄 중 마지막 {count}줄", { matched: formatNumber(result.matched), count: formatNumber(result.lines.length) }) : t("{count}줄", { count: formatNumber(result.lines.length) })}</p>}
    <div ref={linesRef} className="server-log-lines" role="log" aria-label={t("로그 내용")} aria-busy={loading}>
      {result && result.lines.length === 0 && !loading && <p className="server-log-empty">{kind === "app" || kind === "boot" ? t("남은 기록이 없습니다. 이 기록은 macOS·Windows 앱에서만 남습니다.") : t("표시할 로그가 없습니다.")}</p>}
      {result?.lines.map((line, index) => <div key={index} className={`server-log-line level-${(line.match(LEVEL_CLASS)?.[1] ?? "").toLowerCase()}`}>{line}</div>)}
    </div>
  </article>;
}
