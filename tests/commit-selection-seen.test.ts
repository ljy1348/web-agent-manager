import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { commitFiles, readChangeStates } from "../src/server/services/commit-selection";
import { approveFirst, committed, git, hook, lines, repo, status, subjects, useRepository, write } from "./support/commit-repo";

useRepository();

// 화면이 목록에서 본 상태를 읽어 커밋 요청에 넣을 모양으로 준다.
async function look(...files: string[]): Promise<Record<string, unknown>> {
  const states = await readChangeStates(repo); return Object.fromEntries(files.map((file) => [file, states.get(file.replace(/\/$/, ""))]));
}

describe("사용자가 본 그대로일 때만 커밋한다 (#431)", () => {
  it("일부만 승인하고 커밋을 두 번 눌러도 승인하지 않은 변경은 커밋하지 않는다", async () => {
    approveFirst(); const seen = await look("a.txt");
    const [first, second] = await Promise.allSettled([commitFiles(repo, ["a.txt"], "일부", seen), commitFiles(repo, ["a.txt"], "일부", seen)]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]); expect([first, second].find((result) => result.status === "rejected")).toMatchObject({ reason: { statusCode: 409, message: expect.stringContaining("본 뒤에 바뀐 파일이 있어") } });
    expect(subjects()).toEqual(["일부", "처음"]); expect(git("show", "HEAD:a.txt")).toBe(lines(2).trimEnd()); expect(status()).toEqual([" M a.txt"]);
    // 다시 보고 누르면 남은 변경도 커밋한다.
    await commitFiles(repo, ["a.txt"], "나머지", await look("a.txt")); expect(git("show", "HEAD:a.txt")).toBe(lines(2, 25).trimEnd());
  });

  it.each([
    ["작업 파일", () => write("a.txt", lines(9))],
    ["올려 둔 내용", () => git("add", "a.txt")],
    ["마지막 커밋", () => { write("a.txt", lines(7)); git("commit", "-qam", "밖"); write("a.txt", lines(1)); }],
    ["파일이 지워짐", () => fs.rmSync(path.join(repo, "a.txt"))],
  ])("고른 파일의 %s이 바뀌었으면 커밋하지 않고, 고르지 않은 파일이 바뀐 것은 상관없다", async (_name, change) => {
    write("a.txt", lines(1)); const seen = await look("a.txt"); change(); const head = git("rev-parse", "HEAD"); const before = status();
    await expect(commitFiles(repo, ["a.txt"], "바뀜", seen)).rejects.toThrow(/본 뒤에 바뀐 파일.*a\.txt/); expect(git("rev-parse", "HEAD")).toBe(head); expect(status()).toEqual(before);
    write("a.txt", lines(1, 2)); const again = await look("a.txt"); write("b.txt", "다른 파일\n"); await commitFiles(repo, ["a.txt"], "됨", again); expect(committed()).toEqual(["M a.txt"]);
  });

  it("폴더로 고른 새 파일은 안의 파일이 하나라도 바뀌거나 늘면 다시 묻는다", async () => {
    write("새 폴더/하나.txt", "1\n"); const seen = await look("새 폴더/"); write("새 폴더/둘.txt", "2\n"); await expect(commitFiles(repo, ["새 폴더/"], "폴더", seen)).rejects.toThrow("본 뒤에 바뀐 파일");
    await commitFiles(repo, ["새 폴더/"], "폴더", await look("새 폴더/")); expect(committed()).toEqual(["A 새 폴더/둘.txt", "A 새 폴더/하나.txt"]);
  });

  it("이름을 바꾼 파일과 충돌한 파일의 상태도 읽고, 본 적 없는 파일은 커밋하지 않는다", async () => {
    git("mv", "old.txt", "새 이름.txt"); await commitFiles(repo, ["새 이름.txt"], "이름", await look("새 이름.txt")); expect(committed()).toEqual(["A 새 이름.txt", "D old.txt"]);
    git("checkout", "-qb", "other"); write("b.txt", "저쪽\n"); git("commit", "-qam", "저쪽"); git("checkout", "-q", "main"); write("b.txt", "이쪽\n"); git("commit", "-qam", "이쪽"); expect(() => git("merge", "-q", "other")).toThrow();
    write("b.txt", "합침\n"); write("a.txt", lines(1)); const seen = await look("b.txt"); await expect(commitFiles(repo, ["b.txt", "a.txt"], "병합", seen)).rejects.toThrow(/본 뒤에 바뀐 파일.*a\.txt/); await commitFiles(repo, ["b.txt"], "병합", seen); expect(git("show", "HEAD:b.txt")).toBe("합침"); expect(status()).toEqual([" M a.txt"]);
  });
});

describe("병합을 마치는 커밋도 같은 안전장치를 거친다 (#431)", () => {
  // b.txt는 충돌하고 extra.txt는 저쪽에서 온 병합을 시작한다.
  function startMerge(): void {
    git("checkout", "-qb", "other"); write("b.txt", "저쪽\n"); write("extra.txt", "병합에서 온 파일\n"); git("add", "."); git("commit", "-qm", "저쪽"); git("checkout", "-q", "main"); write("b.txt", "이쪽\n"); git("commit", "-qam", "이쪽");
    expect(() => git("merge", "-q", "other")).toThrow();
  }
  const parents = (): number => git("rev-list", "--parents", "-n1", "HEAD").split(" ").length - 1;

  it("일부만 승인한 파일은 승인한 내용만 넣고 남은 변경을 알린다", async () => {
    startMerge(); write("b.txt", "합침\n"); approveFirst(); expect((await commitFiles(repo, ["a.txt", "b.txt"], "병합")).left).toEqual(["a.txt"]);
    expect(parents()).toBe(2); expect(git("show", "HEAD:a.txt")).toBe(lines(2).trimEnd()); expect(git("show", "HEAD:extra.txt")).toBe("병합에서 온 파일"); expect(status()).toEqual([" M a.txt"]);
  });

  it("훅이 막으면 올려 둔 상태와 병합 중인 것이 그대로다", async () => {
    startMerge(); write("b.txt", "합침\n"); approveFirst(); const before = status(); const staged = git("rev-parse", ":a.txt"); hook("pre-commit", "exit 1");
    await expect(commitFiles(repo, ["a.txt", "b.txt"], "막힘")).rejects.toThrow(); expect(status()).toEqual(before); expect(git("rev-parse", ":a.txt")).toBe(staged); expect(git("rev-parse", "--verify", "MERGE_HEAD")).toBe(git("rev-parse", "other"));
  });

  it("훅이 승인하지 않은 변경을 넣으면 커밋을 취소하고 병합 중인 것으로 되돌린다", async () => {
    startMerge(); write("b.txt", "합침\n"); write("gone.txt", "고르지 않음\n"); const before = status(); const head = git("rev-parse", "HEAD"); hook("pre-commit", "git add gone.txt");
    await expect(commitFiles(repo, ["b.txt"], "병합")).rejects.toThrow(/커밋에 넣었습니다: gone\.txt\..*취소했습니다/); expect(git("rev-parse", "HEAD")).toBe(head); expect(status()).toEqual(before);
    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit")); await commitFiles(repo, ["b.txt"], "병합"); expect(parents()).toBe(2); expect(status()).toEqual([" M gone.txt"]);
  });

  it("커밋한 뒤의 훅 때문에 Git이 실패로 끝나도 성공으로 알리고, 이쪽 내용 그대로 푼 충돌도 색인에서 풀린다", async () => {
    startMerge(); write("b.txt", "이쪽\n"); hook("post-commit", "head -c 23000000 /dev/zero | tr '\\0' x >&2"); await commitFiles(repo, ["b.txt"], "이쪽으로"); expect(parents()).toBe(2); expect(git("show", "HEAD:b.txt")).toBe("이쪽"); expect(status()).toEqual([]);
  });

  it("체리픽에서 난 충돌을 푼 커밋도 된다", async () => {
    startMerge(); git("merge", "--abort"); expect(() => git("cherry-pick", "other")).toThrow(); write("b.txt", "골라 옴\n"); write("gone.txt", "고르지 않음\n"); await commitFiles(repo, ["b.txt"], "체리픽");
    expect(parents()).toBe(1); expect(committed()).toEqual(["A extra.txt", "M b.txt"]); expect(status()).toEqual([" M gone.txt"]); expect(() => git("rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD")).toThrow();
  });
});
