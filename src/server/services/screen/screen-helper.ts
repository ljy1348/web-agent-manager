import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MAC_SCREEN_HELPER } from "./mac-helper";
import { WINDOWS_SCREEN_HELPER } from "./windows-helper";

export interface ScreenElement { id: number; role: string; name: string; enabled: boolean; action: boolean; password: boolean; box: [number, number, number, number] }
export interface ScreenView { window: { id: string; title: string; app: string; blocked: boolean; box: [number, number, number, number] }; elements: ScreenElement[] }
// element나 x·y로 누를 곳을 정한다. dx·dy는 게임처럼 마우스를 상대로 움직일 때 쓴다. keys는 "ctrl s"처럼 띄어 쓴다.
export type ScreenStep =
  | { type: "click"; element?: number; x?: number; y?: number; here?: true; button?: "left" | "right"; count?: number; hold?: number }
  | { type: "move"; element?: number; x?: number; y?: number; dx?: number; dy?: number }
  | { type: "scroll"; amount: number; element?: number }
  | { type: "key"; keys: string; hold?: number }
  | { type: "text"; text: string }
  | { type: "wait"; ms: number };

// 운영체제에 기본으로 있는 프로그램으로 도우미를 띄우므로 따로 설치할 것이 없다.
const HELPERS: Partial<Record<NodeJS.Platform, { name: string; source: string; file: string; args: string[] }>> = {
  win32: { name: "screen-helper.ps1", source: WINDOWS_SCREEN_HELPER, file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"] },
  darwin: { name: "screen-helper.js", source: MAC_SCREEN_HELPER, file: "/usr/bin/osascript", args: ["-l", "JavaScript"] },
};

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

// 운영체제별 화면 도우미를 켜 두고 요청을 주고받는다(#216). 켜 두어야 명령마다 켜는 시간이 들지 않는다.
export class ScreenHelper {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private next = 1;
  admin = false;

  constructor(private readonly dataDir: string, private readonly command?: { file: string; args: string[] }) {}

  static supported(platform: NodeJS.Platform = process.platform): boolean { return HELPERS[platform] !== undefined; }

  list(limit = 400): Promise<ScreenView> { return this.request({ op: "list", limit }, 15_000) as Promise<ScreenView>; }
  act(steps: ScreenStep[]): Promise<{ done: number }> { return this.request({ op: "act", steps }, 60_000) as Promise<{ done: number }>; }
  shot(file: string): Promise<{ file: string; box: number[] }> { return this.request({ op: "shot", file }, 15_000) as Promise<{ file: string; box: number[] }>; }

  // 도우미 파일을 써 두고 실행할 명령을 만든다.
  private prepare(): { file: string; args: string[] } {
    if (this.command) return this.command;
    const helper = HELPERS[process.platform];
    if (!helper) throw new Error("이 운영체제의 화면 조작은 아직 지원하지 않습니다.");
    const file = path.join(this.dataDir, helper.name);
    fs.writeFileSync(file, helper.source, { mode: 0o600 });
    return { file: helper.file, args: [...helper.args, file] };
  }

  private start(): Promise<void> {
    this.starting ??= new Promise<void>((resolve, reject) => {
      const { file, args } = this.prepare();
      const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      this.child = child;
      let buffer = ""; let errors = "";
      const fail = (message: string): void => { if (this.child !== child) return; clearTimeout(timer); this.child = null; this.starting = null; const error = new Error(message); reject(error); for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); } this.pending.clear(); };
      const timer = setTimeout(() => { fail("화면 도우미가 켜지지 않았습니다."); child.kill(); }, 30_000);
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          let reply: { ready?: boolean; admin?: boolean; id?: number; result?: unknown; error?: string };
          try { reply = JSON.parse(line); } catch { continue; }
          if (reply.ready) { clearTimeout(timer); this.admin = reply.admin === true; resolve(); continue; }
          const item = this.pending.get(Number(reply.id)); if (!item) continue;
          this.pending.delete(Number(reply.id)); clearTimeout(item.timer);
          if (reply.error) item.reject(new Error(reply.error)); else item.resolve(reply.result);
        }
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { errors = (errors + chunk).slice(-1_000); });
      child.stdin!.on("error", () => undefined);
      child.on("error", (error) => fail(`화면 도우미를 켜지 못했습니다: ${error.message}`));
      child.on("exit", () => fail(`화면 도우미가 꺼졌습니다.${errors ? ` ${errors.trim()}` : ""}`));
    }).catch((error: unknown) => { this.starting = null; throw error; });
    return this.starting;
  }

  private async request(body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    await this.start();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      // 답이 없는 도우미가 늦게 누르는 일이 없게 꺼 버린다.
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("화면 도우미가 답하지 않습니다.")); this.stop(); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  stop(): void { this.child?.kill(); }
}
