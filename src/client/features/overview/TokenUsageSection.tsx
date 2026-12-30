import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useComputerApi } from "../../computer-scope";
import { copyText } from "../../lib/clipboard";
import { formatNumber, t, tLabel } from "../../lib/i18n";
import { phrase } from "../../../shared/i18n";
import { withNodes } from "../../lib/text-nodes";
import { compactTokenCount } from "../../lib/token-usage";
import type { Json } from "../../types";

const groups = () => [["provider", t("공급자")], ["account", t("계정")], ["model", t("모델")], ["chat", t("채팅")], ["day", t("날짜")]] as const;
const periods = () => [["7", t("최근 7일")], ["30", t("최근 30일")], ["90", t("최근 90일")], ["365", t("최근 1년")], ["all", t("전체||기간")]] as const;
const VISIBLE_ROWS = 10;

interface Totals { fresh: number; input: number; written: number; output: number; reused: number; replies: number; cost: number | null }
interface UsageRow extends Totals { key: string; label: string; detail: string; deleted: boolean; children: Array<Totals & { key: string; label: string }> }

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

// 새로 쓴 양(새 입력·캐시 쓰기·출력)과 캐시로 다시 읽은 양을 나눈다. 넷은 단가가 모두 달라 따로 보여준다. 이전 버전 서버는 freshTokens를 주지 않아 총합에서 뺀다.
function totals(row: Json): Totals {
  const reused = count(row.cachedInputTokens) + count(row.cacheReadInputTokens);
  const fresh = Math.max(0, count(row.totalTokens) - reused);
  const written = count(row.cacheCreationInputTokens); const output = count(row.outputTokens);
  return { fresh, input: Math.max(0, fresh - written - output), written, output, reused, replies: count(row.messageCount), cost: typeof row.cost === "number" ? row.cost : null };
}

// 서버가 이름을 모를 때 적는 글만 번역한다. 프로젝트나 계정 이름은 사용자가 지은 것이다.
const UNNAMED: string[] = [phrase("알 수 없는 프로젝트"), phrase("계정 미상"), phrase("모델 미상")];
const nameOf = (label: string): string => UNNAMED.includes(label) ? tLabel(label) : label;

// 서버가 준 줄을 화면에 보일 값으로 바꾼다. 날짜는 최근 순서, 나머지는 새로 쓴 양이 많은 순서다.
export function usageRows(data: Json | null, groupBy: string): UsageRow[] {
  const rows = (Array.isArray(data?.rows) ? data.rows : []).map((row: Json): UsageRow => ({
    ...totals(row), key: String(row.key), label: groupBy === "chat" ? String(row.label || "-") : String(row.label || "-").split(" · ").map(nameOf).join(" · "), detail: String(row.detail || ""), deleted: Boolean(row.deleted),
    children: (Array.isArray(row.children) ? row.children : []).map((child: Json) => ({ ...totals(child), key: String(child.key), label: nameOf(String(child.label || "-")) })),
  }));
  return groupBy === "day" ? rows : rows.sort((left: UsageRow, right: UsageRow) => right.fresh - left.fresh);
}

// 대략 얼마인지 알면 되는 값이라 10달러부터는 1달러 단위로 줄인다.
export function formatCost(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toLocaleString("en-US", value < 10 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
}

const percent = (value: number, total: number): string => !total ? "0%" : value / total < 0.01 && value > 0 ? t("1% 미만") : `${Math.round(value / total * 100)}%`;

// 캐시 쓰기는 Claude만 알려 주므로 값이 있을 때만 적는다.
const partsText = (row: Totals): string => [t("입력 {count}", { count: compactTokenCount(row.input) }), row.written ? t("캐시 쓰기 {count}", { count: compactTokenCount(row.written) }) : "", t("출력 {count}", { count: compactTokenCount(row.output) })].filter(Boolean).join(" · ");

// 화면에 보이는 내용을 채팅이나 메모에 붙여 넣을 수 있는 글로 만든다.
export function usageText(summary: Totals, rows: UsageRow[], period: string, group: string, project = ""): string {
  const cost = (row: Totals): string => row.cost === null ? "" : ` · ${t("API 단가로 약 {cost}", { cost: formatCost(row.cost) })}`;
  const line = (row: Totals & { label: string }): string => `${row.label}: ${compactTokenCount(row.fresh)} (${percent(row.fresh, summary.fresh)}) = ${partsText(row)} / ${t("캐시 읽기 {count}", { count: compactTokenCount(row.reused) })} · ${t("응답 {count}개", { count: formatNumber(row.replies) })}${cost(row)}`;
  return [
    `${t("토큰 사용량")} · ${period}${project ? ` · ${project}` : ""} · ${t("{group}별", { group })}`,
    `${t("새로 쓴 토큰 {count}", { count: compactTokenCount(summary.fresh) })} = ${partsText(summary)} / ${t("캐시 읽기 {count}", { count: compactTokenCount(summary.reused) })} · ${t("응답 {count}개", { count: formatNumber(summary.replies) })}${cost(summary)}`,
    ...rows.flatMap((row) => [`- ${line(row)}`, ...(row.children.length > 1 ? row.children.map((child) => `  - ${line(child)}`) : [])]),
  ].join("\n");
}

// 줄어든 토큰 수에 마우스를 올리면 정확한 값을 보여준다.
function Tokens({ value }: { value: number }): React.ReactElement {
  return <span title={formatNumber(Math.round(value))}>{compactTokenCount(value)}</span>;
}

// 기간과 프로젝트로 거른 토큰을 공급자·계정·모델·채팅·날짜로 나눠 보여준다. 삭제한 채팅도 들어 있다(#236).
export function TokenUsageSection(): React.ReactElement {
  const api = useComputerApi();
  const [groupBy, setGroupBy] = useState<string>("account");
  const [period, setPeriod] = useState("30");
  const [project, setProject] = useState("");
  const [loaded, setLoaded] = useState<{ groupBy: string; data: Json } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true); setError(""); setShowAll(false);
    const params = new URLSearchParams({ groupBy, period, timezoneOffsetMinutes: String(-new Date().getTimezoneOffset()) });
    if (project) params.set("project", project);
    void api(`/token-usage?${params}`)
      .then((data) => { if (active) setLoaded({ groupBy, data }); })
      .catch((reason: any) => { if (active) { setLoaded(null); setError(reason?.message || t("토큰 사용량을 불러오지 못했습니다.")); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, groupBy, period, project]);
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
  const projects: Json[] = Array.isArray(loaded?.data?.projects) ? loaded.data.projects : [];
  const projectName = projects.find((item) => item.key === project)?.label ?? "";
  const unpriced = count(loaded?.data?.summary?.unpricedTokens);
  const nameOf = (items: ReadonlyArray<readonly [string, string]>, value: string): string => items.find(([key]) => key === value)?.[1] ?? value;
  return <article className="dash-section token-usage" aria-busy={loading}>
    <div className="token-usage-top">
      <h3>{t("토큰 사용량")}</h3>
      <button type="button" disabled={!rows.length || loading} onClick={() => { copyText(usageText(summary, rows, nameOf(periods(), period), nameOf(groups(), shownGroup), projectName)); setCopied(true); }}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{copied ? t("복사됨") : t("복사하기")}</button>
    </div>
    <div className="token-usage-filters">
      <select aria-label={t("기간")} value={period} onChange={(event) => setPeriod(event.target.value)}>{periods().map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      {(projects.length > 0 || project) && <select aria-label={t("프로젝트")} value={project} onChange={(event) => setProject(event.target.value)}>
        <option value="">{t("모든 프로젝트")}</option>
        {project && !projectName && <option value={project}>{t("이 기간에 사용 없음")}</option>}
        {projects.map((item) => <option key={item.key} value={item.key}>{item.label}{typeof item.cost === "number" ? ` · ${formatCost(item.cost)}` : ""}</option>)}
      </select>}
    </div>
    <dl className="token-usage-totals">
      <div className="is-total"><dt>{t("새로 쓴 토큰")}</dt><dd><Tokens value={summary.fresh} /></dd><small>{partsText(summary)}</small></div>
      {summary.cost !== null && <div className="is-cost"><dt>{t("API 단가로 치면 약")}</dt><dd>{formatCost(summary.cost)}</dd><small>{t("실제 청구액이 아닙니다")}</small></div>}
      <div><dt>{t("캐시 읽기")}</dt><dd><Tokens value={summary.reused} /></dd><small>{t("합계에서 뺐습니다")}</small></div>
      <div><dt>{t("응답")}</dt><dd>{formatNumber(summary.replies)}</dd><small>{t("채팅 {count}개", { count: formatNumber(count(loaded?.data?.summary?.chatCount)) })}</small></div>
    </dl>
    <div className="token-usage-groups" role="group" aria-label={t("분류")}>{groups().map(([value, label]) => <button key={value} type="button" aria-pressed={groupBy === value} onClick={() => setGroupBy(value)}>{label}</button>)}</div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {!error && !rows.length && <p className="muted">{loading ? t("불러오는 중…") : t("이 기간에 쓴 토큰이 없습니다.")}</p>}
    {rows.length > 0 && <ol className="token-usage-rows">
      {visible.map((row) => <li key={row.key}>
        <div className="token-usage-line"><strong>{row.label}{row.deleted && shownGroup === "chat" && <i>{t("삭제됨")}</i>}</strong><b><Tokens value={row.fresh} /></b><span>{row.cost === null ? percent(row.fresh, summary.fresh) : formatCost(row.cost)}</span></div>
        <div className="token-usage-bar" aria-hidden="true"><i style={{ width: `${row.fresh / largest * 100}%` }} /></div>
        <small>{(row.children.length !== 1 ? [row.detail] : row.children[0].label.startsWith(row.detail) ? [row.children[0].label] : [row.detail, row.children[0].label]).filter(Boolean).map((text) => `${text} · `).join("")}{partsText(row)} · {withNodes(t("캐시 읽기 {count}"), { count: <Tokens value={row.reused} /> })} · {t("응답 {count}개", { count: formatNumber(row.replies) })}</small>
        {row.children.length > 1 && <ul>{row.children.map((child) => <li key={child.key}><span>{child.label}</span><b><Tokens value={child.fresh} /></b><span>{child.cost === null ? percent(child.fresh, row.fresh) : formatCost(child.cost)}</span></li>)}</ul>}
      </li>)}
    </ol>}
    {rows.length > VISIBLE_ROWS && <button type="button" className="token-usage-more" onClick={() => setShowAll(!showAll)}>{showAll ? t("접기") : t("{count}개 더 보기", { count: rows.length - VISIBLE_ROWS })}</button>}
    <p className="muted token-usage-note">{t("캐시 읽기는 요청마다 지난 대화를 다시 읽은 양이라 아주 크게 나옵니다.")} {loaded?.data?.subagentsIncluded ? t("삭제한 채팅과 서브에이전트가 쓴 양도 들어 있습니다.") : t("삭제한 채팅도 들어 있고, 에이전트가 안에서 띄운 서브에이전트는 빠져 있습니다.")}{summary.cost !== null && <> {t("금액은 {date} 공식 API 정가로 어림했고, 구독 요금과는 다릅니다.", { date: loaded?.data?.pricesCheckedOn ?? "" })}</>}{summary.cost !== null && unpriced > 0 && <> {t("단가를 모르는 모델의 {count} 토큰은 금액에서 뺐습니다.", { count: compactTokenCount(unpriced) })}</>}</p>
  </article>;
}
