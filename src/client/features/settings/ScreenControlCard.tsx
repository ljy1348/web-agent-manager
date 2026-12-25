import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import type { ScreenControlInfo } from "../chat/ScreenControl";
import { ScreenBenchmarkCard } from "./ScreenBenchmarkCard";
import { ScreenSpeechCard } from "./ScreenSpeechCard";

// 컴퓨터마다 AI가 화면을 조작해도 되는지 정한다(#216). 켜 두어도 채팅에서 시작을 눌러야 움직인다.
export function ScreenControlCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [target, setTarget] = useState("");
  const [state, setState] = useState<ScreenControlInfo | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const base = target ? `/federation/nodes/${encodeURIComponent(target)}/api` : "";
  const path = `${base}/system/screen-control`;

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

  // 하드웨어 입력 드라이버를 설치하거나 지운다. 그 컴퓨터 화면에서 관리자 확인을 눌러야 한다.
  async function changeDriver(install: boolean): Promise<void> {
    if (install && !window.confirm("키보드·마우스 드라이버를 윈도우에 설치합니다. 설치한 뒤 컴퓨터를 다시 시작해야 하고, 일부 온라인 게임은 이 드라이버가 있으면 실행을 막거나 계정을 제재할 수 있습니다. 설치할까요?")) return;
    setSaving(true); setMessage(install ? "그 컴퓨터 화면의 확인 창에서 '예'를 눌러 주세요." : "");
    try { setState(await api(`${path}/driver`, { method: "POST", body: JSON.stringify({ install }) }) as ScreenControlInfo); setMessage(""); } catch (error) { setMessage(error instanceof Error ? error.message : "처리하지 못했습니다."); } finally { setSaving(false); }
  }
  const driver = state?.driver?.supported ? state.driver : null;

  return <article className="card screen-control-card"><div className="card-top">화면 조작</div>
    <p className="muted">Claude, Codex, Grok, Antigravity가 그 컴퓨터의 화면을 읽고 누르고 입력합니다. 채팅의 ⋯ 메뉴에서 시작한 동안만 되고, 10분 동안 쓰지 않으면 꺼집니다.</p>
    {nodes.length > 0 && <select aria-label="화면을 조작할 컴퓨터" value={target} onChange={(event) => setTarget(event.target.value)}><option value="">이 컴퓨터</option>{nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select>}
    {!state && <p className="muted" role="status">{message || "확인하는 중…"}</p>}
    {state && !state.supported && <p className="muted" role="status">{state.reason || "이 컴퓨터에서는 쓸 수 없습니다."}</p>}
    {state?.supported && <>
      <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={state.settings.enabled} disabled={saving} onChange={() => void save({ ...state.settings, enabled: !state.settings.enabled })} />화면 조작 허용</label>
      {state.os === "windows" && <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={state.settings.admin} disabled={saving || !state.settings.enabled} onChange={() => void save({ ...state.settings, admin: !state.settings.admin })} />관리자 권한으로 조작</label>}
      {driver?.installed && <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={state.settings.driver} disabled={saving || !state.settings.enabled} onChange={() => void save({ ...state.settings, driver: !state.settings.driver })} />하드웨어 입력으로 조작</label>}
      <p className="muted">{state.os === "windows" ? "관리자 권한으로 실행한 게임과 프로그램에도 입력할 수 있습니다. 시작할 때 그 컴퓨터 화면에서 확인 창을 눌러야 합니다." : state.os === "linux" ? "Xorg 화면에서 됩니다. 처음 시작할 때 필요한 프로그램이 없으면 설치 방법을 알려 줍니다." : "처음 시작할 때 맥이 권한을 묻습니다. 시스템 설정 → 개인정보 보호 및 보안에서 손쉬운 사용과 화면 기록을 허용하세요."}</p>
      <p className="muted">읽은 창의 내용은 그 채팅의 AI 회사로 전달됩니다. 비밀번호 칸과 WAM 창은 조작하지 않습니다.</p>
      {driver && <section className="screen-control-part"><b>하드웨어 입력 드라이버</b>
        <p className="muted">보통 입력을 받지 않는 게임에 실제 키보드·마우스처럼 입력합니다. Interception(비상업용 무료)을 공식 배포처에서 받아 설치합니다. 글자 입력은 보통 방식으로 넣습니다. 치트 방지 프로그램을 피하는 기능은 없습니다.</p>
        <div className="screen-control-row">{driver.installed && <span>{driver.needsRestart ? "컴퓨터를 다시 시작하면 쓸 수 있습니다" : "설치됨"}</span>}<button type="button" disabled={saving || driver.busy} onClick={() => void changeDriver(!driver.installed)}>{driver.installed ? "드라이버 지우기" : "드라이버 설치"}</button></div>
      </section>}
      {message && <p className="attachment-status" role="alert">{message}</p>}
    </>}
    <ScreenSpeechCard base={base} />
    {state?.supported && <ScreenBenchmarkCard base={base} />}
  </article>;
}
