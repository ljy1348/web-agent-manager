import React, { useMemo, useState } from "react";
import { useComputerApi } from "../../computer-scope";
import { bytes } from "../../lib/format";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

// 프로세스 표 정렬 키에 맞춰 비교값을 뽑아낸다.
function processSortValue(process: Json, key: string): string | number {
  if (key === "chat") return process.chat ? `${process.chat.projectName} ${process.chat.title}` : "";
  if (key === "name") return process.name;
  return process[key] ?? 0;
}

interface ProcessGroupRow {
  key: string;
  kind: string;
  label: string;
  processes: Json[];
  cpu: number;
  memory: number;
  chatId: number | null;
}

const GROUP_KIND_ORDER: Record<string, number> = { chat: 0, system: 1, other: 2 };
const kindLabel = (kind: string): string => ({ chat: t("채팅"), system: t("시스템"), other: t("기타") } as Record<string, string>)[kind] ?? kind;

// 묶음의 이름. 채팅은 제목 그대로 쓰고, 서버가 한국어로 이름을 붙인 묶음은 고른 언어로 적는다.
function groupLabel(group: Json): string {
  if (group.kind === "system") return t("web-agent-manager 시스템");
  return group.kind === "other" ? t("기타 프로세스 (앱이 띄우지 않음)") : String(group.label);
}

// 같은 채팅에 딸린 tmux·node·claude를 한 줄로 묶고 시스템·기타 묶음도 따로 만든다.
function groupProcesses(processes: Json[], sortKey: string, sortDir: "asc" | "desc"): ProcessGroupRow[] {
  const groups = new Map<string, ProcessGroupRow>();
  for (const process of processes) {
    const group = process.group ?? { kind: "other", key: "other" };
    const row: ProcessGroupRow = groups.get(group.key) ?? { key: group.key, kind: group.kind, label: groupLabel(group), processes: [], cpu: 0, memory: 0, chatId: process.chat?.chatId ?? null };
    row.processes.push(process);
    row.cpu += process.cpu ?? 0;
    row.memory += process.memory ?? 0;
    groups.set(group.key, row);
  }
  const dir = sortDir === "asc" ? 1 : -1;
  const rows = [...groups.values()];
  for (const row of rows) {
    row.processes.sort((a, b) => {
      const av = processSortValue(a, sortKey); const bv = processSortValue(b, sortKey);
      if (typeof av === "string" || typeof bv === "string") return dir * String(av).localeCompare(String(bv));
      return dir * (av - bv);
    });
  }
  // 묶음 자체는 종류(채팅 → 시스템 → 기타) 순으로 두고, 그 안에서만 선택한 정렬 기준을 쓴다.
  rows.sort((a, b) => {
    const kindDiff = (GROUP_KIND_ORDER[a.kind] ?? 9) - (GROUP_KIND_ORDER[b.kind] ?? 9);
    if (kindDiff) return kindDiff;
    if (sortKey === "memory" || sortKey === "cpu") return dir * ((a[sortKey] as number) - (b[sortKey] as number));
    return a.label.localeCompare(b.label);
  });
  return rows;
}

// WAM이 띄운 프로세스를 채팅별로 묶어 보여 주고 관리자가 끌 수 있게 한다. 대시보드와 컴퓨터 관리 화면이 함께 쓴다(#299).
export function ProcessTable({ processes, admin }: { processes: Json[]; admin: boolean }): React.ReactElement {
  const api = useComputerApi();
  const [sortKey, setSortKey] = useState("cpu");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  // 같은 컬럼을 다시 누르면 방향만 뒤집고, 다른 컬럼이면 그 컬럼의 내림차순부터 시작한다.
  function toggleSort(key: string): void {
    if (key === sortKey) setSortDir((current) => current === "asc" ? "desc" : "asc");
    else { setSortKey(key); setSortDir("desc"); }
  }
  function sortIndicator(key: string): string {
    return sortKey === key ? (sortDir === "asc" ? " ▲" : " ▼") : "";
  }
  const processGroups = useMemo(() => groupProcesses(processes, sortKey, sortDir), [processes, sortKey, sortDir]);
  // 묶음은 기본적으로 접어두고 필요한 것만 펼쳐 본다(채팅 하나에 프로세스가 3개씩 붙어 표가 길어지던 문제).
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  function toggleGroup(key: string): void {
    setExpandedGroups((current) => ({ ...current, [key]: !current[key] }));
  }
  const [killingPid, setKillingPid] = useState<number | null>(null);
  const [killingGroup, setKillingGroup] = useState<string | null>(null);
  // 종료·강제 종료 모두 되돌릴 수 없는 조작이라 실행 전 확인을 받는다.
  async function killProcess(pid: number, force: boolean): Promise<void> {
    if (!window.confirm(force ? t("PID {pid} 프로세스를 강제 종료(SIGKILL)할까요?", { pid }) : t("PID {pid} 프로세스를 종료(SIGTERM)할까요?", { pid }))) return;
    setKillingPid(pid);
    try {
      await api(`/system/processes/${pid}/kill`, { method: "POST", body: JSON.stringify({ force }) });
    } catch (error: any) {
      window.alert(error?.message || t("프로세스 종료에 실패했습니다."));
    } finally {
      setKillingPid(null);
    }
  }
  // 묶음에 속한 프로세스를 한 번에 종료한다. 부모를 죽여도 자식은 고아로 살아남는 것을 실측해서(2026-08-06)
  // 부모만 보내지 않고 전부 보낸다. 자식(나중에 생긴 pid)부터 보내 부모가 되살리는 경우를 줄인다.
  async function killGroup(group: ProcessGroupRow, force: boolean): Promise<void> {
    const preview = group.processes.map((process: Json) => `${process.name}(${process.pid})`).join(", ");
    const values = { name: group.label, count: group.processes.length, processes: preview };
    if (!window.confirm(force ? t("\"{name}\" 묶음의 프로세스 {count}개를 강제 종료(SIGKILL)할까요?\n\n{processes}\n\n되돌릴 수 없습니다.", values) : t("\"{name}\" 묶음의 프로세스 {count}개를 종료(SIGTERM)할까요?\n\n{processes}\n\n되돌릴 수 없습니다.", values))) return;
    setKillingGroup(group.key);
    const failures: string[] = [];
    for (const process of [...group.processes].sort((a: Json, b: Json) => b.pid - a.pid)) {
      try {
        await api(`/system/processes/${process.pid}/kill`, { method: "POST", body: JSON.stringify({ force }) });
      } catch (error: any) {
        failures.push(`${process.name}(${process.pid}): ${error?.message || t("실패")}`);
      }
    }
    setKillingGroup(null);
    if (failures.length) window.alert(`${t("일부 프로세스를 종료하지 못했습니다.")}\n\n${failures.join("\n")}`);
  }
  // 채팅 묶음은 PID별 신호 대신 세션 관리자의 정상 터미널 종료 경로를 사용한다.
  async function stopChatTerminal(group: ProcessGroupRow): Promise<void> {
    if (!group.chatId) return;
    if (!window.confirm(t("\"{name}\" 채팅 터미널을 종료할까요?\n\n진행 중인 작업과 리밋 재개 대기도 함께 종료됩니다.", { name: group.label }))) return;
    setKillingGroup(group.key);
    try {
      await api(`/chats/${group.chatId}/stop`, { method: "POST" });
    } catch (error: any) {
      window.alert(error?.message || t("터미널 종료에 실패했습니다."));
    } finally {
      setKillingGroup(null);
    }
  }

  return <article className="dash-section process-card"><h3>{t("에이전트 프로세스")}</h3><div className="table-wrap"><table><thead><tr>
      <th className="sortable" onClick={() => toggleSort("name")}>{t("묶음 / 프로세스")}{sortIndicator("name")}</th>
      <th className="sortable" onClick={() => toggleSort("pid")}>PID{sortIndicator("pid")}</th>
      <th className="sortable" onClick={() => toggleSort("cpu")}>CPU{sortIndicator("cpu")}</th>
      <th className="sortable" onClick={() => toggleSort("memory")}>{t("메모리")}{sortIndicator("memory")}</th>
      {admin && <th>{t("작업||표의 열")}</th>}
    </tr></thead><tbody>
      {processGroups.map((group) => <React.Fragment key={group.key}>
        <tr className={`process-group-row process-group-${group.kind}`}>
          <td>
            <button type="button" className="process-group-toggle" aria-expanded={!!expandedGroups[group.key]} onClick={() => toggleGroup(group.key)}>
              <span className="process-group-caret">{expandedGroups[group.key] ? "▾" : "▸"}</span>
              <span className={`process-group-badge kind-${group.kind}`}>{kindLabel(group.kind)}</span>
              <b>{group.label}</b>
              <span className="process-group-count">{t("{count}개", { count: group.processes.length })}</span>
            </button>
          </td>
          <td className="muted" data-label="PID">-</td>
          <td data-label="CPU">{group.cpu.toFixed(1)}%</td>
          <td data-label={t("메모리")}>{bytes(group.memory)}</td>
          {admin && <td className="process-actions">
            {/* 시스템 묶음에는 서버 본체와 이를 띄운 watch 프로세스가 들어 있어 종료하면 앱이 내려간다. */}
            {group.kind === "system" ? <span className="muted process-protected">{t("앱 구동에 필요")}</span> : group.kind === "chat" ?
              <button disabled={killingGroup === group.key} onClick={() => void stopChatTerminal(group)}>{killingGroup === group.key ? t("종료 중…") : t("터미널 종료")}</button> : <>
              <button disabled={killingGroup === group.key} onClick={() => void killGroup(group, false)}>{killingGroup === group.key ? t("종료 중…") : t("묶음 종료")}</button>
              <button className="danger" disabled={killingGroup === group.key} onClick={() => void killGroup(group, true)}>{t("강제")}</button>
            </>}
          </td>}
        </tr>
        {expandedGroups[group.key] && group.processes.map((process: Json) => <tr key={process.pid} className="process-child-row">
          <td className="process-child-name">{process.name}</td>
          <td data-label="PID">{process.pid}</td><td data-label="CPU">{process.cpu.toFixed(1)}%</td><td data-label={t("메모리")}>{bytes(process.memory)}</td>
          {admin && <td className="process-actions">
            {group.kind === "system" ? <span className="muted process-protected">{t("앱 구동에 필요")}</span> : <>
              <button disabled={killingPid === process.pid} onClick={() => void killProcess(process.pid, false)}>{t("종료||프로세스")}</button>
              <button className="danger" disabled={killingPid === process.pid} onClick={() => void killProcess(process.pid, true)}>{t("강제종료")}</button>
            </>}
          </td>}
        </tr>)}
      </React.Fragment>)}
      {!processGroups.length && <tr><td colSpan={admin ? 5 : 4} className="muted">{t("표시할 프로세스가 없습니다.")}</td></tr>}
    </tbody></table></div></article>;
}
