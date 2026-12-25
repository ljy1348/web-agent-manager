import { randomBytes } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { PROVIDER_IDS } from "../../../shared/providers";
import type { AppDatabase } from "../../core/database";
import { BENCHMARK_PAGE, BENCHMARK_TASKS } from "./benchmark-page";

const OPEN_MS = 30 * 60_000;
// 공급자 말고도 바로 시키기, Skydive, 사람이 같은 과제를 할 수 있다.
export const BENCHMARK_RUNNERS = ["quick", ...PROVIDER_IDS, "skydive", "person"] as const;
export type BenchmarkRunner = typeof BENCHMARK_RUNNERS[number];
export interface BenchmarkResult { id: number; runner: BenchmarkRunner; model: string; totalMs: number; done: number; mistakes: number; steps: number[]; createdAt: string }
export interface BenchmarkState { open: { runner: BenchmarkRunner; url: string } | null; tasks: string[]; prompt: string; results: BenchmarkResult[] }
interface Dependencies { database: AppDatabase; open?: (url: string) => void }

// 시킨 사람마다 말이 달라지지 않게 누구에게나 같은 글로 시킨다.
export const BENCHMARK_PROMPT = "앞에 열린 '화면 조작 시험' 창에서 '시작'을 누르고, 창에 나오는 과제를 차례대로 모두 끝내 줘. 창 안만 조작하고, '끝났습니다'가 보이면 멈춰.";

// 운영체제의 기본 브라우저로 연다.
function openBrowser(url: string): void {
  const [file, args] = process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["/usr/bin/open", [url]] : ["xdg-open", [url]];
  const child = spawn(file as string, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined); child.unref();
}

// 누가 조작하든 같은 과제를 풀게 하고 창이 스스로 시간을 잰다(#216).
// AI가 조작하는 창이므로 WAM과 다른 주소로 띄워 로그인 정보가 닿지 않게 한다.
export class ScreenBenchmarkService {
  private current: { server: http.Server; runner: BenchmarkRunner; model: string; url: string; timer: NodeJS.Timeout } | null = null;
  constructor(private readonly dependencies: Dependencies) {}

  state(): BenchmarkState {
    const rows = this.dependencies.database.prepare("SELECT * FROM screen_benchmark_results ORDER BY id DESC LIMIT 100").all() as Array<{ id: number; runner: BenchmarkRunner; model: string; total_ms: number; done: number; mistakes: number; steps_json: string; created_at: string }>;
    return {
      open: this.current ? { runner: this.current.runner, url: this.current.url } : null, tasks: BENCHMARK_TASKS, prompt: BENCHMARK_PROMPT,
      results: rows.map((row) => ({ id: row.id, runner: row.runner, model: row.model, totalMs: row.total_ms, done: row.done, mistakes: row.mistakes, steps: JSON.parse(row.steps_json) as number[], createdAt: row.created_at })),
    };
  }

  // 이 컴퓨터에서만 열리는 임시 주소로 시험 창을 띄운다.
  async start(runner: unknown, model: unknown): Promise<BenchmarkState> {
    if (!BENCHMARK_RUNNERS.includes(runner as BenchmarkRunner)) throw new Error("누가 시험하는지 골라 주세요.");
    this.stop();
    const token = randomBytes(24).toString("hex");
    const server = http.createServer((request, response) => {
      response.setHeader("Cache-Control", "no-store"); response.setHeader("X-Content-Type-Options", "nosniff");
      if (request.url !== `/${token}` || !/^127\.0\.0\.1:\d+$/.test(request.headers.host ?? "")) { response.writeHead(404).end(); return; }
      if (request.method === "GET") { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" }).end(BENCHMARK_PAGE); return; }
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; if (body.length > 5_000) request.destroy(); }).on("end", () => {
        const saved = this.record(body);
        response.writeHead(saved ? 204 : 400).end();
      });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/${token}`;
    const timer = setTimeout(() => this.stop(), OPEN_MS); timer.unref();
    this.current = { server, runner: runner as BenchmarkRunner, model: String(model ?? "").trim().slice(0, 100), url, timer };
    (this.dependencies.open ?? openBrowser)(url);
    return this.state();
  }

  stop(): void {
    const current = this.current; this.current = null; if (!current) return;
    clearTimeout(current.timer); current.server.close(); current.server.closeAllConnections();
  }

  remove(id: number): BenchmarkState { this.dependencies.database.prepare("DELETE FROM screen_benchmark_results WHERE id = ?").run(id); return this.state(); }

  private record(body: string): boolean {
    let value: { totalMs?: unknown; mistakes?: unknown; steps?: unknown };
    try { value = JSON.parse(body); } catch { return false; }
    const number = (item: unknown): item is number => typeof item === "number" && Number.isFinite(item) && item >= 0 && item < 24 * 3_600_000;
    if (!this.current || !value || !number(value.totalMs) || !number(value.mistakes) || !Array.isArray(value.steps) || value.steps.length > BENCHMARK_TASKS.length || !value.steps.every(number)) return false;
    this.dependencies.database.prepare("INSERT INTO screen_benchmark_results(runner, model, total_ms, done, mistakes, steps_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.current.runner, this.current.model, Math.round(value.totalMs), value.steps.length, Math.round(value.mistakes), JSON.stringify(value.steps.map((step) => Math.round(step as number))));
    return true;
  }
}
