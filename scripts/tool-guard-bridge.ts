import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isWithin, outsidePaths, realTarget } from "../src/server/core/outside-paths";
import { hookIdentity } from "./hook-identity";

// 도구 실행 전 훅(#268). 사용: tool-guard-bridge <provider> <URL>
// 작업 폴더 안의 호출은 서버에 묻지 않고 바로 지나간다. 밖을 건드리면 WAM 승인 카드의 답을 기다리고,
// 서버에 닿지 못하면 묻지 못한 것이므로 거부한다.
const [provider, url] = process.argv.slice(2);
const RECONNECT_MS = 20_000;

// 표준 입력 전체를 훅 JSON 문자열로 읽는다.
async function readInput(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const text = (value: unknown): string => typeof value === "string" ? value : "";

// CLI가 이 대화에만 쓰는 임시 폴더와 기록 폴더. 여기까지 묻면 작업마다 카드가 뜬다.
function sessionFolders(event: Record<string, any>): string[] {
  const transcript = text(event.transcript_path);
  if (provider === "antigravity") return [text(event.artifactDirectoryPath)];
  if (provider === "grok") return [transcript && path.dirname(transcript)];
  if (provider !== "claude") return [];
  const uid = process.getuid?.();
  const project = transcript && path.dirname(transcript);
  return [...(uid === undefined ? [] : [path.join("/tmp", `claude-${uid}`), path.join(os.tmpdir(), `claude-${uid}`)]),
    ...(project && event.session_id ? [path.join(project, "memory"), path.join(project, text(event.session_id))] : [])];
}

// WAM이 설치한 스킬의 원본 폴더. CLI의 스킬 폴더에는 이곳을 가리키는 링크만 있다(#286).
function ownSkillFolder(): string[] {
  let folder = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(folder, "skills", "web-agent-manager-delegate"))) {
    const parent = path.dirname(folder);
    if (parent === folder) return [];
    folder = parent;
  }
  return [path.join(folder, "skills")];
}

// 공급자가 스스로 읽는 스킬 폴더. 읽을 때만 묻지 않는다.
function skillFolders(): string[] {
  const home = os.homedir();
  const { CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME } = process.env;
  return [CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"), CODEX_HOME ?? path.join(home, ".codex"), GROK_HOME ?? path.join(home, ".grok"), path.join(home, ".agents"), path.join(home, ".gemini", "config"), path.join(home, ".gemini", "antigravity-cli")]
    .flatMap((folder) => [path.join(folder, "skills"), path.join(folder, "plugins")]);
}

// 결정을 공급자가 읽는 모양으로 쓴다. 아무것도 쓰지 않으면 원래 승인 절차가 이어진다.
function reply(decision: "allow" | "deny" | null, reason = ""): void {
  if (provider === "antigravity") { process.stdout.write(JSON.stringify(decision ? { decision, ...(reason ? { reason } : {}) } : {})); return; }
  // Codex는 훅의 허용을 받지 않는다. 막지 않으면 그대로 실행한다.
  if (!decision || provider === "codex" && decision === "allow") return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, ...(reason ? { permissionDecisionReason: reason } : {}) } }));
}

// 서버가 잠깐 다시 시작하는 동안에는 기다렸다가 다시 묻는다.
async function ask(identity: Record<string, string>, body: string): Promise<{ decision?: "allow" | "deny"; reason?: string }> {
  for (let failedAt = 0; ;) {
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...identity }, body, signal: AbortSignal.timeout(585_000) });
      if (!response.ok) throw Object.assign(new Error(`확인 요청 실패: ${response.status}`), { final: true });
      return await response.json() as { decision?: "allow" | "deny"; reason?: string };
    } catch (error) {
      failedAt ||= Date.now();
      if ((error as { final?: boolean; name?: string }).final || (error as Error).name === "TimeoutError" || Date.now() - failedAt > RECONNECT_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

async function main(): Promise<void> {
  const identity = hookIdentity();
  // WAM 채팅이 아니면 관여하지 않는다.
  if (!provider || !url || !identity) { reply(null); return; }
  let outside: string[] = [];
  try {
    const event = JSON.parse(await readInput()) as Record<string, any>;
    const tool = text(event.tool_name ?? event.toolName ?? event.toolCall?.name);
    const input = event.tool_input ?? event.toolInput ?? event.toolCall?.args;
    const cwd = text(event.cwd) || process.cwd();
    // 기준은 CLI가 지금 있는 폴더가 아니라 WAM이 터미널을 켠 폴더다. 에이전트가 스스로 자리를 옮기거나 명령의
    // 실행 폴더를 밖으로 정했으면, 어디까지 허락됐는지 아는 서버에 모두 묻는다.
    const started = text(process.env.WEB_AGENT_MANAGER_WORKSPACE);
    const base = path.isAbsolute(started) ? started : cwd;
    const roots = isWithin(realTarget(base), realTarget(cwd), process.platform === "win32") ? [base] : [];
    // Claude가 worktree에서 나가면 처음 켠 폴더로 돌아간다.
    const target = tool === "ExitWorktree" ? { path: base } : input;
    outside = outsidePaths({ tool, input: target, cwd, roots: [...roots, ...sessionFolders(event)], readRoots: [...skillFolders(), ...ownSkillFolder()], home: os.homedir(), tmp: os.tmpdir(), windows: process.platform === "win32" });
    // Grok은 128KB가 넘는 입력을 잘라서 준다. 잘린 명령은 뒤쪽의 경로를 알 수 없어 묻는다.
    if (event.toolInputTruncated && typeof input?.command === "string" && input.command.endsWith("[truncated]")) outside.push(path.parse(cwd).root);
    if (!outside.length) { reply(null); return; }
    const result = await ask(identity, JSON.stringify({ tool_name: tool, tool_input: input, cwd, outside }));
    reply(result.decision ?? null, result.reason);
  } catch (error) {
    // 확인 중에 난 오류로 작업 전체를 막지 않되, 밖을 건드리는 것을 안 뒤에는 묻지 못한 채 지나가지 않는다.
    if (outside.length) reply("deny", `작업 폴더 밖의 파일이라 사용자에게 물어야 하는데 WAM에 확인을 받지 못했습니다. 잠시 뒤 다시 시도하세요. (${error instanceof Error ? error.message : String(error)})`);
    else reply(null);
  }
}

void main().finally(() => { process.exitCode = 0; });
