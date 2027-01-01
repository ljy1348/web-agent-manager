import type { Json } from "../../types";
import { t } from "../../lib/i18n";

// 편집 폼의 칸. env와 headers는 서버가 값을 보내지 않아, 파일에서 읽은 것에는 이름 목록만 있다.
export interface McpForm { transport: string; command: string; args: string; cwd: string; url: string; env: string; headers: string; enabled: boolean }
// 사용자가 고친 칸. from은 그 칸을 고칠 때 파일에 있던 값이다.
export type McpEdits = Partial<Record<keyof McpForm, { from: string | boolean; to: string | boolean }>>;

// 실행 인자와 이름 목록을 한 줄로 보인다.
const joined = (items: unknown, separator: string): string => Array.isArray(items) ? items.join(separator) : "";

// 설정 파일에 적힌 서버를 폼의 칸으로 읽는다. 새 서버면 빈 칸이다.
export function savedMcpForm(selected: Json | null): McpForm {
  const config = selected?.details?.config || {};
  return {
    transport: String(config.type || config.transport || (config.url ? "http" : "stdio")), command: String(config.command || ""), args: joined(config.args, " "),
    cwd: String(config.cwd || ""), url: String(config.url || ""), env: joined(selected?.details?.envKeys, ", "), headers: joined(selected?.details?.headerKeys, ", "),
    enabled: config.enabled !== false && selected?.status !== "disabled",
  };
}

// 화면에 보일 칸과 바꾼 칸의 이름을 정한다. 고치지 않은 칸은 늘 파일의 값을 보인다.
// 고친 뒤에 다른 곳에서 그 칸을 바꿨으면, 고친 값을 버리고 파일의 새 값을 보여 덮어쓰지 않게 한다.
export function mcpForm(saved: McpForm, edits: McpEdits): { form: McpForm; changed: Array<keyof McpForm> } {
  const shown: McpForm = { ...saved, env: "", headers: "" };
  const live = (Object.keys(edits) as Array<keyof McpForm>).filter((key) => edits[key]!.from === saved[key] && edits[key]!.to !== shown[key]);
  return { form: { ...shown, ...Object.fromEntries(live.map((key) => [key, edits[key]!.to])) }, changed: live };
}

// MCP env/header 입력을 문자열 key/value JSON 객체로 읽는다. 비워 두면 undefined(그대로 둠), {}면 빈 객체(모두 지움)다.
function parseJsonField(value: string, label: string): Record<string, string> | undefined {
  if (!value.trim()) return undefined;
  let parsed: unknown = null;
  // JSON.parse의 오류에는 적은 비밀값의 일부가 들어 있어 그대로 보이지 않는다.
  try { parsed = JSON.parse(value); } catch { /* 아래에서 알린다 */ }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("{name}는 JSON 객체여야 합니다.", { name: label }));
  if (Object.entries(parsed).some(([key, entry]) => !key || typeof entry !== "string")) throw new Error(t("{name}는 문자열 key/value만 지원합니다.", { name: label }));
  return parsed as Record<string, string>;
}

// 저장 요청의 본문을 만든다. selected가 null이면 새 서버다.
export function mcpSaveBody(selected: Json | null, edits: McpEdits): Record<string, unknown> {
  const { form, changed } = mcpForm(savedMcpForm(selected), edits);
  const secrets: Record<string, Record<string, string> | undefined> = { env: parseJsonField(form.env, "env"), headers: parseJsonField(form.headers, "headers") };
  const args: unknown = selected?.details?.config?.args;
  return {
    ...form,
    // 고치지 않았으면 받은 그대로 보낸다. 다시 나누면 띄어쓰기가 든 인자가 갈라진다.
    args: Array.isArray(args) && !changed.includes("args") ? args : form.args.split(/\s+/).filter(Boolean),
    ...secrets,
    // 바꾼 항목만 고치게 한다. 이것을 모르는 이전 버전의 컴퓨터를 위해 값은 모두 보낸다. 새 서버는 모든 칸이 새 값이다.
    ...(selected ? { changed: changed.filter((key) => !(key in secrets) || secrets[key] !== undefined) } : {}),
  };
}
