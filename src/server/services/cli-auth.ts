import { PROVIDER_IDS, type Provider } from "../../shared/providers";
import { execFile } from "node:child_process";
import type { IPty } from "node-pty";
import { spawnPty } from "../core/pty";
import type { AppConfig } from "../core/config";
import type { AuthUser } from "../../shared/types";
import type { RealtimeHub } from "./realtime";
import { createLogger } from "../core/logger";
import { findExecutable } from "./agent-integration";
import { resolveCommand, resolvePtyCommand } from "../core/windows-command";
import { configDirEnvironmentName, defaultCodexHome, type AgentAccountService } from "./agent-accounts";
import { TextError } from "../core/text-error";

export type CliAuthProvider = Provider | "github";

const log = createLogger("cli-auth");
// 켠 뒤 처음 확인할 때 이보다 오래 걸린 CLI는 로그에 남긴다.
const SLOW_CHECK_MS = 5_000;

export interface CliAuthStatus {
  provider: CliAuthProvider;
  // 계정 슬롯 ID. GitHub은 계정 슬롯 개념이 없어 null이다.
  accountId: number | null;
  accountLabel: string | null;
  // 로그인 터미널 구독·입력에 쓰는 식별자("github", "claude:3" 형태).
  key: string;
  installed: boolean;
  authenticated: boolean;
  running: boolean;
  exitCode: number | null;
}

// 공급자와 계정 슬롯을 하나의 터미널 식별자로 합친다. GitHub은 계정 구분이 없어 공급자 이름만 쓴다.
export function authSessionKey(provider: CliAuthProvider, accountId: number | null): string {
  return accountId == null ? provider : `${provider}:${accountId}`;
}

interface AuthTerminalSession {
  pty: IPty;
  output: string;
  running: boolean;
  exitCode: number | null;
  pollTimer?: ReturnType<typeof setInterval>;
}

export interface CliAuthRuntime {
  findExecutable(command: string): string | null;
  commandSucceeds(command: string, args: string[], cwd: string, env?: Record<string, string>): Promise<boolean>;
  // 종료 코드만으로는 인증 여부를 알 수 없는 CLI를 위한 경로다(grok은 로그인하지 않아도 상태 명령이
  // 정상 종료하고 본문에만 "You are not authenticated."를 찍는다). 출력은 판정에만 쓰고 밖으로 넘기지 않는다.
  commandOutput?(command: string, args: string[], cwd: string, env?: Record<string, string>): Promise<string>;
  spawn(command: string, args: string[], options: Parameters<typeof spawnPty>[2]): IPty;
}

const AUTH_COMMANDS: Record<CliAuthProvider, { executable: string; args: string[] }> = {
  codex: { executable: "codex", args: ["login", "--device-auth"] },
  claude: { executable: "claude", args: ["auth", "login", "--claudeai"] },
  grok: { executable: "grok", args: ["login"] },
  // 화면이 있는 컴퓨터(맥·윈도우)에서 agy는 localhost로 돌아오는 브라우저 로그인을 써서 휴대폰으로는 끝낼 수 없다.
  // 코드를 붙여 넣는 방식은 어느 기기에서나 된다(#240).
  antigravity: { executable: "agy", args: ["login", "--no-browser"] },
  github: { executable: "gh", args: ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--skip-ssh-key"] },
};

// unauthenticatedPattern이 있는 공급자는 종료 코드 대신 출력으로 판정한다(grok은 미인증 상태에서도
// 상태 명령이 0으로 끝나 종료 코드만 보면 항상 "로그인됨"으로 잘못 표시된다).
const STATUS_COMMANDS: Record<CliAuthProvider, { executable: string; args: string[]; unauthenticatedPattern?: RegExp; authenticatedPattern?: RegExp }> = {
  codex: { executable: "codex", args: ["login", "status"] },
  // claude도 grok과 같은 함정이 있다: 로그인하지 않아도 "auth status --json"이 정상 종료(exit 0)하고
  // 본문에 loggedIn: false만 찍는다(실측: 종료 코드만 보던 앱이 항상 "인증됨"으로 오판). unauthenticatedPattern
  // (없으면 인증됨으로 판정)이 아니라 authenticatedPattern(있어야만 인증됨으로 판정)을 쓴다 — CLI 출력이
  // 예상과 다른 형식이거나 깨졌을 때 "false가 안 보이니 인증됨"으로 잘못 판단하는 것보다, 확실한 신호가
  // 없으면 미인증으로 보는 쪽이 안전하다(실패 시 닫힘).
  claude: { executable: "claude", args: ["auth", "status", "--json"], authenticatedPattern: /"loggedIn"\s*:\s*true/ },
  grok: { executable: "grok", args: ["models"], unauthenticatedPattern: /not authenticated|not logged in/i },
  // agy는 미로그인이면 "Please sign in to view account usage."만 찍고 실패 종료한다(실측). Claude처럼 성공 응답이 확실할 때만 인증됨으로 본다.
  antigravity: { executable: "agy", args: ["usage", "--json"], authenticatedPattern: /"status"\s*:\s*"SUCCESS"/ },
  github: { executable: "gh", args: ["auth", "status", "--hostname", "github.com"] },
};

// 제한된 CLI 상태 명령의 종료 코드만 확인하고 출력 내용은 외부에 노출하지 않는다.
// env로 계정 슬롯의 설정 디렉터리를 지정하면 그 계정의 인증 여부만 확인한다.
function commandSucceeds(command: string, args: string[], cwd: string, env?: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const resolved = resolveCommand(command, args);
    execFile(resolved.command, resolved.args, { cwd, timeout: 15_000, maxBuffer: 256 * 1024, env: { ...process.env, ...env }, windowsVerbatimArguments: resolved.verbatim, windowsHide: true }, (error) => resolve(!error));
  });
}

// 상태 명령의 출력만 읽어온다. 호출부가 미인증 문구만 확인하고 버리며, 응답·로그로는 내보내지 않는다.
function commandOutput(command: string, args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const resolved = resolveCommand(command, args);
    execFile(resolved.command, resolved.args, { cwd, timeout: 15_000, maxBuffer: 256 * 1024, env: { ...process.env, ...env }, windowsVerbatimArguments: resolved.verbatim, windowsHide: true }, (error, stdout, stderr) => {
      resolve(error && !stdout && !stderr ? "" : `${stdout ?? ""}\n${stderr ?? ""}`);
    });
  });
}

const DEFAULT_RUNTIME: CliAuthRuntime = { findExecutable, commandSucceeds, commandOutput, spawn: spawnPty };

// 서버 시작 뒤 만료·폐기된 인증(예: gh 토큰 401)도 화면에 반영되도록 캐시를 다시 검사하는 주기.
// gh auth status는 네트워크 요청을 하므로 너무 짧게 잡지 않는다.
export const AUTH_RECHECK_INTERVAL_MS = 5 * 60_000;

// Codex·Claude·GitHub 공식 로그인 흐름을 관리자 전용 PTY로 제공한다.
// Codex·Claude는 계정 슬롯마다 설정 디렉터리가 달라 로그인도 계정별로 따로 진행한다.
export class CliAuthManager {
  private readonly sessions = new Map<string, AuthTerminalSession>();
  private readonly statuses = new Map<string, Omit<CliAuthStatus, "running" | "exitCode">>();
  private initialization: Promise<void> | null = null;
  private checked = false;
  private recheckTimer: ReturnType<typeof setInterval> | null = null;
  private rechecking = false;

  constructor(
    private readonly config: AppConfig,
    private readonly realtime: RealtimeHub,
    private readonly accounts: AgentAccountService,
    private readonly runtime: CliAuthRuntime = DEFAULT_RUNTIME,
    // 로그인 완료 시 그 계정의 사용량 조회를 바로 시작하려는 쪽(UsageMonitor)이 구독한다 —
    // 인증 안 된 계정을 무작정 폴링하면 codex·claude 모두 로그인 화면에 계속 걸리는 문제가 있었다.
    // 켠 뒤 처음 확인한 결과는 로그인 여부와 상관없이 알린다(#205).
    private readonly onAuthenticated?: (provider: CliAuthProvider, accountId: number | null) => void,
  ) {
    realtime.setAuthTerminalHandlers(
      (key, data, user) => this.input(key, data, user),
      (key, user) => this.subscribe(key, user),
    );
  }

  // 로그인 대상 목록을 만든다. Codex·Claude는 등록된 계정 슬롯마다 하나씩, GitHub은 하나뿐이다.
  private targets(): Array<{ provider: CliAuthProvider; accountId: number | null; accountLabel: string | null; configDir: string | null }> {
    const list: Array<{ provider: CliAuthProvider; accountId: number | null; accountLabel: string | null; configDir: string | null }> = [];
    for (const provider of PROVIDER_IDS) {
      for (const account of this.accounts.list(provider)) {
        list.push({ provider, accountId: account.id, accountLabel: account.label, configDir: account.config_dir });
      }
    }
    list.push({ provider: "github", accountId: null, accountLabel: null, configDir: null });
    return list;
  }

  // 서버 생명주기에서 CLI 인증 상태를 한 번만 초기화한다. 응답 없는 CLI가 있어도 먼저 끝난 계정부터 쓰게 한다(#205).
  initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = Promise.all(this.targets().map(async (target) => {
        const key = authSessionKey(target.provider, target.accountId);
        const startedAt = performance.now();
        const status = await this.inspectTarget(target);
        const ms = Math.round(performance.now() - startedAt);
        if (ms >= SLOW_CHECK_MS) log.warn("로그인 상태 확인이 오래 걸렸습니다", { provider: target.provider, accountId: target.accountId, ms });
        // 확인하는 사이에 로그인을 마쳤으면 그 결과가 더 새것이다.
        if (!this.statuses.has(key)) this.statuses.set(key, status);
        this.onAuthenticated?.(target.provider, target.accountId);
      })).then(() => { this.checked = true; this.startPeriodicRecheck(); });
    }
    return this.initialization;
  }

  // 캐시된 인증 상태를 일정 주기로 다시 검사하는 타이머를 시작한다.
  private startPeriodicRecheck(): void {
    if (this.recheckTimer) return;
    this.recheckTimer = setInterval(() => void this.recheckAll(), AUTH_RECHECK_INTERVAL_MS);
    this.recheckTimer.unref();
  }

  // 모든 대상을 다시 검사해 인증 여부가 바뀐 대상만 화면에 알린다. 로그인 PTY가 실행 중인 대상은
  // 자체 5초 폴링이 있어 건너뛰고, 이전 검사가 아직 안 끝났으면 겹쳐 실행하지 않는다.
  private async recheckAll(): Promise<void> {
    if (this.rechecking) return;
    this.rechecking = true;
    try {
      await Promise.all(this.targets().map(async (target) => {
        const key = authSessionKey(target.provider, target.accountId);
        if (this.sessions.get(key)?.running) return;
        const previous = this.statuses.get(key);
        const status = await this.inspectTarget(target);
        if (this.sessions.get(key)?.running) return;
        this.statuses.set(key, status);
        if (previous && previous.authenticated === status.authenticated && previous.installed === status.installed) return;
        this.realtime.broadcast("cli_auth_changed", { provider: target.provider, accountId: target.accountId, exitCode: null });
        if (status.authenticated) this.onAuthenticated?.(target.provider, target.accountId);
      }));
    } finally {
      this.rechecking = false;
    }
  }

  // 캐시된 인증 여부만 동기로 읽는다(UsageMonitor가 폴링 시작 전 게이트로 사용).
  // 켠 직후 아직 확인하지 못한 계정은 "로그인 안 됨"으로 잘못 알리지 않게 undefined를 준다(#205).
  isAuthenticatedCached(provider: CliAuthProvider, accountId: number | null): boolean | undefined {
    return this.statuses.get(authSessionKey(provider, accountId))?.authenticated ?? (this.checked ? false : undefined);
  }

  // 캐시된 인증 결과와 현재 로그인 PTY 실행 상태를 반환한다.
  // 계정은 언제든 새로 등록될 수 있어, 아직 검사하지 않은 대상은 이 시점에 한 번 확인한다.
  async status(): Promise<{ providers: CliAuthStatus[] }> {
    await this.initialize();
    const providers = await Promise.all(this.targets().map(async (target) => {
      const key = authSessionKey(target.provider, target.accountId);
      let cached = this.statuses.get(key);
      if (!cached) {
        cached = await this.inspectTarget(target);
        this.statuses.set(key, cached);
      }
      const session = this.sessions.get(key);
      return {
        ...cached,
        running: session?.running ?? false,
        exitCode: session?.exitCode ?? null,
      };
    }));
    return { providers };
  }

  // 한 대상의 공식 상태 명령을 그 계정의 설정 디렉터리에서 실행해 설치·인증 여부를 계산한다.
  private async inspectTarget(target: { provider: CliAuthProvider; accountId: number | null; accountLabel: string | null; configDir: string | null }): Promise<Omit<CliAuthStatus, "running" | "exitCode">> {
    const statusCommand = STATUS_COMMANDS[target.provider];
    const executable = this.runtime.findExecutable(statusCommand.executable);
    return {
      provider: target.provider,
      accountId: target.accountId,
      accountLabel: target.accountLabel,
      key: authSessionKey(target.provider, target.accountId),
      installed: !!executable,
      authenticated: executable ? await this.isAuthenticated(executable, statusCommand, target) : false,
    };
  }

  // 상태 명령으로 로그인 여부를 판정한다. 미인증 문구가 정의된 공급자는 종료 코드가 아니라 그 문구로 본다.
  private async isAuthenticated(executable: string, statusCommand: (typeof STATUS_COMMANDS)[CliAuthProvider], target: { provider: CliAuthProvider; configDir: string | null }): Promise<boolean> {
    const environment = this.targetEnvironment(target);
    if (statusCommand.authenticatedPattern && this.runtime.commandOutput) {
      const output = await this.runtime.commandOutput(executable, statusCommand.args, this.config.homeDir, environment);
      return statusCommand.authenticatedPattern.test(output);
    }
    if (statusCommand.unauthenticatedPattern && this.runtime.commandOutput) {
      const output = await this.runtime.commandOutput(executable, statusCommand.args, this.config.homeDir, environment);
      return !!output.trim() && !statusCommand.unauthenticatedPattern.test(output);
    }
    return this.runtime.commandSucceeds(executable, statusCommand.args, this.config.homeDir, environment);
  }

  // 계정 슬롯의 설정 디렉터리를 환경변수로 만든다. 기본 Codex는 설치 계정 홈의 ~/.codex를 가리키고,
  // 기본 Claude·Grok과 GitHub은 프로세스 HOME을 그대로 쓴다.
  private targetEnvironment(target: { provider: CliAuthProvider; configDir: string | null }): Record<string, string> {
    if (target.provider === "github") return {};
    if (target.configDir) return { [configDirEnvironmentName(target.provider)]: target.configDir };
    if (target.provider === "codex") return { CODEX_HOME: defaultCodexHome(this.config.homeDir) };
    return {};
  }

  // 로그인 종료 뒤 해당 대상만 재검사하고 갱신 이벤트를 보낸다.
  private async refreshAfterExit(target: { provider: CliAuthProvider; accountId: number | null; accountLabel: string | null; configDir: string | null }, exitCode: number): Promise<void> {
    const status = await this.inspectTarget(target);
    this.statuses.set(authSessionKey(target.provider, target.accountId), status);
    this.realtime.broadcast("cli_auth_changed", { provider: target.provider, accountId: target.accountId, exitCode });
    if (status.authenticated) this.onAuthenticated?.(target.provider, target.accountId);
  }

  // 선택한 계정의 공식 로그인 명령을 새 PTY에서 시작한다. 계정 슬롯의 설정 디렉터리를 지정해 실행하므로
  // 그 계정 폴더에만 인증이 저장되고 다른 계정의 인증은 그대로 남는다.
  // 로그인 터미널 밖에서 인증 파일이 바뀐 뒤(연결 컴퓨터 인증 동기화 #138) 기본 계정 상태를 다시 검사해 화면에 알린다.
  async refreshDefault(provider: CliAuthProvider): Promise<void> {
    const target = this.targets().find((item) => item.provider === provider && item.accountId === null);
    if (!target) return;
    const status = await this.inspectTarget(target);
    this.statuses.set(authSessionKey(target.provider, target.accountId), status);
    this.realtime.broadcast("cli_auth_changed", { provider: target.provider, accountId: null, exitCode: null });
    if (status.authenticated) this.onAuthenticated?.(target.provider, null);
  }

  start(provider: CliAuthProvider, accountId: number | null): void {
    const command = AUTH_COMMANDS[provider];
    if (!command) throw new TextError("지원하지 않는 인증 공급자입니다.");
    const target = this.requireTarget(provider, accountId);
    const key = authSessionKey(provider, target.accountId);
    const existing = this.sessions.get(key);
    if (existing?.running) return;
    const executable = this.runtime.findExecutable(command.executable);
    if (!executable) throw new TextError("{name} CLI가 설치되어 있지 않습니다.", { name: command.executable });
    // Windows의 codex.cmd 같은 스크립트형 CLI는 cmd.exe로 감싸야 로그인 터미널이 뜬다(#143).
    const ptyCommand = resolvePtyCommand(executable, command.args);
    const child = this.runtime.spawn(ptyCommand.file, ptyCommand.args as string[], {
      name: "xterm-256color",
      cols: 120,
      rows: 32,
      cwd: this.config.homeDir,
      env: {
        ...process.env,
        // 기본 계정 인증은 채팅·상태 확인과 같은 HOME을 써야 한다. 설치 경로에서 구한
        // config.homeDir로 HOME을 바꾸면(서버가 root로 뜰 때 설치 계정 홈과 프로세스 홈이 다름)
        // 로그인은 성공해도 상태 명령과 실제 채팅은 다른 디렉터리를 보고 계속 미인증으로 남는다.
        BROWSER: "echo",
        GH_BROWSER: "echo",
        TERM: "xterm-256color",
        ...this.targetEnvironment(target),
      } as Record<string, string>,
    });
    const session: AuthTerminalSession = { pty: child, output: "", running: true, exitCode: null };
    this.sessions.set(key, session);
    child.onData((data) => {
      session.output = `${session.output}${data}`.slice(-200_000);
      this.realtime.authTerminal(key, data);
    });
    child.onExit(({ exitCode }) => {
      session.running = false;
      session.exitCode = exitCode;
      if (session.pollTimer) clearInterval(session.pollTimer);
      void this.refreshAfterExit(target, exitCode);
    });
    // 로그인이 성공해도 CLI 프로세스가 스스로 안 끝나는 경우가 있다(실측: 기기 코드 인증 완료 뒤
    // codex TUI가 같은 화면에 계속 떠 있음). onExit만 믿으면 인증 상태가 영원히 안 바뀌어 보이므로,
    // PTY가 살아있는 동안에도 주기적으로 실제 로그인 여부를 다시 확인해 갱신한다.
    session.pollTimer = setInterval(() => {
      void (async () => {
        const previous = this.statuses.get(key)?.authenticated ?? false;
        const status = await this.inspectTarget(target);
        this.statuses.set(key, status);
        if (status.authenticated && !previous) {
          this.realtime.broadcast("cli_auth_changed", { provider: target.provider, accountId: target.accountId, exitCode: null });
          this.onAuthenticated?.(target.provider, target.accountId);
        }
      })();
    }, 5_000);
    session.pollTimer.unref();
  }

  // 요청한 공급자·계정 조합이 실제로 등록된 대상인지 확인한다.
  private requireTarget(provider: CliAuthProvider, accountId: number | null): { provider: CliAuthProvider; accountId: number | null; accountLabel: string | null; configDir: string | null } {
    if (provider === "github") return { provider, accountId: null, accountLabel: null, configDir: null };
    const account = this.accounts.requireForProvider(provider, accountId);
    return { provider, accountId: account.id, accountLabel: account.label, configDir: account.config_dir };
  }

  // 실행 중인 인증 PTY에 키 입력을 전달한다.
  input(key: string, data: string, user: AuthUser): void {
    if (user.role !== "admin") return;
    const session = this.sessions.get(key);
    if (session?.running) session.pty.write(data);
  }

  // 인증 터미널 구독 시 지금까지의 출력 스냅샷을 전달한다.
  subscribe(key: string, user: AuthUser): void {
    if (user.role !== "admin") return;
    const session = this.sessions.get(key);
    if (session?.output) this.realtime.authTerminal(key, session.output);
  }

  // 선택한 인증 흐름을 중단한다.
  stop(provider: CliAuthProvider, accountId: number | null): void {
    const session = this.sessions.get(authSessionKey(provider, accountId));
    if (!session?.running) return;
    session.pty.kill();
    session.running = false;
  }

  // 서버 종료 시 WAM이 시작한 로그인 PTY와 주기 재검사 타이머를 정리한다.
  close(): void {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    this.recheckTimer = null;
    for (const session of this.sessions.values()) if (session.running) session.pty.kill();
    this.sessions.clear();
  }
}
