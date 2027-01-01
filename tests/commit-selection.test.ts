import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGitCommand } from "../src/server/core/git-command";
import { commitFiles } from "../src/server/services/commit-selection";
import { GitHunkReviewService } from "../src/server/services/git-hunk-review";
import { committed, git, hook, lines, repo, status, useRepository, write } from "./support/commit-repo";
import { WINDOWS } from "./support/platform";

useRepository();

describe("고르고 승인한 것만 커밋한다 (#431)", () => {
  it("일부 변경만 승인한 파일은 승인한 변경만 넣고, 나머지는 작업 폴더에 남긴다", async () => {
    write("a.txt", lines(2, 25)); const review = new GitHunkReviewService(); const { files: [file] } = await review.snapshot(repo, ["a.txt"]); expect(file.hunks).toHaveLength(2);
    await review.decide(repo, { path: "a.txt", fileHash: file.fileHash, hunkId: file.hunks[0].id, decision: "accept" }); write("b.txt", "b 고침\n");
    expect((await commitFiles(repo, ["a.txt", "b.txt"], "일부")).left).toEqual(["a.txt"]);
    expect(git("show", "HEAD:a.txt")).toBe(lines(2).trimEnd()); expect(git("show", "HEAD:b.txt")).toBe("b 고침"); expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe(lines(2, 25)); expect(status()).toEqual([" M a.txt"]);
  });

  it("고르지 않은 파일은 올려 둔 그대로 남긴다", async () => {
    write("a.txt", lines(1)); write("b.txt", "올려 둔 것\n"); write("staged.txt", "새 파일\n"); git("add", "b.txt", "staged.txt"); write("b.txt", "올린 뒤 더 고친 것\n");
    await commitFiles(repo, ["a.txt"], "하나만"); expect(committed()).toEqual(["M a.txt"]); expect(status()).toEqual(["A  staged.txt", "MM b.txt"]); expect(git("show", ":b.txt")).toBe("올려 둔 것");
  });

  it("새 파일, 지운 파일, 이름을 바꾼 파일, 폴더를 커밋한다", async () => {
    write("새 폴더/한글 [1].txt", "새 파일\n"); write("새 폴더/둘.txt", "둘\n"); fs.rmSync(path.join(repo, "gone.txt")); git("mv", "old.txt", "new.txt"); write("b.txt", "고르지 않음\n");
    await commitFiles(repo, ["새 폴더/", "gone.txt", "new.txt"], "여러 가지"); expect(committed()).toEqual(["A new.txt", "A 새 폴더/둘.txt", "A 새 폴더/한글 [1].txt", "D gone.txt", "D old.txt"]); expect(status()).toEqual([" M b.txt"]);
    // 올려 둔 뒤에 지운 파일과 파일이 있던 자리에 만든 폴더
    write("b.txt", "올림\n"); git("add", "b.txt"); fs.rmSync(path.join(repo, "b.txt")); write("b.txt/c.txt", "폴더가 됨\n"); await commitFiles(repo, ["b.txt"], "파일을 폴더로"); expect(committed()).toEqual(["A b.txt/c.txt", "D b.txt"]); expect(status()).toEqual([]);
  });

  it("커밋이 실패하면 올려 둔 상태가 그대로이고, 훅이 고친 내용은 색인에도 들어온다", async () => {
    write("a.txt", lines(3)); write("b.txt", "b2\n"); git("add", "b.txt"); const before = status(); const hook = path.join(repo, ".git", "hooks", "pre-commit"); fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho 막음 >&2\nexit 1\n", { mode: 0o755 }); await expect(commitFiles(repo, ["a.txt"], "막힘")).rejects.toThrow(); expect(status()).toEqual(before); expect(git("log", "--format=%s")).toBe("처음");
    fs.writeFileSync(hook, "#!/bin/sh\necho hook > a.txt\ngit add a.txt\n"); await commitFiles(repo, ["a.txt"], "훅"); expect(git("show", "HEAD:a.txt")).toBe("hook"); expect(status()).toEqual(["M  b.txt"]);
    await expect(commitFiles(repo, ["a.txt"], "바뀐 것 없음")).rejects.toThrow("커밋할 변경이 없습니다");
  });

  it("첫 커밋과 하위 폴더, 병합을 마치는 커밋도 된다", async () => {
    write("sub/one.txt", "1\n"); write("one.txt", "바깥\n"); await commitFiles(path.join(repo, "sub"), ["one.txt"], "하위"); expect(committed()).toEqual(["A sub/one.txt"]); fs.rmSync(path.join(repo, "one.txt"));
    git("checkout", "-qb", "other"); write("b.txt", "다른 쪽\n"); write("extra.txt", "병합에서 온 파일\n"); git("add", "."); git("commit", "-qm", "다른 쪽"); git("checkout", "-q", "main"); write("b.txt", "이쪽\n"); git("commit", "-qam", "이쪽");
    expect(() => git("merge", "-q", "other")).toThrow(); write("b.txt", "합침\n"); await commitFiles(repo, ["b.txt"], "병합"); expect(git("show", "HEAD:extra.txt")).toBe("병합에서 온 파일"); expect(git("rev-list", "--parents", "-n1", "HEAD").split(" ")).toHaveLength(3); expect(status()).toEqual([]);
    git("checkout", "-q", "--orphan", "fresh"); await commitFiles(repo, ["a.txt"], "새 시작"); expect(git("ls-tree", "-r", "--name-only", "HEAD")).toBe("a.txt"); expect(status()).toContain("A  b.txt");
  });
});

describe("파일 이름과 오류 글 (#431)", () => {
  it.skipIf(WINDOWS)("이름에 역슬래시가 든 파일과 폴더 안의 파일을 구별한다", async () => {
    write("a/b", "폴더 안\n"); fs.writeFileSync(path.join(repo, "a\\b"), "역슬래시\n"); await commitFiles(repo, ["a\\b"], "역슬래시"); expect(git("show", "--name-only", "-z", "--format=", "HEAD").split("\0")[0]).toBe("a\\b"); expect(status()).toEqual(["?? a/"]);
  });

  // 윈도우에서는 그런 파일을 만들 수 없어, 경로를 바꾸는지만 운영체제 이름을 바꿔 확인한다.
  it("역슬래시는 윈도우에서만 폴더 구분으로 본다", async () => {
    write("a/b", "폴더 안\n"); const original = process.platform; const as = (platform: string): void => { Object.defineProperty(process, "platform", { value: platform, configurable: true }); };
    try { as("linux"); await expect(commitFiles(repo, ["a\\b"], "없음")).rejects.toThrow("커밋할 변경이 없습니다"); as("win32"); await commitFiles(repo, ["a\\b"], "윈도우"); } finally { as(original); }
    expect(committed()).toEqual(["A a/b"]);
  });

  it("훅이나 Git이 실패하며 적은 원격 주소의 계정과 토큰을 오류의 어디에도 남기지 않는다", async () => {
    write("a.txt", lines(1)); hook("pre-commit", "echo \"fatal: unable to access 'https://user:hunter2@example.test/r.git?token=hunter2'\" >&2", "exit 1");
    const all = (error: unknown): string => { const { message, stack, cmd, stderr, stdout } = error as Record<string, string>; return [message, stack, cmd, stderr, stdout].join("\n"); };
    const failure = all(await commitFiles(repo, ["a.txt"], "막힘").catch((error: unknown) => error)); expect(failure).toContain("https://example.test/r.git"); expect(failure).not.toContain("hunter2");
    const command = all(await runGitCommand(repo, ["ls-remote", "https://user:hunter2@127.0.0.1:1/r.git"]).catch((error: unknown) => error)); expect(command).toContain("127.0.0.1:1/r.git"); expect(command).not.toContain("hunter2");
    // 차이를 보는 명령의 출력은 오류가 아니라 파일 내용이다.
    write("link.txt", "https://user@example.test/?q=1\n"); const diff = await runGitCommand(repo, ["diff", "--no-index", "--", "/dev/null", "link.txt"]).catch((error: unknown) => error) as { stdout: string }; expect(diff.stdout).toContain("+https://user@example.test/?q=1");
  });
});
