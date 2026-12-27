import React, { useEffect, useState } from "react";
import { api, ApiError, getActiveFederationNode } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";
import { PROVIDER_LABELS } from "../../../shared/providers";
import { CodeOptions, ScanFiles, SecurityScanDialog, useScanFiles } from "./SecurityScanDialog";

const REFRESH_MS = 10_000;
const SEVERITY: Record<string, string> = { critical: "치명적", high: "높음", medium: "보통", low: "낮음" };
const PHASE: Record<string, string> = { map: "위험한 곳을 정리하는 중", find: "취약점을 찾는 중", confirm: "찾은 것이 진짜인지 다른 모델이 확인하는 중", fix: "고른 것을 이 채팅에서 고치는 중", retest: "고친 것이 막혔는지 다시 확인하는 중" };
const TASK: Record<string, string> = { pending: "대기", running: "진행 중", done: "끝", failed: "실패" };
// 맡긴 채팅이 권한 요청에 답을 기다리는지 본다.
const waitsApproval = (task: Json): boolean => task.state === "running" && task.attention === "approval";
const RETEST: Record<string, string> = { fixing: "고치는 중", fixed: "막힌 것 확인", open: "아직 남음", unknown: "다시 확인 못 함" };

// 취약점 하나의 상태를 짧게 적는다. 고친 뒤 확인하는 동안에는 고치는 중이라고 하지 않는다(#262).
export function findingState(finding: Json, phase = ""): string {
  if (finding.retest === "fixing" && phase === "retest") return "확인하는 중";
  if (finding.retest === "open" && finding.disputes >= 2) return "의견 갈림";
  if (finding.retest) return RETEST[finding.retest];
  return finding.status === "confirmed" ? "확인됨" : finding.status === "false" ? "문제 아님" : finding.status === "new" ? "확인 전" : "확인 필요";
}

// 이 프로젝트의 취약점을 찾고, 고른 것을 고친 뒤 다시 확인한다(#213).
export function SecurityScanPanel({ chatId, running, providers, onOpenChat }: { chatId: number; running: boolean; providers: Json[]; onOpenChat: (chatId: number) => void }): React.ReactElement | null {
  const [scan, setScan] = useRememberedState<Json | null | undefined>(`security-scan:${chatId}`, undefined);
  const [loading, setLoading] = useState(true);
  const [loadingCodes, setLoadingCodes] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [open, setOpen] = useState(false);
  const [recheck, setRecheck] = useState<{ codes: Json[]; code: string } | null>(null);
  const files = useScanFiles(chatId, recheck ? recheck.code : null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const active = scan?.status === "running";
  useEffect(() => {
    let current = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/security-scan`).then((data) => { if (current && "scan" in data) setScan(data.scan); }).catch((caught) => { if (current && caught instanceof ApiError && caught.status === 404) setScan(undefined); }).finally(() => { if (current) setLoading(false); });
    };
    load();
    const timer = active ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => { current = false; window.clearInterval(timer); };
  }, [chatId, active]);
  // 처음 열 때는 늦게 튀어나오지 않게 자리를 먼저 보여준다(#264).
  if (scan === undefined) return loading ? <section className="goal-panel security-panel"><h3>취약점 검사</h3><p role="status">불러오는 중…</p></section> : null;

  async function send(path: string, options: RequestInit): Promise<void> {
    setSaving(true); setError("");
    try { setScan((await api(`/chats/${chatId}/security-scan${path}`, options)).scan); setChosen([]); setRecheck(null); } catch (caught) { setError(caught instanceof Error ? caught.message : "바꾸지 못했습니다."); } finally { setSaving(false); }
  }
  const findings: Json[] = scan?.findings ?? [];
  const real = findings.filter((item) => item.status !== "false");
  const unresolved = real.filter((item) => item.retest !== "fixed");
  const fix = (repeat: boolean): void => void send("/fix", { method: "POST", body: JSON.stringify({ repeat, ...(chosen.length ? { ids: chosen } : {}) }) });
  // 고를 수 있는 브랜치와 작업 폴더를 받아 다시 확인할 코드를 정하게 한다.
  async function openRecheck(): Promise<void> {
    setSaving(true); setLoadingCodes(true); setError("");
    try { const codes: Json[] = (await api(`/chats/${chatId}/security-scan/options`)).codes ?? []; setRecheck({ codes, code: codes.some((item) => item.id === scan?.settings?.code) ? scan!.settings.code : "" }); } catch (caught) { setError(caught instanceof Error ? caught.message : "불러오지 못했습니다."); } finally { setSaving(false); setLoadingCodes(false); }
  }
  const rejected = findings.filter((item) => item.status === "false");
  const place = (item: Json): string => `${item.file}${item.line ? `:${item.line}` : ""}`;
  const row = (item: Json): React.ReactElement => {
    const selectable = !active && item.status !== "false" && item.retest !== "fixed";
    return <li key={item.id}>
      {selectable ? <input type="checkbox" aria-label={`${item.title} 고르기`} checked={chosen.includes(item.id)} onChange={(event) => { const on = event.target.checked; setChosen((ids) => on ? [...ids, item.id] : ids.filter((id) => id !== item.id)); }} /> : <span className="security-spacer" />}
      <details><summary><b className={item.severity === "critical" || item.severity === "high" ? "hot" : ""}>{SEVERITY[item.severity]}</b>{item.title}<small>{findingState(item, scan?.phase)} · {place(item).split("/").at(-1)}</small></summary>
        <p className="goal-panel-text">{[`위치: ${place(item)}`, item.by?.length && `찾은 모델: ${item.by.map((id: string) => PROVIDER_LABELS[id]).join(", ")}`, item.summary, item.scenario && `생길 수 있는 일: ${item.scenario}`, item.evidence && `확인한 내용: ${item.evidence}`, item.fix && `고칠 방향: ${item.fix}`, item.reply && `고친 쪽의 답: ${item.reply}`, item.retestNote && `다시 확인한 내용: ${item.retestNote}`].filter(Boolean).join("\n\n")}</p>
        {selectable && <button type="button" className="chat-detail-more" disabled={saving} onClick={() => void send("/dismiss", { method: "POST", body: JSON.stringify({ id: item.id }) })}>문제 아님으로 정하기</button>}
      </details>
    </li>;
  };
  return <section className="goal-panel assignment-panel security-panel"><h3>취약점 검사</h3>
    {!scan && <p>이 프로젝트의 사본에서 취약점을 찾고, 다른 에이전트가 진짜인지 확인합니다.</p>}
    {scan && <p role="status">{active ? `${PHASE[scan.phase]}${scan.repeat && scan.round > 1 ? ` (${scan.round}번째)` : ""}` : scan.detail}</p>}
    {active && scan.settings?.code && <p>보는 코드: {scan.settings.code}</p>}
    {active && <button type="button" className="work-stop" disabled={saving} onClick={() => void send("", { method: "DELETE" })}>검사 멈추기</button>}
    {active && scan.tasks.length > 0 && <ul className="assignment-checks">{scan.tasks.map((task: Json, index: number) => {
      // 다른 컴퓨터의 채팅은 이 컴퓨터 화면에서만 주소로 열 수 있다.
      const link = task.place && task.chatId && !getActiveFederationNode() ? `/?node=${encodeURIComponent(task.place)}&chat=${task.chatId}` : null;
      const content = <><span>{task.name}{task.provider && <small> {PROVIDER_LABELS[task.provider]}</small>}</span><b className={task.state === "failed" || waitsApproval(task) ? "hot" : ""}>{task.declined ? "거절" : waitsApproval(task) ? "승인 필요" : task.state === "pending" && task.error ? "연결 기다리는 중" : TASK[task.state]}</b></>;
      return <li key={index}>{link ? <a href={link}>{content}</a> : task.chatId && !task.place ? <button type="button" onClick={() => onOpenChat(task.chatId)}>{content}</button> : <div>{content}</div>}</li>;
    })}</ul>}
    {real.length > 0 && <ul className="security-findings" aria-label="찾은 취약점">{real.map(row)}</ul>}
    {!active && unresolved.length > 0 && <button type="button" className="primary assignment-go" disabled={!running || saving} onClick={() => fix(true)}>{chosen.length ? `고른 ${chosen.length}개` : "전부"} 해결될 때까지 고치기</button>}
    {!active && chosen.length > 0 && <button type="button" className="chat-detail-more" disabled={!running || saving} onClick={() => fix(false)}>한 번만 고치고 확인하기</button>}
    {!active && unresolved.length > 0 && !recheck && <button type="button" className="chat-detail-more" disabled={saving} onClick={() => void openRecheck()}>{loadingCodes ? "브랜치를 불러오는 중…" : "이미 고쳤으면 다시 확인만 하기"}</button>}
    {!active && unresolved.length > 0 && recheck && <div className="security-recheck">
      <label>확인할 코드<select value={recheck.code} onChange={(event) => setRecheck({ ...recheck, code: event.target.value })}><CodeOptions codes={recheck.codes} /></select></label>
      <ScanFiles files={files} />
      <button type="button" className="primary" disabled={saving || !files} onClick={() => void send("/retest", { method: "POST", body: JSON.stringify({ code: recheck.code, files: files?.chosen ?? [], ...(chosen.length ? { ids: chosen } : {}) }) })}>{chosen.length || unresolved.length}개 다시 확인</button>
    </div>}
    {rejected.length > 0 && <details><summary>문제가 아니라고 본 것 {rejected.length}개</summary><ul className="security-findings">{rejected.map(row)}</ul></details>}
    {scan && scan.notes.length > 0 && <details><summary>검사한 범위</summary><p className="goal-panel-text">{[scan.overview, ...scan.notes].filter(Boolean).join("\n\n")}</p></details>}
    {!active && <button type="button" className="chat-detail-more" onClick={() => { setError(""); setOpen(true); }}>{scan ? "다시 검사하기" : "검사 시작하기"}</button>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {open && <SecurityScanDialog chatId={chatId} code={scan?.settings?.code ?? ""} providers={providers} onClose={() => setOpen(false)} onStarted={(next) => { setChosen([]); setScan(next); }} />}
  </section>;
}
