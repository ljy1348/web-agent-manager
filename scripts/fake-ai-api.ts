// 로그인 없이 실제 Claude·Codex·Grok·agy CLI의 대화를 시험하는 가짜 응답 서버(#246). check-desktop-app.ts가 쓴다.
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";

export const FILE_REQUEST = "승인시험파일";
const answerTo = (prompt: string): string => `가짜 응답입니다: ${prompt.slice(-60)}`;
const DONE = "파일을 만들었습니다"; const CONTENT = "승인된 내용\n";
type Json = Record<string, any>;

// 마지막 사용자 글만 뽑는다. CLI가 덧붙이는 안내 블록은 뺀다.
function lastPrompt(items: Json[]): string {
  // agy는 대화를 다시 열면 사용자 글 뒤에 안내문을 따로 끼워 넣는다.
  const item = [...items].reverse().find((entry) => entry.role === "user" && !JSON.stringify(entry.content).includes("<SYSTEM_MESSAGE>"));
  const parts = typeof item?.content === "string" ? [item.content] : (item?.content ?? []).map((part: Json) => part.text ?? "");
  // Grok과 agy는 사용자 글을 태그로 감싼다.
  const texts = parts.map((text: string) => /<(user_query|USER_REQUEST)>\s*([\s\S]*?)\s*<\/\1>/.exec(text)?.[2] ?? text);
  return [...texts].reverse().find((text: string) => text.trim() && !text.trimStart().startsWith("<")) ?? "";
}

function claude(body: Json, filePath: string): Json[] {
  const messages: Json[] = body.messages ?? [];
  const finished = JSON.stringify(messages.at(-1)?.content ?? "").includes("tool_result");
  const prompt = lastPrompt(messages);
  const useTool = !finished && prompt.includes(FILE_REQUEST) && (body.tools ?? []).some((tool: Json) => tool.name === "Write");
  const block = useTool ? { type: "tool_use", id: `toolu_${Date.now()}`, name: "Write", input: {} } : { type: "text", text: "" };
  const delta = useTool ? { type: "input_json_delta", partial_json: JSON.stringify({ file_path: filePath, content: CONTENT }) } : { type: "text_delta", text: finished ? DONE : answerTo(prompt) };
  return [
    { type: "message_start", message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: useTool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }, { type: "message_stop" },
  ];
}

function codex(body: Json, filePath: string): Json[] {
  const input: Json[] = body.input ?? []; const id = `resp_${Date.now()}`; const prompt = lastPrompt(input);
  const finished = /tool_call_output$/.test(input.at(-1)?.type ?? "");
  const patch = `*** Begin Patch\n*** Add File: ${path.basename(filePath)}\n+${CONTENT}*** End Patch`;
  // Codex는 exec 도구에 자바스크립트를 넣어 apply_patch를 부른다.
  const useTool = !finished && prompt.includes(FILE_REQUEST);
  const text = finished ? DONE : answerTo(prompt);
  const item: Json = useTool ? { type: "custom_tool_call", id: `ctc_${Date.now()}`, call_id: `call_${Date.now()}`, name: "exec", namespace: "functions", status: "completed", input: `text(await tools.apply_patch(${JSON.stringify(patch)}))` }
    : { type: "message", id: `msg_${Date.now()}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id } }, { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", ...(useTool ? { input: "" } : { content: [] }) } },
    ...(useTool ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }]), { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 30 } } },
  ];
}

// Grok이 쓰는 chat/completions 형식.
function grok(body: Json, filePath: string): Json[] {
  const base = { id: `chatcmpl-${Date.now()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };
  const messages: Json[] = body.messages ?? []; const prompt = lastPrompt(messages); const finished = messages.at(-1)?.role === "tool";
  const useTool = !finished && prompt.includes(FILE_REQUEST) && (body.tools ?? []).some((tool: Json) => tool.function?.name === "write");
  const delta = useTool ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "write", arguments: JSON.stringify({ file_path: filePath, content: CONTENT }) } }] }
    : { role: "assistant", content: finished ? DONE : answerTo(prompt) };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: useTool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
  ];
}

// agy가 쓰는 Gemini generateContent 형식.
function gemini(body: Json, filePath: string): Json[] {
  const contents: Json[] = body.contents ?? []; const finished = JSON.stringify(contents.at(-1)?.parts ?? "").includes("functionResponse");
  const prompt = lastPrompt(contents.map((item) => ({ role: item.role ?? "user", content: item.parts })));
  const useTool = !finished && prompt.includes(FILE_REQUEST) && JSON.stringify(body.tools ?? "").includes('"write_file"');
  const part = useTool ? { functionCall: { name: "write_file", args: { Path: filePath, Content: CONTENT } } } : { text: finished ? DONE : answerTo(prompt) };
  return [{ candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }, modelVersion: "gemini-fake" }];
}

// 받은 요청 경로도 함께 남겨, 답이 없을 때 CLI가 무엇을 불렀는지 알 수 있게 한다.
export async function startFakeAi(filePath: string): Promise<{ url: string; requests: string[]; prompts: string[]; bodies: string[]; close: () => void }> {
  const requests: string[] = []; const prompts: string[] = []; const bodies: string[] = []; // bodies는 앞 대화가 함께 갔는지 볼 때 쓴다
  const server = http.createServer((request, response) => {
    let raw = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const pathname = (request.url ?? "").split("?")[0]; requests.push(`${request.method} ${pathname}`);
      let body: Json = {}; try { body = JSON.parse(raw); } catch { /* 본문 없는 요청 */ }
      bodies.push(raw);
      if (process.env.FAKE_AI_DEBUG) console.log(request.method, request.url, raw.slice(0, 1500));
      const items = body.messages ?? body.input ?? body.contents?.map((item: Json) => ({ role: item.role ?? "user", content: item.parts })); if (Array.isArray(items)) prompts.push(lastPrompt(items));
      const events = pathname.endsWith("/messages") ? claude(body, filePath) : pathname.endsWith("/responses") ? codex(body, filePath)
        : pathname.endsWith("/chat/completions") ? grok(body, filePath) : /:(streamG|g)enerateContent$/.test(pathname) ? gemini(body, filePath) : null;
      if (!events) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(pathname.endsWith("/count_tokens") ? { input_tokens: 10 } : { data: [], models: [] })); return; }
      if (pathname.endsWith(":generateContent")) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(events[0])); return; }
      if (body.stream === false || (pathname.endsWith("/messages") && !body.stream)) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ...events[0].message, content: [{ type: "text", text: events[2].delta.text ?? "" }], stop_reason: "end_turn" })); return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) response.write(`${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
      if (pathname.endsWith("/chat/completions")) response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, prompts, bodies, close: () => { server.closeAllConnections(); server.close(); } };
}
