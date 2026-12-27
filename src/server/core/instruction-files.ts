import fs from "node:fs";
import path from "node:path";
import { foldFileName } from "./security";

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

// CLI와 Git이 읽어 실행하거나 지시로 따르는 설정 폴더. agy는 .agents의 옛 이름 셋(.agent, _agents, _agent)도 읽는다(1.6.4 내장 안내문).
const CONTROL_FOLDERS = new Set([".git", ".claude", ".codex", ".grok", ".gemini", ".agents", ".agent", "_agents", "_agent", ".ssh"]);
const CONTROL_FILES = new Set([...PROJECT_INSTRUCTION_FILES.map((name) => path.posix.basename(name).toLowerCase()), ".mcp.json",
  // 홈 폴더를 프로젝트로 등록했을 때 CLI, Git, 셸이 다음 실행부터 따르는 파일
  ".claude.json", ".gitconfig", ".profile", ".bashrc", ".bash_profile", ".bash_login", ".zshrc", ".zshenv", ".zprofile", ".zlogin"]);

// 저장하면 앞으로 도는 에이전트의 지시나 실행 설정이 바뀌는 파일인지 본다. 설정 폴더 자체를 프로젝트로 등록해도 알아보게 실제 전체 경로로 판정한다.
export function isAgentControlFile(target: string, configFolders: string[] = []): boolean {
  const real = (value: string): string => { try { return fs.realpathSync.native(value); } catch { return path.resolve(value); } };
  const homes = [...configFolders, ...["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"].flatMap((name) => process.env[name] ?? [])].map((home) => `${foldFileName(real(home))}${path.sep}`);
  // 다른 이름의 링크로 설정 파일을 가리킬 수 있어 적힌 이름과 실제 파일을 모두 본다.
  return [path.join(real(path.dirname(target)), path.basename(target)), real(target)].some((value) => {
    const file = foldFileName(value);
    // Claude가 만드는 작업 폴더는 설정 폴더 안에 있지만 평범한 코드다.
    const parts = file.replace(/([\\/])\.claude[\\/]worktrees[\\/][^\\/]+/, "").split(/[\\/]/).map((part) => windowsName(part));
    // 작업 폴더의 .git은 폴더가 아니라 저장소 위치를 적은 파일이므로 마지막 이름도 본다.
    return CONTROL_FILES.has(parts.at(-1)!) || parts.some((part, index) => CONTROL_FOLDERS.has(part) || (part === ".config" && ["git", "fish"].includes(parts[index + 1])))
      || homes.some((home) => file.startsWith(home));
  });
}

// Windows는 이름 끝의 점과 빈칸, ":" 뒤의 스트림 이름을 무시하고 같은 파일을 연다.
export function windowsName(name: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? name.replace(/(?<=.):.*$/, "").replace(/[. ]+$/, "") : name;
}
