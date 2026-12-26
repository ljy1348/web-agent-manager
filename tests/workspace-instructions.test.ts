import { describe, expect, it } from "vitest";
import { missingInstructions } from "../src/client/features/chat/workspace-instructions";

const chat = (files: unknown[], values = {}) => ({ worktree_path: "/w", workspace_validation_status: "needs_review", workspace_validation_json: JSON.stringify({ issues: ["profile_not_pinned"], files }), ...values });

describe("작업공간 지침 경고 (#250)", () => {
  it("지침이 모두 있으면 내용이 다르거나 프로필을 고정하지 않아도 알리지 않는다", () => {
    expect(missingInstructions(chat([{ name: "AGENTS.md", sourcePresent: true, workspacePresent: true, contentMatches: false }, { name: "GEMINI.md", sourcePresent: false, workspacePresent: false }]))).toEqual([]);
  });
  it("프로젝트에 있거나 필요한 파일이 작업공간에 없으면 이름을 알린다", () => {
    expect(missingInstructions(chat([{ name: "AGENTS.md", sourcePresent: true, workspacePresent: false }, { name: "CLAUDE.md", expected: true, sourcePresent: false, workspacePresent: false }]))).toEqual(["AGENTS.md", "CLAUDE.md"]);
  });
  it("기록이 없거나 깨졌거나 작업공간 채팅이 아니면 알리지 않는다", () => {
    expect(missingInstructions(null)).toEqual([]);
    expect(missingInstructions(chat([], { workspace_validation_json: null }))).toEqual([]);
    expect(missingInstructions(chat([{ name: "AGENTS.md", sourcePresent: true, workspacePresent: false }], { worktree_path: null }))).toEqual([]);
  });
});
