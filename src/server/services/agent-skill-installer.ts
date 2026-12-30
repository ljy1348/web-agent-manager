import { type Provider } from "../../shared/providers";
import fs from "node:fs";
import path from "node:path";
import { isInsideRoot } from "../core/security";
import { TextError } from "../core/text-error";

export const AGENT_SKILL_NAMES = ["web-agent-manager-session-context", "web-agent-manager-delegate", "web-agent-manager-review"] as const;
// 이름이 바뀌었거나(myagent-*) 기능이 제거된(실험실, #206) 스킬. 이 저장소 원본을 가리키는 링크만 정리한다.
const LEGACY_AGENT_SKILL_NAMES = ["myagent-session-context", "myagent-delegate", "web-agent-manager-experiment"] as const;

export interface SkillInstallResult {
  installed: string[];
  skipped: string[];
  errors: string[];
}

// 이름 변경 전이거나 제거된 스킬의 이 저장소 원본만 가리키는 기존 symlink를 안전하게 정리한다.
function removeLegacySkillLinks(destinationRoot: string, rootDir: string): void {
  for (const skillName of LEGACY_AGENT_SKILL_NAMES) {
    const destination = path.join(destinationRoot, skillName);
    try {
      if (!fs.lstatSync(destination).isSymbolicLink()) continue;
      const linkedPath = path.resolve(path.dirname(destination), fs.readlinkSync(destination));
      if (linkedPath === path.join(rootDir, "skills", skillName)) fs.unlinkSync(destination);
    } catch {
      // 없거나 사용자가 관리하는 항목이면 그대로 둔다.
    }
  }
}

// 검증된 스킬 대상 루트들에 중앙 web-agent-manager 스킬 링크를 기존 항목 보존 방식으로 설치한다.
function installAgentSkills(destinationRoots: string[], rootDir: string): SkillInstallResult {
  const result: SkillInstallResult = { installed: [], skipped: [], errors: [] };
  try {
    for (const skillName of AGENT_SKILL_NAMES) {
      if (!fs.statSync(path.join(rootDir, "skills", skillName)).isDirectory()) throw new TextError("{name} 원본 스킬을 찾을 수 없습니다.", { name: skillName });
    }
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }
  for (const destinationRoot of destinationRoots) {
    try {
      fs.mkdirSync(destinationRoot, { recursive: true, mode: 0o700 });
      removeLegacySkillLinks(destinationRoot, rootDir);
    } catch (error) {
      result.errors.push(`${destinationRoot}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const skillName of AGENT_SKILL_NAMES) {
      const source = path.join(rootDir, "skills", skillName);
      const destination = path.join(destinationRoot, skillName);
      try {
        const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
        // 예전 WAM 폴더가 옮겨지거나 지워져 끊어진 링크는 지킬 내용이 없으므로 지금 원본으로 다시 잇는다(#309).
        // 권한이 없거나 잠시 읽지 못하는 대상은 없어진 것이 아니므로 statSync의 오류를 그대로 알린다(#308).
        const broken = existing?.isSymbolicLink() && !fs.statSync(destination, { throwIfNoEntry: false });
        if (existing && !broken) {
          const sameTarget = existing.isSymbolicLink() && fs.realpathSync(destination) === fs.realpathSync(source);
          (sameTarget ? result.skipped : result.errors).push(sameTarget ? destination : `${destination}: 기존 항목을 덮어쓰지 않았습니다.`);
          continue;
        }
        // Windows 폴더 심볼릭 링크는 관리자·개발자 모드가 필요해 EPERM이 난다. 권한 없이 되는 디렉터리 정션을 쓴다(#154).
        const linkType = process.platform === "win32" ? "junction" : "dir";
        // 링크의 종류와 경로가 그대로 남게 새로 만든 폴더로 옮겨 두고, 새로 잇지 못하면 되돌린다(#308).
        // 같은 이름의 파일을 덮어쓰지 않도록 폴더 이름은 매번 새로 정한다.
        const keptFolder = broken ? fs.mkdtempSync(path.join(destinationRoot, ".wam-old-")) : null;
        const kept = keptFolder && path.join(keptFolder, skillName);
        try {
          if (kept) fs.renameSync(destination, kept);
          fs.symlinkSync(source, destination, linkType);
        } catch (error) {
          if (kept && fs.lstatSync(kept, { throwIfNoEntry: false })) {
            try { fs.renameSync(kept, destination); } catch { throw new Error(`${error instanceof Error ? error.message : String(error)} (원래 링크는 ${kept}에 있습니다.)`); }
          }
          if (keptFolder) fs.rmdirSync(keptFolder);
          throw error;
        }
        if (kept) { fs.unlinkSync(kept); fs.rmdirSync(keptFolder!); }
        result.installed.push(destination);
      } catch (error) {
        result.errors.push(`${destination}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return result;
}

// 아직 없는 폴더까지 포함해 실제 위치가 프로젝트 안인지 본다. 끊어진 링크도 밖으로 본다.
function staysInside(projectPath: string, target: string): boolean {
  let folder = target;
  while (!fs.lstatSync(folder, { throwIfNoEntry: false })) folder = path.dirname(folder);
  try { return isInsideRoot(fs.realpathSync(folder), projectPath); } catch { return false; }
}

// 등록 프로젝트에 Codex·Claude가 공통으로 발견할 web-agent-manager 스킬 링크를 추가한다.
export function installProjectAgentSkills(projectPath: string, rootDir: string): SkillInstallResult {
  let actualProjectPath: string;
  try {
    actualProjectPath = fs.realpathSync(projectPath);
    if (!fs.statSync(actualProjectPath).isDirectory()) throw new TextError("프로젝트 경로가 디렉터리가 아닙니다.");
  } catch (error) {
    return { installed: [], skipped: [], errors: [`${projectPath}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  // 저장소에 든 링크가 프로젝트 밖을 가리키면 다른 프로젝트나 사용자 설정 폴더를 바꾸게 되므로 건너뛴다.
  const roots = [".agents", ".claude"].map((folder) => path.join(actualProjectPath, folder, "skills"));
  const outside = roots.filter((root) => !staysInside(actualProjectPath, root));
  const result = installAgentSkills(roots.filter((root) => !outside.includes(root)), rootDir);
  result.errors.push(...outside.map((root) => `${root}: 프로젝트 밖을 가리키는 링크라 설치하지 않았습니다.`));
  return result;
}

export type AgentSkillProvider = Provider;

// 공급자별 사용자 범위 스킬 디렉터리. Grok은 `~/.claude/skills`도 호환으로 읽지만, Claude 설정
// 유무에 연동이 좌우되지 않도록 네이티브 경로(`~/.grok/skills`)에 설치·확인한다.
const GLOBAL_SKILL_DIRECTORIES: Record<AgentSkillProvider, string> = {
  codex: ".codex",
  claude: ".claude",
  grok: ".grok",
  // agy가 모든 작업 폴더에서 읽는 사용자 설정 폴더(내장 설명서로 확인).
  antigravity: path.join(".gemini", "config"),
};

// 공급자 사용자 홈의 공식 스킬 디렉터리 경로를 만든다.
function globalSkillRoot(provider: AgentSkillProvider, homeDir: string): string {
  return path.join(homeDir, GLOBAL_SKILL_DIRECTORIES[provider], "skills");
}

// 공급자 사용자 홈의 공식 스킬 디렉터리에 중앙 web-agent-manager 스킬 링크를 설치한다.
export function installGlobalAgentSkills(provider: AgentSkillProvider, homeDir: string, rootDir: string): SkillInstallResult {
  return installAgentSkills([globalSkillRoot(provider, homeDir)], rootDir);
}

// 공급자 사용자 홈의 web-agent-manager 스킬 링크가 모두 현재 중앙 원본을 가리키는지 확인한다.
export function globalAgentSkillsInstalled(provider: AgentSkillProvider, homeDir: string, rootDir: string): boolean {
  const destination = globalSkillRoot(provider, homeDir);
  return AGENT_SKILL_NAMES.every((skillName) => {
    const target = path.join(destination, skillName);
    try {
      return fs.lstatSync(target).isSymbolicLink()
        && fs.realpathSync(target) === fs.realpathSync(path.join(rootDir, "skills", skillName));
    } catch {
      return false;
    }
  });
}
