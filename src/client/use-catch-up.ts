import { useEffect, useRef, useState } from "react";
import type { Json } from "./types";

export interface CatchUp { chatId: number; state: "loading" | "failed" | "done"; firstNewId: string | null }

// 앱에 돌아오면 두 신호가 이어서 올 수 있다. 그 사이에 찾은 새 답변 표시를 바로 지우지 않는다.
const KEEP_MARK_MS = 5_000;

// 나가기 전에 본 기록에 없는 첫 답변. 사용자가 보낸 글이 뒤늦게 확정된 것은 새 답변이 아니다.
export function firstNewReply(known: ReadonlySet<string>, incoming: Json[]): string | null {
  return incoming.find((item) => !item.optimistic && item.role !== "user" && !known.has(String(item.id)))?.id ?? null;
}

// 앱에 돌아왔을 때 보이는 것이 이전 내용인지, 어디부터 새 답변인지 알려 준다(#260).
export function useCatchUp(chatId: number | null): { catchUp: CatchUp | null; begin: (chatId: number, messages: Json[]) => void; finish: (chatId: number, messages: Json[]) => void; fail: () => void; clear: () => void } {
  const [catchUp, setCatchUp] = useState<CatchUp | null>(null);
  const pending = useRef<{ chatId: number; known: Set<string> } | null>(null);
  const finishedAt = useRef(0);
  function clear(): void { pending.current = null; setCatchUp(null); }
  useEffect(() => clear, [chatId]);
  return {
    catchUp, clear,
    begin(id, messages) {
      const known = new Set(messages.filter((item) => !item.optimistic).map((item) => String(item.id)));
      if (!known.size) return;
      // 받기 전에 다시 나갔다 오면 처음 나갈 때를 기준으로 삼는다.
      if (pending.current?.chatId !== id) pending.current = { chatId: id, known };
      const keep = Date.now() - finishedAt.current < KEEP_MARK_MS;
      setCatchUp((current) => ({ chatId: id, state: "loading", firstNewId: keep && current?.chatId === id ? current.firstNewId : null }));
    },
    finish(id, messages) {
      if (pending.current?.chatId !== id) return;
      const firstNewId = firstNewReply(pending.current.known, messages);
      pending.current = null; finishedAt.current = Date.now();
      setCatchUp((current) => ({ chatId: id, state: "done", firstNewId: firstNewId ?? current?.firstNewId ?? null }));
    },
    fail() { if (pending.current) setCatchUp((current) => current && { ...current, state: "failed" }); },
  };
}
