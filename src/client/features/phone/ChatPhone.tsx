import React, { useEffect, useRef, useState } from "react";
import { Smartphone } from "lucide-react";
import type { PhoneInfo, PhoneState, PhoneStatus } from "../../../shared/phones";
import { api } from "../../api";
import { useFreshCard } from "../../lib/fresh-card";
import { serverLabel, t } from "../../lib/i18n";
import type { Json } from "../../types";
import { ChatSwitch } from "../chat/ChatSwitch";
import "../browser/browser-panel.css";
import "./chat-phone.css";

type SetState = (state: PhoneState) => void;

// 채팅의 AI가 휴대폰을 쓰는지 받아 온다(#372). 다시 말을 걸면 멈춤이 풀리므로 일을 시작하고 마칠 때 새로 읽는다.
export function useChatPhone(chatId: number | undefined, busy: boolean, socket: WebSocket | null, enabled: boolean): { state: PhoneState | null; setState: SetState } {
  const [state, setState] = useState<PhoneState | null>(null);
  useEffect(() => {
    if (!enabled || !chatId) return;
    let active = true; let received = false;
    // 이 기능이 없는 옛 버전의 컴퓨터에서는 아무것도 보이지 않는다.
    void api(`/chats/${chatId}/phone`).then((data) => { if (active && !received && data?.state) setState(data.state as PhoneState); }).catch(() => undefined);
    const receive = (event: MessageEvent): void => {
      if (typeof event.data !== "string" || !event.data.startsWith('{"type":"phone_state"')) return;
      const { payload } = JSON.parse(event.data) as { payload: PhoneState };
      if (payload.chatId === chatId) { received = true; setState(payload); }
    };
    socket?.addEventListener("message", receive);
    return () => { active = false; socket?.removeEventListener("message", receive); };
  }, [chatId, busy, socket, enabled]);
  return { state: enabled && state?.chatId === chatId ? state : null, setState };
}

// AI가 휴대폰을 쓰는 동안 채팅 위에 보이는 표시. 바로 멈출 수 있고, 결제와 카드 입력을 여기서 허용한다.
export function PhoneRequests({ chatId, state, onState }: { chatId: number; state: PhoneState | null; onState: SetState }): React.ReactElement | null {
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const approval = state?.approval ?? null;
  const fresh = useFreshCard(approval?.id);
  // 답이 오는 사이에 다른 채팅을 열었거나 더 새로운 상태를 받았으면 그 답은 버린다.
  const shown = useRef({ chatId, state }); shown.current = { chatId, state };
  useEffect(() => { setError(""); }, [chatId, approval?.id, state?.stopped]);
  if (!state || !state.active && !state.stopped && !approval) return null;
  const post = async (path: string, body: Json = {}): Promise<void> => {
    const before = state; setSaving(true); setError("");
    try { const next = (await api(`/chats/${chatId}/phone/${path}`, { method: "POST", body: JSON.stringify(body) })).state as PhoneState; if (shown.current.chatId === chatId && shown.current.state === before) onState(next); } catch (caught) { if (shown.current.chatId === chatId) setError(caught instanceof Error ? caught.message : t("요청을 처리하지 못했습니다.")); } finally { setSaving(false); }
  };
  return <div className="browser-requests phone-requests" role={approval ? "alert" : "status"}>
    <div className="browser-request phone-in-use">
      <p><b>{state.stopped ? t("휴대폰 조작을 멈췄습니다") : t("AI가 휴대폰을 쓰고 있습니다")}</b><small><Smartphone size={13} aria-hidden="true" /> {[state.phone, state.stopped && t("다시 말을 걸면 이어서 합니다")].filter(Boolean).join(" · ")}</small></p>
      <div>{state.stopped ? <button type="button" disabled={saving} onClick={() => void post("resume")}>{t("다시 쓰게 하기")}</button> : <button type="button" disabled={saving} onClick={() => void post("stop")}>{t("멈추기")}</button>}</div>
    </div>
    {approval && <div className="browser-request">
      <p><b>{approval.kind === "card" ? t("AI가 카드 정보를 입력하려고 합니다") : t("AI가 결제하려고 합니다")}</b><span>{serverLabel(approval.summary, approval.summaryText)}</span></p>
      <div><button type="button" disabled={saving || fresh} onClick={() => void post("approval", { id: approval.id, allow: false })}>{t("거절")}</button><button type="button" className="primary" disabled={saving || fresh} onClick={() => void post("approval", { id: approval.id, allow: true })}>{t("허용")}</button></div>
    </div>}
    {error && <p className="browser-error" role="alert">{error}</p>}
  </div>;
}

const STATUS: Record<PhoneStatus, () => string> = {
  ready: () => t("쓸 수 있음"), asleep: () => t("쓸 수 있음"), away: () => t("휴대폰에서 WAM 앱을 열어 주세요"),
  off: () => t("앱 설정(톱니)의 '휴대폰 조작'을 켜 주세요"), old: () => t("새 앱을 설치해 주세요"),
};

// 채팅 설정의 휴대폰 칸. 어느 휴대폰을 쓸 수 있는지와 켜는 방법, 자동 허용을 보인다.
export function PhoneSetting({ chat, onChanged }: { chat: Json; onChanged: () => Promise<void> | void }): React.ReactElement | null {
  const [phones, setPhones] = useState<PhoneInfo[] | null>(null); const [forAll, setForAll] = useState(false);
  useEffect(() => { let active = true; void api(`/chats/${chat.id}/phone`).then((data) => { if (active && Array.isArray(data?.phones)) { setPhones(data.phones); setForAll(data.autoForAll === true); } }).catch(() => undefined); return () => { active = false; }; }, [chat.id]);
  if (!phones) return null;
  return <ChatSwitch title={t("휴대폰")} label={t("이 채팅은 결제까지 자동 허용")} enabled={Boolean(chat.phone_auto)} path={`/chats/${chat.id}/phone-auto`} risk={t("결제까지 자동 허용")} onChanged={onChanged}
    description={chat.phone_auto ? t("카드 정보 입력과 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다.") : forAll ? t("앱 설정에서 모든 채팅에 자동 허용을 켜 두어, 이 채팅도 카드 정보 입력과 결제를 묻지 않습니다.") : t("AI에게 시키면 휴대폰을 대신 조작합니다. 결제 단계에서만 묻습니다.")}>
    {phones.length ? <ul className="chat-phone-list">{phones.map((phone) => <li key={phone.id}><b>{phone.name}</b> {STATUS[phone.status]()}</li>)}</ul>
      : <p>{t("안드로이드 WAM 앱에 관리자로 로그인해 기기를 인증하고, 앱 설정(톱니)의 '휴대폰 조작'을 켜 주세요. 아이폰은 다른 앱을 조작할 방법이 없어 쓸 수 없습니다.")}</p>}
  </ChatSwitch>;
}
