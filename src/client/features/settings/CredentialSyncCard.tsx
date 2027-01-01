import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import { AuthTerminal } from "../terminal/AuthTerminal";
import { createWebSocketConnectionManager } from "../../lib/websocket-connection-manager";
import type { Provider } from "../../../shared/providers";
import "./provider-settings-card.css";
import { t } from "../../lib/i18n";

type CredentialProvider = Provider | "github";
interface AuthStatus { provider: CredentialProvider; accountId: number | null; key: string; installed: boolean; authenticated: boolean; running: boolean }

const rows = (): Array<{ provider: CredentialProvider; label: string; copyable: boolean; note: string }> => [
  { provider: "github", label: "GitHub (gh)", copyable: true, note: t("토큰이 자동 교체되지 않아 복사해도 안전합니다.") },
  { provider: "codex", label: "Codex", copyable: true, note: t("Codex 공식 안내대로 auth.json을 복사합니다.") },
  { provider: "claude", label: "Claude", copyable: false, note: t("토큰이 갱신 때 교체될 수 있어 복사하지 않습니다. 원격 로그인으로 대상 컴퓨터가 자기 토큰을 갖게 합니다.") },
  { provider: "grok", label: "Grok", copyable: false, note: t("원격 로그인만 지원합니다.") },
  { provider: "antigravity", label: "Antigravity", copyable: false, note: t("원격 로그인만 지원합니다.") },
];

// 기본 계정 상태만 본다. 추가 계정 슬롯은 각 컴퓨터의 CLI 계정 화면에서 관리한다.
function defaultStatus(list: AuthStatus[] | undefined, provider: CredentialProvider): AuthStatus | undefined {
  return list?.find((item) => item.provider === provider && item.accountId == null);
}

function statusLabel(status: AuthStatus | undefined): { text: string; ready: boolean } {
  if (!status) return { text: t("확인 불가"), ready: false };
  if (!status.installed) return { text: t("CLI 없음"), ready: false };
  return status.authenticated ? { text: t("로그인됨"), ready: true } : { text: t("로그인 필요"), ready: false };
}

// gh·Codex 인증을 연결 컴퓨터에 복사하고, Claude 등은 대상 컴퓨터의 로그인 터미널을 원격으로 띄우는 카드(#138).
export function CredentialSyncCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [refreshed, setRefreshed] = useState(0);
  const node = nodes.find((item) => item.id === nodeId);
  useEffect(() => { if (!nodes.some((item) => item.id === nodeId)) setNodeId(nodes[0]?.id ?? ""); }, [nodes, nodeId]);

  return <article className="card provider-settings-card credential-sync-card">
    <div className="card-top"><span>{t("인증 동기화")}</span></div>
    <p className="muted">{t("연결 컴퓨터의 CLI 로그인을 맞춥니다. 로그인 값은 WAM 서버끼리만 전달되고 화면·기록에 남지 않습니다. 기본 계정만 대상이며, 추가 계정 슬롯은 각 컴퓨터에서 로그인하세요.")}</p>
    {nodes.length > 0 && !/^https:|\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(node?.base_url ?? "https:") && <p className="project-transfer-warning credential-sync-http">{t("⚠ {computer}은(는) 암호화되지 않은 HTTP 주소로 연결되어 있습니다. 신뢰할 수 있는 네트워크에서만 복사하세요.", { computer: node?.name ?? "" })}</p>}
    <div className="server-log-filters">
      <label>{t("대상 컴퓨터")}<select value={nodeId} onChange={(event) => setNodeId(event.target.value)}>
        {nodes.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <div className="slack-settings-actions"><button type="button" onClick={() => setRefreshed((count) => count + 1)}>{t("상태 새로고침")}</button></div>
    </div>
    <NodeCredentials key={nodeId} nodeId={nodeId} nodeName={node?.name ?? t("대상 컴퓨터")} refreshed={refreshed} />
  </article>;
}

// 고른 컴퓨터 하나의 로그인 상태와 원격 로그인. 컴퓨터를 바꾸면 새로 그려, 앞 컴퓨터의 상태와 늦은 응답이 섞이지 않는다.
function NodeCredentials({ nodeId, nodeName, refreshed }: { nodeId: string; nodeName: string; refreshed: number }): React.ReactElement {
  const [local, setLocal] = useState<AuthStatus[]>();
  const [remote, setRemote] = useState<AuthStatus[]>();
  const [remoteError, setRemoteError] = useState("");
  const [loginProvider, setLoginProvider] = useState<CredentialProvider | null>(null);
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  const load = useCallback(async (): Promise<void> => {
    void api("/cli-auth").then((data) => setLocal(data?.providers)).catch(() => setLocal(undefined));
    if (!nodeId) return;
    try {
      const data = await api(`/federation/nodes/${encodeURIComponent(nodeId)}/api/cli-auth`);
      if (!Array.isArray(data?.providers)) throw new Error(t("인증 동기화를 지원하지 않는 WAM 버전입니다."));
      setRemote(data.providers); setRemoteError("");
    } catch (error: any) { setRemote(undefined); setRemoteError(error?.message || t("대상 컴퓨터의 로그인 상태를 불러오지 못했습니다.")); }
  }, [nodeId]);
  useEffect(() => { void load(); }, [load, refreshed]);

  // 원격 로그인 중에만 대상 컴퓨터의 실시간 연결을 이 WAM을 거쳐 연다. 로그인이 끝나면 상태를 다시 읽는다.
  useEffect(() => {
    if (!loginProvider || !nodeId) return;
    const manager = createWebSocketConnectionManager({
      createSocket: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?node=${encodeURIComponent(nodeId)}`),
      connectTimeoutMs: 15_000,
      reconnectDelayMs: 2_000,
      onOpen: (current) => setSocket(current as WebSocket),
      onSocketCleared: () => setSocket(null),
      onUnexpectedClose: (scheduleReconnect) => scheduleReconnect(),
      onMessage: (current, event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === "ping") (current as WebSocket).send(JSON.stringify({ type: "pong" }));
          if (message.type === "cli_auth_changed") void load();
        } catch { /* 터미널 데이터는 AuthTerminal이 따로 받는다. */ }
      },
    });
    manager.connect();
    return () => { manager.dispose(); setSocket(null); };
  }, [loginProvider, nodeId, load]);

  async function copy(provider: CredentialProvider, label: string): Promise<void> {
    if (!window.confirm(t("이 WAM의 {name} 로그인 정보를 {computer}에 복사할까요?\n{computer}의 기존 로그인 파일은 백업된 뒤 교체됩니다. 로그인 값은 화면이나 기록에 표시되지 않습니다.", { name: label, computer: nodeName }))) return;
    setBusy(true); setStatus("");
    try {
      const data = await api(`/federation/nodes/${encodeURIComponent(nodeId)}/credentials/${provider}/sync`, { method: "POST" });
      await load();
      setStatus(`${t("{computer}에 {name} 로그인 정보를 복사했습니다.", { computer: nodeName, name: label })}${data.backedUp ? ` ${t("기존 파일은 백업했습니다.")}` : ""}`);
    } catch (error: any) { setStatus(error?.message || t("복사하지 못했습니다.")); }
    finally { setBusy(false); }
  }

  async function remoteLogin(provider: CredentialProvider): Promise<void> {
    setBusy(true); setStatus("");
    try {
      await api(`/federation/nodes/${encodeURIComponent(nodeId)}/api/cli-auth/${provider}/start`, { method: "POST", body: JSON.stringify({ accountId: null }) });
      setLoginProvider(provider);
      await load();
    } catch (error: any) { setStatus(error?.message || t("원격 로그인을 시작하지 못했습니다.")); }
    finally { setBusy(false); }
  }

  async function stopLogin(): Promise<void> {
    if (!loginProvider) return;
    // 진행 중인 로그인을 끊는 동작이라 실행 중이면 한 번 더 확인한다.
    if (defaultStatus(remote, loginProvider)?.running && !window.confirm(t("진행 중인 원격 로그인을 중단할까요?"))) return;
    await api(`/federation/nodes/${encodeURIComponent(nodeId)}/api/cli-auth/${loginProvider}/stop`, { method: "POST", body: JSON.stringify({ accountId: null }) }).catch(() => undefined);
    setLoginProvider(null);
    void load();
  }

  return <>
    {remoteError && <p className="server-log-status" role="alert">{remoteError}</p>}
    <div className="provider-settings-backups">
      {rows().map((row) => {
        const mine = statusLabel(defaultStatus(local, row.provider));
        const theirs = statusLabel(defaultStatus(remote, row.provider));
        return <div className="session-security-row" key={row.provider}>
          <span><strong>{row.label}</strong><small>{t("이 WAM")}: <b className={mine.ready ? "credential-ready" : ""}>{mine.text}</b> · {nodeName}: <b className={theirs.ready ? "credential-ready" : ""}>{theirs.text}</b></small><small>{row.note}</small></span>
          <span className="provider-settings-row-actions">
            {row.copyable && <button type="button" disabled={busy || !mine.ready || !remote} onClick={() => void copy(row.provider, row.label)}>{t("복사해서 보내기")}</button>}
            <button type="button" disabled={busy || !remote || loginProvider !== null} onClick={() => void remoteLogin(row.provider)}>{t("원격 로그인")}</button>
          </span>
        </div>;
      })}
    </div>
    {loginProvider && <div className="provider-settings-backups credential-remote-login">
      <strong>{t("{computer}에서 {name} 로그인 중 — 아래 안내대로 진행하세요", { computer: nodeName, name: rows().find((row) => row.provider === loginProvider)?.label ?? "" })}</strong>
      <AuthTerminal provider={defaultStatus(remote, loginProvider)?.key ?? loginProvider} socket={socket} />
      <div className="slack-settings-actions"><button type="button" onClick={() => void stopLogin()}>{defaultStatus(remote, loginProvider)?.running ? t("로그인 중단") : t("로그인 터미널 닫기")}</button></div>
    </div>}
    {status && <p className="attachment-status provider-settings-status" aria-live="polite">{status}</p>}
  </>;
}
