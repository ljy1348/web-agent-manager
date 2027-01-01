import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";

// 커밋 시험(#431)이 함께 쓰는 실제 임시 저장소. 시험이 오래 걸려 파일을 나눠 함께 돌리므로 도우미를 여기에 둔다.
export let repo: string;
let template: string;
export const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).replace(/\n$/, "");
export const write = (name: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), text); };
export const lines = (...changed: number[]): string => Array.from({ length: 30 }, (_, index) => `${index + 1}${changed.includes(index + 1) ? " 고침" : ""}\n`).join("");
// 마지막 커밋에 든 파일과 바뀐 방식
export const committed = (): string[] => git("-c", "core.quotePath=false", "show", "--name-status", "--no-renames", "--format=", "HEAD").split("\n").filter(Boolean).map((line) => line.replace("\t", " ")).sort();
// 저장소에 실제로 도는 훅을 넣는다.
export const hook = (name: string, ...body: string[]): void => { const file = path.join(repo, ".git", "hooks", name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${body.join("\n")}\n`, { mode: 0o755 }); };
// WAM 밖에서 하는 Git 작업처럼, 커밋에 넘겨준 환경을 지우고 실행하는 셸 앞부분
export const OUTSIDE = "unset GIT_INDEX_FILE GIT_REFLOG_ACTION GIT_DIR GIT_PREFIX GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT";
// a.txt의 두 변경 가운데 첫 번째만 올려 둔다.
export const approveFirst = (): void => { write("a.txt", lines(2)); git("add", "a.txt"); write("a.txt", lines(2, 25)); };
export const subjects = (): string[] => git("log", "--format=%s").split("\n");
export const status = (): string[] => git("-c", "core.quotePath=false", "status", "--porcelain=v1").split("\n").filter(Boolean).sort();

// 시험마다 커밋 하나가 든 저장소를 새로 준다. 한 번 만들어 복사해 쓴다.
export function useRepository(): void {
  beforeAll(() => {
    template = repo = fs.mkdtempSync(path.join(os.tmpdir(), "wam-commit-template-")); git("init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "시험"], ["user.email", "test@example.com"], ["core.autocrlf", "false"]]) git("config", key, value);
    write("a.txt", lines()); write("b.txt", "b\n"); write("old.txt", "이름을 바꿀 파일\n".repeat(5)); write("gone.txt", "지울 파일\n"); git("add", "."); git("commit", "-qm", "처음");
  });
  beforeEach(() => { repo = fs.mkdtempSync(path.join(os.tmpdir(), "wam-commit-test-")); fs.cpSync(template, repo, { recursive: true }); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(repo, { recursive: true, force: true }); });
  afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
}
