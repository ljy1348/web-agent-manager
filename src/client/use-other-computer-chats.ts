import { useEffect, useState } from "react";
import { api } from "./api";
import { chatActivity } from "./lib/approvals";
import type { ChatActivity, Json } from "./types";

const REFRESH_MS = 15_000;
const RETRY_AFTER_FAILURE_MS = 60_000;

export interface OtherComputerChat { nodeId: string | null; computer: string; chat: Json; activity: ChatActivity }

// 메인 컴퓨터는 원격 화면을 보는 중에도 이 서버에 직접 묻는다.
async function read(nodeId: string | null, path: string): Promise<any> {
  if (nodeId !== null) return api(`/federation/nodes/${encodeURIComponent(nodeId)}/api${path}`);
  const response = await fetch(`/api${path}`);
  if (!response.ok) throw new Error("메인 컴퓨터의 채팅을 불러오지 못했습니다.");
  return response.json();
}

// 지금 보고 있지 않은 컴퓨터에서 열려 있는 채팅을 모은다(#193). 대기 중인 채팅도 넣는다(#196). 화면을 보는 동안만 다시 묻고,
// 꺼진 컴퓨터는 답이 늦으므로 드물게 묻는다.
export function useOtherComputerChats(computers: Array<{ id: string; name: string }>, activeNodeId: string | null, enabled: boolean): OtherComputerChat[] {
  const [chatsByComputer, setChatsByComputer] = useState<Record<string, OtherComputerChat[]>>({});
  const others: Array<{ id: string | null; name: string }> = !enabled ? [] : [
    ...(activeNodeId === null || !computers.length ? [] : [{ id: null, name: "메인" }]),
    ...computers.filter((computer) => computer.id !== activeNodeId),
  ];
  const key = others.map((computer) => `${computer.id ?? ""}:${computer.name}`).join("\n");
  useEffect(() => {
    if (!others.length) return;
    let active = true;
    const nextAt = new Map<string | null, number>();
    const load = (): void => {
      if (document.visibilityState !== "visible") return;
      for (const { id, name } of others) {
        if (Date.now() < (nextAt.get(id) ?? 0)) continue;
        nextAt.set(id, Infinity);
        // 꺼진 컴퓨터에 요청을 두 번 보내지 않게, 채팅을 받은 뒤에 승인 요청을 묻는다.
        void read(id, "/chats?scope=active").then(async (chatData) => {
          const approvalData = await read(id, "/approvals");
          nextAt.set(id, 0);
          const pending = (approvalData.approvals || []).filter((item: Json) => item.status === "pending");
          return (chatData.chats || []).map((chat: Json) => ({ nodeId: id, computer: name, chat, activity: chatActivity(chat, pending) }))
            .filter((item: OtherComputerChat) => item.activity.className !== "stopped");
        // 채팅은 받고 승인 요청에서 실패해도 여기서 받아야 다음에 다시 묻는다.
        }).catch(() => { nextAt.set(id, Date.now() + RETRY_AFTER_FAILURE_MS); return []; })
          .then((chats: OtherComputerChat[]) => { if (active) setChatsByComputer((current) => ({ ...current, [id ?? ""]: chats })); });
      }
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [key]);
  return others.flatMap((computer) => chatsByComputer[computer.id ?? ""] ?? []);
}
