import React, { useEffect, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import type { BrowserPlace } from "../../../shared/browser-seat";
import { api, getActiveFederationNode } from "../../api";
import { useComputerSocket } from "../../lib/computer-socket";
import { t } from "../../lib/i18n";
import type { Json } from "../../types";

export interface BrowserView {
  // 브라우저가 있는 곳. 다른 컴퓨터의 자리를 받기 전이거나 받지 못했으면 null이다.
  place: BrowserPlace | null;
  socket: WebSocket | null;
  // 채팅에서 고른 컴퓨터. null이면 채팅이 도는 컴퓨터다.
  chosen: string | null;
  // 고를 수 있는 컴퓨터. 없으면 고르는 칸을 보이지 않는다.
  computers: Array<{ id: string; name: string }>;
  // 다른 컴퓨터에서 도는 채팅을 보고 있어 고를 수 없는지
  elsewhere: boolean;
  saving: boolean;
  // 쓰던 중에 그 컴퓨터와 연결이 끊긴 채인지. 잠깐 다시 잇는 동안은 아니다.
  lost: boolean;
  error: string;
  choose: (computer: string | null) => void;
  retry: () => void;
}

// 이만큼 다시 이어지지 않으면 끊겼다고 알린다. 연결은 3초마다 다시 해 본다.
const LOST_MS = 5_000;

const reason = (error: unknown): string => error instanceof Error ? error.message : t("요청을 처리하지 못했습니다.");

// 이 채팅의 브라우저가 있는 곳. 고른 컴퓨터와 자리와 실시간 연결은 모두 이 하나에서 나오므로 서로 다른 컴퓨터를 가리킬 수 없다(#396).
// place는 서버가 알려 준 자리로, 아직 모르면 null이다. listed는 이 값을 정할 때 채팅에 적혀 있던 컴퓨터다.
interface Spot { chatId: number; listed: string | null; place: BrowserPlace | null; error: string }

// 채팅에 적힌 컴퓨터는 늦게 바뀌고, 목록에 없는 위임 채팅에서는 바뀌지 않는다. 그래서 적힌 것이 달라졌을 때만 따르고, 이미 아는 곳이면 자리를 그대로 쓴다.
const follow = (spot: Spot, chatId: number, listed: string | null): Spot => spot.chatId === chatId && spot.listed === listed ? spot
  : { chatId, listed, place: spot.chatId === chatId && spot.place?.nodeId === listed ? spot.place : null, error: "" };

// 채팅의 브라우저가 어느 컴퓨터에 있는지 정하고, 다른 컴퓨터면 그쪽의 실시간 연결을 연다(#396). 고르지 않은 채팅은 지금 보는 컴퓨터의 연결을 그대로 쓴다.
export function useBrowserView(chat: Json | null | undefined, main: WebSocket | null, computers: Array<{ id: string; name: string }>, enabled: boolean, refresh: () => Promise<unknown>): BrowserView {
  const chatId = Number(chat?.id) || 0; const projectId = Number(chat?.project_id) || 0; const elsewhere = getActiveFederationNode() !== null;
  const [held, setSpot] = useState<Spot>({ chatId: 0, listed: null, place: null, error: "" });
  const spot = follow(held, chatId, enabled && chat?.browser_node || null); if (spot !== held) setSpot(spot);
  const node = spot.place ? spot.place.nodeId : spot.listed;
  // 컴퓨터를 바꾸는 중인 채팅들. 다른 채팅에 다녀와도 남아, 앞의 답이 오기 전에 또 골라 늦게 온 앞의 답이 나중 것을 덮는 일이 없다.
  const [changing, setChanging] = useState<number[]>([]); const saving = changing.includes(chatId);
  const [attempt, setAttempt] = useState(0); const [lost, setLost] = useState<string | null>(null);
  // 연결을 해제했거나 상태만 보는 컴퓨터는 이을 수 없으므로 되풀이해 잇지 않는다.
  const remote = useComputerSocket(!elsewhere && computers.some(({ id }) => id === node) ? node : null, attempt); const connected = Boolean(remote);
  // 답을 기다리는 사이 다른 채팅으로 옮겼으면 쓰지 않는다.
  const settle = (change: Partial<Spot>): void => setSpot((now) => now.chatId === chatId ? { ...now, ...change } : now);
  // 자리를 묻는다. 마지막에 물은 것의 답만 써서, 늦게 온 앞의 답이 새로 고른 곳을 되돌리지 않게 한다. 묻는 동안에는 보던 화면을 그대로 둔다.
  const asked = useRef({ chatId });
  const ask = (): void => {
    if (elsewhere) return;
    const mine = asked.current = { chatId }; const answer = (change: Partial<Spot>): void => { if (mine === asked.current) settle(change); };
    void api(`/chats/${chatId}/browser-computer`).then((data) => answer({ place: data.place, error: "" }), (error: unknown) => answer({ error: reason(error) }));
  };
  useEffect(() => { asked.current = { chatId }; if (spot.listed && !spot.place) ask(); }, [chatId, spot.listed]);
  // 끊긴 사이 그 컴퓨터가 다시 켜졌을 수 있어, 같은 컴퓨터에 다시 이어지면 자리를 새로 묻는다. 꺼져 있어 받지 못한 자리도 이때 받는다.
  const linked = useRef<string | null>(null);
  useEffect(() => { if (!remote) return; if (!spot.place || linked.current === node) ask(); linked.current = node; }, [remote]);
  // 에이전트나 다른 화면이 컴퓨터를 바꿨다는 소식. 위임 채팅은 목록을 다시 받아도 그대로이므로 여기에서 직접 묻는다.
  useEffect(() => {
    if (!main || !chatId || !enabled || elsewhere) return;
    const heard = (event: MessageEvent): void => { if (typeof event.data === "string" && event.data.startsWith('{"type":"chat_browser_computer"') && JSON.parse(event.data).payload?.chatId === chatId) ask(); };
    main.addEventListener("message", heard); return () => main.removeEventListener("message", heard);
  }, [main, chatId, enabled, elsewhere]);
  useEffect(() => { setLost(null); if (connected || !node) return; const timer = window.setTimeout(() => setLost(node), LOST_MS); return () => window.clearTimeout(timer); }, [chatId, node, connected]);
  const choose = (computer: string | null): void => {
    if (computer === node || saving) return;
    setChanging((now) => [...now, chatId]); settle({ error: "" });
    void api(`/chats/${chatId}/browser-computer`, { method: "PUT", body: JSON.stringify({ computer }) }).then(async (data) => {
      // 채팅 목록을 기다리지 않고 옮긴다. 바꾸기 전에 물어 둔 자리의 답은 버린다. 그사이 옮겨 간 채팅이 물은 것은 버리지 않는다. 목록을 받지 못해도 브라우저는 이미 옮겼다.
      if (asked.current.chatId === chatId) asked.current = { chatId }; settle({ place: data.place, error: "" }); await refresh().catch(() => undefined);
    }).catch((error: unknown) => settle({ error: reason(error) })).finally(() => setChanging((now) => now.filter((id) => id !== chatId)));
  };
  return {
    place: node ? spot.place : chatId ? { nodeId: getActiveFederationNode(), name: null, chatId, projectId } : null,
    socket: node ? remote : main, chosen: node, computers, elsewhere, saving, lost: lost !== null && lost === node && spot.place !== null, choose,
    // 그 컴퓨터가 고른 또 다른 컴퓨터는 여기에서 이을 수 없다.
    error: elsewhere && node ? t("이 채팅의 브라우저는 채팅이 도는 컴퓨터에 연결된 다른 컴퓨터에 있어 여기에서는 볼 수 없습니다.") : spot.error,
    retry: () => { settle({ error: "" }); setAttempt((value) => value + 1); ask(); },
  };
}

// 브라우저를 켤 컴퓨터를 고르는 칸. 연결된 컴퓨터가 없으면 보이지 않는다.
export function BrowserComputerSelect({ view }: { view: BrowserView }): React.ReactElement | null {
  const { computers, chosen, elsewhere, saving, choose } = view;
  if (elsewhere) return computers.length ? <p className="browser-computer-note">{t("다른 컴퓨터에서 열기는 메인에서 도는 채팅만 할 수 있습니다.")}</p> : null;
  if (!computers.length && !chosen) return null;
  return <label className="browser-size browser-computer"><span>{t("켤 컴퓨터")}</span><select aria-label={t("브라우저를 켤 컴퓨터")} value={chosen ?? ""} disabled={saving} onChange={(event) => choose(event.target.value || null)}>
    <option value="">{t("이 채팅이 도는 컴퓨터")}</option>
    {computers.map((computer) => <option key={computer.id} value={computer.id}>{computer.name}</option>)}
    {chosen && !computers.some((computer) => computer.id === chosen) && <option value={chosen} disabled>{t("쓸 수 없는 컴퓨터")}</option>}
  </select></label>;
}

// 쓰던 중에 끊기면 보던 화면 위에 알린다. 다시 붙으면 저절로 사라진다.
export function BrowserLost({ view, name }: { view: BrowserView; name: string | null }): React.ReactElement | null {
  return view.lost && name ? <div className="browser-lost"><div role="alert"><b>{t("{name}과(와) 연결이 끊겼습니다", { name })}</b><p>{t("보이는 화면은 끊기기 전의 것입니다. 그 컴퓨터가 다시 켜지면 저절로 이어집니다.")}</p><button type="button" onClick={view.retry}>{t("다시 시도")}</button></div></div> : null;
}

// 다른 컴퓨터의 브라우저를 보고 있음을 알리는 이름표
export function BrowserComputerName({ name }: { name: string | null }): React.ReactElement | null {
  return name ? <span className="browser-computer-name" title={t("{name}에서 켠 브라우저", { name })}><Monitor size={14} aria-hidden="true" /><span>{name}</span></span> : null;
}
