import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// 한국어 실시간 받아쓰기 모델(Apache-2.0). 바뀐 파일을 받지 않게 커밋과 지문을 고정한다(#216).
const BASE = "https://huggingface.co/kangkyu/icefall-asr-ko-streaming-zipformer-174m/resolve/43f2ae25ceec9110d80b58d38419f02d618305b2/";
export const SPEECH_FILES = [
  { name: "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx", size: 156_840_518, sha256: "e595e2e37f46078387868ffa656b775de787fa511cf851cf8e1892d7dbdabe54" },
  { name: "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx", size: 1_544_210, sha256: "f5dfa6c8609b29da86c739d4904889475c33b62e28e70c619952a0ee6c31416f" },
  { name: "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx", size: 1_270_777, sha256: "64efd9aeb71fb2278c713b3d5eb5ec45edf6b2ccd8716d3709044f17723c13fd" },
  { name: "tokens.txt", size: 20_844, sha256: "435dfb9e0a2b6a79124f1a4d8f0f33a951b25384726e2e0d854f081533e6ec9d" },
];
const TOTAL = SPEECH_FILES.reduce((sum, file) => sum + file.size, 0);
const IDLE_MS = 5 * 60_000;
const START_MS = 60_000;
const FEED_MS = 15_000;
// 16kHz 16비트 소리 10초. 이보다 긴 묶음은 받지 않는다.
export const MAX_AUDIO_BYTES = 16_000 * 2 * 10;

// 받아쓰기 엔진이 멈추거나 죽어도 서버가 함께 멈추지 않게 따로 띄운 Node에서 돌린다.
const WORKER = String.raw`
const sherpa = require(process.env.WAM_SPEECH_ENGINE); const path = require("node:path"); const dir = process.env.WAM_SPEECH_MODEL; const at = (kind) => path.join(dir, kind + "-epoch-99-avg-1-chunk-16-left-128.int8.onnx");
const recognizer = new sherpa.OnlineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { transducer: { encoder: at("encoder"), decoder: at("decoder"), joiner: at("joiner") }, tokens: path.join(dir, "tokens.txt"), numThreads: Number(process.env.WAM_SPEECH_THREADS), provider: "cpu", debug: 0 },
  decodingMethod: "modified_beam_search", maxActivePaths: 4, enableEndpoint: true, rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 1.4, rule3MinUtteranceLength: 20 });
let stream = recognizer.createStream(); const reply = (value) => process.stdout.write("\u0002" + JSON.stringify(value) + "\n");
const run = () => { while (recognizer.isReady(stream)) recognizer.decode(stream); };
// 0.2초 조용하면 빈 소리를 앞당겨 넣어, 모델이 뒤를 기다리느라 늦게 내는 마지막 글자를 바로 받는다. 잡음과 목소리 크기는 계속 맞춰 간다.
let floor = 0.01, level = 0, quiet = 0, flushed = true;
const silent = (samples) => {
  let sum = 0; for (const value of samples) sum += value * value; const loud = Math.sqrt(sum / samples.length);
  floor = Math.min(floor * 1.03 + 0.00001, Math.max(loud, 0.0005)); level = Math.max(level * 0.97, loud);
  return loud < Math.max(0.003, Math.min(floor * 3, level * 0.3), level * 0.06);
};
const hear = (samples, results) => {
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  if (silent(samples)) quiet += 1; else { quiet = 0; flushed = false; }
  const pause = quiet === 2 && !flushed;
  if (pause) { stream.acceptWaveform({ samples: new Float32Array(10240), sampleRate: 16000 }); flushed = true; }
  run(); const text = recognizer.getResult(stream).text.trim(); const final = recognizer.isEndpoint(stream);
  if (final) stream = recognizer.createStream();
  // 멎거나 끝난 때는 빠짐없이, 그 밖에는 마지막 글만 알린다.
  const last = results[results.length - 1]; if (last && !last.pause && !last.final) results.pop();
  results.push({ text, final, pause: pause && !final });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  let request; try { request = JSON.parse(line); } catch { return; }
  try {
    if (request.reset) { stream = recognizer.createStream(); quiet = 0; flushed = true; level = 0; }
    const audio = Buffer.from(request.audio || "", "base64"); const samples = new Float32Array(audio.length >> 1);
    for (let index = 0; index < samples.length; index += 1) samples[index] = audio.readInt16LE(index * 2) / 32768;
    const results = []; for (let from = 0; from < samples.length; from += 1600) hear(samples.subarray(from, from + 1600), results);
    reply({ id: request.id, results });
  } catch (error) { reply({ id: request.id, error: String(error && error.message || error) }); }
}).on("close", () => process.exit(0));
reply({ ready: true });
`;

export interface SpeechState { supported: boolean; installed: boolean; size: number; downloading: { done: number; total: number } | null; error: string }
// pause는 말이 잠깐 멎은 때, final은 한 문장이 끝난 때다.
export interface SpeechResult { text: string; final: boolean; pause: boolean }
interface Dependencies {
  dataDir: string; cpuCores?: () => number;
  // 시험에서 엔진 위치, 내려받기, 실행을 바꿔 끼운다.
  engine?: () => string | null; request?: typeof fetch; files?: typeof SPEECH_FILES; launch?: (environment: NodeJS.ProcessEnv) => ChildProcess;
}
interface Pending { resolve: (value: SpeechResult[]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

// 이 컴퓨터에 맞는 받아쓰기 엔진이 깔려 있으면 그 위치를 준다.
function findEngine(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const engine = require.resolve("sherpa-onnx-node");
    createRequire(engine).resolve(`sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}/package.json`);
    return engine;
  } catch { return null; }
}

// 말을 이 컴퓨터 안에서 글로 바꾼다. 소리는 저장하지 않고 밖으로 보내지 않는다(#216).
export class SpeechService {
  private readonly directory: string;
  private readonly files: typeof SPEECH_FILES;
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private next = 1;
  private idle: NodeJS.Timeout | null = null;
  private download: { done: number; abort: AbortController } | null = null;
  private error = "";
  // 지금 말하는 화면. 다른 화면이 시작하면 앞선 말과 섞이지 않게 새로 시작한다.
  private speaker = "";

  constructor(private readonly dependencies: Dependencies) {
    this.directory = path.join(dependencies.dataDir, "speech-ko");
    this.files = dependencies.files ?? SPEECH_FILES;
  }

  state(): SpeechState {
    return { supported: this.engine() !== null, installed: this.installed(), size: TOTAL, downloading: this.download ? { done: this.download.done, total: TOTAL } : null, error: this.error };
  }

  // 모델을 내려받는다. 지문이 맞는 파일만 제자리에 둔다.
  install(): SpeechState {
    if (!this.engine()) throw new Error("이 컴퓨터에서는 음성 입력을 쓸 수 없습니다.");
    if (this.download || this.installed()) return this.state();
    const download = { done: 0, abort: new AbortController() };
    this.download = download; this.error = "";
    void (async () => {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      for (const file of this.files) {
        const target = path.join(this.directory, file.name);
        if (this.present(file)) { download.done += file.size; continue; }
        const response = await (this.dependencies.request ?? fetch)(BASE + file.name, { signal: download.abort.signal });
        if (!response.ok || !response.body) throw new Error(`내려받지 못했습니다(HTTP ${response.status}).`);
        const hash = createHash("sha256"); let size = 0;
        const check = new Transform({ transform(chunk: Buffer, _encoding, callback) { size += chunk.length; download.done += chunk.length; hash.update(chunk); callback(size > file.size ? new Error("내려받은 파일이 예상보다 큽니다.") : null, chunk); } });
        await pipeline(Readable.fromWeb(response.body as never), check, fs.createWriteStream(`${target}.part`, { mode: 0o600 }));
        if (hash.digest("hex") !== file.sha256) throw new Error("내려받은 파일이 확인된 것과 다릅니다.");
        fs.renameSync(`${target}.part`, target);
      }
    })().catch((error: unknown) => { if (!download.abort.signal.aborted) this.error = error instanceof Error ? error.message : "내려받지 못했습니다."; for (const file of this.files) fs.rmSync(path.join(this.directory, `${file.name}.part`), { force: true }); })
      .finally(() => { if (this.download === download) this.download = null; });
    return this.state();
  }

  // 모델 파일만 지운다.
  remove(): SpeechState {
    this.stop(); this.download?.abort.abort(); this.download = null; this.error = "";
    for (const file of this.files) fs.rmSync(path.join(this.directory, file.name), { force: true });
    return this.state();
  }

  // 말하기 시작할 때 모델을 미리 올려 첫 마디가 늦지 않게 한다.
  async warm(): Promise<void> { await this.start(); this.touch(); }

  // 소리 한 묶음(16kHz 16비트)을 넣고 지금까지 들은 말을 차례대로 받는다.
  async feed(speaker: string, audio: Buffer): Promise<SpeechResult[]> {
    if (audio.length > MAX_AUDIO_BYTES || audio.length % 2) throw new Error("소리 형식이 올바르지 않습니다.");
    await this.start(); this.touch();
    const id = this.next++; const reset = this.speaker !== speaker; this.speaker = speaker;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("음성 인식이 답하지 않습니다.")); this.stop(); }, FEED_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.child?.stdin?.write(`${JSON.stringify({ id, reset, audio: audio.toString("base64") })}\n`);
    });
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child; this.child = null; this.starting = null; this.speaker = "";
    child?.kill();
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error("음성 인식을 껐습니다.")); }
    this.pending.clear();
  }

  private engine(): string | null { return (this.dependencies.engine ?? findEngine)(); }
  private present(file: { name: string; size: number }): boolean { return fs.statSync(path.join(this.directory, file.name), { throwIfNoEntry: false })?.size === file.size; }
  private installed(): boolean { return this.files.every((file) => this.present(file)); }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref?.();
  }

  private start(): Promise<void> {
    this.starting ??= new Promise<void>((resolve, reject) => {
      const engine = this.engine();
      if (!engine) { this.starting = null; reject(new Error("이 컴퓨터에서는 음성 입력을 쓸 수 없습니다.")); return; }
      if (!this.installed()) { this.starting = null; reject(new Error("설정 → 화면 조작에서 음성 모델을 먼저 내려받으세요.")); return; }
      // 엔진과 함께 온 라이브러리를 맥과 리눅스가 찾게 한다.
      const library = path.join(path.dirname(path.dirname(engine)), `sherpa-onnx-${process.platform}-${process.arch}`);
      const environment = { ...process.env, WAM_SPEECH_ENGINE: engine, WAM_SPEECH_MODEL: this.directory, WAM_SPEECH_THREADS: String(Math.max(1, Math.min(4, Math.floor((this.dependencies.cpuCores?.() ?? 2) / 2)))),
        [process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH"]: library };
      const child = this.dependencies.launch?.(environment) ?? spawn(process.execPath, ["-e", WORKER], { env: environment, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      this.child = child;
      let buffer = "";
      const fail = (message: string): void => { clearTimeout(timer); reject(new Error(message)); if (this.child === child) this.stop(); };
      const timer = setTimeout(() => fail("음성 인식이 켜지지 않았습니다."), START_MS);
      child.on("error", () => fail("음성 인식을 켜지 못했습니다.")); child.on("exit", () => fail("음성 인식이 꺼졌습니다."));
      child.stdin?.on("error", () => undefined);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          // 엔진이 스스로 찍는 줄과 섞이지 않게 표시가 있는 줄만 읽는다.
          const mark = line.indexOf("\u0002"); if (mark < 0) continue;
          let reply: { ready?: boolean; id?: number; results?: SpeechResult[]; error?: string };
          try { reply = JSON.parse(line.slice(mark + 1)); } catch { continue; }
          if (reply.ready) { clearTimeout(timer); resolve(); continue; }
          const item = this.pending.get(Number(reply.id)); if (!item) continue;
          this.pending.delete(Number(reply.id)); clearTimeout(item.timer);
          if (reply.error) item.reject(new Error(reply.error)); else item.resolve(reply.results ?? []);
        }
      });
    });
    return this.starting;
  }
}
