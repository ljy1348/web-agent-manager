import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { memoryUsedPercent, parseSystemSummary, type SystemSummary } from "../../../shared/computer-status";
import { ChatSearchDialog } from "../../components/ChatSearchDialog";
import { ComputerScopeProvider, useComputerApi } from "../../computer-scope";
import { bytes } from "../../lib/format";
import type { Json, Tab } from "../../types";
import { CliVersions } from "../overview/CliVersions";
import { ProcessTable } from "../overview/ProcessTable";
import { TokenUsageSection } from "../overview/TokenUsageSection";
import { UsageList } from "../overview/UsageList";
import { ServerLogCard } from "../settings/ServerLogCard";
import { WatchPanel } from "../watch/WatchPanel";
import { COMPUTER_SETTINGS, FullBackupCard, sessionTime } from "../settings/SettingsView";
import "./computer-manage.css";

type Section = "status" | "usage" | "terminals" | "logs" | "settings" | "data" | "watches";
const SECTIONS: Array<[Section, string]> = [["status", "상태"], ["usage", "사용량"], ["terminals", "터미널"], ["logs", "로그"], ["settings", "설정"], ["data", "데이터"], ["watches", "사이트·백업"]];
const STATUS_REFRESH_MS = 10_000;
const SCREEN_REFRESH_MS = 3_000;
const FOLDER_LABELS: Record<string, string> = { logs: "로그", "session-backups": "채팅 백업", "full-backups": "전체 백업", "browser-profiles": "브라우저 로그인" };

interface ComputerManageViewProps {
  nodeId: string | null;
  name: string;
  onBack(): void;
  onOpenChat(chatId: number): void;
  onOpenWorkspace(options: { tab?: Tab; projectId?: number | null }): void;
}

// 화면을 보는 동안 정한 간격으로 다시 읽고, 실패하면 이유를 돌려준다.
function useComputerData<T>(path: string, refreshMs: number | null): { data: T | null; error: string; reload(): void } {
  const api = useComputerApi();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let loading = false;
    const load = (): void => {
      if (loading || document.visibilityState !== "visible") return;
      loading = true;
      void api(path).then((value) => { if (active) { setData(value); setError(""); } })
        .catch((caught: any) => { if (active) setError(caught?.message || "불러오지 못했습니다."); })
        .finally(() => { loading = false; });
    };
    load();
    const timer = refreshMs === null ? undefined : window.setInterval(load, refreshMs);
    // 뒤에서 열린 탭은 처음 읽기를 건너뛰므로 돌아왔을 때 읽는다.
    document.addEventListener("visibilitychange", load);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [api, path, refreshMs, revision]);
  return { data, error, reload: useCallback(() => setRevision((current) => current + 1), []) };
}

// CPU·메모리·디스크, CLI 버전, 실행 중인 프로세스
function StatusSection(): React.ReactElement {
  const summary = useComputerData<SystemSummary>("/system/summary", STATUS_REFRESH_MS);
  const system = useComputerData<Json>("/system", STATUS_REFRESH_MS);
  const runtime = useComputerData<Json>("/runtime", null);
  const providers = useComputerData<{ providers?: Json[] }>("/providers", null);
  // 옛 버전이 보낸 값도 현황 카드와 같은 기준으로 거른다(#344).
  const data = useMemo(() => summary.data && parseSystemSummary(summary.data), [summary.data]);
  const memory = data && memoryUsedPercent(data.memory);
  const error = summary.error || system.error;
  return <>
    {error && <p className="error-text" role="alert">{error}</p>}
    {data && <dl className="dash-facts computer-manage-facts">
      <div><dt>CPU</dt><dd>{data.cpu.percent === null ? "확인 중" : `${Math.round(data.cpu.percent)}%`} · {Math.round(data.cpu.cores * 10) / 10}코어</dd></div>
      <div><dt>메모리</dt><dd>{memory === null ? "확인 중" : `${Math.round(memory)}%`} · {bytes(data.memory.available)} 남음</dd></div>
      {data.disks.map((disk) => <div key={disk.mount}><dt>디스크 {disk.mount}</dt><dd>{Math.round(disk.usePercent)}% · {bytes(disk.size - disk.used)} 남음</dd></div>)}
      <div><dt>WAM</dt><dd>{[data.version && `v${data.version}`, data.platform].filter(Boolean).join(" · ")}</dd></div>
    </dl>}
    <div className="dash"><CliVersions runtime={runtime.data} providers={providers.data?.providers ?? []} admin refresh={runtime.reload} /><ProcessTable processes={system.data?.latest?.processes ?? []} admin /></div>
  </>;
}

// 사용 한도와 토큰 사용 내역. 다시 조회와 초기화권도 그 컴퓨터에 보낸다(#311).
function UsageSection(): React.ReactElement {
  const usage = useComputerData<{ usage?: Json[] }>("/usage", STATUS_REFRESH_MS);
  const providers = useComputerData<{ providers?: Json[] }>("/providers", null);
  const error = usage.error || providers.error;
  return <div className="dash">
    {error && <p className="error-text" role="alert">{error}</p>}
    <section className="dash-section dash-usage"><h3>사용 한도</h3>
      <UsageList usage={usage.data?.usage ?? []} providers={providers.data?.providers ?? []} admin refresh={usage.reload} />
      {usage.data && !usage.data.usage?.length && <p className="muted">조회한 사용량이 없습니다.</p>}
    </section>
    <TokenUsageSection />
  </div>;
}

// 터미널에 지금 보이는 글자를 몇 초마다 다시 읽는다.
function TerminalScreen({ chatId }: { chatId: number }): React.ReactElement {
  const { data, error } = useComputerData<{ screen: string }>(`/chats/${chatId}/terminal-screen`, SCREEN_REFRESH_MS);
  if (error) return <p className="muted">{error}</p>;
  return <pre className="computer-terminal-screen" aria-label="터미널 화면">{data ? data.screen.replace(/\s+$/, "") || "빈 화면입니다." : "불러오는 중…"}</pre>;
}

// 지금 열려 있는 채팅 터미널과 그 화면
function TerminalSection({ onOpenChat }: { onOpenChat(chatId: number): void }): React.ReactElement {
  const api = useComputerApi();
  const { data, error, reload } = useComputerData<{ chats: Json[] }>("/chats?scope=active", STATUS_REFRESH_MS);
  const [opened, setOpened] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  const chats = (data?.chats ?? []).filter((chat) => ["starting", "running", "resuming", "stopping"].includes(chat.status));

  // 진행 중인 작업도 함께 끝나므로 먼저 묻는다.
  async function stop(chat: Json): Promise<void> {
    if (!window.confirm(`"${chat.title}" 채팅의 터미널을 종료할까요?\n\n진행 중인 작업도 함께 끝납니다.`)) return;
    setStatus("");
    try { await api(`/chats/${chat.id}/stop`, { method: "POST" }); reload(); } catch (caught: any) { setStatus(caught?.message || "종료하지 못했습니다."); }
  }

  return <>
    {(error || status) && <p className="error-text" role="alert">{error || status}</p>}
    {data && !chats.length && <p className="muted">열려 있는 터미널이 없습니다.</p>}
    <ul className="computer-manage-list">{chats.map((chat) => <li key={chat.id}>
      <div className="computer-manage-row">
        <span><b>{chat.title}</b><small>{[chat.provider, chat.project_name, chat.busy ? "작업 중" : "대기 중"].filter(Boolean).join(" · ")}</small></span>
        <div>
          <button type="button" aria-expanded={opened === chat.id} onClick={() => setOpened(opened === chat.id ? null : chat.id)}>{opened === chat.id ? "화면 접기" : "화면 보기"}</button>
          <button type="button" onClick={() => onOpenChat(Number(chat.id))}>채팅 열기</button>
          <button type="button" className="danger" onClick={() => void stop(chat)}>종료</button>
        </div>
      </div>
      {opened === chat.id && <TerminalScreen chatId={Number(chat.id)} />}
    </li>)}</ul>
  </>;
}

// 그 컴퓨터에 저장된 설정을 하나씩 열어 고친다.
function SettingsSection({ onOpenWorkspace }: { onOpenWorkspace: ComputerManageViewProps["onOpenWorkspace"] }): React.ReactElement {
  const [selected, setSelected] = useState(COMPUTER_SETTINGS[0].id);
  const item = COMPUTER_SETTINGS.find((entry) => entry.id === selected)!;
  return <div className="computer-manage-settings">
    <label className="computer-scope-picker"><span>설정 항목</span><select value={selected} onChange={(event) => setSelected(event.target.value)}>
      {COMPUTER_SETTINGS.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
    </select></label>
    <div className="settings-page"><div className="settings-detail"><React.Fragment key={selected}>{item.render()}</React.Fragment></div></div>
    <div className="computer-manage-links"><span>프로젝트마다 다른 것은 그 컴퓨터의 화면에서 엽니다.</span>
      <button type="button" onClick={() => onOpenWorkspace({ tab: "instructions" })}>지침</button>
      <button type="button" onClick={() => onOpenWorkspace({ tab: "tools" })}>도구</button>
    </div>
  </div>;
}

// 감사 기록의 내용을 한 줄로 줄인다.
function auditDetail(value: unknown): string {
  if (typeof value !== "string") return "";
  try { return Object.entries(JSON.parse(value) as Json).map(([key, item]) => `${key}: ${typeof item === "string" ? item : JSON.stringify(item)}`).join(" · "); } catch { return value; }
}

// 누가 언제 무엇을 바꿨는지 찾아본다.
function AuditLog(): React.ReactElement {
  const api = useComputerApi();
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState("");
  const [logs, setLogs] = useState<Json[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async (before?: number): Promise<void> => {
    try {
      const data = await api(`/admin/audit-logs?q=${encodeURIComponent(applied)}${before ? `&before=${before}` : ""}`);
      setLogs((current) => before ? [...current, ...data.logs] : data.logs);
      setHasMore(Boolean(data.hasMore));
      setError("");
    } catch (caught: any) { setError(caught?.message || "감사 기록을 불러오지 못했습니다."); }
  }, [api, applied]);
  useEffect(() => { void load(); }, [load]);
  return <section className="computer-manage-block"><h3>감사 기록</h3>
    <form className="computer-manage-search" onSubmit={(event) => { event.preventDefault(); setApplied(search.trim()); }}>
      <input type="search" aria-label="감사 기록에서 찾을 말" placeholder="동작, 사용자, 경로" value={search} onChange={(event) => setSearch(event.target.value)} />
      <button type="submit">찾기</button>
    </form>
    {error && <p className="error-text" role="alert">{error}</p>}
    {!error && !logs.length && <p className="muted">기록이 없습니다.</p>}
    <ul className="computer-manage-list computer-audit">{logs.map((log) => <li key={log.id}>
      <span><b>{log.action}</b><small>{[sessionTime(log.created_at), log.username, log.target_id && `${log.target_type} ${log.target_id}`].filter(Boolean).join(" · ")}</small></span>
      {log.details && <code>{auditDetail(log.details)}</code>}
    </li>)}</ul>
    {hasMore && <button type="button" onClick={() => void load(Number(logs.at(-1)?.id))}>더 보기</button>}
  </section>;
}

// 저장된 자료의 양, 프로젝트, 대화 검색, 감사 기록, 백업
function DataSection({ onOpenChat, onOpenWorkspace }: Pick<ComputerManageViewProps, "onOpenChat" | "onOpenWorkspace">): React.ReactElement {
  const summary = useComputerData<Json>("/admin/data-summary", null);
  const projects = useComputerData<{ projects: Json[] }>("/projects", null);
  const [searching, setSearching] = useState(false);
  return <>
    <div className="computer-manage-links"><button type="button" onClick={() => setSearching(true)}><Search size={16} aria-hidden="true" />대화 내용에서 찾기</button></div>
    {searching && <ChatSearchDialog project={null} providerLabel={(provider) => provider} onClose={() => setSearching(false)} onOpen={(chatId) => onOpenChat(chatId)} />}
    {summary.error && <p className="error-text" role="alert">{summary.error}</p>}
    {summary.data && <dl className="dash-facts computer-manage-facts">
      <div><dt>프로젝트</dt><dd>{summary.data.counts.projects}개</dd></div>
      <div><dt>채팅</dt><dd>{Number(summary.data.counts.chats).toLocaleString()}개</dd></div>
      <div><dt>데이터베이스</dt><dd>{bytes(summary.data.databaseBytes)}</dd></div>
      {summary.data.folders.map((folder: Json) => <div key={folder.name}><dt>{FOLDER_LABELS[folder.name] ?? folder.name}</dt><dd>{bytes(folder.bytes)}{folder.partial ? " 이상" : ""}</dd></div>)}
    </dl>}
    <section className="computer-manage-block"><h3>프로젝트</h3>
      {projects.error && <p className="error-text" role="alert">{projects.error}</p>}
      <ul className="computer-manage-list">{(projects.data?.projects ?? []).map((project) => <li key={project.id}><div className="computer-manage-row">
        <span><b>{project.name}</b><small>{[project.path, project.chat_count ? `채팅 ${project.chat_count}개` : ""].filter(Boolean).join(" · ")}</small></span>
        <div><button type="button" onClick={() => onOpenWorkspace({ tab: "files", projectId: Number(project.id) })}>파일</button><button type="button" onClick={() => onOpenWorkspace({ tab: "chat", projectId: Number(project.id) })}>채팅</button></div>
      </div></li>)}</ul>
    </section>
    <AuditLog />
    <div className="settings-page"><div className="settings-detail"><FullBackupCard /></div></div>
  </>;
}

// 메인에서 컴퓨터 한 대의 상태·터미널·로그·설정·데이터를 보고 관리한다(#299). 보고 있던 컴퓨터는 바뀌지 않는다.
export function ComputerManageView({ nodeId, name, onBack, onOpenChat, onOpenWorkspace }: ComputerManageViewProps): React.ReactElement {
  const [section, setSection] = useState<Section>("status");
  return <ComputerScopeProvider value={nodeId}><section className="content-grid federation-page computer-manage" aria-label={`${name} 관리`}>
    <div className="federation-head"><div className="federation-head-title">
      <button type="button" className="computer-manage-back" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />모든 컴퓨터</button>
      <h2>{name}</h2>
    </div></div>
    <div className="git-tabs" role="tablist" aria-label="관리 항목">{SECTIONS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={section === id} className={section === id ? "active" : ""} onClick={() => setSection(id)}>{label}</button>)}</div>
    <div className="computer-manage-body" role="tabpanel" aria-label={SECTIONS.find(([id]) => id === section)![1]}>
      {section === "status" && <StatusSection />}
      {section === "usage" && <UsageSection />}
      {section === "terminals" && <TerminalSection onOpenChat={onOpenChat} />}
      {section === "logs" && <ServerLogCard nodes={[]} only={nodeId} />}
      {section === "settings" && <SettingsSection onOpenWorkspace={onOpenWorkspace} />}
      {section === "watches" && <WatchPanel onOpenChat={(_nodeId, chatId) => onOpenChat(chatId)} />}
      {section === "data" && <DataSection onOpenChat={onOpenChat} onOpenWorkspace={onOpenWorkspace} />}
    </div>
  </section></ComputerScopeProvider>;
}
