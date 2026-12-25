import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../api";

interface SpeechInfo { supported: boolean; installed: boolean; size: number; downloading: { done: number; total: number } | null; error: string }
const megabytes = (value: number): string => `${Math.round(value / 1_000_000)}MB`;

// 화면 조작에 쓰는 한국어 음성 모델을 받고 지운다(#216).
export function ScreenSpeechCard({ base }: { base: string }): React.ReactElement | null {
  const [state, setState] = useState<SpeechInfo | null>(null);
  const [message, setMessage] = useState("");
  const path = `${base}/system/screen-speech`;
  const load = useCallback(async (): Promise<SpeechInfo | null> => { const data = await api(path); return typeof data?.supported === "boolean" ? data : null; }, [path]);
  useEffect(() => {
    let active = true; setState(null); setMessage("");
    load().then((data) => { if (active) setState(data); }).catch(() => undefined);
    return () => { active = false; };
  }, [load]);
  const downloading = Boolean(state?.downloading);
  useEffect(() => {
    if (!downloading) return undefined;
    const timer = window.setInterval(() => { void load().then((data) => { if (data) setState(data); }).catch(() => undefined); }, 1_000);
    return () => window.clearInterval(timer);
  }, [downloading, load]);

  async function change(install: boolean): Promise<void> {
    setMessage("");
    try { setState(await api(`${path}/model`, { method: "POST", body: JSON.stringify({ install }) })); } catch (error) { setMessage(error instanceof Error ? error.message : "처리하지 못했습니다."); }
  }
  if (!state) return null;
  return <section className="screen-control-part"><b>음성으로 시키기</b>
    {!state.supported ? <p className="muted">이 컴퓨터에는 음성 인식 엔진이 없습니다.</p> : <>
      <p className="muted">한국어를 그 컴퓨터 안에서 글로 바꿉니다. 소리는 저장하거나 다른 회사로 보내지 않습니다.</p>
      {state.downloading ? <div className="screen-control-row"><progress max={state.downloading.total} value={state.downloading.done} aria-label="음성 모델 내려받기" /><span>{megabytes(state.downloading.done)} / {megabytes(state.downloading.total)}</span><button type="button" onClick={() => void change(false)}>취소</button></div>
        : <div className="screen-control-row">{state.installed ? <><span>쓸 수 있습니다</span><button type="button" onClick={() => void change(false)}>모델 지우기</button></> : <button type="button" onClick={() => void change(true)}>음성 모델 내려받기 ({megabytes(state.size)})</button>}</div>}
      {(message || state.error) && <p className="attachment-status" role="alert">{message || state.error}</p>}
    </>}
  </section>;
}
