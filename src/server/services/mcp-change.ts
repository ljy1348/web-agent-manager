// MCP 서버 하나의 바꿀 항목. 네 공급자의 저장이 모두 이것을 받는다(#399).
// 적지 않은(undefined) 항목은 파일에 적힌 그대로 두고, 빈 값("", [], {})이면 지운다.
export interface McpChange {
  // 명령으로 띄우지 않고 주소로 잇는지. 지금과 다르면 앞 방식의 항목을 지운다.
  remote?: boolean;
  type?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  enabled?: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  envVars?: string[];
  envHttpHeaders?: Record<string, string>;
}

// 항목을 지우라는 빈 값인지 본다.
export const isBlank = (value: unknown): boolean => value === "" || (typeof value === "object" && value !== null && !Object.keys(value).length);

// JSON 설정의 서버가 주소로 잇는 것인지 본다.
export const isRemoteServer = (server: Record<string, unknown>): boolean => typeof server.type === "string" ? server.type !== "stdio" : !!server.url;

// JSON으로 적힌 서버(Claude, agy)에서 바꿀 항목만 바꾼다. 모르는 항목은 그대로 둔다.
export function changedJsonServer(existing: Record<string, unknown> = {}, change: McpChange): Record<string, unknown> {
  const next = { ...existing };
  if (change.remote !== undefined && change.remote !== isRemoteServer(existing)) for (const key of change.remote ? ["command", "args", "cwd"] : ["url", "headers"]) delete next[key];
  for (const key of ["type", "command", "args", "cwd", "url", "env", "headers"] as const) {
    if (change[key] === undefined) continue;
    if (isBlank(change[key])) delete next[key]; else next[key] = change[key];
  }
  if (change.enabled === true) delete next.disabled;
  if (change.enabled === false) next.disabled = true;
  return next;
}
