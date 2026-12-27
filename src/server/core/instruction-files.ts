import fs from "node:fs";
import path from "node:path";

// 공급자들이 읽는 프로젝트 지침 파일 목록. AGENTS.md는 Codex·agy·Grok이 함께 읽고, GEMINI.md는 agy만 읽는다(#224). 지침 편집 화면과 worktree 생성이 같은 목록을 봐야
// 한쪽에만 파일이 늘어나 새 작업공간에서 지침이 빠지는 일이 생기지 않는다.
export const PROJECT_INSTRUCTION_FILES = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
];

// CLI와 Git이 읽어 실행하거나 지시로 따르는 설정 폴더
const CONTROL_FOLDERS = new Set([".git", ".claude", ".codex", ".grok", ".gemini", ".agents"]);
const CONTROL_FILES = new Set([...PROJECT_INSTRUCTION_FILES.map((name) => path.posix.basename(name).toLowerCase()), ".mcp.json"]);

// 저장하면 앞으로 도는 에이전트의 지시나 실행 설정이 바뀌는 파일인지 본다. 설정 폴더 자체를 프로젝트로 등록해도 알아보게 실제 전체 경로로 판정한다.
export function isAgentControlFile(target: string, configFolders: string[] = []): boolean {
  const real = (value: string): string => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
  const file = path.join(real(path.dirname(target)), path.basename(target)).toLowerCase();
  // Claude가 만드는 작업 폴더는 설정 폴더 안에 있지만 평범한 코드다.
  const parts = file.replace(/([\\/])\.claude[\\/]worktrees[\\/][^\\/]+/, "").split(/[\\/]/);
  if (CONTROL_FILES.has(parts.at(-1)!) || parts.slice(0, -1).some((part) => CONTROL_FOLDERS.has(part))) return true;
  const homes = [...configFolders, ...["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"].flatMap((name) => process.env[name] ?? [])];
  return homes.some((home) => file.startsWith(`${real(home).toLowerCase()}${path.sep}`));
}
