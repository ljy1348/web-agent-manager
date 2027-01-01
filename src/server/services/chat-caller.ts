import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { hashToken, timingSafeEqualString } from "../core/security";
import { tomlArg } from "../core/windows-command";
import type { Provider } from "../../shared/types";

// 이 채팅의 프로세스임을 보이는 값. Claude는 TOKEN·KEY 같은 이름의 환경변수를 HTTP 훅 헤더에 넣어 주지 않아 REF로 부른다.
export const CHAT_REF_ENV = "WEB_AGENT_MANAGER_CHAT_REF";
export const CHAT_REF_HEADER = "x-wam-chat-ref";
const MCP_SERVER = "web-agent-manager";

// 누가 불렀는지 몰라도 되는 조회. 여기에 없는 요청은 부른 채팅이 확인돼야 한다.
// 확인값을 빼기만 하면 그 채팅의 권한 제한과 전달 깊이를 벗어나므로, 새 채팅을 만들거나 글을 보내는 요청은 열지 않는다.
const OPEN_METHODS = new Set(["ping", "projects.list", "chats.list", "models.list", "computers.list", "context.get", "context.snapshot", "delegation.wait", "delegation.status", "discussion.status"]);

// 다른 컴퓨터의 대화는 computer.read와 같이 WAM 채팅만 읽는다(#407).
const HERE_ONLY = new Set(["chats.list", "context.get"]);

// 이 기능이 들어가기 전에 시작해 확인값 없이 아직 떠 있는 채팅
const LEGACY_CHAT = "caller_ref_hash IS NULL AND status NOT IN ('stopped', 'error')";

// 채팅을 켤 때마다 새 값을 실행 환경에만 넣고, 훅과 MCP 요청이 어느 채팅에서 왔는지 그 값으로 확인한다.
// 서명용 비밀을 파일로 두면 그 파일만 읽고도 모든 채팅인 척할 수 있어 DB에는 해시만 남긴다.
export class ChatCallerRegistry {
  // TODO: 예전에 시작한 채팅이 쓰던 공용 토큰. 서버를 켤 때 그런 채팅이 없으면 파일까지 지운다. 모든 설치가 이 버전을 거치면 이 값과 아래 LEGACY 처리를 없앤다.
  private readonly legacyToken: string | null;

  constructor(private readonly database: AppDatabase, dataDir: string) {
    const files = ["hook-token", "claude-web-settings.json"].map((name) => path.join(dataDir, name));
    const legacy = database.prepare(`SELECT 1 FROM chats WHERE ${LEGACY_CHAT} LIMIT 1`).get();
    if (!legacy) for (const file of files) fs.rmSync(file, { force: true });
    this.legacyToken = legacy && fs.existsSync(files[0]) ? fs.readFileSync(files[0], "utf8").trim() || null : null;
  }

  // 새로 켜는 채팅의 환경변수를 만든다. 앞서 켰을 때의 값은 더 통하지 않는다.
  environment(chatId: number): Record<string, string> {
    const ref = `${chatId}.${crypto.randomBytes(32).toString("base64url")}`;
    this.database.prepare("UPDATE chats SET caller_ref_hash = ? WHERE id = ?").run(hashToken(ref), chatId);
    return { WEB_AGENT_MANAGER_CHAT_ID: String(chatId), [CHAT_REF_ENV]: ref };
  }

  // 값이 맞으면 채팅 번호를, 아니면 null을 준다.
  verify(ref: unknown): number | null {
    const id = typeof ref === "string" ? Number(/^(\d{1,15})\./.exec(ref)?.[1]) : 0;
    const row = id ? this.database.prepare("SELECT caller_ref_hash FROM chats WHERE id = ?").get(id) as { caller_ref_hash: string | null } | undefined : undefined;
    return row?.caller_ref_hash && timingSafeEqualString(hashToken(ref as string), row.caller_ref_hash) ? id : null;
  }

  // 훅 요청을 보낸 채팅을 찾는다.
  fromHook(ref: unknown, authorization: string | undefined, claimedChatId: number | null): number | null {
    if (ref) return this.verify(ref);
    if (!claimedChatId || !this.isLegacy(claimedChatId)) return null;
    return timingSafeEqualString(authorization ?? "", `Bearer ${this.legacyToken}`) ? claimedChatId : null;
  }

  // 소켓 요청의 부른 채팅을 확인된 값으로 바꾼다. 요청에 적힌 번호는 믿지 않는다.
  identify(ref: unknown, method: string, params: Record<string, unknown>): Record<string, unknown> {
    const caller = this.verify(ref);
    if (caller) return { ...params, sourceChatId: caller };
    const claimed = Number(params.sourceChatId);
    const claims = Number.isInteger(claimed) && claimed > 0;
    if (!claims && params.computer && HERE_ONLY.has(method)) throw new Error("다른 컴퓨터의 채팅은 WAM 채팅에서만 읽을 수 있습니다.");
    if (method === "memory.save" || (claims ? !this.isLegacy(claimed) : !OPEN_METHODS.has(method))) {
      throw new Error("요청한 채팅을 확인할 수 없습니다. WAM 채팅에서 호출했다면 그 채팅의 CLI를 종료했다가 다시 시작한 뒤 시도하세요. WAM 밖에서는 sourceChatId를 빼고 조회만 할 수 있습니다.");
    }
    return params;
  }

  private isLegacy(chatId: number): boolean {
    return this.legacyToken !== null && Boolean(this.database.prepare(`SELECT 1 FROM chats WHERE id = ? AND ${LEGACY_CHAT}`).get(chatId));
  }
}

// Codex는 MCP 프로세스에 환경변수를 물려주지 않아(0.180.0 실측) 넘길 이름을 알려 준다. 등록되지 않은 서버에 붙이면 설정 오류가 난다.
export function chatCallerArgs(provider: Provider, environment: Record<string, string>): string[] {
  if (provider !== "codex") return [];
  let config = "";
  try { config = fs.readFileSync(path.join(environment.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "config.toml"), "utf8"); } catch { return []; }
  if (!new RegExp(`^\\s*\\[mcp_servers\\.(?:"${MCP_SERVER}"|${MCP_SERVER})\\]`, "m").test(config)) return [];
  return ["-c", `mcp_servers.${MCP_SERVER}.env_vars=[${["WEB_AGENT_MANAGER_CHAT_ID", CHAT_REF_ENV].map(tomlArg).join(",")}]`];
}
