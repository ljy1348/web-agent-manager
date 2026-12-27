import type { Json } from "../../types";

// 프로젝트에는 있는데 채팅의 작업공간에는 없는 지침 파일 이름을 고른다. 내용만 다른 것은 브랜치 차이라 알리지 않는다(#250).
export function missingInstructions(chat: Json | null | undefined): string[] {
  if (!chat?.worktree_path || chat.workspace_validation_status !== "needs_review") return [];
  try {
    const files: Json[] = JSON.parse(chat.workspace_validation_json).files ?? [];
    return files.filter((file) => !file.workspacePresent && (file.sourcePresent || file.expected)).map((file) => String(file.name));
  } catch { return []; }
}
