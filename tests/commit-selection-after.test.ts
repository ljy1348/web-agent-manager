import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commitFiles } from "../src/server/services/commit-selection";
import { git, hook, lines, repo, status, subjects, useRepository, write } from "./support/commit-repo";

useRepository();

describe("커밋된 뒤의 문제는 실패가 아니다 (#431)", () => {
  it("색인이 잠겨 있으면 풀릴 때까지 잠시 기다려 맞춘다", async () => {
    write("a.txt", lines(1)); hook("post-commit", ": > .git/index.lock", ": > .git/locked"); const lock = path.join(repo, ".git", "index.lock");
    // 상태를 읽을 때도 색인을 잠깐 잠그므로, 훅이 잠근 것은 따로 남긴 표시로 안다.
    const release = vi.waitFor(() => expect(fs.existsSync(path.join(repo, ".git", "locked"))).toBe(true), { timeout: 20_000, interval: 20 }).then(() => new Promise((resolve) => setTimeout(resolve, 1_000))).then(() => fs.rmSync(lock));
    const [result] = await Promise.all([commitFiles(repo, ["a.txt"], "잠깐"), release]); expect(subjects()[0]).toBe("잠깐"); expect(status()).toEqual([]); expect(result.stale).toEqual([]);
  });

  it("끝내 풀리지 않으면 커밋은 성공으로 두고 맞추지 못한 파일을 알린다", async () => {
    write("a.txt", lines(1)); hook("post-commit", ": > .git/index.lock");
    expect(await commitFiles(repo, ["a.txt"], "잠김")).toMatchObject({ stale: ["a.txt"] }); expect(subjects()).toEqual(["잠김", "처음"]);
    // 안내대로 하면 풀린다.
    fs.rmSync(path.join(repo, ".git", "index.lock")); git("reset", "-q", "--", "a.txt"); expect(status()).toEqual([]);
  });

  it("임시 폴더를 지우지 못해도 성공이다", async () => {
    write("a.txt", lines(1)); const failure = Object.assign(new Error("EBUSY"), { code: "EBUSY" }); const remove = vi.spyOn(fs.promises, "rm").mockRejectedValue(failure); vi.spyOn(fs, "rmSync").mockImplementation(() => { throw failure; });
    try { await commitFiles(repo, ["a.txt"], "남은 폴더"); } finally { vi.restoreAllMocks(); }
    expect(subjects()[0]).toBe("남은 폴더"); const [[directory]] = remove.mock.calls.length ? remove.mock.calls : [[""]]; if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  it("커밋한 뒤의 훅 때문에 Git이 실패로 끝나도 만들어진 커밋을 성공으로 알린다", async () => {
    // 출력이 한도를 넘으면 Git을 멈추므로, 커밋은 됐는데 명령은 실패한다.
    write("a.txt", lines(1)); hook("post-commit", "head -c 23000000 /dev/zero | tr '\\0' x >&2");
    await commitFiles(repo, ["a.txt"], "시끄러움"); expect(subjects()).toEqual(["시끄러움", "처음"]); expect(status()).toEqual([]);
  });
});
