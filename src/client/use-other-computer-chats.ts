import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiOn } from "./api";
import { chatActivity } from "./lib/approvals";
import type { ChatActivity, Json } from "./types";
import { t } from "./lib/i18n";

const REFRESH_MS = 15_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const PROJECT_CHATS_REFRESH_MS = 30_000;
const PROJECT_CHATS_LIMIT = 30;
export const MAIN_COMPUTER = t("메인");

export interface OtherComputerChat { nodeId: string | null; computer: string; chat: Json; activity: ChatActivity }
export interface OtherComputerApproval { nodeId: string | null; computer: string; item: Json }
export interface OtherComputers {
  chats: OtherComputerChat[];
  approvals: OtherComputerApproval[];
  // 답을 보낸 요청은 다음 조회를 기다리지 않고 목록에서 뺀다.
  forgetApproval: (nodeId: string | null, id: string) => void;
  // 그 컴퓨터에서 마지막으로 받은 채팅과 요청. 받은 적이 없으면 undefined다.
  lastSeen: (nodeId: string | null) => ComputerChats | undefined;
  // 보던 컴퓨터를 떠날 때 그 채팅을 넘겨받아, 다시 받을 때까지 목록에서 빠지지 않게 한다(#324).
  remember: (nodeId: string | null, seen: ComputerChats) => void;
}
export interface ComputerChats { chats: Json[]; pending: Json[] }

const approvalKey = (nodeId: string | null, id: unknown): string => `${nodeId ?? ""}:${String(id)}`;

// 지금 보고 있지 않은 컴퓨터에서 열려 있는 채팅과 답을 기다리는 요청을 모은다(#193, #297). 대기 중인 채팅도 넣는다(#196).
// 화면을 보는 동안만 다시 묻고, 꺼진 컴퓨터는 답이 늦으므로 드물게 묻는다. 답할 때마다 onAnswer로 켜져 있음을 알린다.
export function useOtherComputerChats(computers: Array<{ id: string; name: string }>, activeNodeId: string | null, enabled: boolean, onAnswer: (nodeId: string | null) => void): OtherComputers {
  const answer = useRef(onAnswer); answer.current = onAnswer;
  const [byComputer, setByComputer] = useState<Record<string, ComputerChats>>({});
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const others: Array<{ id: string | null; name: string }> = !enabled ? [] : [
    ...(activeNodeId === null || !computers.length ? [] : [{ id: null, name: MAIN_COMPUTER }]),
    ...computers.filter((computer) => computer.id !== activeNodeId),
  ];
  const key = others.map((computer) => `${computer.id ?? ""}:${computer.name}`).join("\n");
  useEffect(() => {
    if (!others.length) return;
    let active = true;
    const nextAt = new Map<string | null, number>();
    const load = (): void => {
      if (document.visibilityState !== "visible") return;
      for (const { id } of others) {
        if (Date.now() < (nextAt.get(id) ?? 0)) continue;
        nextAt.set(id, Infinity);
        // 꺼진 컴퓨터에 요청을 두 번 보내지 않게, 채팅을 받은 뒤에 승인 요청을 묻는다.
        void apiOn(id, "/chats?scope=active").then(async (chatData) => {
          if (active) answer.current(id);
          // 승인 요청을 받지 못해도 받은 채팅은 보인다.
          const approvals = await apiOn(id, "/approvals").then((data) => data.approvals as Json[] || [], () => null);
          nextAt.set(id, approvals ? 0 : Date.now() + RETRY_AFTER_FAILURE_MS);
          return { chats: chatData.chats || [], pending: (approvals ?? []).filter((item: Json) => item.status === "pending") };
        }).catch(() => { nextAt.set(id, Date.now() + RETRY_AFTER_FAILURE_MS); return { chats: [], pending: [] }; })
          .then((result) => { if (active) setByComputer((current) => ({ ...current, [id ?? ""]: result })); });
      }
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [key]);
  // 로그아웃하면 앞 사람이 보던 채팅을 남기지 않는다.
  useEffect(() => { if (!enabled) setByComputer({}); }, [enabled]);
  const forgetApproval = useCallback((nodeId: string | null, id: string): void => {
    setAnswered((current) => new Set(current).add(approvalKey(nodeId, id)));
  }, []);
  const remember = useCallback((nodeId: string | null, seen: ComputerChats): void => setByComputer((current) => ({ ...current, [nodeId ?? ""]: seen })), []);
  const lastSeen = (nodeId: string | null): ComputerChats | undefined => byComputer[nodeId ?? ""];
  const lists = others.map(({ id: nodeId, name: computer }) => {
    const { chats, pending: received } = byComputer[nodeId ?? ""] ?? { chats: [], pending: [] };
    const pending = received.filter((item) => !answered.has(approvalKey(nodeId, item.id)));
    return {
      chats: chats.map((chat) => ({ nodeId, computer, chat, activity: chatActivity(chat, pending) })).filter((item) => item.activity.className !== "stopped"),
      approvals: pending.map((item) => ({ nodeId, computer, item })),
    };
  });
  return { chats: lists.flatMap((item) => item.chats), approvals: lists.flatMap((item) => item.approvals), forgetApproval, lastSeen, remember };
}

export interface ProjectOnComputer { nodeId: string | null; computer: string; projectId: number }

// 같은 프로젝트를 둔 다른 컴퓨터의 채팅을 모아, 채팅 목록 하나에 함께 보여줄 수 있게 한다(#297).
export function useProjectChatsElsewhere(places: ProjectOnComputer[]): Array<{ nodeId: string | null; computer: string; chat: Json }> {
  const [loaded, setLoaded] = useState<{ key: string; chats: Record<string, Json[]> }>({ key: "", chats: {} });
  const key = places.map((place) => `${place.nodeId ?? ""}:${place.projectId}`).join("\n");
  useEffect(() => {
    if (!places.length) return;
    let active = true;
    const loading = new Set<string>();
    const retryAt = new Map<string, number>();
    const load = (): void => {
      if (document.visibilityState !== "visible") return;
      for (const { nodeId, projectId } of places) {
        const id = nodeId ?? "";
        if (loading.has(id) || Date.now() < (retryAt.get(id) ?? 0)) continue;
        loading.add(id);
        void apiOn(nodeId, `/chats?projectId=${projectId}&limit=${PROJECT_CHATS_LIMIT}`)
          .then((data) => { if (active) setLoaded((current) => ({ key, chats: { ...(current.key === key ? current.chats : {}), [id]: data.chats || [] } })); })
          // 꺼진 컴퓨터의 채팅은 마지막으로 받은 목록을 그대로 둔다.
          .catch(() => { retryAt.set(id, Date.now() + RETRY_AFTER_FAILURE_MS); }).finally(() => loading.delete(id));
      }
    };
    load();
    const timer = setInterval(load, PROJECT_CHATS_REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [key]);
  return useMemo(() => loaded.key !== key ? [] : places.flatMap(({ nodeId, computer }) => (loaded.chats[nodeId ?? ""] ?? []).map((chat) => ({ nodeId, computer, chat }))), [loaded, key]);
}
