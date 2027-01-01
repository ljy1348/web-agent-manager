import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateUpdate, parseUpdatePolicy, type UpdateAdvisory } from "../src/server/core/update-policy";
import { extractZip } from "../src/server/core/unzip";
import { WINDOWS } from "./support/platform";

const advisory = (fixedIn: string[], introducedIn?: string): UpdateAdvisory => ({ id: fixedIn.join(), title: "치명적인 문제", fixedIn, ...(introducedIn ? { introducedIn } : {}) });
const evaluate = (current: string, released: string[], ...advisories: UpdateAdvisory[]) => {
  const { required, choices } = evaluateUpdate(current, released, { advisories });
  return { required, choices: choices.map((item) => `${item.kind}:${item.version}`) };
};

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("업데이트 선택지와 필수 판정", () => {
  it("필수가 아니면 패치·마이너·메이저의 최신 버전을 구분해 보여준다", () => {
    expect(evaluate("0.9.0", ["v0.8.9", "v0.9.0", "v0.9.1", "v0.9.10", "v0.9.2", "v0.10.0", "v1.0.0", "v1.1.0-beta.1"]))
      .toEqual({ required: false, choices: ["patch:0.9.10", "minor:0.10.0", "major:1.0.0"] });
    expect(evaluate("1.0.0", ["v0.9.9", "v1.0.0"])).toEqual({ required: false, choices: [] });
  });

  it("미리보기는 같은 번호의 정식 버전보다 낮고, 빌드 번호는 빌드마다 바뀐다 (#149)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-preview-")); dirs.push(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version: "0.9.0" }));
    const mark = (build: string) => { const { status } = spawnSync(process.execPath, [path.resolve("scripts/mark-preview-version.mjs"), build], { cwd: dir }); return [status, JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version]; };
    expect([mark("12"), mark("13"), mark("")]).toEqual([[0, "0.9.0-preview.12"], [0, "0.9.0-preview.13"], [1, "0.9.0-preview.13"]]);
    expect(evaluate("0.9.0-preview.12", ["v0.8.9", "v0.9.0"])).toEqual({ required: false, choices: ["patch:0.9.0"] });
    expect(evaluate("0.9.0-preview.12", ["v0.8.9"])).toEqual({ required: false, choices: [] });
    expect(evaluate("0.9.0-preview.12", ["v0.9.0"], advisory(["0.9.0"]))).toEqual({ required: true, choices: ["patch:0.9.0"] });
  });

  it("정식 버전에서는 프리뷰를 새 버전으로 알리지 않고 따로 내놓는다 (#319)", () => {
    const preview = (current: string, released: string[], ...advisories: UpdateAdvisory[]) => evaluateUpdate(current, released, { advisories }).preview?.version ?? null;
    const released = ["v0.9.0", "v0.9.1", "v1.0.0-preview.59", "v1.0.0-preview.100", "v0.9.0-preview.42", "v1.0.0-beta.200"];
    expect(evaluate("0.9.0", released)).toEqual({ required: false, choices: ["patch:0.9.1"] });
    expect(preview("0.9.0", released)).toBe("1.0.0-preview.100");
    // 이미 나온 정식 버전보다 낮은 프리뷰는 권하지 않는다.
    expect(preview("0.9.0", [...released, "v1.0.0"])).toBeNull();
    // 프리뷰를 쓰는 동안 새 버전으로 이미 알리는 것은 두 번 내놓지 않고, 다음 버전대의 프리뷰만 따로 내놓는다.
    expect([evaluate("1.0.0-preview.59", released).choices, preview("1.0.0-preview.59", released)]).toEqual([["patch:1.0.0-preview.100"], null]);
    expect(preview("1.0.0-preview.100", [...released, "v1.1.0-preview.101"])).toBe("1.1.0-preview.101");
    // 치명적인 문제가 남은 프리뷰는 내놓지 않는다.
    expect(preview("0.9.1", released, advisory(["0.9.1", "1.0.0"]))).toBeNull();
  });

  it("미리보기를 쓰는 동안만 같은 버전대의 새 미리보기를 찾고, 정식 버전이 나오면 정식으로 올라간다 (#156)", () => {
    const released = ["v0.8.2", "v0.9.0-preview.9", "v0.9.0-preview.28", "v0.9.0-preview.100", "v0.10.0-preview.1", "v0.9.0-beta.200"];
    expect(evaluate("0.9.0-preview.28", released)).toEqual({ required: false, choices: ["patch:0.9.0-preview.100"] });
    expect(evaluate("0.9.0-preview.100", released)).toEqual({ required: false, choices: [] });
    expect(evaluate("0.9.0-preview.28", [...released, "v0.9.0"])).toEqual({ required: false, choices: ["patch:0.9.0"] });
    expect(evaluate("0.9.0", [...released, "v0.9.0", "v0.9.1-preview.120"])).toEqual({ required: false, choices: [] });
    expect(evaluate("0.8.2", released)).toEqual({ required: false, choices: [] });
  });

  it("쓰던 버전대에 고친 패치가 있으면 패치와 새 마이너 중에서 고를 수 있다", () => {
    expect(evaluate("0.8.2", ["v0.8.3", "v0.9.0", "v0.9.1"], advisory(["0.8.3", "0.9.1"])))
      .toEqual({ required: true, choices: ["patch:0.8.3", "minor:0.9.1"] });
    expect(evaluate("0.9.0", ["v0.9.1"], advisory(["0.9.1"]))).toEqual({ required: true, choices: ["patch:0.9.1"] });
    expect(evaluate("0.8.3", ["v0.8.3", "v0.9.1"], advisory(["0.8.3", "0.9.1"]))).toEqual({ required: false, choices: ["minor:0.9.1"] });
  });

  it("쓰던 버전대에 고친 패치가 없으면 고친 버전까지 올려야 한다", () => {
    expect(evaluate("0.8.2", ["v0.8.9", "v0.9.0"], advisory(["0.9.0"]))).toEqual({ required: true, choices: ["minor:0.9.0"] });
    // 고친 버전대 사이에 낀 버전도 해결되지 않은 것으로 본다.
    expect(evaluate("0.9.5", ["v0.10.0"], advisory(["0.8.3", "0.10.0"]))).toEqual({ required: true, choices: ["minor:0.10.0"] });
  });

  it("다른 치명적 문제가 남은 버전은 선택지로 내놓지 않는다", () => {
    expect(evaluate("0.8.2", ["v0.8.3", "v0.9.0", "v0.9.1"], advisory(["0.8.3", "0.9.0"]), advisory(["0.9.1"], "0.9.0")))
      .toEqual({ required: true, choices: ["patch:0.8.3", "minor:0.9.1"] });
  });

  it("고친 버전이 아직 공개되지 않았거나 문제가 생기기 전 버전이면 막지 않는다", () => {
    expect(evaluate("0.9.0", ["v0.9.0"], advisory(["0.9.1"]))).toEqual({ required: false, choices: [] });
    expect(evaluate("0.8.2", ["v0.9.1"], advisory(["0.9.1"], "0.9.0"))).toEqual({ required: false, choices: ["minor:0.9.1"] });
  });

  it("잘못 쓴 정책은 통째로 거부하고, 저장소에 있는 정책은 형식이 맞다", () => {
    const wrong = (item: unknown) => () => parseUpdatePolicy({ schema: 1, advisories: [item] });
    expect(wrong({ id: "a", title: "t", fixedIn: [] })).toThrow();
    expect(wrong({ id: "a", title: "t", fixedIn: ["0.9"] })).toThrow();
    expect(wrong({ id: "a", title: "t", fixedIn: ["0.9.1", "0.9.2"] })).toThrow("같은 버전대");
    expect(() => parseUpdatePolicy({ schema: 2, advisories: [] })).toThrow();
    expect(() => parseUpdatePolicy(JSON.parse(fs.readFileSync(path.join(__dirname, "../update-policy.json"), "utf8")))).not.toThrow();
  });
});

describe("릴리스 ZIP 풀기", () => {

  // 릴리스를 만드는 것과 같은 라이브러리로 ZIP을 만든다.
  async function zip(entries: Record<string, { body: string; mode?: number }>): Promise<{ file: string; target: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-unzip-")); dirs.push(dir);
    const file = path.join(dir, "a.zip");
    await new Promise<void>((resolve, reject) => {
      const output = fs.createWriteStream(file);
      const archive = new ZipArchive({ zlib: { level: 9 } });
      output.on("close", resolve); archive.on("error", reject); archive.pipe(output);
      for (const [name, { body, mode }] of Object.entries(entries)) archive.append(body, { name, ...(mode ? { mode } : {}) });
      void archive.finalize();
    });
    return { file, target: path.join(dir, "out") };
  }

  it("내용과 실행 권한, 한글 이름을 그대로 푼다", async () => {
    const { file, target } = await zip({ "run.sh": { body: "#!/bin/sh\n", mode: 0o755 }, "문서/안내.md": { body: "가".repeat(5_000) }, "빈파일": { body: "" } });
    extractZip(file, target);
    expect(fs.readFileSync(path.join(target, "문서/안내.md"), "utf8")).toBe("가".repeat(5_000));
    if (!WINDOWS) expect(fs.statSync(path.join(target, "run.sh")).mode & 0o111).not.toBe(0);
    expect(fs.statSync(path.join(target, "빈파일")).size).toBe(0);
  });

  it("폴더 밖을 가리키거나 손상된 ZIP은 거부한다", async () => {
    const { file, target } = await zip({ "aa/evil.txt": { body: "x" } });
    const data = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.from(data.toString("latin1").replaceAll("aa/evil.txt", "../evil.txt"), "latin1"));
    expect(() => extractZip(file, target)).toThrow("폴더 밖");
    expect(fs.existsSync(path.join(target, "../evil.txt"))).toBe(false);

    const broken = await zip({ "a.txt": { body: "hello world hello world" } });
    const bytes = fs.readFileSync(broken.file); bytes[40] = bytes[40]! ^ 0xff; fs.writeFileSync(broken.file, bytes);
    expect(() => extractZip(broken.file, broken.target)).toThrow();
  });
});
