import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { DRIVER_ARCHIVE, InputDriverService } from "../src/server/services/screen/input-driver";
import { LINUX_SCREEN_HELPER } from "../src/server/services/screen/linux-helper";
import { BENCHMARK_TASKS } from "../src/server/services/screen/benchmark-page";
import { ScreenBenchmarkService } from "../src/server/services/screen/screen-benchmark";
import { SpeechService } from "../src/server/services/screen/speech";
import { nextSpokenCommand, SpokenCommands } from "../src/server/services/screen/spoken-commands";

const folders: string[] = []; const closers: Array<() => void> = [];
const folder = (): string => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-screen-extra-")); folders.push(directory); return directory; };
afterEach(() => { for (const close of closers.splice(0)) close(); for (const directory of folders.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
const sha = (value: Buffer): string => createHash("sha256").update(value).digest("hex");

// 진짜 엔진 대신 받은 소리의 길이를 글로 돌려주는 가짜 엔진. 조용한 소리가 14000개 이어지면 문장이 끝난 것으로 본다.
const FAKE_ENGINE = `console.log("엔진이 스스로 찍는 줄");
exports.OnlineRecognizer = class { createStream() { return { count: 0, quiet: 0, acceptWaveform({ samples }) { if (samples.every((value) => value === 0)) this.quiet += samples.length; else { this.quiet = 0; this.count += samples.length; } if (samples[0] === 0.5) throw new Error("엔진 오류"); } }; }
isReady() { return false; } decode() {} getResult(stream) { return { text: stream.count ? " 소리 " + stream.count + " " : "" }; } isEndpoint(stream) { return stream.quiet >= 14000; } };`;

describe("음성 인식", () => {
  const body = Buffer.from("모델 파일");
  const files = [{ name: "a.onnx", size: body.length, sha256: sha(body) }];
  function setup(request: typeof fetch, installed = false): { service: SpeechService; model: string } {
    const dataDir = folder(); const engine = path.join(dataDir, "engine.cjs"); fs.writeFileSync(engine, FAKE_ENGINE);
    const model = path.join(dataDir, "speech-ko", "a.onnx");
    if (installed) { fs.mkdirSync(path.dirname(model)); fs.writeFileSync(model, body); }
    const service = new SpeechService({ dataDir, engine: () => engine, request, files }); closers.push(() => service.stop());
    return { service, model };
  }
  const loud = Buffer.alloc(3200, 1);

  it("엔진이 없는 컴퓨터에서는 쓸 수 없다고 알린다", () => {
    const service = new SpeechService({ dataDir: folder(), engine: () => null, files });
    expect(service.state().supported).toBe(false);
    expect(() => service.install()).toThrow("쓸 수 없습니다");
  });

  it("지문이 맞는 모델만 설치하고, 지울 수 있다", async () => {
    const request = vi.fn(async () => new Response(body));
    const { service, model } = setup(request as never);
    expect(service.install().downloading).not.toBeNull();
    await vi.waitFor(() => expect(service.state()).toMatchObject({ installed: true, downloading: null, error: "" }));
    expect(String((request.mock.calls as unknown[][])[0]![0])).toContain("/resolve/43f2ae25ceec9110d80b58d38419f02d618305b2/a.onnx");
    expect(service.remove().installed).toBe(false);
    expect(fs.existsSync(model)).toBe(false);
  });

  it("내용이 다르거나 너무 큰 파일은 남기지 않는다", async () => {
    for (const wrong of [Buffer.from("모델 파이ㄹ".slice(0, 5)), Buffer.concat([body, body])]) {
      const { service, model } = setup((async () => new Response(new Uint8Array(wrong))) as never);
      service.install();
      await vi.waitFor(() => expect(service.state().error).toMatch(/다릅니다|큽니다/));
      expect(service.state().installed).toBe(false);
      expect(fs.readdirSync(path.dirname(model))).toEqual([]);
    }
  });

  it("소리를 넣으면 지금까지의 글을 주고, 말이 멎은 때와 끝난 때를 알린다", async () => {
    const { service } = setup(fetch, true); const none = Buffer.alloc(3200);
    await service.warm();
    expect(await service.feed("화면1", loud)).toEqual([{ text: "소리 1600", final: false, pause: false }]);
    expect(await service.feed("화면1", Buffer.concat([loud, none]))).toEqual([{ text: "소리 3200", final: false, pause: false }]);
    expect(await service.feed("화면1", none)).toEqual([{ text: "소리 3200", final: false, pause: true }]);
    // 밀린 소리를 한꺼번에 보내도 끝난 때를 빠뜨리지 않는다.
    expect(await service.feed("화면1", Buffer.concat([none, loud]))).toEqual([{ text: "소리 3200", final: true, pause: false }, { text: "소리 1600", final: false, pause: false }]);
    // 다른 화면이 말하면 앞선 말과 섞이지 않는다.
    expect(await service.feed("화면2", loud)).toEqual([{ text: "소리 1600", final: false, pause: false }]);
  });

  it("엔진 오류를 알리고, 꺼져도 다음 말에서 다시 켠다", async () => {
    const { service } = setup(fetch, true);
    const half = Buffer.alloc(2); half.writeInt16LE(16384);
    await expect(service.feed("화면1", half)).rejects.toThrow("엔진 오류");
    service.stop();
    expect((await service.feed("화면1", loud))[0]!.text).toBe("소리 1600");
    await expect(service.feed("화면1", Buffer.alloc(3))).rejects.toThrow("형식");
  });

  it("모델이 없으면 받는 곳을 알려 준다", async () => {
    await expect(setup(fetch).service.warm()).rejects.toThrow("설정 → 화면 조작");
  });
});

describe("하드웨어 입력 드라이버", () => {
  const setup = (options: { platform?: NodeJS.Platform; code?: number; request?: typeof fetch } = {}) => {
    const programFiles = folder(); const scripts: string[] = [];
    const service: InputDriverService = new InputDriverService({ dataDir: folder(), platform: options.platform ?? "win32", arch: "x64", programFiles, request: options.request, bootedAt: () => Date.now() - 60_000,
      run: async (script) => { scripts.push(script); if (!options.code) { fs.mkdirSync(path.dirname(service.library), { recursive: true }); fs.writeFileSync(service.library, "dll"); } return options.code ?? 0; } });
    return { service, scripts };
  };

  it("윈도우가 아니면 지원하지 않는다", async () => {
    const { service, scripts } = setup({ platform: "darwin" });
    expect(service.state().supported).toBe(false);
    await expect(service.install()).rejects.toThrow("윈도우에서만");
    expect(scripts).toEqual([]);
  });

  it("확인된 배포 파일이 아니면 관리자 권한을 묻지도 않는다", async () => {
    const { service, scripts } = setup({ request: (async () => new Response("다른 파일")) as never });
    await expect(service.install()).rejects.toThrow("확인된 파일과 다릅니다");
    expect(scripts).toEqual([]);
    expect(DRIVER_ARCHIVE.url).toMatch(/^https:\/\/github\.com\/oblitum\/Interception\/releases\/download\/v1\.0\.1\//);
  });

  it("사용자가 관리자 확인을 거절하면 이유를 알린다", async () => {
    const { service, scripts } = setup({ code: 5 });
    fs.mkdirSync(path.dirname(service.library), { recursive: true }); fs.writeFileSync(service.library, "dll");
    // 방금 설치했으면 다시 시작해야 쓸 수 있다.
    expect(service.state()).toMatchObject({ installed: true, needsRestart: true });
    await expect(service.remove()).rejects.toThrow("관리자 권한을 받지 못했습니다");
    const inner = Buffer.from(/'-EncodedCommand','([^']+)'/.exec(scripts[0]!)![1]!, "base64").toString("utf16le");
    expect(inner).toContain("/uninstall");
    expect(service.state().busy).toBe(false);
  });
});

describe("속도 비교 시험", () => {
  it("시험 창의 결과를 누가 했는지와 함께 저장한다", async () => {
    const root = folder(); const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); const opened: string[] = [];
    const service = new ScreenBenchmarkService({ database, open: (url) => { opened.push(url); } }); closers.push(() => service.stop(), () => database.close());
    await expect(service.start("누구", "")).rejects.toThrow("골라");
    const state = await service.start("codex", " gpt-6.2-sol ");
    const url = state.open!.url;
    expect(opened).toEqual([url]);
    const page = await fetch(url);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).toContain("화면 조작 시험");
    expect((await fetch(new URL("/", url))).status).toBe(404);
    const send = (value: unknown) => fetch(url, { method: "POST", body: JSON.stringify(value) }).then((reply) => reply.status);
    const steps = BENCHMARK_TASKS.map((_, index) => 100.4 + index);
    expect(await send({ totalMs: -1, mistakes: 0, steps })).toBe(400);
    expect(await send({ totalMs: 1, mistakes: 0, steps: [...steps, 1] })).toBe(400);
    expect(await send({ totalMs: 700.6, mistakes: 1, steps })).toBe(204);
    const [result] = service.state().results;
    expect(result).toMatchObject({ runner: "codex", model: "gpt-6.2-sol", totalMs: 701, done: BENCHMARK_TASKS.length, mistakes: 1 });
    expect(result!.steps[0]).toBe(100);
    expect(service.remove(result!.id).results).toEqual([]);
    service.stop();
    await expect(fetch(url)).rejects.toThrow();
  });
});

describe("리눅스 화면 도우미", () => {
  it("파이썬 문법이 맞고, 필요한 프로그램이 없으면 설치 방법을 알려 준다", () => {
    const check = spawnSync("python3", ["-I", "-c", "import ast,sys; ast.parse(sys.stdin.read())"], { input: LINUX_SCREEN_HELPER, encoding: "utf8" });
    if (check.error) return; // 파이썬이 없는 윈도우 등에서는 GitHub 리눅스 확인으로 대신한다.
    expect(check.stderr).toBe("");
    const run = spawnSync("python3", ["-I", "-c", LINUX_SCREEN_HELPER], { input: "", encoding: "utf8", env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "" } });
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!).fatal).toMatch(/설치해 주세요|화면에 연결하지 못했습니다/);
  });
});

describe("말하는 도중 실행하기", () => {
  const cut = (text: string, final = false) => nextSpokenCommand(text, final).command;

  it("말끝이 들리면 쉬지 않아도 명령을 떼어 낸다", () => {
    expect(nextSpokenCommand("저장 누르고 아래로 내", false)).toEqual({ command: "저장 눌러", rest: " 아래로 내" });
    expect(cut("저장")).toBeNull();
    expect(cut("저장 눌")).toBeNull();
    expect(cut("저장 눌러")).toBe("저장 눌러");
    expect(cut("주세요 아래로 내려")).toBe("아래로 내려");
    expect(cut("그리고 이름에 홍길동 입력하고 저장")).toBe("이름에 홍길동 입력해");
    expect(cut("요약 눌러")).toBe("요약 눌러");
  });

  it("다른 낱말이 될 수 있거나 되돌리기 어려운 말은 더 듣는다", () => {
    expect(cut("필터 선택해")).toBeNull();
    expect(cut("필터 선택해제 눌러")).toBe("필터 선택해제 눌러");
    expect(cut("화면 내려")).toBeNull();
    expect(cut("내려받기 눌러")).toBe("내려받기 눌러");
    expect(cut("삭제 눌러")).toBeNull();
    expect(cut("삭제 눌러", true)).toBe("삭제 눌러");
  });

  // 실시간으로 늘어나는 글을 차례로 넣는다.
  async function say(texts: Array<[string, ("final" | "pause")?]>, known = /저장|아래|이름|확인|삭제/, early = /^$/) {
    const ran: Array<[string, number]> = []; let at = 0; let stopped = 0; const prepared: number[] = []; const guessed: string[] = [];
    const spoken = new SpokenCommands({ execute: async (command, { mode }) => { if (mode === "partial") { guessed.push(command); if (!early.test(command)) return { handled: false }; } ran.push([command, at]); return known.test(command) ? { handled: true, did: command } : { handled: false }; }, prepare: () => { prepared.push(at); }, stop: () => { stopped += 1; }, wait: async () => undefined });
    const updates = [];
    for (const [text, final] of texts) { spoken.push(text, final === "final", final === "pause"); await new Promise((resolve) => setImmediate(resolve)); updates.push(spoken.take()); at += 1; }
    return { ran, guessed, stopped, prepared, updates, asks: updates.flatMap((update) => update.asks) };
  }

  it("쉬지 않고 이어 말해도 말하는 도중에 차례대로 한 번씩만 한다", async () => {
    const { ran, prepared, asks, updates } = await say([["저"], ["저장 누르"], ["저장 누르고"], ["저장 누르고 아래로"], ["저장 누르고 아래로 내려"], ["저장 누르고 아래로 내려 확인 눌러 줘"], ["저장 누르고 아래로 내려 확인 눌러 줘", "final"], [""]]);
    expect(ran).toEqual([["저장 눌러", 2], ["아래로 내려", 4], ["확인 눌러", 5]]);
    expect(prepared[0]).toBe(0);
    expect(updates[3]!.text).toBe("아래로");
    expect(asks).toEqual([]);
  });

  it("띄어쓰기가 나중에 바뀌어도 같은 명령을 다시 하지 않는다", async () => {
    const { ran } = await say([["저장눌러"], ["저장 눌러"], ["저장 눌러 확인 눌러", "final"]]);
    expect(ran.map(([command]) => command)).toEqual(["저장눌러", "확인 눌러"]);
  });

  it("바로 할 수 없는 말은 토막 내지 않고 끝까지 듣고 AI에게 넘긴다", async () => {
    const { ran, asks } = await say([["어제 만든 파일 열고"], ["어제 만든 파일 열고 표를 정리해서 저장 눌러"], ["어제 만든 파일 열고 표를 정리해서 저장 눌러 줘", "final"]], /^저장/);
    expect(asks).toEqual(["어제 만든 파일 열고 표를 정리해서 저장 눌러 줘"]);
    expect(ran.map(([command]) => command)).toEqual(["어제 만든 파일 열어"]);
  });

  it("멈추라는 말은 바로 듣고, 한 글자 잡음은 무시한다", async () => {
    const stop = await say([["저장 눌러"], ["저장 눌러 멈춰"]]);
    expect(stop.stopped).toBe(1); expect(stop.updates[1]!.stopped).toBe(true);
    const noise = await say([["어"], ["어", "final"]]);
    expect(noise.ran).toEqual([]); expect(noise.asks).toEqual([]);
  });

  it("눌러라고 하지 않아도 말이 멎으면 바로 해 보고, 못 하면 더 듣는다", async () => {
    const quick = await say([["확인"], ["확인", "pause"], ["확인 저장", "pause"], ["확인 저장", "final"]]);
    expect(quick.ran).toEqual([["확인", 1], ["저장", 2]]); expect(quick.asks).toEqual([]);
    // 말하는 중에는 낱말이 끝날 때마다 앞부분을 한 번씩만 물어보고, 확실하면 먼저 한다. 멎으면 남은 말 전체로 본다.
    const early = await say([["검"], ["검색창"], ["검색창 띄"], ["검색창 띄우"], ["검색창 띄우고 확"], ["검색창 띄우고 확인"], ["검색창 띄우고 확인", "pause"]], /검색창 띄우고|확인/, /검색창 띄우고/);
    expect(early.guessed).toEqual(["검색창", "검색창 띄우고"]);
    expect(early.ran).toEqual([["검색창 띄우고", 4], ["확인", 6]]);
    const slow = await say([["표에서", "pause"], ["표에서 가장 큰 값을 찾아 줘", "pause"], ["표에서 가장 큰 값을 찾아 줘", "final"]]);
    expect(slow.asks).toEqual(["표에서 가장 큰 값을 찾아 줘"]);
  });
});
