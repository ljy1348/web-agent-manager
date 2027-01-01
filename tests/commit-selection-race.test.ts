import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { inRepositoryTurn } from "../src/server/core/git-command";
import { commitFiles } from "../src/server/services/commit-selection";
import { approveFirst, git, hook, lines, OUTSIDE, repo, status, subjects, useRepository, write } from "./support/commit-repo";

useRepository();

describe("동시에 바뀌는 저장소 (#431)", () => {
  it("함께 누른 커밋은 하나씩 하고, 서로의 변경을 되돌리지 않는다", async () => {
    fs.mkdirSync(path.join(repo, "sub")); write("a.txt", lines(1)); write("b.txt", "b 고침\n"); write("gone.txt", "고침\n");
    await Promise.all([commitFiles(repo, ["a.txt"], "하나"), commitFiles(path.join(repo, "sub"), ["../b.txt"], "둘"), commitFiles(repo, ["gone.txt"], "셋")]);
    expect(subjects().sort()).toEqual(["둘", "셋", "처음", "하나"]); expect([git("show", "HEAD:a.txt"), git("show", "HEAD:b.txt"), git("show", "HEAD:gone.txt")]).toEqual([lines(1).trimEnd(), "b 고침", "고침"]); expect(status()).toEqual([]);
  });

  it("앞의 일이 끝나야 다음 일을 하고, 다른 저장소는 기다리지 않는다", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "wam-commit-other-")); execFileSync("git", ["init", "-q"], { cwd: other }); fs.mkdirSync(path.join(repo, "sub")); const order: string[] = []; let open: (() => void) | undefined;
    try {
      const first = inRepositoryTurn(repo, () => new Promise<void>((resolve) => { open = () => { order.push("앞"); resolve(); }; })); await vi.waitFor(() => expect(open).toBeDefined(), { timeout: 20_000 });
      const second = inRepositoryTurn(path.join(repo, "sub"), async () => { order.push("뒤"); }); await inRepositoryTurn(other, async () => { order.push("다른 저장소"); }); open!(); await Promise.all([first, second]); expect(order).toEqual(["다른 저장소", "앞", "뒤"]);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  // 커밋할 내용을 모으는 동안 도는 변환(clean)으로, WAM 밖에서 커밋이 들어온 때를 만든다.
  it("준비하는 사이에 밖에서 커밋이 들어오면 그 커밋을 되돌리지 않고 내 커밋만 취소한다", async () => {
    write(".gitattributes", "a.txt filter=outside\n"); git("add", "."); git("commit", "-qm", "설정"); write("a.txt", lines(1)); write("b.txt", "밖에서 고침\n");
    write(".git/outside.sh", `#!/bin/sh\nif [ ! -e .git/once ]; then : > .git/once; (${OUTSIDE}; git add b.txt; git commit -qm 밖) >&2; fi\ncat\n`); git("config", "filter.outside.clean", "sh .git/outside.sh");
    await expect(commitFiles(repo, ["a.txt"], "안")).rejects.toThrow(/다른 커밋이 들어왔습니다.*취소했습니다/); expect(subjects()).toEqual(["밖", "설정", "처음"]); expect(git("show", "HEAD:b.txt")).toBe("밖에서 고침"); expect(status()).toEqual([" M a.txt"]);
    await commitFiles(repo, ["a.txt"], "안"); expect(subjects()[0]).toBe("안"); expect(git("show", "HEAD:b.txt")).toBe("밖에서 고침"); expect(status()).toEqual([]);
  });

  it("커밋하는 사이에 새로 올린 내용은 색인을 맞출 때 덮어쓰지 않는다", async () => {
    write("a.txt", lines(1)); write("b.txt", "b 고침\n"); hook("pre-commit", `(${OUTSIDE}; echo newer > a.txt; git add a.txt)`);
    const { stale } = await commitFiles(repo, ["a.txt", "b.txt"], "하나"); expect(git("show", "HEAD:a.txt")).toBe(lines(1).trimEnd()); expect(git("show", ":a.txt")).toBe("newer"); expect(status()).toEqual(["M  a.txt"]); expect(stale).toEqual([]);
  });

  it("내 커밋 위에 다른 커밋이 올라왔으면 취소하지 않고 커밋 번호를 알린다", async () => {
    approveFirst(); write("b.txt", "밖에서 고침\n"); hook("pre-commit", '[ -e .git/once ] || git add a.txt'); hook("post-commit", '[ -e .git/once ] && exit 0', ": > .git/once", `(${OUTSIDE}; git commit -qm 밖 b.txt)`);
    const failure = await commitFiles(repo, ["a.txt"], "안").catch((error: Error) => error) as Error; expect(failure).toBeInstanceOf(Error); expect(subjects()).toEqual(["밖", "안", "처음"]);
    expect(failure.message).toContain(`커밋 ${git("rev-parse", "HEAD~1").slice(0, 10)}을 취소하지 못했습니다`);
  });
});
