import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import type { ScreenControlInfo } from "../chat/ScreenControl";

// 컴퓨터마다 AI가 화면을 조작해도 되는지 정한다(#216). 켜 두어도 채팅에서 시작을 눌러야 움직인다.
export function ScreenControlCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [target, setTarget] = useState("");
  const [state, setState] = useState<ScreenControlInfo | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const path = `${target ? `/federation/nodes/${encodeURIComponent(target)}/api` : ""}/system/screen-control`;

  const load = useCallback(async (): Promise<ScreenControlInfo> => {
    const data = await api(path) as ScreenControlInfo;
    if (!data?.settings) throw new Error("이 컴퓨터의 WAM을 업데이트해야 합니다.");
    return data;
  }, [path]);
  useEffect(() => {
    let active = true;
    setState(null); setMessage("");
    load().then((data) => { if (active) setState(data); }).catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "불러오지 못했습니다."); });
    return () => { active = false; };
  }, [load]);

  async function save(settings: ScreenControlInfo["settings"]): Promise<void> {
    setSaving(true); setMessage("");
    try { setState(await api(path, { method: "PUT", body: JSON.stringify(settings) }) as ScreenControlInfo); } catch (error) { setMessage(error instanceof Error ? error.message : "저장하지 못했습니다."); } finally { setSaving(false); }
  }

  return <article className="card screen-control-card"><div className="card-top">화면 조작</div>
    <p className="muted">Claude, Codex, Grok, Antigravity가 그 컴퓨터의 화면을 읽고 누르고 입력합니다. 채팅의 ⋯ 메뉴에서 시작한 동안만 되고, 10분 동안 쓰지 않으면 꺼집니다.</p>
    {nodes.length > 0 && <select aria-label="화면을 조작할 컴퓨터" value={target} onChange={(event) => setTarget(event.target.value)}><option value="">이 컴퓨터</option>{nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select>}
    {!state && <p className="muted" role="status">{message || "확인하는 중…"}</p>}
    {state && !state.supported && <p className="muted" role="status">이 컴퓨터에서는 쓸 수 없습니다. 윈도우와 맥에서 됩니다.</p>}
    {state?.supported && <>
      <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={state.settings.enabled} disabled={saving} onChange={() => void save({ ...state.settings, enabled: !state.settings.enabled })} />화면 조작 허용</label>
      {state.os === "windows" && <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={state.settings.admin} disabled={saving || !state.settings.enabled} onChange={() => void save({ ...state.settings, admin: !state.settings.admin })} />관리자 권한으로 조작</label>}
      <p className="muted">{state.os === "windows" ? "관리자 권한으로 실행한 게임과 프로그램에도 입력할 수 있습니다. 시작할 때 그 컴퓨터 화면에서 확인 창을 눌러야 합니다." : "처음 시작할 때 맥이 권한을 묻습니다. 시스템 설정 → 개인정보 보호 및 보안에서 손쉬운 사용과 화면 기록을 허용하세요."}</p>
      <p className="muted">읽은 창의 내용은 그 채팅의 AI 회사로 전달됩니다. 비밀번호 칸과 WAM 창은 조작하지 않습니다.</p>
      {message && <p className="attachment-status" role="alert">{message}</p>}
    </>}
  </article>;
}
