import crypto from "node:crypto";

// Claude CLI가 드물게 작업 도중의 자동 압축 뒤로 user·assistant 줄을 쓰지 않는다(2.1.357에서 확인, #217).
// 다음 요청을 남기는 api-request-blob 줄에는 내용이 있으므로, 일반 줄이 없을 때만 거기서 되살린다.
// TODO(CLI가 압축 뒤에도 일반 줄을 빠짐없이 쓰게 되면): 이 파일과 부르는 곳을 지운다.

type Json = Record<string, unknown>;
type Block = Json & { type?: string };
interface Queued { content: string; at: string }
export interface LostRecordState {
  // 최근에 일반 줄로 본 응답 id와, 도구 호출 id나 글의 지문.
  replies: string[]; seen: string[];
  // 직전 요청 뒤에 나온 내용. 다음 요청 줄이 어떤 것을 실었는지 알려 준다.
  blobs: Record<string, { role: string; content: string | Block[] }>;
  queued: Queued[];
  // 되살린 것. 일반 줄이 뒤늦게 써지면 두 번 보이지 않게 건너뛴다.
  recovered: string[];
}
export function emptyLostRecordState(): LostRecordState { return { replies: [], seen: [], blobs: {}, queued: [], recovered: [] }; }

const RECENT = 200;
const remember = (list: string[], value: unknown): string[] => typeof value === "string" && value && list.at(-1) !== value ? [...list, value].slice(-RECENT) : list;
const blocksOf = (content: unknown): Block[] => typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter((item): item is Block => Boolean(item) && typeof item === "object") : [];
const textOf = (block: Block): string => block.type === "text" && typeof block.text === "string" ? block.text : "";
// 사람이 친 말이 아니라 CLI가 요청에 끼워 넣은 글.
const INJECTED = /^\s*(?:<[a-z]|\[SYSTEM NOTIFICATION|\[Request interrupted|The user sent a new message while|The following (?:MCP|tools|skills|deferred)|Tool loaded\.)/;

// 턴의 마지막 답은 종료 알림과 요청 기록 어디서 먼저 받아도 같은 id를 쓴다.
export function lostReplyId(text: string): string { return `reply-${crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 32)}`; }

// 블록이 같은 것인지 견줄 값. 도구 호출은 id, 글은 지문이다.
function keyOf(block: Block): string {
  const text = textOf(block) || (block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "");
  return block.type === "tool_use" ? String(block.id ?? "") : text.trim() ? lostReplyId(text) : "";
}

// 줄 하나를 보고, 빠진 것이 있으면 일반 줄과 같은 모양으로 돌려준다. skip이면 이미 되살려 보여 준 줄이다.
export function recoverLostRecords(state: LostRecordState, record: Json): { skip: boolean; records: Json[] } {
  const nothing = { skip: false, records: [] };
  const message = record.message && typeof record.message === "object" ? record.message as Json : null;
  if (record.isSidechain === true) return nothing;
  if (record.type === "assistant") {
    if (typeof message?.id === "string" && state.recovered.includes(message.id)) return { skip: true, records: [] };
    state.replies = remember(state.replies, message?.id);
    for (const block of blocksOf(message?.content)) state.seen = remember(state.seen, keyOf(block));
    return nothing;
  }
  if (record.type === "user") {
    const blocks = blocksOf(message?.content);
    return { skip: state.recovered.length > 0 && blocks.some((block) => state.recovered.includes(String(block.tool_use_id ?? "")) || (textOf(block) !== "" && state.recovered.includes(lostReplyId(textOf(block))))), records: [] };
  }
  if (record.type === "attachment") {
    const attachment = record.attachment as Json | undefined;
    if (attachment?.type !== "queued_command") return nothing;
    const prompt = blocksOf(attachment.prompt).map(textOf).join("\n").trim();
    state.queued = state.queued.filter((item) => item.content.trim() !== prompt);
    return { skip: prompt !== "" && state.recovered.includes(lostReplyId(prompt)), records: [] };
  }
  if (record.type === "queue-operation") {
    if (record.operation === "enqueue" && typeof record.content === "string" && !INJECTED.test(record.content)) state.queued = [...state.queued, { content: record.content, at: String(record.timestamp ?? "") }].slice(-20);
    return nothing;
  }
  if (record.type === "api-request-blob") {
    if (message && typeof record.hash === "string" && (message.role === "assistant" || message.role === "user")) state.blobs[record.hash] = { role: message.role, content: message.content as string | Block[] };
    return nothing;
  }
  if (record.type !== "api-request" || record.querySource !== "repl_main_thread") return nothing;
  const sent = (Array.isArray(record.tail) ? record.tail : []).map((hash) => state.blobs[String(hash)]).filter((item) => item !== undefined);
  state.blobs = {};
  const previous = (record.thread as Json | undefined)?.previous_message_id;
  if (typeof previous !== "string" || !previous || !state.replies.length || state.replies.includes(previous) || state.recovered.includes(previous)) return nothing;
  const reply = sent.find((item) => item.role === "assistant");
  // 같은 도구 호출이나 글이 일반 줄에 있으면 응답 id만 달라진 것이라 되살리지 않는다.
  if (!reply || blocksOf(reply.content).some((block) => state.seen.includes(keyOf(block)))) return nothing;
  const at = String(record.timestamp ?? new Date().toISOString());
  const records: Json[] = [];
  const add = (type: string, uuid: string, body: Json, timestamp = at): void => { records.push({ type, uuid, timestamp, message: body, ...(type === "assistant" ? { thinkingDisplay: "updates" } : {}) }); };
  const mark = (id: string): void => { state.recovered = remember(state.recovered, id); };
  for (const [index, item] of sent.entries()) {
    const blocks = blocksOf(item.content);
    if (item.role === "assistant") {
      if (item !== reply) continue;
      const working = blocks.some((block) => block.type === "tool_use");
      blocks.forEach((block, order) => add("assistant", !working && textOf(block) ? lostReplyId(textOf(block)) : `${previous}:${order}`, { id: previous, role: "assistant", model: (record.params as Json | undefined)?.model, content: [block], stop_reason: working ? "tool_use" : "end_turn" }));
      mark(previous);
      continue;
    }
    if (sent.indexOf(reply) > index) continue;
    const results = blocks.filter((block) => block.type === "tool_result");
    for (const block of results) { add("user", `${String(block.tool_use_id)}:result`, { role: "user", content: [block] }); mark(String(block.tool_use_id)); }
    const text = blocks.map(textOf).join("\n");
    const queued = state.queued.filter(({ content }) => text.includes(content.trim()));
    // 작업 중에 보낸 말은 보낸 시각과 원문이 대기 기록에 따로 있다.
    for (const { content, at: sentAt } of queued) { add("user", lostReplyId(`${sentAt}${content}`), { role: "user", content }, sentAt || at); mark(lostReplyId(content)); }
    if (!results.length && !queued.length) {
      const typed = blocks.map(textOf).filter((value) => value.trim() && !INJECTED.test(value)).join("\n");
      if (typed) { add("user", lostReplyId(`${at}${typed}`), { role: "user", content: typed }); mark(lostReplyId(typed)); }
    }
    state.queued = state.queued.filter((entry) => !queued.includes(entry));
  }
  return { skip: false, records };
}
