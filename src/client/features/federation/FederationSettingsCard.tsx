import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { copyText } from "../../lib/clipboard";
import { canManage, type ConnectionAccess } from "../../../shared/computer-status";
import { RemoteUpdate } from "./RemoteUpdate";

export interface ConnectedComputer {
  id: string;
  name: string;
  base_url: string;
  // 공급자 설정 동기화 모드(#136). 옛 서버 응답에는 없을 수 있다.
  settings_mode?: "follow" | "independent";
  // 링크로 연결한 컴퓨터는 주소 없이 그 컴퓨터가 걸어 둔 통로를 쓴다(#167).
  tunnel?: number;
  // 메인 주소를 거치지 않고 두 컴퓨터가 직접 통신하는 중인지.
  direct?: boolean;
  // 그 컴퓨터가 허용한 일. 옛 서버 응답에는 없고 모두 관리할 수 있다(#275).
  access?: ConnectionAccess;
  created_at: string;
  updated_at: string;
}

interface Uplink { id: string; token_id?: string; access?: ConnectionAccess; main_url: string; created_at: string; state: "connecting" | "connected" | "rejected"; error?: string | null; direct?: boolean }

const UPLINK_STATE_LABELS: Record<Uplink["state"], string> = { connecting: "연결하는 중", connected: "연결됨", rejected: "메인에서 연결을 해제함" };

// 컴퓨터 목록에 보일 연결 방법. 링크로 연결한 컴퓨터는 주소가 없다.
export function computerAddressLabel(node: ConnectedComputer): string {
  return node.tunnel ? `링크로 연결 · 암호화${node.direct ? " · 직접 통신 중" : ""}` : node.base_url;
}

// 이 컴퓨터를 연결한 메인이 무엇까지 할 수 있는지 고른다(#275).
function AccessSelect({ value, label, disabled, onChange }: { value: ConnectionAccess; label: string; disabled: boolean; onChange(value: ConnectionAccess): void }): React.ReactElement {
  return <select aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as ConnectionAccess)}>
    <option value="full">모두 관리</option><option value="view">보기만</option>
  </select>;
}

export function FederationSettingsCard({ nodes, refresh }: { nodes: ConnectedComputer[]; refresh(): Promise<void> }): React.ReactElement {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [issuedToken, setIssuedToken] = useState("");
  const [tokens, setTokens] = useState<Array<{ id: string; access?: ConnectionAccess; created_at: string; revoked_at: string | null }>>([]);
  const [link, setLink] = useState<{ link: string; expiresAt: string } | null>(null);
  const [receivedLink, setReceivedLink] = useState("");
  const [ownName, setOwnName] = useState("");
  const [uplinks, setUplinks] = useState<Uplink[]>([]);
  const [access, setAccess] = useState<ConnectionAccess>("full");
  const [tokenAccess, setTokenAccess] = useState<ConnectionAccess>("full");
  const [direct, setDirect] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const loadTokens = (): void => { void api("/federation/agent-tokens").then((data) => setTokens(data.tokens || [])).catch(() => undefined); };
  useEffect(loadTokens, []);
  useEffect(() => { void api("/federation/settings").then((data) => setDirect(data.direct === true)).catch(() => undefined); }, []);
  const loadUplinks = (): void => { void api("/federation/uplinks").then((data) => setUplinks(data.uplinks || [])).catch(() => undefined); };
  useEffect(() => {
    loadUplinks();
    // 링크를 보여 주는 동안에는 상대가 연결했는지, 연결 중일 때는 상태와 직접 통신 여부가 바뀌었는지 확인한다.
    const timer = window.setInterval(() => { if (document.hidden) return; if (link || nodes.some((node) => node.tunnel)) void refresh().catch(() => undefined); if (uplinks.length) loadUplinks(); }, 5_000);
    return () => window.clearInterval(timer);
  }, [link, uplinks.length, nodes.length]);

  // 다른 컴퓨터에 붙여넣을 일회용 링크를 만든다.
  async function createLink(): Promise<void> {
    setBusy(true); setStatus("");
    try { setLink(await api("/federation/pairings", { method: "POST" })); }
    catch (error: any) { setStatus(error?.message || "연결 링크를 만들지 못했습니다."); }
    finally { setBusy(false); }
  }

  // 받은 링크로 이 컴퓨터를 메인에 연결한다.
  async function connectToMain(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setStatus("");
    try {
      const data = await api("/federation/uplinks", { method: "POST", body: JSON.stringify({ link: receivedLink, name: ownName, access }) });
      setReceivedLink(""); setOwnName(""); loadUplinks(); loadTokens();
      setStatus(`메인에 "${data.uplink.name}"(으)로 연결했습니다.`);
    } catch (error: any) { setStatus(error?.message || "메인에 연결하지 못했습니다."); }
    finally { setBusy(false); }
  }

  // 직접 통신을 켜고 끈다. 꺼도 연결은 메인 주소를 거쳐 이어진다.
  async function changeDirect(value: boolean): Promise<void> {
    setBusy(true); setStatus("");
    try { setDirect((await api("/federation/settings", { method: "PUT", body: JSON.stringify({ direct: value }) })).direct); setStatus(value ? "가능하면 직접 통신합니다." : "항상 메인 주소를 거칩니다."); }
    catch (error: any) { setStatus(error?.message || "저장하지 못했습니다."); }
    finally { setBusy(false); }
  }

  // 이미 연결한 메인이 할 수 있는 일을 바꾼다. 보기만으로 줄이면 그쪽에서 열어 둔 화면이 바로 끊긴다.
  async function changeAccess(tokenId: string, value: ConnectionAccess): Promise<void> {
    if (value === "view" && !window.confirm("보기만으로 바꿀까요? 메인에서 연 이 컴퓨터의 채팅·터미널·파일 화면이 바로 끊기고, 메인이 맡긴 작업의 결과도 돌려보내지 않습니다. 이 컴퓨터에서 도는 채팅은 계속됩니다.")) return;
    setBusy(true); setStatus("");
    try {
      await api(`/federation/agent-tokens/${tokenId}/access`, { method: "PUT", body: JSON.stringify({ access: value }) });
      setStatus(value === "view" ? "메인은 이제 이 컴퓨터의 상태만 볼 수 있습니다." : "메인이 이 컴퓨터를 모두 관리할 수 있습니다. 메인에는 1분 안에 반영됩니다.");
    } catch (error: any) { setStatus(error?.message || "권한을 바꾸지 못했습니다."); }
    finally { loadUplinks(); loadTokens(); setBusy(false); }
  }

  async function removeUplink(uplink: Uplink): Promise<void> {
    if (!window.confirm("메인과의 연결을 끊을까요? 이 컴퓨터의 채팅과 파일은 그대로 있습니다.")) return;
    setBusy(true);
    try { await api(`/federation/uplinks/${uplink.id}`, { method: "DELETE" }); loadUplinks(); loadTokens(); setStatus("메인과의 연결을 끊었습니다."); }
    catch (error: any) { setStatus(error?.message || "연결을 끊지 못했습니다."); }
    finally { setBusy(false); }
  }

  async function issueToken(): Promise<void> {
    setBusy(true); setStatus("");
    try {
      const data = await api("/federation/agent-tokens", { method: "POST", body: JSON.stringify({ access: tokenAccess }) });
      setIssuedToken(data.token);
      loadTokens();
      setStatus("연결 토큰을 만들었습니다. 이 값은 다시 표시되지 않습니다.");
    } catch (error: any) { setStatus(error?.message || "토큰을 만들지 못했습니다."); }
    finally { setBusy(false); }
  }

  async function addNode(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setStatus("");
    try {
      await api("/federation/nodes", { method: "POST", body: JSON.stringify({ name, url, token }) });
      setName(""); setUrl(""); setToken("");
      await refresh();
      setStatus("컴퓨터를 연결했습니다.");
    } catch (error: any) { setStatus(error?.message || "컴퓨터를 연결하지 못했습니다."); }
    finally { setBusy(false); }
  }

  async function removeNode(node: ConnectedComputer): Promise<void> {
    if (!window.confirm(`${node.name} 연결을 해제할까요? 원격 WAM의 채팅과 파일은 삭제되지 않습니다.`)) return;
    setBusy(true);
    try { await api(`/federation/nodes/${node.id}`, { method: "DELETE" }); await refresh(); setStatus("연결만 해제했습니다."); }
    catch (error: any) { setStatus(error?.message || "연결 해제에 실패했습니다."); }
    finally { setBusy(false); }
  }

  async function revokeToken(id: string): Promise<void> {
    if (!window.confirm("이 토큰을 폐기할까요? 이 토큰으로 연결된 중앙 WAM은 즉시 접근할 수 없게 됩니다.")) return;
    setBusy(true);
    try { await api(`/federation/agent-tokens/${id}`, { method: "DELETE" }); loadTokens(); setStatus("토큰을 폐기했습니다."); }
    catch (error: any) { setStatus(error?.message || "토큰 폐기에 실패했습니다."); }
    finally { setBusy(false); }
  }

  return <article className="card federation-settings-card">
    <div className="card-top"><span>컴퓨터 연결</span><span className={`settings-status ${nodes.length ? "ready" : ""}`}>{nodes.length ? `${nodes.length}대 연결` : "이 컴퓨터만 사용"}</span></div>
    <p className="muted">다른 컴퓨터에도 WAM을 설치했다면 링크 하나로 연결합니다. 두 컴퓨터가 인터넷에만 연결돼 있으면 되고, 오가는 내용은 두 컴퓨터만 풀 수 있게 암호화합니다.</p>
    <section className="federation-link">
      <strong>다른 컴퓨터를 여기에 추가</strong>
      <p className="muted">링크를 만들어 추가할 컴퓨터의 WAM에 붙여넣으세요. 앞으로 여기에서 그 컴퓨터를 함께 다룹니다.</p>
      {link
        ? <div className="mfa-secret"><small>한 번만 쓸 수 있는 링크 · {new Date(link.expiresAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}까지. 다른 사람에게 보내지 마세요.</small><code>{link.link}</code><button type="button" onClick={() => { copyText(link.link); setStatus("링크를 복사했습니다."); }}>복사</button><button type="button" onClick={() => setLink(null)}>닫기</button></div>
        : <div className="slack-settings-actions"><button type="button" className="primary" disabled={busy} onClick={() => void createLink()}>연결 링크 만들기</button></div>}
    </section>
    <form className="slack-settings-form federation-link" onSubmit={(event) => void connectToMain(event)}>
      <strong>이 컴퓨터를 다른 WAM에 연결</strong>
      <p className="muted">메인에서 만든 링크를 붙여넣으세요.</p>
      <label>받은 링크<input value={receivedLink} onChange={(event) => setReceivedLink(event.target.value)} type="password" autoComplete="off" required /></label>
      <label>메인에 보일 이름<input value={ownName} onChange={(event) => setOwnName(event.target.value)} placeholder="비우면 컴퓨터 이름" maxLength={76} /></label>
      <label>메인이 할 수 있는 일<AccessSelect label="메인이 할 수 있는 일" value={access} disabled={busy} onChange={setAccess} /></label>
      <p className="muted">{access === "view" ? "메인은 이 컴퓨터의 CPU·메모리·디스크 상태와 버전만 봅니다. 채팅, 파일, 터미널, 업데이트는 이 컴퓨터가 모두 거절합니다." : "메인의 관리자가 이 컴퓨터의 채팅, 파일, 터미널을 모두 다룰 수 있습니다."}</p>
      <div className="slack-settings-actions"><button disabled={busy || !receivedLink.trim()}>연결</button></div>
    </form>
    {uplinks.map((uplink) => <div className="session-security-row" key={uplink.id}><span><strong>메인 {uplink.main_url}</strong><small>{UPLINK_STATE_LABELS[uplink.state]}{uplink.direct ? " · 직접 통신 중" : ""}{uplink.error ? ` · ${uplink.error}` : ""}</small></span>{uplink.token_id && <AccessSelect label={`${uplink.main_url}이 할 수 있는 일`} value={uplink.access ?? "full"} disabled={busy} onChange={(value) => void changeAccess(uplink.token_id!, value)} />}<button type="button" disabled={busy} onClick={() => void removeUplink(uplink)}>연결 끊기</button></div>)}
    {direct !== null && (nodes.some((node) => node.tunnel && canManage(node)) || uplinks.some((uplink) => uplink.access !== "view")) && <>
      <label className="idle-toggle"><input type="checkbox" checked={direct} disabled={busy} onChange={(event) => void changeDirect(event.target.checked)} />가능하면 두 컴퓨터가 직접 통신</label>
      <p className="muted idle-note">파일과 화면이 메인 주소를 거치지 않아 빨라집니다. 안 되는 망이면 지금처럼 메인 주소를 거칩니다. 서로의 위치를 찾을 때 Cloudflare와 Google의 공개 서버에 IP 주소가 보이지만, 채팅이나 파일 내용은 보내지 않습니다.</p>
    </>}
    <details className="federation-manual"><summary>주소와 토큰으로 직접 연결 (같은 내부망·Tailscale)</summary>
    <div className="slack-settings-actions"><button type="button" disabled={busy} onClick={() => void issueToken()}>이 컴퓨터의 연결 토큰 만들기</button><AccessSelect label="새 토큰으로 할 수 있는 일" value={tokenAccess} disabled={busy} onChange={setTokenAccess} /></div>
    {issuedToken && <div className="mfa-secret"><small>한 번만 표시되는 연결 토큰</small><code>{issuedToken}</code><button type="button" onClick={() => { copyText(issuedToken); setStatus("토큰을 복사했습니다."); }}>복사</button><button type="button" onClick={() => setIssuedToken("")}>가리기</button></div>}
    {tokens.filter((item) => !item.revoked_at).map((item) => <div className="session-security-row" key={item.id}><span><strong>발급된 토큰</strong><small>{item.created_at}</small></span><AccessSelect label={`${item.created_at} 토큰으로 할 수 있는 일`} value={item.access ?? "full"} disabled={busy} onChange={(value) => void changeAccess(item.id, value)} /><button type="button" disabled={busy} onClick={() => void revokeToken(item.id)}>폐기</button></div>)}
    <form className="slack-settings-form" onSubmit={(event) => void addNode(event)}>
      <strong>다른 컴퓨터 추가</strong>
      <label>이름<input value={name} onChange={(event) => setName(event.target.value)} placeholder="작업용 PC" maxLength={80} required /></label>
      <label>원격 WAM 주소<input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://workstation.example.com/ 또는 http://100.101.102.103:4317/" type="url" required /></label>
      <p className="muted">내부 IP의 HTTP도 연결할 수 있습니다. Tailscale 밖의 Docker·사설망 HTTP는 전송 구간이 암호화되지 않으니 신뢰할 수 있는 네트워크에서만 사용하세요.</p>
      <label>원격 컴퓨터에서 만든 연결 토큰<input value={token} onChange={(event) => setToken(event.target.value)} type="password" autoComplete="off" required /></label>
      <div className="slack-settings-actions"><button className="primary" disabled={busy}>연결 확인·추가</button></div>
    </form>
    </details>
    {nodes.map((node) => <div className="session-security-row" key={node.id}><span><strong>{node.name}</strong><small>{computerAddressLabel(node)}{canManage(node) ? "" : " · 보기만"}</small>{canManage(node) && <RemoteUpdate node={node} />}</span><button type="button" disabled={busy} onClick={() => void removeNode(node)}>연결 해제</button></div>)}
    {status && <span className="attachment-status" aria-live="polite">{status}</span>}
  </article>;
}
