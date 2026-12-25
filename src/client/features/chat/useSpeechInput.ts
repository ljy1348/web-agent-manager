import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { ScreenControlInfo } from "./ScreenControl";

// 한 번에 보내는 가장 긴 소리(16kHz 16비트 5초). 연결이 느리면 밀린 소리를 이만큼씩 묶어 보낸다.
const MAX_BLOCKS = 50;
interface Session { live: boolean; stream: MediaStream | null; context: AudioContext | null; blocks: ArrayBuffer[]; sending: boolean; speaker: string }

function toBase64(blocks: ArrayBuffer[]): string {
  let binary = "";
  for (const block of blocks) for (const value of new Uint8Array(block)) binary += String.fromCharCode(value);
  return btoa(binary);
}

// 마이크를 켜지 못한 이유를 쉬운 말로 바꾼다.
function reason(error: unknown): string {
  if (error instanceof DOMException) return error.name === "NotAllowedError" ? "마이크가 막혀 있습니다. 브라우저나 앱의 마이크 권한을 허용해 주세요." : error.name === "NotFoundError" ? "마이크를 찾지 못했습니다." : "마이크를 켜지 못했습니다.";
  return error instanceof Error ? error.message : "음성 인식이 멈췄습니다.";
}

export interface SpeechUpdate { text: string; did: string[]; asks: string[]; error: string; stopped: boolean; state: ScreenControlInfo }

// 말하는 동안 소리를 그 컴퓨터로 보낸다. 그 컴퓨터가 다 들린 명령부터 바로 실행하고, 결과와 AI에게 맡길 말을 onUpdate로 준다(#216).
export function useSpeechInput(chatId: number, onUpdate: (update: SpeechUpdate) => void): { state: "off" | "starting" | "on"; heard: string; error: string; start: () => Promise<void>; stop: () => void } {
  const [state, setState] = useState<"off" | "starting" | "on">("off");
  const [heard, setHeard] = useState("");
  const [error, setError] = useState("");
  const current = useRef<Session | null>(null);
  const update = useRef(onUpdate); update.current = onUpdate;

  const stop = useCallback((): void => {
    const session = current.current; current.current = null;
    if (session) { session.live = false; session.stream?.getTracks().forEach((track) => track.stop()); void session.context?.close().catch(() => undefined); }
    setState("off"); setHeard("");
  }, []);
  useEffect(() => stop, [stop]);

  async function pump(session: Session): Promise<void> {
    if (session.sending) return;
    session.sending = true;
    try {
      while (session.live && session.blocks.length) {
        const result = await api("/system/screen-speech/audio", { method: "POST", body: JSON.stringify({ chatId, speaker: session.speaker, audio: toBase64(session.blocks.splice(0, MAX_BLOCKS)) }) });
        if (!session.live) return;
        setHeard(result.text);
        update.current(result as SpeechUpdate);
      }
    } catch (caught) { if (session.live) { stop(); setError(reason(caught)); } } finally { session.sending = false; }
  }

  async function start(): Promise<void> {
    if (current.current) return;
    setError("");
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) { setError("음성은 https 주소나 데스크톱 앱에서 쓸 수 있습니다."); return; }
    const session: Session = { live: true, stream: null, context: null, blocks: [], sending: false, speaker: Array.from(crypto.getRandomValues(new Uint8Array(12)), (value) => value.toString(16).padStart(2, "0")).join("") };
    current.current = session; setState("starting");
    try {
      const info = await api("/system/screen-speech");
      if (typeof info?.supported !== "boolean") throw new Error("그 컴퓨터의 WAM을 업데이트해야 합니다.");
      if (!info.supported) throw new Error("그 컴퓨터에서는 음성 입력을 쓸 수 없습니다.");
      if (!info.installed) throw new Error("설정 → 화면 조작에서 음성 모델을 먼저 내려받으세요.");
      session.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      // 그사이 화면을 나갔으면 방금 켠 마이크를 바로 끈다.
      if (!session.live) { session.stream.getTracks().forEach((track) => track.stop()); return; }
      session.context = new AudioContext();
      await session.context.audioWorklet.addModule("/speech-worklet.js");
      await api("/system/screen-speech/audio", { method: "POST", body: JSON.stringify({ chatId, speaker: session.speaker, audio: "" }) });
      if (!session.live) return;
      const capture = new AudioWorkletNode(session.context, "speech-capture");
      capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => { if (session.live) { session.blocks.push(event.data); void pump(session); } };
      session.context.createMediaStreamSource(session.stream).connect(capture).connect(session.context.destination);
      await session.context.resume();
      if (session.live) setState("on");
    } catch (caught) { if (session.live) { stop(); setError(reason(caught)); } }
  }
  return { state, heard, error, start, stop };
}
