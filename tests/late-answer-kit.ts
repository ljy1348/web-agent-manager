import type { AppDatabase } from "../src/server/core/database";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { LateAnswerService } from "../src/server/services/late-answers";

// 늦은 답을 채팅에 보내는 실제 서비스에, 보낸 글만 적는 대기열을 잇는다. hook.before는 글을 넣기 직전에 부른다.
export function lateAnswerKit(database: AppDatabase) {
  const sent: Array<{ chatId: number; text: string }> = []; const hook = { before: (): void => undefined };
  const queue = new ChatPromptQueueService(database, { broadcast: () => undefined }, async (_chatId, text) => text, {
    autoDrainDelayMs: 5, sendIfAllowed: async (chatId, text, allowed) => { hook.before(); if (!allowed()) return false; sent.push({ chatId, text }); return true; },
  });
  return { sent, hook, queue, late: new LateAnswerService(database, queue), close: () => queue.close() };
}
