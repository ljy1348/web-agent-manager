import type { Provider } from "../../shared/providers";
import { TextError } from "../core/text-error";

// 서버 하나에 묶인 비밀값. undefined면 그대로 두고, null이면 지우고, 객체면 통째로 바꾼다.
export interface McpSecrets { env?: Record<string, string> | null; headers?: Record<string, string> | null }

// MCP 서버 하나의 바꿀 항목. 네 공급자의 저장이 모두 이것을 받는다(#399).
// 적지 않은(undefined) 항목은 파일에 적힌 그대로 두고, null이면 지운다. 요청의 빈 값("", [], {})은 읽을 때 null로 바꾼다.
export interface McpChange extends McpSecrets {
  // 저장한 뒤 명령으로 띄우지 않고 주소로 잇는지. 정하면 다른 방식에서만 쓰는 항목을 모두 지운다.
  remote?: boolean;
  type?: string | null;
  command?: string | null;
  args?: string[] | null;
  cwd?: string | null;
  url?: string | null;
  enabled?: boolean;
  // env와 headers가 원문이 아니라 보관함을 가리키는 환경변수 참조인지.
  referenced?: boolean;
}

// 화면이나 API가 보낸 저장 요청
export interface McpRequest {
  provider: Provider;
  name: string;
  projectId?: number;
  // 새로 더하는 요청이면 이미 있는 서버를 덮지 않는다.
  create: boolean;
  transport: "stdio" | "http" | "sse" | "ws";
  // 요청에 적힌 값. 적지 않은 항목은 undefined, 비운 항목은 null이다.
  values: Pick<McpChange, "command" | "args" | "cwd" | "url" | "enabled" | "env" | "headers">;
  // 화면에서 바꾼 항목의 이름. 알려 주지 않는 이전 화면이면 null이고, 적힌 값을 모두 바꾼 것으로 본다.
  changed: Set<string> | null;
}

// 설정 파일에 적힌 서버에서 연결 방식을 정하는 항목. agy는 주소를 serverUrl로도 적는다.
interface McpEntry { type?: unknown; command?: unknown; url?: unknown; serverUrl?: unknown }

// 같은 뜻인데 공급자마다 이름이 다른 항목. 하나를 바꾸면 나머지 이름으로 적힌 앞의 값도 지운다.
const URL_KEYS = ["url", "serverUrl"];
const ENV_KEYS = ["env", "env_vars"];
const HEADER_KEYS = ["headers", "http_headers", "env_http_headers"];
// 한 가지 연결 방식에서만 쓰는 항목. 남으면 앞 방식의 비밀값이 파일에 남고, Codex는 설정 파일을 읽지 못한다.
const STDIO_KEYS = ["command", "args", "cwd", ...ENV_KEYS];
const REMOTE_KEYS = [...URL_KEYS, ...HEADER_KEYS, "headersHelper", "bearer_token", "bearer_token_env_var", "oauth", "oauth_resource", "authProviderType"];

// 설정 파일에 적힌 서버의 주소를 읽는다.
export const mcpUrl = (server: McpEntry): unknown => server.url || server.serverUrl;

// 설정 파일에 적힌 서버의 연결 방식을 읽는다. 목록과 저장이 모두 이것으로 판단한다.
export function mcpTransport(server: McpEntry): string {
  const type = typeof server.type === "string" ? server.type : "";
  if (type === "stdio" || (!mcpUrl(server) && (!type || server.command))) return "stdio";
  return !type || type === "streamable-http" ? "http" : type;
}

// 저장 요청과 지금 적힌 서버를 견줘 바꿀 항목을 정한다. 결과 하나를 설정 파일과 보관함이 함께 쓴다.
// 새로 더하거나 연결 방식을 바꾸면 서버를 새로 적는 것이라, 요청에 없는 항목은 그대로 두지 않고 지운다.
export function requestedChange({ provider, create, transport, values, changed }: McpRequest, current?: McpEntry): McpChange {
  const remote = transport !== "stdio";
  const fresh = !current || (mcpTransport(current) !== "stdio") !== remote;
  if (create && current) throw new TextError("같은 이름이 이미 있습니다.");
  // 화면이 본 뒤에 다른 곳에서 지웠거나 연결 방식을 바꿨으면, 화면의 옛 값으로 되돌리지 않고 다시 보게 한다.
  if (!create && changed && !current) throw new TextError("MCP 서버를 찾을 수 없습니다.");
  if (current && fresh && changed && !changed.has("transport")) throw new TextError("다른 곳에서 이 MCP 서버의 연결 방식을 바꿨습니다. 새로고침한 뒤 다시 저장해주세요.");
  const asked = (key: string): boolean => create || !changed || changed.has(key);
  const pick = <Key extends "command" | "args" | "cwd" | "url" | "env" | "headers">(key: Key): McpChange[Key] | null => fresh ? values[key] ?? null : asked(key) ? values[key] : undefined;
  const target = remote ? pick("url") : pick("command");
  if (!(target === undefined && current ? (remote ? mcpUrl(current) : current.command) : target)) {
    if (remote) throw new TextError("원격 MCP에는 URL이 필요합니다.");
    throw new TextError("stdio MCP에는 command가 필요합니다.");
  }
  return {
    remote,
    // 연결 방식을 type으로 적는 것은 Claude뿐이다. 손으로 적은 type이 남으면 바꾼 뒤에도 앞 방식으로 보인다.
    type: provider !== "claude" ? (fresh ? null : undefined) : fresh || asked("transport") ? transport : undefined,
    enabled: asked("enabled") ? values.enabled : undefined,
    ...(remote ? { url: target, headers: pick("headers"), env: null } : { command: target, args: pick("args"), cwd: pick("cwd"), env: pick("env"), headers: null }),
  };
}

// 바꿀 항목을 그 공급자의 설정 파일에 적는 이름과 값으로 바꾼다. null이면 파일에서 지울 항목이다.
export function mcpFields(provider: Provider, change: McpChange): Record<string, unknown> {
  const { remote, type, url, command, args, cwd, enabled, env, headers } = change;
  // Codex는 보관함 참조를 값 자리에 적지 못해 환경변수의 이름만 따로 적는다.
  const named = provider === "codex" && change.referenced;
  const fields: Record<string, unknown> = {
    type, url, command, args, cwd,
    // Claude의 설정에는 켜고 끄는 항목이 없다. agy는 끈 것만 적는다.
    ...(provider === "claude" || enabled === undefined ? {} : provider === "antigravity" ? { disabled: enabled ? null : true } : { enabled }),
    [named ? "env_vars" : "env"]: named && env ? Object.keys(env) : env,
    [named ? "env_http_headers" : provider === "codex" ? "http_headers" : "headers"]: headers,
  };
  const unused = remote === undefined ? [] : remote ? STDIO_KEYS : REMOTE_KEYS;
  const written = Object.entries(fields).filter(([key, value]) => value !== undefined && !unused.includes(key));
  const replaced = [...unused, ...(url === undefined ? [] : URL_KEYS), ...(env === undefined ? [] : ENV_KEYS), ...(headers === undefined ? [] : HEADER_KEYS)];
  return Object.fromEntries([...written, ...replaced.filter((key) => !written.some(([name]) => name === key)).map((key) => [key, null])]);
}
