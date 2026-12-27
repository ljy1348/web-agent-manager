import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { timingSafeEqualString } from "../core/security";
import type { Provider } from "../../shared/types";

// 이 채팅의 프로세스임을 보이는 값. Claude는 TOKEN·KEY 같은 이름의 환경변수를 HTTP 훅 헤더에 넣어 주지 않아 REF로 부른다.
export const CHAT_REF_ENV = "WEB_AGENT_MANAGER_CHAT_REF";
export const CHAT_REF_HEADER = "x-wam-chat-ref";
const MCP_SERVER = "web-agent-manager";

// 자기 채팅의 것만 다룰 수 있어 누가 불렀는지 꼭 알아야 하는 요청
const OWNED_METHODS = new Set([
  "memory.save", "memory.list", "delegation.ask", "delegation.answer", "discussion.start", "discussion.continue", "discussion.cancel",
  "orchestration.start", "orchestration.update", "orchestration.status",
]);

// 채팅마다 다른 값을 실행 환경에 넣고, 훅과 MCP 요청이 어느 채팅에서 왔는지 그 값으로 확인한다.
export class ChatCallerRegistry {
  private readonly secret: string;

  constructor(private readonly database: AppDatabase, dataDir: string) {
    const file = path.join(dataDir, "chat-ref-secret");
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    this.secret = fs.readFileSync(file, "utf8").trim();
  }

  // 채팅을 실행할 환경변수를 만들고, 이 채팅은 이제부터 이 값으로만 확인한다고 적어 둔다.
  environment(chatId: number): Record<string, string> {
    this.database.prepare("UPDATE chats SET caller_bound = 1 WHERE id = ?").run(chatId);
    return { WEB_AGENT_MANAGER_CHAT_ID: String(chatId), [CHAT_REF_ENV]: this.sign(chatId) };
  }

  // 값이 맞으면 채팅 번호를, 아니면 null을 준다.
  verify(ref: unknown): number | null {
    const id = typeof ref === "string" ? Number(/^(\d{1,15})\./.exec(ref)?.[1]) : 0;
    if (!id || !timingSafeEqualString(ref as string, this.sign(id))) return null;
    return this.database.prepare("SELECT 1 FROM chats WHERE id = ?").get(id) ? id : null;
  }

  // 훅 요청을 보낸 채팅을 찾는다.
  // TODO: legacyToken은 이 기능이 들어가기 전에 시작해 새 값이 없는 채팅만을 위한 것이다. caller_bound = 0인 실행 중 채팅이 없어지면 지운다.
  fromHook(ref: unknown, authorization: string | undefined, claimedChatId: number | null, legacyToken: string): number | null {
    if (ref) return this.verify(ref);
    if (!claimedChatId || !timingSafeEqualString(authorization ?? "", `Bearer ${legacyToken}`)) return null;
    return this.isBound(claimedChatId) ? null : claimedChatId;
  }

  // 소켓 요청의 부른 채팅을 확인된 값으로 바꾼다. 요청에 적힌 번호는 믿지 않는다.
  identify(ref: unknown, method: string, params: Record<string, unknown>): Record<string, unknown> {
    const caller = this.verify(ref);
    if (caller) return { ...params, sourceChatId: caller };
    const claimed = Number(params.sourceChatId);
    const claims = Number.isInteger(claimed) && claimed > 0;
    if (method === "memory.save" || (claims ? this.isBound(claimed) : OWNED_METHODS.has(method))) {
      throw new Error("요청한 채팅을 확인할 수 없습니다. WAM 채팅에서 호출했다면 그 채팅의 CLI를 종료했다가 다시 시작한 뒤 시도하세요. WAM 밖이라면 sourceChatId를 빼세요.");
    }
    return params;
  }

  private isBound(chatId: number): boolean {
    return Boolean((this.database.prepare("SELECT caller_bound FROM chats WHERE id = ?").get(chatId) as { caller_bound: number } | undefined)?.caller_bound);
  }

  private sign(chatId: number): string {
    return `${chatId}.${crypto.createHmac("sha256", this.secret).update(`chat:${chatId}`).digest("base64url")}`;
  }
}

// Codex는 MCP 프로세스에 환경변수를 물려주지 않아(0.180.0 실측) 넘길 이름을 알려 준다. 등록되지 않은 서버에 붙이면 설정 오류가 난다.
export function chatCallerArgs(provider: Provider, environment: Record<string, string>): string[] {
  if (provider !== "codex") return [];
  let config = "";
  try { config = fs.readFileSync(path.join(environment.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "config.toml"), "utf8"); } catch { return []; }
  if (!new RegExp(`^\\s*\\[mcp_servers\\.(?:"${MCP_SERVER}"|${MCP_SERVER})\\]`, "m").test(config)) return [];
  return ["-c", `mcp_servers.${MCP_SERVER}.env_vars=${JSON.stringify(["WEB_AGENT_MANAGER_CHAT_ID", CHAT_REF_ENV])}`];
}
