import React, { useEffect, useRef, useState } from "react";
import { Bot, Plus, SquareTerminal, X } from "lucide-react";
import type { ShellApproval, ShellState } from "../../../shared/shells";
import { api } from "../../api";
import { LinkState } from "../../components/LinkState";
import { useFreshCard } from "../../lib/fresh-card";
import { t } from "../../lib/i18n";
import type { Json } from "../../types";
import { TerminalPanel } from "../terminal/TerminalPanel";
import "./shell-panel.css";

type SetState = (state: ShellState) => void;

// TODO(#332): 터미널을 프로젝트가 함께 쓰던 옛 버전의 컴퓨터는 chatId 없이 projectId를 준다. 연결된 컴퓨터가 모두 1.0.0-preview.72 이상이면 지운다.
const belongs = (state: ShellState & { projectId?: number }, chatId?: number, projectId?: number): boolean => state.chatId === undefined ? state.projectId === projectId : state.chatId === chatId;

function message(error: unknown): string { return error instanceof Error ? error.message : t("요청을 처리하지 못했습니다."); }

// 채팅의 터미널 목록을 받아 온다. 다른 기기에서 바뀐 것도 함께 반영한다(#313).
export function useChatShells(chatId: number | undefined, projectId: number | undefined, socket: WebSocket | null, enabled: boolean): { state: ShellState | null; setState: SetState } {
  const [state, setState] = useState<ShellState | null>(null);
  // 열기나 승인의 답이 늦게 오는 사이 다른 채팅으로 옮겼으면 앞 채팅의 터미널을 보이지 않는다.
  const shown = useRef({ chatId, projectId });
  shown.current = { chatId, projectId };
  const apply = useRef((next: ShellState): void => { if (next && belongs(next, shown.current.chatId, shown.current.projectId)) setState(next); }).current;
  useEffect(() => {
    setState(null);
    if (!enabled || !chatId) return;
    let active = true;
    let received = false;
    // 터미널 기능이 없는 옛 버전의 컴퓨터에서는 단추만 보이고, 열 때 이유를 알린다.
    void api(`/chats/${chatId}/shells`).then((data) => { if (active && !received && data?.shells) apply(data.shells); }).catch(() => undefined);
    const receive = (event: MessageEvent): void => {
      if (typeof event.data !== "string" || !event.data.startsWith('{"type":"shell_state"')) return;
      const { payload } = JSON.parse(event.data) as { payload: ShellState };
      if (belongs(payload, chatId, projectId)) { received = true; setState(payload); }
    };
    socket?.addEventListener("message", receive);
    return () => { active = false; socket?.removeEventListener("message", receive); };
  }, [chatId, projectId, socket, enabled]);
  return { state: state && belongs(state, chatId, projectId) ? state : null, setState: apply };
}

// 업데이트하면 무엇이 멈추는지 알린다(#463).
function UpdateNotice({ source, stopsChats, working }: NonNullable<ShellApproval["update"]>): React.ReactElement {
  // 채팅이 유지되는 컴퓨터에서도 실행 중인 명령과 시험은 끊긴다.
  const stopped = working.filter((item) => stopsChats || item.kind !== "chat").map((item) => item.kind === "other" ? t("뒤에서 하는 작업") : item.name);
  return <>
    {source !== "official" && <small>{source === "preview" ? t("정식 버전이 아닌 시험용 프리뷰입니다.") : t("공개한 버전이 아니라 그 컴퓨터에서 직접 만든 앱입니다.")}</small>}
    <small>{stopsChats ? t("실행 중인 채팅이 꺼지며, 다시 열어 이어갈 수 있습니다.") : t("실행 중인 채팅은 유지됩니다.")}</small>
    {stopped.length > 0 && <small className="shell-request-place">{t("지금 하던 작업이 멈춥니다: {names}", { names: stopped.join(", ") })}</small>}
  </>;
}

// 에이전트가 터미널에 넣으려는 글을 보여주고 허용을 받는다. 패널을 닫아 두어도 채팅 위에 보인다.
export function ShellRequests({ chatId, state, onState }: { chatId: number; state: ShellState | null; onState: SetState }): React.ReactElement | null {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const approval = state?.approval ?? null;
  const fresh = useFreshCard(approval?.id);
  useEffect(() => { if (approval) setError(""); }, [approval?.id]);
  useEffect(() => { setError(""); }, [chatId]);
  // 허용했지만 넣지 못하면 요청은 끝나므로, 카드가 없어도 이유를 보인다.
  if (!approval) return error ? <div className="browser-requests" role="alert"><div className="browser-request"><p>{error}</p><div><button type="button" onClick={() => setError("")}>{t("닫기")}</button></div></div></div> : null;
  const decide = async (decision: "deny" | "once" | "always"): Promise<void> => {
    setBusy(true); setError("");
    try { onState((await api(`/chats/${approval.chatId}/shells/approval`, { method: "POST", body: JSON.stringify({ id: approval.id, decision }) })).shells); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  return <div className="browser-requests" role="alert">
    <div className="browser-request"><p><b>{approval.update ? t("AI가 {computer}의 WAM을 업데이트하려고 합니다", { computer: approval.computer ?? "" }) : approval.computer ? t("AI가 {computer}에서 명령을 실행하려고 합니다", { computer: approval.computer }) : t("AI가 터미널 {number}에 입력하려고 합니다", { number: approval.number })}</b>
      {!approval.update && <small>{approval.kind === "key" ? t("키 누르기") : approval.kind === "text" ? t("글만 넣기 · 실행하지 않음") : t("넣고 바로 실행")}</small>}
      {approval.place && <small className="shell-request-place">{approval.place}</small>}
      <code className="shell-request-input">{approval.input}</code>
      {approval.update && <UpdateNotice {...approval.update} />}
      {approval.command && <small>{t("지금 {command} 실행 중", { command: approval.command })}</small>}</p>
      <div><button type="button" disabled={busy || fresh} onClick={() => void decide("deny")}>{t("거절")}</button><button type="button" disabled={busy || fresh} title={approval.computer ? t("이 채팅은 이 컴퓨터에 묻지 않고 명령하고 업데이트합니다") : t("이 채팅은 이 터미널에 묻지 않고 입력합니다")} onClick={() => void decide("always")}>{t("계속 허용")}</button><button type="button" className="primary" disabled={busy || fresh} onClick={() => void decide("once")}>{t("한 번 허용")}</button></div>
    </div>
    {error && <p className="browser-error">{error}</p>}
  </div>;
}

// 채팅 옆에서 명령을 실행하는 터미널. 에이전트가 같은 화면을 읽는다(#313).
export function ShellPanel({ chat, state, onState, socket, onClose, onAsk, floating }: { chat: Json; state: ShellState | null; onState: SetState; socket: WebSocket | null; onClose: () => void; onAsk: (number: number) => void; floating: boolean }): React.ReactElement {
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shells = state?.shells ?? [];
  const current = shells.find((item) => item.id === selected) ?? shells.at(-1) ?? null;
  // 고르지 않았어도 보던 탭을 붙들어, 다른 곳에서 터미널이 생기거나 닫혀도 화면이 바뀌지 않게 한다(#381).
  if (current && current.id !== selected) setSelected(current.id);
  const run = async (request: () => Promise<Json>, after?: (next: ShellState) => void): Promise<void> => {
    setBusy(true); setError("");
    try { const { shells: next } = await request() as { shells: ShellState }; onState(next); after?.(next); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const open = (): void => {
    const known = new Set(shells.map((item) => item.id));
    void run(() => api(`/chats/${chat.id}/shells`, { method: "POST" }), (next) => setSelected(next.shells.find((item) => !known.has(item.id))?.id ?? null));
  };
  // 목록의 명령은 받은 때의 것이라, 닫기 직전에 다시 확인하고 돌고 있으면 묻는다.
  const close = (id: string, number: number): void => void run(async () => {
    const latest = await api(`/chats/${chat.id}/shells`) as { shells: ShellState };
    const target = latest.shells.shells.find((item) => item.id === id);
    if (!target || target.command !== "" && !window.confirm(target.command ? t("터미널 {number}에서 {command} 실행 중입니다. 끝내고 닫을까요?", { number, command: target.command }) : t("터미널 {number}번을 닫으면 실행 중인 명령도 끝납니다. 닫을까요?", { number }))) return latest;
    return api(`/chats/${chat.id}/shells/${id}`, { method: "DELETE" });
  });
  return <aside className={`browser-panel shell-panel${floating ? " floating" : ""}`} role={floating ? "dialog" : undefined} aria-modal={floating || undefined} aria-label={t("터미널")}>
    <div className="shell-bar">
      <div className="shell-tabs">{shells.map((item) => <span key={item.id} className={item.id === current?.id ? "active" : ""}>
        <button type="button" aria-pressed={item.id === current?.id} title={item.cwd} onClick={() => setSelected(item.id)}>{t("터미널 {number}", { number: item.number })}</button>
        <button type="button" className="icon-button" disabled={busy} aria-label={t("터미널 {number} 닫기", { number: item.number })} onClick={() => close(item.id, item.number)}><X size={14} aria-hidden="true" /></button>
      </span>)}</div>
      {current && <LinkState socket={socket} />}
      {current && <button type="button" className="icon-button" disabled={busy} aria-label={t("새 터미널")} title={t("새 터미널")} onClick={open}><Plus size={17} aria-hidden="true" /></button>}
      {current && <button type="button" className="shell-ask" title={t("입력창에 이 터미널을 봐 달라는 글을 넣습니다")} onClick={() => onAsk(current.number)}><Bot size={16} aria-hidden="true" />{t("AI에게 보여주기")}</button>}
      <button type="button" className="icon-button" aria-label={t("터미널 접기")} title={t("접기 · 명령은 계속 실행됩니다")} onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </div>
    {error && <p className="browser-error" role="alert">{error}</p>}
    {current ? <div className="shell-screen"><TerminalPanel key={current.id} chat={chat} socket={socket} shell={current} /></div>
      : <div className="browser-empty"><SquareTerminal size={28} aria-hidden="true" /><b>{t("명령을 실행하고 AI와 함께 봅니다")}</b>
        <p>{t("채팅의 작업 폴더에서 열립니다. AI는 화면을 읽을 수 있고, 입력하려면 허용을 받아야 합니다.")}</p>
        <button type="button" className="primary" disabled={busy} onClick={open}>{t("터미널 열기")}</button></div>}
  </aside>;
}
