import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextError } from "../core/text-error";

export interface AntigravityMcpServer extends Record<string, unknown> { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; disabled?: boolean }
interface McpFile extends Record<string, unknown> { mcpServers: Record<string, AntigravityMcpServer> }

// agy의 사용자 MCP 설정 파일. CLI 내장 설명서에 적힌 위치다(#229).
export function antigravityMcpFile(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
}

// 파일이 없으면 빈 설정으로 본다. 형식이 깨졌으면 덮어쓰지 않도록 오류를 낸다.
export function readAntigravityMcp(file = antigravityMcpFile()): McpFile {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (error: any) {
    if (error?.code === "ENOENT") return { mcpServers: {} };
    throw error;
  }
  if (!text.trim()) return { mcpServers: {} };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new TextError("agy의 mcp_config.json 형식이 올바르지 않습니다."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TextError("agy의 mcp_config.json 형식이 올바르지 않습니다.");
  const servers = (parsed as McpFile).mcpServers;
  return { ...parsed, mcpServers: servers && typeof servers === "object" && !Array.isArray(servers) ? servers : {} };
}

// 한 서버만 바꾸고 나머지 설정과 모르는 항목은 그대로 둔다. null을 돌려주면 삭제한다.
export function updateAntigravityMcp(name: string, change: (current?: AntigravityMcpServer) => AntigravityMcpServer | null, file = antigravityMcpFile()): void {
  const data = readAntigravityMcp(file);
  const next = change(Object.hasOwn(data.mcpServers, name) ? data.mcpServers[name] : undefined);
  if (next) data.mcpServers[name] = next;
  else delete data.mcpServers[name];
  // 링크로 관리하는 파일이면 링크를 유지한 채 실제 파일을 바꾼다.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}
