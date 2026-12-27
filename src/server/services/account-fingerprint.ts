import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Provider } from "../../shared/types";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function readJson(file: string): JsonObject {
  return asObject(JSON.parse(fs.readFileSync(file, "utf8")));
}

// Codex 로그인 파일의 ID 토큰에서 사용자 ID만 꺼낸다. 값 비교용이라 서명은 확인하지 않는다.
function codexUserId(idToken: unknown): unknown {
  if (typeof idToken !== "string") return null;
  const claims = asObject(JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")));
  const auth = asObject(claims["https://api.openai.com/auth"]);
  return auth.chatgpt_user_id ?? auth.user_id;
}

// 사용량 한도를 함께 쓰는 단위를 가리키는 ID들. Claude는 계정과 조직, Codex는 사용자와 워크스페이스가 모두 같아야 같은 한도다.
function identityParts(provider: Provider, environment: Record<string, string>, homeDir: string): unknown[] {
  if (provider === "claude") {
    const configDir = environment.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR;
    const account = asObject(readJson(path.join(configDir || homeDir, ".claude.json")).oauthAccount);
    return [account.accountUuid, account.organizationUuid];
  }
  if (provider === "codex") {
    const tokens = asObject(readJson(path.join(environment.CODEX_HOME || process.env.CODEX_HOME || path.join(homeDir, ".codex"), "auth.json")).tokens);
    return [codexUserId(tokens.id_token), tokens.account_id];
  }
  if (provider === "grok") {
    const entries = Object.values(readJson(path.join(environment.GROK_HOME || process.env.GROK_HOME || path.join(homeDir, ".grok"), "auth.json"))).map(asObject);
    return [entries.length === 1 ? entries[0].user_id : null];
  }
  // agy는 계정을 알려주는 값을 주지 않는다.
  return [null];
}

// 여러 컴퓨터의 사용량이 같은 계정인지 비교할 해시를 만든다(#121). 원래 ID는 내보내지 않으며, 하나라도 모르면 null이다.
export function accountFingerprint(provider: Provider, environment: Record<string, string>, homeDir = os.homedir()): string | null {
  try {
    const parts = identityParts(provider, environment, homeDir);
    if (!parts.every((part) => typeof part === "string" && part.trim())) return null;
    return crypto.createHash("sha256").update(["wam-usage-account", provider, ...parts].join("\n")).digest("hex");
  } catch {
    return null;
  }
}
