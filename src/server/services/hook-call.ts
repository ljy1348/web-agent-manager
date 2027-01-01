import type { Request, Response } from "express";

// 답을 기다리는 훅 요청 하나. 시각은 밀리초이고, deadline이 지나면 훅이 스스로 끝낸다.
export interface HookCall { startedAt?: number; deadline?: number; signal?: AbortSignal }

// 기한을 알려 주지 않는 훅은 이전 버전에서 시작한 채팅의 것이다. 그때처럼 9분만 기다린다.
const OLD_HOOK_WAIT_MS = 9 * 60_000;

// 훅이 언제까지 기다릴 수 있는지 읽고, 답을 받기 전에 연결이 끊기면 알린다(#432).
export function readHookCall(request: Pick<Request, "headers">, response: Pick<Response, "on" | "writableEnded">): HookCall {
  const time = (name: string): number | undefined => { const value = Number(request.headers[name]); return Number.isSafeInteger(value) && value > 0 ? value : undefined; };
  const gone = new AbortController();
  response.on("close", () => { if (!response.writableEnded) gone.abort(); });
  const startedAt = time("x-wam-hook-started");
  return { startedAt: startedAt && Math.min(startedAt, Date.now()), deadline: time("x-wam-hook-deadline") ?? Date.now() + OLD_HOOK_WAIT_MS, signal: gone.signal };
}
