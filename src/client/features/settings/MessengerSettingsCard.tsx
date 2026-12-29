import { PROVIDER_OPTIONS } from "../../../shared/providers";
import React, { useEffect, useState } from "react";
import { useComputerApi } from "../../computer-scope";
import type { Provider } from "../../../shared/types";

type Service = "slack" | "discord";
interface Messenger {
  service: Service; enabled: boolean; botTokenConfigured: boolean; appTokenConfigured: boolean;
  allowedUsers: string[]; approvers: string[]; allowedChannels: string[]; projectId: number | null; provider: Provider;
  state: "off" | "connecting" | "connected" | "error"; error: string | null;
  rejected: Array<{ userId: string; channelId: string | null; at: string }>;
}
interface Form { enabled: boolean; botToken: string; appToken: string; users: string; approvers: string[]; channels: string; projectId: string; provider: Provider }

const NAMES: Record<Service, string> = { slack: "Slack", discord: "Discord" };
const STATES: Record<Messenger["state"], string> = { off: "꺼짐", connecting: "연결 중", connected: "연결됨", error: "오류" };
const PROVIDERS: Array<[Provider, string]> = PROVIDER_OPTIONS.map(({ id, label }) => [id, label]);

// Slack 앱 만들기 화면에 그대로 붙여 넣는 설정.
export const SLACK_MANIFEST = JSON.stringify({
  display_information: { name: "WAM", description: "내 컴퓨터의 코딩 에이전트에게 일을 시킵니다" },
  features: { bot_user: { display_name: "WAM", always_online: false }, app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
  oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write", "im:history", "channels:history", "groups:history"] } },
  settings: { event_subscriptions: { bot_events: ["app_mention", "message.im"] }, interactivity: { is_enabled: true }, org_deploy_enabled: false, socket_mode_enabled: true, token_rotation_enabled: false },
}, null, 2);

// 쉼표·줄바꿈으로 적은 ID 목록을 나눈다.
function ids(value: string): string[] { return [...new Set(value.split(/[\s,]+/).filter(Boolean))]; }

function toForm(item: Messenger): Form {
  return { enabled: item.enabled, botToken: "", appToken: "", users: item.allowedUsers.join("\n"), approvers: item.approvers, channels: item.allowedChannels.join("\n"), projectId: item.projectId ? String(item.projectId) : "", provider: item.provider };
}

// Slack·Discord에서 채팅을 시작하고 답과 권한 요청을 받는 연동을 설정한다(#166).
export function MessengerSettingsCard(): React.ReactElement {
  const api = useComputerApi();
  const [items, setItems] = useState<Messenger[] | null>(null);
  const [projects, setProjects] = useState<Array<{ id: number; name: string }>>([]);
  const [service, setService] = useState<Service>("slack");
  const [form, setForm] = useState<Form | null>(null);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.all([api("/admin/messengers"), api("/projects")]).then(([data, projectData]) => {
      if (!active) return;
      setItems(data.messengers); setProjects(projectData.projects ?? []);
      setForm(toForm(data.messengers.find((item: Messenger) => item.service === "slack")));
    }).catch((error: any) => { if (active) setStatus(error?.message || "설정을 불러오지 못했습니다."); });
    // 연결 상태와 새로 말을 건 사용자만 다시 읽는다. 입력 중인 내용은 그대로 둔다.
    const timer = setInterval(() => { void api("/admin/messengers").then((data) => { if (active) setItems(data.messengers); }).catch(() => undefined); }, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, []);

  const current = items?.find((item) => item.service === service);
  if (!current || !form) return <article className="card"><div className="card-top">Slack·Discord에서 일 시키기</div><p className="muted">{status || "불러오는 중…"}</p></article>;
  const update = (patch: Partial<Form>): void => { setForm({ ...form, ...patch }); setStatus(""); };
  const users = ids(form.users);

  function choose(next: Service): void {
    setService(next); setStatus("");
    setForm(toForm(items!.find((item) => item.service === next)!));
  }

  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setSaving(true); setStatus("");
    try {
      const data = await api(`/admin/messengers/${service}`, { method: "PUT", body: JSON.stringify({
        enabled: form!.enabled, botToken: form!.botToken, appToken: form!.appToken, allowedUsers: users, approvers: form!.approvers.filter((id) => users.includes(id)),
        allowedChannels: ids(form!.channels), projectId: Number(form!.projectId), provider: form!.provider,
      }) });
      setItems(data.messengers); setForm(toForm(data.messengers.find((item: Messenger) => item.service === service))); setStatus("저장했습니다.");
    } catch (error: any) { setStatus(error?.message || "저장에 실패했습니다."); }
    finally { setSaving(false); }
  }

  async function remove(): Promise<void> {
    if (!window.confirm(`${NAMES[service]} 연결을 끊고 저장한 토큰을 지웁니다. 계속할까요?`)) return;
    try {
      const data = await api(`/admin/messengers/${service}`, { method: "DELETE" });
      setItems(data.messengers); setForm(toForm(data.messengers.find((item: Messenger) => item.service === service))); setStatus("연결을 끊었습니다.");
    } catch (error: any) { setStatus(error?.message || "연결을 끊지 못했습니다."); }
  }

  async function copyManifest(): Promise<void> {
    try { await navigator.clipboard.writeText(SLACK_MANIFEST); setStatus("앱 설정을 복사했습니다."); } catch { setStatus("복사하지 못했습니다. 아래 내용을 직접 선택해주세요."); }
  }

  return <article className="card messenger-card">
    <div className="card-top"><span>Slack·Discord에서 일 시키기</span><span className={`settings-status ${current.state === "connected" ? "ready" : ""}`}>{STATES[current.state]}</span></div>
    <p className="muted">메신저에서 채팅을 시작하고 답을 받습니다. WAM이 먼저 접속하므로 포트를 열지 않아도 됩니다.</p>
    <div className="messenger-tabs" role="tablist">{(["slack", "discord"] as const).map((name) => <button key={name} type="button" role="tab" aria-selected={service === name} className={service === name ? "active" : ""} onClick={() => choose(name)}>{NAMES[name]}</button>)}</div>
    {current.error && <p className="messenger-error" role="alert">{current.error}</p>}
    <details key={service} open={!current.botTokenConfigured}><summary>처음 연결하는 방법</summary>
      {service === "slack" ? <ol>
        <li><a href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">Slack 앱 만들기</a>에서 “From a manifest”를 고르고 아래 설정을 붙여 넣습니다. <button type="button" onClick={copyManifest}>설정 복사</button></li>
        <li>“Install to Workspace”를 누르고, OAuth &amp; Permissions의 봇 토큰(xoxb-)을 아래에 넣습니다.</li>
        <li>Basic Information의 App-Level Tokens에서 <code>connections:write</code> 권한으로 토큰(xapp-)을 만들어 넣습니다.</li>
        <li>채널에서 쓰려면 그 채널에 앱을 초대합니다.</li>
        <li className="messenger-manifest"><pre>{SLACK_MANIFEST}</pre></li>
      </ol> : <ol>
        <li><a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">Discord 개발자 화면</a>에서 앱을 만들고, Bot 메뉴에서 토큰을 만들어 아래에 넣습니다.</li>
        <li>OAuth2의 URL Generator에서 <code>bot</code>을 고르고 채널 보기, 메시지 보내기, 공개 스레드 만들기, 스레드에서 메시지 보내기, 메시지 기록 보기를 켭니다.</li>
        <li>만들어진 주소를 열어 봇을 서버에 초대합니다.</li>
      </ol>}
    </details>
    <form onSubmit={save}>
      <label>봇 토큰<input type="password" autoComplete="off" value={form.botToken} onChange={(event) => update({ botToken: event.target.value })} placeholder={current.botTokenConfigured ? "저장됨 (바꾸려면 새로 입력)" : service === "slack" ? "xoxb-…" : "봇 토큰"} /></label>
      {service === "slack" && <label>앱 토큰<input type="password" autoComplete="off" value={form.appToken} onChange={(event) => update({ appToken: event.target.value })} placeholder={current.appTokenConfigured ? "저장됨 (바꾸려면 새로 입력)" : "xapp-…"} /></label>}
      <div className="messenger-pair">
        <label>새 채팅을 시작할 프로젝트<select value={form.projectId} onChange={(event) => update({ projectId: event.target.value })}><option value="">선택</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        <label>공급자<select value={form.provider} onChange={(event) => update({ provider: event.target.value as Provider })}>{PROVIDERS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      </div>
      <label>일을 시킬 수 있는 사용자 ID<textarea rows={2} value={form.users} onChange={(event) => update({ users: event.target.value })} placeholder={service === "slack" ? "U0123ABCD (한 줄에 하나)" : "123456789012345678 (한 줄에 하나)"} /></label>
      <p className="muted">등록한 사람은 이 컴퓨터에서 에이전트를 실행할 수 있습니다. {service === "slack" ? "Slack 프로필의 ⋮ 메뉴에서 멤버 ID를 복사할 수 있습니다." : "Discord 고급 설정에서 개발자 모드를 켜면 사용자를 눌러 ID를 복사할 수 있습니다."}</p>
      {current.rejected.filter((item) => !users.includes(item.userId)).map((item) => <div className="messenger-rejected" key={item.userId}>
        <span><code>{item.userId}</code> 등록하지 않은 사용자가 {item.channelId ? <>채널 <code>{item.channelId}</code>에서</> : "DM으로"} 말을 걸었습니다.</span>
        <button type="button" onClick={() => update({ users: [...users, item.userId].join("\n") })}>사용자 추가</button>
      </div>)}
      {users.length > 0 && <fieldset><legend>권한 요청을 허용·거부할 수 있는 사람</legend>
        {users.map((id) => <label className="messenger-check" key={id}><input type="checkbox" checked={form.approvers.includes(id)} onChange={(event) => update({ approvers: event.target.checked ? [...form.approvers, id] : form.approvers.filter((item) => item !== id) })} /><code>{id}</code></label>)}
        <p className="muted">아무도 고르지 않으면 권한 요청은 WAM에서만 답할 수 있습니다.</p>
      </fieldset>}
      <label>쓸 수 있는 채널 ID<textarea rows={2} value={form.channels} onChange={(event) => update({ channels: event.target.value })} placeholder={service === "slack" ? "C0123ABCD (DM만 쓰면 비워 두세요)" : "채널 ID (DM만 쓰면 비워 두세요)"} /></label>
      <p className="muted">채널에서는 앱을 @로 부르고, 답은 스레드에 올라갑니다. 채널에 있는 사람은 모두 답을 볼 수 있습니다.</p>
      <label className="messenger-check"><input type="checkbox" checked={form.enabled} onChange={(event) => update({ enabled: event.target.checked })} />{NAMES[service]} 연결 켜기</label>
      <div className="slack-settings-actions"><button className="primary" disabled={saving}>{saving ? "저장 중…" : "저장"}</button>{(current.botTokenConfigured || current.appTokenConfigured) && <button type="button" onClick={remove}>연결 끊기</button>}</div>
      {status && <span className="attachment-status" role="status">{status}</span>}
    </form>
  </article>;
}
