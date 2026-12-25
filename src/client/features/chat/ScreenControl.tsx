import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import type { Json } from "../../types";

export interface ScreenControlInfo {
  supported: boolean; os: "windows" | "macos" | "other"; settings: { enabled: boolean; admin: boolean };
  session: { chatId: number; expiresAt: string; last: string } | null;
}
const REFRESH_MS = 5_000;

export interface ScreenControl { info: ScreenControlInfo | null; active: boolean; busy: boolean; error: string; start: () => Promise<void>; stop: () => Promise<void>; apply: (info: ScreenControlInfo) => void }

// 이 채팅이 있는 컴퓨터의 화면 조작 상태. 이전 버전 컴퓨터에는 없어 null로 둔다(#216).
export function useScreenControl(chat: Json | null | undefined, allowed: boolean): ScreenControl {
  const chatId = allowed && chat ? Number(chat.id) : null;
  const [info, setInfo] = useState<ScreenControlInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = Boolean(info?.session && info.session.chatId === chatId);
  const apply = useCallback((value: ScreenControlInfo) => { setInfo(value?.settings ? value : null); }, []);
  useEffect(() => {
    setInfo(null); setError("");
    if (chatId === null) return undefined;
    let current = true;
    void api("/system/screen-control").then((data) => { if (current) apply(data); }).catch(() => undefined);
    return () => { current = false; };
  }, [chatId, apply]);
  // 켜져 있는 동안만 되풀이해 확인한다. 그 컴퓨터에서 멈추면 여기서도 사라진다.
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void api("/system/screen-control").then(apply).catch(() => undefined); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, apply]);
  async function send(action: "start" | "stop"): Promise<void> {
    setBusy(true); setError("");
    try { apply(await api(`/system/screen-control/${action}`, { method: "POST", body: JSON.stringify({ chatId }) })); } catch (caught) { setError(caught instanceof Error ? caught.message : "처리하지 못했습니다."); } finally { setBusy(false); }
  }
  return { info, active, busy, error, start: () => send("start"), stop: () => send("stop"), apply };
}

// 화면을 조작하는 동안 입력창 위에 보인다. 쉬운 명령은 여기서 바로 하고, 모르는 것은 채팅의 AI에게 넘긴다.
export function ScreenControlBar({ chat, control, onAsk }: { chat: Json; control: ScreenControl; onAsk: (text: string) => Promise<void> }): React.ReactElement | null {
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  if (!control.active) return control.error || control.busy ? <div className="screen-control-bar" role={control.error ? "alert" : "status"}><span>{control.error || (control.info?.settings.admin ? "준비하는 중… 그 컴퓨터 화면의 확인 창을 눌러 주세요." : "화면 조작을 준비하는 중…")}</span></div> : null;

  async function run(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const said = text.trim();
    if (!said || running) return;
    setRunning(true); setFailed(false); setMessage("");
    try {
      const result = await api("/system/screen-control/command", { method: "POST", body: JSON.stringify({ chatId: chat.id, text: said }) });
      control.apply(result.state);
      if (result.handled) setMessage(result.did);
      else { await onAsk(said); setMessage("AI에게 맡겼습니다"); }
      setText("");
    } catch (caught) { setFailed(true); setMessage(caught instanceof Error ? caught.message : "처리하지 못했습니다."); } finally { setRunning(false); }
  }
  return <div className="screen-control-bar active">
    <form onSubmit={(event) => void run(event)}>
      <input type="text" aria-label="화면에 바로 시키기" placeholder="화면에 시키기: 저장 눌러" value={text} maxLength={1000} disabled={running} onChange={(event) => setText(event.target.value)} />
      <button type="submit" disabled={running || !text.trim()}>{running ? "하는 중…" : "실행"}</button>
      <button type="button" className="danger-button" disabled={control.busy} onClick={() => void control.stop()}>멈추기</button>
    </form>
    <span role={failed || control.error ? "alert" : "status"}>{control.error || message || control.info?.session?.last || "이 채팅이 화면을 조작할 수 있습니다"}</span>
  </div>;
}
