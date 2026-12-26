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
