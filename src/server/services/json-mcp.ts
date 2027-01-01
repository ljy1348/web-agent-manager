import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Provider } from "../../shared/providers";
import { TextError } from "../core/text-error";
import { replaceConfigFile } from "../routes/helpers";
import { mcpFields, type McpChange } from "./mcp-change";

// JSON으로 적힌 MCP 서버(Claude의 `.mcp.json`, agy의 `mcp_config.json`) 하나
export type JsonMcpServer = Record<string, unknown>;
interface JsonMcpFile extends Record<string, unknown> { mcpServers: Record<string, JsonMcpServer> }

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// agy의 사용자 MCP 설정 파일. CLI 내장 설명서에 적힌 위치다(#229).
export function antigravityMcpFile(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
}

// JSON MCP 설정 파일을 읽는다. 파일이 없거나 비었으면 빈 설정이고, 형식이 깨졌으면 덮어쓰지 않도록 오류를 낸다.
export function readJsonMcp(file: string): JsonMcpFile {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  let parsed: unknown = {};
  // JSON.parse의 오류에는 파일의 일부가 들어 있어 비밀값이 새어 나갈 수 있다. 그대로 내보내지 않는다.
  try { if (text.trim()) parsed = JSON.parse(text); } catch { parsed = null; }
  const servers = isObject(parsed) ? parsed.mcpServers ?? {} : null;
  if (!isObject(parsed) || !isObject(servers) || !Object.values(servers).every(isObject)) throw new TextError("MCP 설정 JSON을 읽을 수 없습니다.");
  return { ...parsed, mcpServers: servers as JsonMcpFile["mcpServers"] };
}

// 한 서버만 바꾸고 나머지 설정과 모르는 항목은 그대로 둔다. change가 null을 돌려주면 지운다.
// ownerOnly는 비밀값을 글자 그대로 적는 파일이다. 다른 계정이 읽지 못하게 한다.
export function updateJsonMcp(file: string, name: string, change: (current?: JsonMcpServer) => JsonMcpServer | null, ownerOnly = false): void {
  const data = readJsonMcp(file);
  const current = Object.hasOwn(data.mcpServers, name) ? data.mcpServers[name] : undefined;
  const next = change(current);
  if (isDeepStrictEqual(next ?? undefined, current)) return;
  // 이름이 `__proto__`여도 서버로 남도록 대입하지 않고 새 객체로 만든다.
  if (next) data.mcpServers = { ...data.mcpServers, [name]: next };
  else delete data.mcpServers[name];
  if (ownerOnly) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  }
  replaceConfigFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

// JSON으로 적힌 서버에서 바꿀 항목만 바꾼다. 모르는 항목은 그대로 둔다.
export function changedJsonServer(existing: JsonMcpServer = {}, change: McpChange, provider: Provider): JsonMcpServer {
  const next = { ...existing };
  for (const [key, value] of Object.entries(mcpFields(provider, change))) if (value === null) delete next[key]; else next[key] = value;
  return next;
}
