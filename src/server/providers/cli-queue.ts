import fs from "node:fs";
import { parseCrossSessionMessage } from "../../shared/cross-session";

// 처음 읽을 때 되짚어 볼 기록 크기. 대기열은 지금 턴에서만 쌓이므로 끝부분이면 충분하다.
const INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_TRACKED_FILES = 200;
const MAX_GUESSES = 50;
// 꺼낸 글의 입력 기록은 바로 뒤에 남는다. 이보다 늦게 같은 글을 다시 넣었으면 앞의 입력 기록은 오지 않는 것으로 본다.
const READ_DELAY_MS = 2_000;
// 이만큼 지나도 오지 않은 입력 기록은 끝내 오지 않는 것으로 본다.
const GUESS_LIFE_MS = 30_000;

interface TrackedQueue {
  offset: number;
  rest: Buffer;
  // order는 대기열에 들어온 순서다. 잘못 뺀 글을 되돌릴 때 제자리를 찾는 데 쓴다.
  texts: Array<{ text: string; order: number }>;
  nextOrder: number;
  // 내용 없이 꺼냈다는 기록으로 짐작해 지운 항목들. 뒤따르는 입력 기록과 다르면 되돌린다(#294, #308).
  // 대기열이 비면 모두 꺼낸 것이 확실하므로 되돌리지 않는다(sure).
  guessed: Array<{ text: string; order: number; at: number; sure?: boolean }>;
  // 내용이 있는 기록으로 이미 뺀 글. 같은 글을 두 번 보냈을 때 뒤따르는 읽음 기록이 남은 하나까지 지우지 않게 한다.
  settled: string[];
}

const trackedFiles = new Map<string, TrackedQueue>();

const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();
// 백그라운드 작업 알림처럼 CLI가 스스로 넣은 항목인지 본다.
const isSystemEntry = (text: string): boolean => /^\s*<(task-notification|agent-message|system-reminder)\b/.test(text);

// 같은 글인지 비교할 값. 세션 간 메시지는 넣을 때와 뺄 때 태그의 속성이 달라(hop-chain) 보낸 곳과 본문만 본다(#294).
function queueKey(text: string): string {
  const peer = parseCrossSessionMessage(text);
  return peer ? `peer:${peer.from}:${normalize(peer.body)}` : normalize(text);
}

// 기록에 담긴 글. 사람 입력은 문자열이나 text 블록으로 남는다.
function recordedText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some((block) => block?.type === "tool_result")) return null;
  return content.flatMap((block) => typeof block?.text === "string" ? [block.text] : []).join("\n") || null;
}

// CLI가 실제로 읽은 글을 대기열에서 뺀다. 짐작으로 다른 글을 지웠으면 그 글을 되돌린다(#294).
function applyRead(state: TrackedQueue, content: unknown, unwrap: (text: string) => string, at: number): void {
  const text = recordedText(content);
  if (text === null) return;
  // 앞서 꺼낸 같은 글의 짐작이 나중에 넣은 글의 입력 기록을 가져가지 않게 한다(#308).
  state.guessed = state.guessed.filter((item) => !item.sure || !(at - item.at > GUESS_LIFE_MS));
  const key = queueKey(unwrap(text));
  const settled = state.settled.indexOf(key);
  if (settled >= 0) { state.settled.splice(settled, 1); return; }
  const right = state.guessed.findIndex((item) => queueKey(item.text) === key);
  if (right >= 0) { state.guessed.splice(right, 1); return; }
  const index = state.texts.findIndex((item) => queueKey(item.text) === key);
  // 대기열과 상관없는 기록이 먼저 올 수 있어, 짐작은 맞춰 볼 글이 나올 때까지 둔다(#303).
  if (index < 0) return;
  state.texts.splice(index, 1);
  const wrong = state.guessed.findIndex((item) => !item.sure);
  if (wrong >= 0) {
    const [back] = state.guessed.splice(wrong, 1);
    const later = state.texts.findIndex((item) => item.order > back.order);
    state.texts.splice(later < 0 ? state.texts.length : later, 0, { text: back.text, order: back.order });
  }
  settleGuesses(state);
}

// 대기열이 비었으면 짐작이 모두 맞은 것이다. 입력 기록이 끝내 오지 않는 짐작이 쌓이지 않게 최근 것만 둔다.
function settleGuesses(state: TrackedQueue): void {
  if (!state.texts.length) for (const item of state.guessed) item.sure = true;
  if (state.guessed.length > MAX_GUESSES) state.guessed.splice(0, state.guessed.length - MAX_GUESSES);
}

// 기록 한 줄이 대기열을 어떻게 바꾸는지 적용한다.
function applyRecord(state: TrackedQueue, line: string, unwrap: (text: string) => string): void {
  // 기다리는 글이 있을 때만 읽었다는 다른 기록을 살핀다.
  const mayRead = (state.texts.length > 0 || state.guessed.length > 0) && (line.includes("\"queued_command\"") || line.includes("\"type\":\"user\""));
  if (!mayRead && !line.includes("\"queue-operation\"")) return;
  let record: { type?: string; timestamp?: string; operation?: string; content?: unknown; isSidechain?: boolean; message?: { content?: unknown }; attachment?: { type?: string; prompt?: unknown } };
  try { record = JSON.parse(line) as typeof record; } catch { return; }
  if (record.isSidechain) return;
  const at = Date.parse(record.timestamp ?? "");
  if (record.type === "user") return applyRead(state, record.message?.content, unwrap, at);
  if (record.type === "attachment" && record.attachment?.type === "queued_command") return applyRead(state, record.attachment.prompt, unwrap, at);
  if (record.type !== "queue-operation") return;
  const { texts } = state;
  const text = typeof record.content === "string" ? unwrap(record.content) : null;
  if (record.operation === "enqueue") {
    if (text === null) return;
    // 앞서 꺼낸 같은 글의 짐작이 새로 넣은 글의 입력 기록을 가져가지 않게 한다(#308).
    state.guessed = state.guessed.filter((item) => !item.sure || at - item.at <= READ_DELAY_MS || queueKey(item.text) !== queueKey(text));
    texts.push({ text, order: state.nextOrder++ });
    return;
  }
  // 내용 없이 "꺼냄"만 남기는 기록은 사람이 보낸 글을 자동 알림보다 먼저 꺼낸다(실제 기록으로 확인).
  let index = texts.length ? Math.max(0, texts.findIndex((item) => !isSystemEntry(item.text))) : -1;
  if (text !== null) index = texts.findIndex((item) => queueKey(item.text) === queueKey(text));
  if (text !== null) state.guessed = [];
  else if (index >= 0) state.guessed.push({ ...texts[index], at });
  if (index >= 0) texts.splice(index, 1);
  settleGuesses(state);
  if (!texts.length) state.settled = [];
  else if (text !== null && index >= 0) state.settled.push(queueKey(text));
}

// Claude 기록 파일을 이어 읽어, CLI가 받아 두고 아직 시작하지 않은 사람 글만 돌려준다(#133).
export function readClaudeCliQueue(historyFile: string, unwrap: (text: string) => string): string[] {
  let descriptor: number;
  try { descriptor = fs.openSync(historyFile, "r"); } catch { return []; }
  try {
    const size = fs.fstatSync(descriptor).size;
    let state = trackedFiles.get(historyFile);
    let skipFirstLine = false;
    if (!state || state.offset > size) {
      const offset = Math.max(0, size - INITIAL_TAIL_BYTES);
      state = { offset, rest: Buffer.alloc(0), texts: [], nextOrder: 0, guessed: [], settled: [] };
      skipFirstLine = offset > 0;
    }
    trackedFiles.delete(historyFile);
    trackedFiles.set(historyFile, state);
    if (trackedFiles.size > MAX_TRACKED_FILES) trackedFiles.delete(trackedFiles.keys().next().value!);
    if (size > state.offset) {
      const added = Buffer.alloc(size - state.offset);
      const read = fs.readSync(descriptor, added, 0, added.length, state.offset);
      state.offset += read;
      const buffer = Buffer.concat([state.rest, added.subarray(0, read)]);
      // 쓰는 도중인 마지막 줄은 다음에 이어 읽는다. 글자 중간에서 잘리지 않게 바이트로 보관한다.
      const lastBreak = buffer.lastIndexOf(0x0a);
      state.rest = Buffer.from(buffer.subarray(lastBreak + 1));
      const lines = lastBreak < 0 ? [] : buffer.subarray(0, lastBreak).toString("utf8").split("\n");
      for (const line of skipFirstLine ? lines.slice(1) : lines) applyRecord(state, line, unwrap);
    }
    return state.texts.map((item) => item.text).filter((text) => !isSystemEntry(text));
  } finally {
    fs.closeSync(descriptor);
  }
}

const CODEX_QUEUE_HEADER = /^\s*•\s+(Messages to be submitted after next tool call|Messages to be submitted at end of turn|Queued follow-up inputs)\b/;

// Codex는 대기열을 기록에 남기지 않아 화면의 대기 목록에서 읽는다(#133). 긴 글은 화면에 보이는 만큼만 나온다.
export function readCodexCliQueue(screen: string): string[] {
  const items: string[] = [];
  let inQueue = false;
  for (const line of screen.split("\n")) {
    if (CODEX_QUEUE_HEADER.test(line)) { inQueue = true; continue; }
    if (!inQueue) continue;
    const start = /^\s*↳\s+(.*\S)\s*$/.exec(line);
    if (start) { items.push(start[1]); continue; }
    // 단축키 안내, 빈 줄, 구분선이 나오면 목록이 끝난 것이다.
    if (!/^\s{4,}\S/.test(line) || /edit last queued message/.test(line) || !items.length) { inQueue = false; continue; }
    items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

// CLI가 지금 화면에서 안내하는 "바로 보내기" 키. 안내가 없으면 Esc가 쌓인 글을 입력창으로 되돌리기만 할 수 있어 null이다.
export type CliSendNowKey = "claude_send_now" | "agy_send_now" | "grok_send_now" | "escape";

const AGY_QUEUE_HINT = /\s*\(alt\+m to send immediately\)\s*$/;
// 대기 중인 글이 있으면 agy의 맨 아랫줄이 이 안내로 바뀐다(실측).
export const AGY_QUEUE_FOOTER = /^\s*Press \S+ to edit queued messages\b/;
// 바로 보내기를 누른 뒤 agy가 글을 넘기는 동안 보이는 줄. 이때는 이미 보낸 것이다.
export const AGY_QUEUE_SENDING = /^\s*⎿\s+(?:Sending to agent|Sends once the cancel finishes)/m;

// agy는 대기열을 기록에 남기지 않아 입력창 바로 위의 "▸ 글" 줄에서 읽는다(#226). 여러 줄 글은 첫 줄만 보인다.
export function readAgyCliQueue(screen: string): string[] {
  const lines = screen.split("\n").filter((line) => line.trim());
  if (!AGY_QUEUE_FOOTER.test(lines.at(-1) ?? "")) return [];
  const rules = lines.flatMap((line, index) => /^\s*─{8,}\s*$/.test(line) ? [index] : []);
  const top = rules.at(-2);
  if (top === undefined) return [];
  const items: string[] = [];
  for (let index = top - 1; index >= 0; index -= 1) {
    if (/^\s*⎿\s+Send/.test(lines[index]) || /^\s*[↑↓] \d+ more lines/.test(lines[index])) continue;
    const text = /^\s*▸\s+(.*\S)\s*$/.exec(lines[index])?.[1];
    // 생각 요약 줄도 같은 기호를 쓴다.
    if (!text || /^Thought for \d/.test(text)) break;
    items.unshift(text.replace(AGY_QUEUE_HINT, ""));
  }
  return items;
}

export function agySendNowKey(screen: string): CliSendNowKey | null {
  return /\(alt\+m to send immediately\)/.test(screen) && !AGY_QUEUE_SENDING.test(screen) ? "agy_send_now" : null;
}

// Codex는 한 대화에 한 곳만 쓰게 하고, 두 번째로 연 화면에는 이 안내만 보여준다(#296, 0.180.0 실측).
export function codexOpenElsewhere(screen: string): boolean {
  // 대화에 같은 문구가 나와도 걸리지 않게 바로 아래의 조작 안내까지 맞춘다.
  return /^\s*(?:\S{1,2}\s+)?This conversation is open in another app\b[\s\S]{0,200}?\bpress\s+R\s+to\s+continue/m.test(screen);
}

// agy는 두 번째로 연 화면에 한 번 알리고 그대로 쓰게 한다(#296, 1.6.4 실측).
export function agyOpenElsewhere(screen: string): boolean {
  return /^\s*⚠\s+Conversation already open\b/m.test(screen);
}

export function claudeSendNowKey(screen: string): CliSendNowKey | null {
  return /Queued\s+·\s+ctrl\+x ctrl\+s to send now/.test(screen) ? "claude_send_now" : null;
}

export function codexSendNowKey(screen: string): CliSendNowKey | null {
  return /Messages to be submitted after next tool call[\s\S]{0,40}esc to interrupt and send immediately/.test(screen) ? "escape" : null;
}

// Grok은 대기 중인 글을 상태줄 바로 위에 "#1 글" 줄로 보여준다(#227, 1.0.116 실측).
export function readGrokCliQueue(screen: string): string[] {
  const lines = screen.split("\n");
  // 상태줄은 작업 중이면 "[stop]"으로 끝나고, 명령만 남았으면 "N queued"를 함께 적는다.
  const status = lines.reduce((found, line, index) => /\[stop\]\s*$/.test(line) || /·\s+\d+ queued\b/.test(line) ? index : found, -1);
  if (status < 0) return [];
  const items: string[] = [];
  for (let index = status - 1; index >= 0; index -= 1) {
    if (!lines[index].trim()) { if (items.length) break; continue; }
    const row = /^\s*#(\d+)\s+(.*\S)\s*$/.exec(lines[index]);
    if (!row) break;
    items.unshift(row[2]);
    if (row[1] === "1") return items;
  }
  return [];
}

// 입력창이 비어 있을 때만 Enter가 맨 위 글을 바로 보낸다. 쓰던 글이 있으면 그 글이 대기열로 들어가므로 누르지 않는다.
export function grokSendNowKey(screen: string): CliSendNowKey | null {
  const footer = screen.trimEnd().split("\n").at(-1) ?? "";
  return /^\s*Enter:send now\b/.test(footer) || /queued, Enter to send now/.test(screen) && !/Enter:queue|Enter:send\b/.test(footer) ? "grok_send_now" : null;
}
