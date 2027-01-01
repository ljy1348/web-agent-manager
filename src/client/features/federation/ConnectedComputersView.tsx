import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { usageAccountLabel, formatUsageResetAt, usageWindows, usageWindowText } from "../../lib/format";
import { t } from "../../lib/i18n";
import { ApprovalCard } from "../../components/ApprovalCard";
import { needsAnswer } from "../../lib/approvals";
import type { Json, Tab } from "../../types";
import { canManage, type ConnectionAccess } from "../../../shared/computer-status";
import { computerAddressLabel, type ConnectedComputer } from "./FederationSettingsCard";
import { ComputerManageView } from "./ComputerManageView";
import type { RestoredBackup } from "../../lib/backup-restore";
import { ComputerStatusPanel } from "./ComputerStatusPanel";
import { useDialogHistory } from "../../lib/dialog-history";
import { MAIN_COMPUTER } from "../../use-other-computer-chats";

export interface ComputerWorkspaceLaunch {
  tab?: Tab;
  projectId?: number | null;
  openProjectDialog?: boolean;
}

interface NodeSnapshot {
  online: boolean;
  loading: boolean;
  error: string;
  projects: Json[];
  approvals: Json[];
  usage: Json[];
  providers: Json[];
}

// 연결된 각 WAM 컴퓨터의 상태·사용량·대기 승인·프로젝트를 한눈에 보여주고, 클릭 시 기존 메인 워크스페이스로 바로 연다.
export function ConnectedComputersView({
  nodes,
  onOpenWorkspace,
  onOpenChat,
  onRestoreBackup,
  focus,
  onFocused,
  onAccess,
}: {
  nodes: ConnectedComputer[];
  onOpenWorkspace: (nodeId: string | null, options?: ComputerWorkspaceLaunch) => void;
  // messageId는 검색에서 고른 글이다. 그 자리로 이동한다.
  onOpenChat: (nodeId: string | null, chatId: number, messageId?: string | null) => void;
  // 검색에서 고른 백업을 그 컴퓨터에 되돌린다.
  onRestoreBackup: (nodeId: string | null, id: string) => Promise<RestoredBackup>;
  focus: string | null;
  onFocused: () => void;
  onAccess?: (computers: Array<{ id: string; access: ConnectionAccess }>) => void;
}): React.ReactElement {
  const [snapshots, setSnapshots] = useState<Record<string, NodeSnapshot>>({});
  const [statusRevision, setStatusRevision] = useState(0);
  // 관리 화면을 연 컴퓨터. 뒤로가기로 목록에 돌아온다(#299).
  const [managed, setManaged] = useState<{ id: string | null } | null>(null);
  const closeManaged = useDialogHistory(managed !== null, () => setManaged(null), "computer-manage");

  async function refreshNode(nodeId: string): Promise<void> {
    setSnapshots((current) => ({
      ...current,
      [nodeId]: {
        online: current[nodeId]?.online ?? false,
        loading: true,
        error: "",
        projects: current[nodeId]?.projects ?? [],
        approvals: current[nodeId]?.approvals ?? [],
        usage: current[nodeId]?.usage ?? [],
        providers: current[nodeId]?.providers ?? [],
      },
    }));
    const call = (path: string): Promise<any> => api(`/federation/nodes/${encodeURIComponent(nodeId)}/api${path}`);
    try {
      const [projectData, approvalData, usageData, providerData] = await Promise.all([
        call("/projects"),
        call("/approvals"),
        call("/usage"),
        call("/providers"),
      ]);
      setSnapshots((current) => ({
        ...current,
        [nodeId]: {
          online: true,
          loading: false,
          error: "",
          projects: projectData.projects || [],
          approvals: approvalData.approvals || [],
          usage: usageData.usage || [],
          providers: providerData.providers || [],
        },
      }));
    } catch (caught: any) {
      setSnapshots((current) => ({
        ...current,
        [nodeId]: {
          online: false,
          loading: false,
          error: caught?.message || t("원격 WAM에 연결하지 못했습니다."),
          projects: [],
          approvals: [],
          usage: [],
          providers: [],
        },
      }));
    }
  }

  function refreshAll(): void {
    for (const node of nodes.filter(canManage)) void refreshNode(node.id);
  }

  useEffect(() => {
    refreshAll();
    const timer = window.setInterval(refreshAll, 30_000);
    return () => window.clearInterval(timer);
  }, [nodes.filter(canManage).map((node) => node.id).join(",")]);

  async function decide(nodeId: string, approvalId: string, decision: string, answer?: string): Promise<void> {
    await api(`/federation/nodes/${encodeURIComponent(nodeId)}/api/approvals/${approvalId}/decision`, {
      method: "POST",
      body: JSON.stringify({ decision, answer }),
    });
    await refreshNode(nodeId);
  }

  const providerLabel = (providers: Json[], id: string): string => {
    const found = providers.find((item) => item.id === id);
    return String(found?.label || found?.name || id);
  };

  const managedNode = managed && nodes.find((node) => node.id === managed.id && canManage(node));
  if (managed && (managed.id === null || managedNode)) return <ComputerManageView key={managed.id ?? ""} nodeId={managed.id} name={managedNode?.name ?? MAIN_COMPUTER} onBack={() => closeManaged()}
    onOpenChat={(chatId, messageId) => closeManaged(() => onOpenChat(managed.id, chatId, messageId))} onRestoreBackup={(id) => onRestoreBackup(managed.id, id)} onOpenWorkspace={(options) => closeManaged(() => onOpenWorkspace(managed.id, options))} />;

  return <section className="content-grid federation-page">
    <div className="federation-head">
      <div className="federation-head-title">
        <h2>{t("컴퓨터||탭")}</h2>
        <p className="muted">{t("프로젝트를 고르면 그 컴퓨터의 채팅·파일·GitHub·지침·도구를 바로 엽니다. 상태와 설정은 관리에서 봅니다.")}</p>
      </div>
      <div className="federation-toolbar">
        <button type="button" onClick={() => setManaged({ id: null })}>{t("메인 관리")}</button>
        <button type="button" onClick={() => { refreshAll(); setStatusRevision((current) => current + 1); }}>{t("전체 새로고침")}</button>
      </div>
    </div>
    <ComputerStatusPanel revision={statusRevision} focus={focus} onFocused={onFocused} onAccess={onAccess} onOpenChat={onOpenChat} />
    <div className="federation-cards-grid">
      {nodes.map((node) => {
        if (!canManage(node)) return <article className="card federation-computer-card" key={node.id}>
          <div className="federation-card-head"><div>
            <div className="federation-card-title-row"><h3>{node.name}</h3><span className="settings-status">{t("보기만")}</span></div>
            <small className="federation-node-url">{computerAddressLabel(node)}</small>
          </div></div>
          <p className="muted">{t("상태는 위의 전체 현황에서 봅니다. 채팅과 파일까지 다루려면 그 컴퓨터의 설정 → 컴퓨터 연결에서 권한을 바꾸세요.")}</p>
        </article>;
        const snapshot = snapshots[node.id];
        const pendingApprovals = (snapshot?.approvals ?? []).filter((item) => needsAnswer(item) || !item.status);
        return <article className="card federation-computer-card" key={node.id}>
          <div className="federation-card-head">
            <div>
              <div className="federation-card-title-row">
                <h3>{node.name}</h3>
                <span className={`settings-status ${snapshot?.online ? "ready" : ""}`}>
                  {snapshot?.loading ? t("확인 중") : snapshot?.online ? t("연결됨") : t("오프라인")}
                </span>
              </div>
              <small className="federation-node-url">{computerAddressLabel(node)}</small>
            </div>
            <div className="federation-card-actions">
              <button type="button" className="primary" disabled={!snapshot?.online} onClick={() => onOpenWorkspace(node.id, { tab: "chat" })}>{t("워크스페이스 열기")}</button>
              <button type="button" onClick={() => setManaged({ id: node.id })}>{t("관리")}</button>
              <button type="button" disabled={!snapshot?.online} onClick={() => onOpenWorkspace(node.id, { tab: "chat", openProjectDialog: true })}>{t("+ 프로젝트")}</button>
              <button type="button" onClick={() => void refreshNode(node.id)}>{t("새로고침")}</button>
            </div>
          </div>

          {snapshot?.error && <div className="global-error" role="alert">{snapshot.error}</div>}

          {pendingApprovals.length > 0 && <div className="federation-card-section">
            <strong>{t("대기 중인 권한 요청 ({count})", { count: pendingApprovals.length })}</strong>
            <div className="federation-approvals-list">
              {pendingApprovals.map((item) => (
                <ApprovalCard key={item.id} item={item} decide={(id, decision, answer) => decide(node.id, id, decision, answer)} />
              ))}
            </div>
          </div>}

          {snapshot?.online && <div className="federation-card-section">
            <strong>{t("프로젝트 ({count})", { count: snapshot.projects.length })}</strong>
            {snapshot.projects.length === 0
              ? <p className="muted">{t("등록된 프로젝트가 없습니다. `+ 프로젝트`로 원격 컴퓨터에 바로 추가할 수 있습니다.")}</p>
              : <div className="federation-project-chips">
                  {snapshot.projects.map((proj) => (
                    <button
                      type="button"
                      key={proj.id}
                      className="federation-project-chip"
                      title={proj.path || proj.name}
                      onClick={() => onOpenWorkspace(node.id, { projectId: Number(proj.id), tab: "chat" })}
                    >
                      <b>{proj.name}</b>
                      <small>{proj.chat_count ? t("채팅 {count}", { count: proj.chat_count }) : t("열기")}</small>
                    </button>
                  ))}
                </div>}
          </div>}

          {snapshot?.online && snapshot.usage.length > 0 && <div className="federation-card-section federation-usage">
            <strong>{t("사용량")}</strong>
            <div>
              {snapshot.usage.map((item) => (
                <div key={`${item.provider}:${item.account_id}`}>
                  <b>{[providerLabel(snapshot.providers, item.provider), usageAccountLabel(snapshot.usage, item)].filter(Boolean).join(" · ")}</b>
                  {usageWindows(item).map((window) => (
                    <span key={window.id}>
                      {usageWindowText(window.label || window.id)} {window.usedPercent}%
                      {window.resetAt ? ` · ${t("초기화 {time}", { time: formatUsageResetAt(window.resetAt) })}` : ""}
                    </span>
                  ))}
                </div>
              ))}
            </div>
          </div>}
        </article>;
      })}
    </div>
  </section>;
}
