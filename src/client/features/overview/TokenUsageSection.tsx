import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { api } from "../../api";
import { copyText } from "../../lib/clipboard";
import { compactTokenCount } from "../../lib/token-usage";
import type { Json } from "../../types";

const GROUPS = [["account", "계정"], ["model", "모델"], ["project", "프로젝트"], ["chat", "채팅"], ["day", "날짜"]] as const;
const PERIODS = [["7", "최근 7일"], ["30", "최근 30일"], ["90", "최근 90일"], ["365", "최근 1년"], ["all", "전체"]] as const;
const VISIBLE_ROWS = 10;

interface Totals { fresh: number; output: number; reused: number; replies: number }
interface UsageRow extends Totals { key: string; label: string; detail: string; deleted: boolean; children: Array<Totals & { key: string; label: string }> }

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

// 새로 쓴 양과 캐시로 다시 읽은 양을 나눈다. 이전 버전 서버는 freshTokens를 주지 않아 총합에서 뺀다.
function totals(row: Json): Totals {
  const reused = count(row.cachedInputTokens) + count(row.cacheReadInputTokens);
  return { fresh: Math.max(0, count(row.totalTokens) - reused), output: count(row.outputTokens), reused, replies: count(row.messageCount) };
}

// 서버가 준 줄을 화면에 보일 값으로 바꾼다. 날짜는 최근 순서, 나머지는 새로 쓴 양이 많은 순서다.
export function usageRows(data: Json | null, groupBy: string): UsageRow[] {
  const rows = (Array.isArray(data?.rows) ? data.rows : []).map((row: Json): UsageRow => ({
    ...totals(row), key: String(row.key), label: String(row.label || "-"), detail: String(row.detail || ""), deleted: Boolean(row.deleted),
    children: (Array.isArray(row.children) ? row.children : []).map((child: Json) => ({ ...totals(child), key: String(child.key), label: String(child.label || "-") })),
  }));
  return groupBy === "day" ? rows : rows.sort((left: UsageRow, right: UsageRow) => right.fresh - left.fresh);
}

const percent = (value: number, total: number): string => !total ? "0%" : value / total < 0.01 && value > 0 ? "1% 미만" : `${Math.round(value / total * 100)}%`;

// 화면에 보이는 내용을 채팅이나 메모에 붙여 넣을 수 있는 글로 만든다.
export function usageText(summary: Totals, rows: UsageRow[], period: string, group: string): string {
  const line = (row: Totals & { label: string }): string => `${row.label}: ${compactTokenCount(row.fresh)} (${percent(row.fresh, summary.fresh)}) · 캐시 재사용 ${compactTokenCount(row.reused)} · 응답 ${row.replies.toLocaleString("ko-KR")}개`;
  return [
    `토큰 사용량 · ${period} · ${group}별`,
    `새로 쓴 토큰 ${compactTokenCount(summary.fresh)} (입력 ${compactTokenCount(summary.fresh - summary.output)}, 출력 ${compactTokenCount(summary.output)}) · 캐시 재사용 ${compactTokenCount(summary.reused)} · 응답 ${summary.replies.toLocaleString("ko-KR")}개`,
    ...rows.flatMap((row) => [`- ${line(row)}`, ...(row.children.length > 1 ? row.children.map((child) => `  - ${line(child)}`) : [])]),
  ].join("\n");
}

// 줄어든 토큰 수에 마우스를 올리면 정확한 값을 보여준다.
function Tokens({ value }: { value: number }): React.ReactElement {
  return <span title={Math.round(value).toLocaleString("ko-KR")}>{compactTokenCount(value)}</span>;
}

// 기간 동안 쓴 토큰을 계정·모델·프로젝트·채팅·날짜로 나눠 보여준다. 삭제한 채팅도 들어 있다(#236).
export function TokenUsageSection(): React.ReactElement {
  const [groupBy, setGroupBy] = useState<string>("account");
  const [period, setPeriod] = useState("30");
  const [loaded, setLoaded] = useState<{ groupBy: string; data: Json } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true); setError(""); setShowAll(false);
    const params = new URLSearchParams({ groupBy, period, timezoneOffsetMinutes: String(-new Date().getTimezoneOffset()) });
    void api(`/token-usage?${params}`)
      .then((data) => { if (active) setLoaded({ groupBy, data }); })
      .catch((reason: any) => { if (active) { setLoaded(null); setError(reason?.message || "토큰 사용량을 불러오지 못했습니다."); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [groupBy, period]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const summary = totals(loaded?.data?.summary ?? {});
  const shownGroup = loaded?.groupBy ?? groupBy;
  const rows = useMemo(() => usageRows(loaded?.data ?? null, shownGroup), [loaded, shownGroup]);
  const largest = Math.max(1, ...rows.map((row) => row.fresh));
  const visible = showAll ? rows : rows.slice(0, VISIBLE_ROWS);
  const nameOf = (items: ReadonlyArray<readonly [string, string]>, value: string): string => items.find(([key]) => key === value)?.[1] ?? value;
  return <article className="dash-section token-usage" aria-busy={loading}>
    <div className="token-usage-top">
      <h3>토큰 사용량</h3>
      <select aria-label="기간" value={period} onChange={(event) => setPeriod(event.target.value)}>{PERIODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      <button type="button" disabled={!rows.length || loading} onClick={() => { copyText(usageText(summary, rows, nameOf(PERIODS, period), nameOf(GROUPS, shownGroup))); setCopied(true); }}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{copied ? "복사됨" : "복사하기"}</button>
    </div>
    <dl className="token-usage-totals">
      <div className="is-total"><dt>새로 쓴 토큰</dt><dd><Tokens value={summary.fresh} /></dd><small>입력 <Tokens value={summary.fresh - summary.output} /> · 출력 <Tokens value={summary.output} /></small></div>
      <div><dt>캐시 재사용</dt><dd><Tokens value={summary.reused} /></dd><small>합계에서 뺐습니다</small></div>
      <div><dt>응답</dt><dd>{summary.replies.toLocaleString("ko-KR")}</dd><small>채팅 {count(loaded?.data?.summary?.chatCount).toLocaleString("ko-KR")}개</small></div>
    </dl>
    <div className="token-usage-groups" role="group" aria-label="분류">{GROUPS.map(([value, label]) => <button key={value} type="button" aria-pressed={groupBy === value} onClick={() => setGroupBy(value)}>{label}</button>)}</div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {!error && !rows.length && <p className="muted">{loading ? "불러오는 중…" : "이 기간에 쓴 토큰이 없습니다."}</p>}
    {rows.length > 0 && <ol className="token-usage-rows">
      {visible.map((row) => <li key={row.key}>
        <div className="token-usage-line"><strong>{row.label}{row.deleted && shownGroup === "chat" && <i>삭제됨</i>}</strong><b><Tokens value={row.fresh} /></b><span>{percent(row.fresh, summary.fresh)}</span></div>
        <div className="token-usage-bar" aria-hidden="true"><i style={{ width: `${row.fresh / largest * 100}%` }} /></div>
        <small>{(row.children.length !== 1 ? [row.detail] : row.children[0].label.startsWith(row.detail) ? [row.children[0].label] : [row.detail, row.children[0].label]).filter(Boolean).map((text) => `${text} · `).join("")}캐시 재사용 <Tokens value={row.reused} /> · 응답 {row.replies.toLocaleString("ko-KR")}개</small>
        {row.children.length > 1 && <ul>{row.children.map((child) => <li key={child.key}><span>{child.label}</span><b><Tokens value={child.fresh} /></b><span>{percent(child.fresh, row.fresh)}</span></li>)}</ul>}
      </li>)}
    </ol>}
    {rows.length > VISIBLE_ROWS && <button type="button" className="token-usage-more" onClick={() => setShowAll(!showAll)}>{showAll ? "접기" : `${rows.length - VISIBLE_ROWS}개 더 보기`}</button>}
    <p className="muted token-usage-note">캐시 재사용은 요청마다 지난 대화를 다시 읽은 양이라 아주 크게 나옵니다. 삭제한 채팅도 들어 있고, Claude가 안에서 띄운 서브 에이전트는 빠져 있습니다.</p>
  </article>;
}
