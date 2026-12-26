// 분기·이어하기·백업 복원 뒤에도 AI가 앞 대화를 아는지 실제 CLI로 확인한다(#247). AI에게 간 요청에 앞에서 말한 낱말이 들어 있는지로 판정한다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

export interface ContextCheck {
  ok(method: string, route: string, body?: unknown): Promise<any>;
  step(name: string, run: () => Promise<string | void>): Promise<boolean>;
  ai: { bodies: string[] };
  projectId: number;
  providers: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// CLI가 대화를 두는 곳. 새 컴퓨터처럼 만들 때 이 안에서 해당 대화만 지운다.
const STORES = [".claude/projects", ".codex/sessions", ".grok/sessions", ".gemini/antigravity-cli/brain", ".gemini/antigravity-cli/conversations"];

// 이 대화 번호가 이름에 든 파일과 폴더를 모두 지운다.
function wipeSession(sessionId: string): void {
  const visit = (directory: string): void => {
    for (const entry of fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }) : []) {
      const target = path.join(directory, entry.name);
      if (entry.name.includes(sessionId)) fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      else if (entry.isDirectory()) visit(target);
    }
  };
  for (const store of STORES) visit(path.join(os.homedir(), store));
  const list = path.join(os.homedir(), ".gemini/antigravity-cli/conversation_summaries.db");
  if (!fs.existsSync(list)) return;
  const database = new Database(list); database.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(sessionId); database.close();
}

export async function checkChatContext({ ok, step, ai, projectId, providers }: ContextCheck): Promise<void> {
  const row = async (id: number): Promise<any> => (await ok("GET", `/chats/${id}`)).chat;
  async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
    let last: unknown;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(300)) {
      try { const value = await read(); last = value; if (accept(value)) return value; } catch (error) { last = error; }
    }
    throw new Error(`${what}: ${timeoutMs / 1000}초 안에 되지 않았습니다. 마지막: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 500)}`);
  }
  // 답이 화면보다 먼저 기록되면 작업 중 표시가 잠깐 꺼졌다 켜질 수 있어, 1.5초 동안 이어서 꺼져 있을 때 끝난 것으로 본다.
  async function idle(id: number): Promise<void> {
    let since = 0;
    await until("작업 끝", () => row(id), (chat) => { if (chat.busy || !chat.provider_session_id) since = 0; else since ||= Date.now(); return Boolean(since) && Date.now() - since >= 1_500; });
  }
  // 메시지를 보내고, 그 메시지가 든 AI 요청을 돌려준다.
  async function send(id: number, text: string): Promise<string> {
    await until("CLI 준비", () => row(id), (chat) => chat.status === "running" && !chat.busy, 60_000); await sleep(3_000);
    const from = ai.bodies.length;
    await ok("POST", `/chats/${id}/messages`, { text });
    await until("답변", () => ok("GET", `/chats/${id}/messages`), (value) => JSON.stringify(value).includes(`가짜 응답입니다: ${text}`));
    await idle(id);
    return ai.bodies.slice(from).filter((body) => body.includes(text)).join("\n");
  }
  const stopAndDelete = async (id: number): Promise<void> => {
    await ok("POST", `/chats/${id}/stop`); await until("중지", () => row(id), (chat) => chat.status === "stopped"); await sleep(1_500);
    await ok("DELETE", `/chats/${id}`); await until("삭제", async () => (await ok("GET", `/chats?projectId=${projectId}`)).chats.some((chat: any) => chat.id === id), (found) => !found);
  };

  for (const [index, provider] of providers.entries()) {
    const word = `고래${crypto.randomBytes(3).toString("hex")}`; const second = `갈래${crypto.randomBytes(3).toString("hex")}`;
    let source = 0; let branch = 0;
    const ready = await step(`${provider}: 분기한 채팅이 앞 대화를 기억하고, 원래 채팅과 섞이지 않는다`, async () => {
      source = (await ok("POST", "/chats", { projectId, provider })).chat.id;
      await send(source, `외울 낱말 ${word}`);
      branch = (await ok("POST", `/chats/${source}/fork`, {})).chat.id;
      assert.ok((await send(branch, `분기에서 ${second}`)).includes(word), "분기한 채팅의 요청에 앞 대화가 없습니다.");
      const [from, to] = [await row(source), await row(branch)];
      assert.notEqual(from.provider_session_id, to.provider_session_id);
      const original = await send(source, `원래 채팅에서 ${word}`);
      assert.ok(!original.includes(second), "분기한 채팅의 글이 원래 채팅에 섞였습니다.");
    });
    if (!ready) continue;
    const next = providers[(index + 1) % providers.length];
    await step(`${provider} → ${next}: 이어하기로 연 채팅이 지난 대화를 받는다`, async () => {
      const from = ai.bodies.length;
      const { chat } = await ok("POST", `/chats/${source}/continue`, { provider: next, instruction: "" });
      const body = await until("첫 메시지", async () => ai.bodies.slice(from).find((value) => value.includes("[WAM 이어하기]")) ?? "", Boolean, 90_000);
      const file = new RegExp(`[^\\s"'\`@()]*continued-from-${source}\\.md`).exec(JSON.stringify(JSON.parse(body)).replaceAll("\\\\", "/"))?.[0] ?? "";
      const project = (await ok("GET", "/projects")).projects.find((item: any) => item.id === projectId).path;
      const saved = [path.join(project, file.slice(file.indexOf(".web-agent-manager"))), file].find((name) => name && fs.existsSync(name));
      assert.ok(saved, `지난 대화 파일을 찾지 못했습니다: ${file}`);
      const text = fs.readFileSync(saved, "utf8");
      assert.ok(text.includes(word) && text.includes("가짜 응답입니다"), text.slice(0, 400));
      await until("답변", () => ok("GET", `/chats/${chat.id}/messages`), (value) => JSON.stringify(value).includes("가짜 응답입니다"));
      await ok("POST", `/chats/${chat.id}/stop`);
    });
    await step(`${provider}: CLI 기록이 모두 사라져도 백업을 복원하면 앞 대화를 기억한다`, async () => {
      const ids = [(await row(source)).provider_session_id, (await row(branch)).provider_session_id];
      const saved: string[] = [];
      for (const id of [source, branch]) saved.push((await ok("POST", `/chats/${id}/backup`)).backup.id);
      for (const id of [branch, source]) await stopAndDelete(id);
      ids.forEach(wipeSession);
      // 분기한 채팅만 되살려도 원래 대화에서 온 앞부분까지 이어져야 한다.
      for (const [order, name] of [[1, "분기"], [0, "원래"]] as const) {
        const restored = await ok("POST", `/session-backups/${encodeURIComponent(saved[order])}/restore`);
        assert.equal(restored.resumable, true);
        await ok("POST", `/chats/${restored.chat.id}/start`);
        const body = await send(restored.chat.id, `복원한 ${name} 채팅 ${crypto.randomBytes(2).toString("hex")}`);
        assert.ok(body.includes(`외울 낱말 ${word}`), `복원한 ${name} 채팅의 요청에 앞 대화가 없습니다.`);
        if (order) assert.ok(body.includes(second), "분기한 뒤의 대화가 없습니다.");
        await ok("POST", `/chats/${restored.chat.id}/stop`);
      }
    });
  }
}
