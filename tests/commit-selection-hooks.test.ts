import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { commitFiles } from "../src/server/services/commit-selection";
import { approveFirst, committed, git, hook, lines, repo, status, useRepository, write } from "./support/commit-repo";

useRepository();

describe("커밋 훅과 승인한 범위 (#431)", () => {
  it.each([
    ["파일을 그대로 통째로 올리는 훅", ["git add a.txt"]],
    ["형식을 고친 뒤 통째로 올리는 훅", ["echo formatted >> a.txt", "git add a.txt"]],
    ["통째로 올린 뒤 작업 파일이 더 바뀐 경우", ["git add a.txt", "echo later >> a.txt"]],
  ])("일부만 승인한 파일이 통째로 들어가면 커밋을 취소한다: %s", async (_name, body) => {
    approveFirst(); write("b.txt", "b 고침\n"); hook("pre-commit", ...body); const head = git("rev-parse", "HEAD"); const staged = git("rev-parse", ":a.txt");
    await expect(commitFiles(repo, ["a.txt", "b.txt"], "일부")).rejects.toThrow(/훅이 승인하지 않은 변경까지 커밋에 넣었습니다: a\.txt\..*취소했습니다/);
    expect(git("rev-parse", "HEAD")).toBe(head); expect(git("rev-parse", ":a.txt")).toBe(staged); expect(status()).toEqual([" M b.txt", "MM a.txt"]); expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toContain("25 고침");
  });

  it("이미 바뀌어 있었지만 고르지 않은 파일을 훅이 넣으면 커밋을 취소한다", async () => {
    write("a.txt", lines(1)); write("b.txt", "고르지 않음\n"); write("secret.txt", "추적하지 않음\n"); git("mv", "old.txt", "new.txt"); const before = status(); const head = git("rev-parse", "HEAD"); hook("pre-commit", "git add -A");
    const failure = await commitFiles(repo, ["a.txt"], "하나만").catch((error: Error) => error) as Error;
    expect(failure).toBeInstanceOf(Error); for (const name of ["b.txt", "secret.txt", "old.txt", "new.txt"]) expect(failure.message).toContain(name);
    expect(failure.message).not.toContain("a.txt"); expect(git("rev-parse", "HEAD")).toBe(head); expect(status()).toEqual(before);
  });

  it("첫 커밋도 취소하고, 올려 둔 상태와 파일을 남긴다", async () => {
    git("checkout", "-q", "--orphan", "fresh"); git("rm", "-rqf", "--cached", "."); approveFirst(); const before = status(); hook("pre-commit", "git add a.txt");
    await expect(commitFiles(repo, ["a.txt"], "첫 커밋")).rejects.toThrow("취소했습니다"); expect(() => git("rev-parse", "--verify", "--quiet", "HEAD")).toThrow(); expect(status()).toEqual(before); expect(git("show", ":a.txt")).toBe(lines(2).trimEnd());
  });

  it("승인한 내용만 형식을 고치거나 만든 파일을 더하는 훅은 막지 않는다", async () => {
    approveFirst(); write("b.txt", "b 고침\n");
    hook("pre-commit", "blob=$( (git show :a.txt; echo formatted) | git hash-object -w --stdin)", 'git update-index --cacheinfo "100644,$blob,a.txt"', "echo formatted >> b.txt", "echo made > made.txt", "git add b.txt made.txt");
    expect(await commitFiles(repo, ["a.txt", "b.txt"], "형식")).toMatchObject({ left: ["a.txt"] }); expect(committed()).toEqual(["A made.txt", "M a.txt", "M b.txt"]);
    expect(git("show", "HEAD:a.txt")).toBe(`${lines(2)}formatted`); expect(git("show", "HEAD:b.txt")).toBe("b 고침\nformatted"); expect(status()).toEqual([" M a.txt"]);
  });

  it("커밋한 뒤의 훅이 커밋을 고치거나 하나 더 만들어도 모두 확인하고 색인을 맞춘다", async () => {
    write("a.txt", lines(1)); hook("post-commit", '[ -e .git/once ] && exit 0', ": > .git/once", "echo 1 > version.txt", "git add version.txt", "git commit -q --amend --no-edit");
    await commitFiles(repo, ["a.txt"], "고침"); expect(committed()).toEqual(["A version.txt", "M a.txt"]); expect(status()).toEqual([]);
    write("a.txt", lines(2)); write("b.txt", "고르지 않음\n"); fs.rmSync(path.join(repo, ".git", "once")); hook("post-commit", '[ -e .git/once ] && exit 0', ": > .git/once", "git add b.txt", "git commit -qm 더함"); const head = git("rev-parse", "HEAD");
    await expect(commitFiles(repo, ["a.txt"], "둘")).rejects.toThrow(/커밋에 넣었습니다: b\.txt\..*취소했습니다/); expect(git("rev-parse", "HEAD")).toBe(head); expect(status()).toEqual([" M a.txt", " M b.txt"]);
  });
});
