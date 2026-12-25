import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DRIVER_LIBRARY_SHA256 } from "./input-driver";
import { LINUX_SCREEN_HELPER } from "./linux-helper";
import { MAC_SCREEN_HELPER } from "./mac-helper";
import { encodePowerShell } from "./powershell";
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
  linux: { name: "screen-helper.py", source: LINUX_SCREEN_HELPER, file: "python3", args: ["-I"] },
};

interface Link { write(line: string): void; end(message: string): void }
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

// 운영체제별 화면 도우미를 켜 두고 요청을 주고받는다(#216). 켜 두어야 명령마다 켜는 시간이 들지 않는다.
export class ScreenHelper {
  private link: Link | null = null;
  private wantAdmin = false;
  private driver: string | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private next = 1;
  admin = false;
  // 하드웨어 입력 드라이버가 실제로 켜졌는지와, 켜지지 않은 이유.
  driverReady = false;
  driverError = "";

  constructor(private readonly dataDir: string, private readonly command?: { file: string; args: string[] }) {}

  static supported(platform: NodeJS.Platform = process.platform): boolean { return HELPERS[platform] !== undefined; }

  list(limit = 400): Promise<ScreenView> { return this.request({ op: "list", limit }, 15_000) as Promise<ScreenView>; }
  act(steps: ScreenStep[]): Promise<{ done: number }> { return this.request({ op: "act", steps }, 60_000) as Promise<{ done: number }>; }
  // box를 주면 그 자리만 size 크기의 JPEG로 찍고, 없으면 화면 전체를 PNG로 찍는다.
  shot(file: string, crop?: { box: number[]; size: number[] }): Promise<{ file: string; box: number[] }> { return this.request({ op: "shot", file, ...crop }, 15_000) as Promise<{ file: string; box: number[] }>; }

  // 도우미 파일을 써 두고 실행할 명령을 만든다.
  private prepare(): { file: string; args: string[] } {
    if (this.command) return this.command;
    const helper = HELPERS[process.platform];
    if (!helper) throw new Error("이 운영체제의 화면 조작은 아직 지원하지 않습니다.");
    const file = path.join(this.dataDir, helper.name);
    fs.writeFileSync(file, helper.source, { mode: 0o600 });
    return { file: helper.file, args: [...helper.args, file] };
  }

  // 다음에 켤 때 관리자 권한과 입력 드라이버를 쓸지 정한다. 바뀌면 지금 켜 둔 도우미를 끈다.
  configure(admin: boolean, driver: string | null = null): void { if (this.wantAdmin !== admin || this.driver !== driver) { this.wantAdmin = admin; this.driver = driver; this.stop(); } }

  private start(): Promise<void> {
    this.starting ??= new Promise<void>((resolve, reject) => {
      const elevated = this.wantAdmin && process.platform === "win32" && !this.command;
      let buffer = ""; let errors = ""; let ended = false;
      let write: (line: string) => void = () => undefined;
      const closers: Array<() => void> = [];
      const link: Link = { write: (line) => write(line), end: (message) => {
        if (ended) return;
        ended = true; clearTimeout(timer);
        if (this.link === link) { this.link = null; this.starting = null; }
        const error = new Error(message); reject(error);
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
        this.pending.clear();
        for (const close of closers) close();
      } };
      this.link = link;
      const read = (chunk: string): void => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0 && !ended; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          let reply: { ready?: boolean; fatal?: string; admin?: boolean; driver?: boolean; driverError?: string; id?: number; result?: unknown; error?: string };
          try { reply = JSON.parse(line); } catch { continue; }
          if (reply.fatal) { link.end(reply.fatal); return; }
          if (reply.ready) { clearTimeout(timer); this.admin = reply.admin === true; this.driverReady = reply.driver === true; this.driverError = reply.driverError ?? ""; resolve(); continue; }
          const item = this.pending.get(Number(reply.id)); if (!item) continue;
          this.pending.delete(Number(reply.id)); clearTimeout(item.timer);
          if (reply.error) item.reject(new Error(reply.error)); else item.resolve(reply.result);
        }
      };
      // 관리자 권한은 사용자가 확인 창을 누를 때까지 기다린다.
      const timer = setTimeout(() => link.end(elevated ? "관리자 권한을 확인받지 못했습니다. 그 컴퓨터 화면의 확인 창을 눌러야 합니다." : "화면 도우미가 켜지지 않았습니다."), elevated ? 90_000 : 30_000);
      try {
        if (elevated) {
          // 관리자 권한으로 켠 프로그램에는 표준 입출력을 연결할 수 없어 이름을 알 수 없는 파이프로 주고받는다.
          const pipe = `wam-screen-${randomBytes(24).toString("hex")}`;
          const server = net.createServer((socket) => {
            server.close();
            write = (line) => { socket.write(line); };
            socket.setEncoding("utf8").on("data", read).on("error", () => undefined).on("close", () => link.end("화면 도우미가 꺼졌습니다."));
            closers.push(() => socket.destroy());
          });
          server.on("error", (error) => link.end(`화면 도우미를 켜지 못했습니다: ${error.message}`));
          closers.push(() => server.close());
          const { args } = this.prepare(); const file = args.at(-1)!;
          server.listen(`\\\\.\\pipe\\${pipe}`, () => {
            const launcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(elevationScript(file, WINDOWS_SCREEN_HELPER, pipe, this.driver))], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
            launcher.stderr!.setEncoding("utf8").on("data", (chunk: string) => { errors = (errors + chunk).slice(-1_000); });
            launcher.on("error", (error) => link.end(`화면 도우미를 켜지 못했습니다: ${error.message}`));
            launcher.on("exit", (code) => { if (code) link.end("관리자 권한을 받지 못했습니다. 그 컴퓨터 화면의 확인 창에서 '예'를 눌러야 합니다."); });
          });
          return;
        }
        const { file, args } = this.prepare();
        const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...(this.driver ? { WAM_SCREEN_DRIVER: this.driver, WAM_SCREEN_DRIVER_SHA256: DRIVER_LIBRARY_SHA256 } : {}) } });
        closers.push(() => child.kill());
        write = (line) => { child.stdin!.write(line); };
        child.stdout!.setEncoding("utf8").on("data", read);
        child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { errors = (errors + chunk).slice(-1_000); });
        child.stdin!.on("error", () => undefined);
        child.on("error", (error) => link.end(`화면 도우미를 켜지 못했습니다: ${error.message}`));
        child.on("exit", () => link.end(`화면 도우미가 꺼졌습니다.${errors ? ` ${errors.trim()}` : ""}`));
      } catch (error) { link.end(error instanceof Error ? error.message : String(error)); }
    });
    return this.starting;
  }

  private async request(body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    await this.start();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      if (!this.link) { reject(new Error("화면 도우미가 꺼졌습니다.")); return; }
      // 답이 없는 도우미가 늦게 누르는 일이 없게 꺼 버린다.
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("화면 도우미가 답하지 않습니다.")); this.stop(); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.link.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  // 하던 동작까지 바로 멈춘다. 다음 요청 때 새로 켠다.
  stop(): void { this.link?.end("화면 도우미를 껐습니다."); }
}

// 관리자 권한으로 도우미를 켜는 명령(#216). 파일을 쓴 뒤 다른 프로그램이 바꿔치기하면 관리자 권한을 빼앗기므로,
// 읽은 내용의 지문이 우리가 쓴 것과 같을 때만 그 내용을 실행한다.
export function elevationScript(file: string, source: string, pipe: string, driver: string | null = null): string {
  const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  const inner = `$bytes = [IO.File]::ReadAllBytes(${quote(file)}); $hash = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
if ($hash -ne '${digest}') { exit 1 }
$env:WAM_SCREEN_PIPE = ${quote(pipe)}${driver ? `; $env:WAM_SCREEN_DRIVER = ${quote(driver)}; $env:WAM_SCREEN_DRIVER_SHA256 = '${DRIVER_LIBRARY_SHA256}'` : ""}
Invoke-Expression ([Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF))`;
  return `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try { Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encodePowerShell(inner)}' } catch { exit 5 }`;
}
