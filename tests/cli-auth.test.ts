import type { IPty } from "node-pty";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { RealtimeHub } from "../src/server/services/realtime";
import { AUTH_RECHECK_INTERVAL_MS, CliAuthManager, type CliAuthRuntime } from "../src/server/services/cli-auth";
import type { AgentAccountService } from "../src/server/services/agent-accounts";
import type { AgentAccountRecord, Provider } from "../src/shared/types";

// 인증 테스트에 필요한 최소 설정을 만든다.
function config(): AppConfig {
  return { homeDir: "/tmp/web-agent-manager-auth" } as AppConfig;
}

// 공급자마다 기본 계정 하나만 가진 계정 서비스를 흉내낸다(계정 슬롯 도입 전과 같은 조건).
function accounts(): AgentAccountService {
  const record = (provider: Provider): AgentAccountRecord => ({
    id: provider === "claude" ? 1 : 2,
    provider,
    label: `기본 ${provider} 계정`,
    slug: "default",
    config_dir: null,
    is_default: 1,
    created_at: "",
    updated_at: "",
  });
  return {
    list: (provider: Provider) => [record(provider)],
    requireForProvider: (provider: Provider) => record(provider),
  } as unknown as AgentAccountService;
}

// 인증 이벤트 핸들러와 브로드캐스트 호출을 기록하는 실시간 허브를 만든다.
function realtime(events: Array<{ type: string; payload: unknown }>): RealtimeHub {
  return {
    setAuthTerminalHandlers: () => undefined,
    broadcast: (type: string, payload: unknown) => events.push({ type, payload }),
    authTerminal: () => undefined,
  } as unknown as RealtimeHub;
}

// 종료 콜백을 제어할 수 있는 가짜 인증 PTY를 만든다.
function terminal(onExitReady: (callback: (event: { exitCode: number; signal?: number }) => void) => void): IPty {
  return {
    onData: () => ({ dispose: () => undefined }),
    onExit: (callback: (event: { exitCode: number; signal?: number }) => void) => {
      onExitReady(callback);
      return { dispose: () => undefined };
    },
    write: () => undefined,
    kill: () => undefined,
  } as unknown as IPty;
}

describe("CLI 인증 상태 캐시", () => {
  it("서버 초기화 뒤 반복 조회에서는 인증 명령을 다시 실행하지 않는다", async () => {
    const calls: string[] = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (command) => {
        calls.push(path.basename(command));
        return true;
      },
      spawn: () => { throw new Error("호출되면 안 됩니다."); },
    };
    const manager = new CliAuthManager(config(), realtime([]), accounts(), runtime);

    const [first, second] = await Promise.all([manager.status(), manager.status()]);
    await manager.status();

    expect(first.providers.every((provider) => provider.authenticated)).toBe(true);
    expect(second).toEqual(first);
    expect(calls.sort()).toEqual(["agy", "claude", "codex", "gh", "grok"]);
  });

  // 다른 컴퓨터의 로그인을 가져온 뒤다. 전에는 계정 번호가 없는 GitHub만 다시 확인했다.
  it.each(["claude", "codex", "grok", "antigravity", "github"] as const)("%s의 기본 계정을 다시 확인해 화면에 알린다", async (provider) => {
    let signedIn = false;
    const events: Array<{ type: string; payload: any }> = [];
    const manager = new CliAuthManager(config(), realtime(events), accounts(), {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => signedIn,
      commandOutput: async () => signedIn ? 'You are logged in with grok.com. {"loggedIn": true, "status": "SUCCESS"}' : "You are not authenticated.",
      spawn: () => { throw new Error("호출되면 안 됩니다."); },
    });
    const status = async () => (await manager.status()).providers.find((item) => item.provider === provider)!;
    expect((await status()).authenticated).toBe(false);
    signedIn = true;
    events.length = 0;
    await manager.refreshDefault(provider);
    expect((await status()).authenticated).toBe(true);
    expect(events).toEqual([{ type: "cli_auth_changed", payload: expect.objectContaining({ provider }) }]);
  });

  // grok은 로그인하지 않아도 상태 명령이 정상 종료하고 본문에만 미인증 문구를 찍는다. 종료 코드만
  // 보면 항상 "로그인됨"으로 잘못 표시되므로 출력으로 판정해야 한다.
  it("grok은 종료 코드가 아니라 상태 명령 출력으로 로그인 여부를 판정한다", async () => {
    const build = (output: string): CliAuthRuntime => ({
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => true,
      commandOutput: async (command) => (path.basename(command) === "grok" ? output : ""),
      spawn: () => { throw new Error("호출되면 안 됩니다."); },
    });
    const grokStatus = async (output: string) => {
      const manager = new CliAuthManager(config(), realtime([]), accounts(), build(output));
      const status = await manager.status();
      return status.providers.find((provider) => provider.provider === "grok")!;
    };
    expect((await grokStatus("You are logged in with grok.com.\n\nDefault model: grok-4.6")).authenticated).toBe(true);
    expect((await grokStatus("You are not authenticated.\n\nDefault model: grok-4.6")).authenticated).toBe(false);
  });

  // agy는 미로그인이면 JSON 대신 "Please sign in…" 안내만 찍는다(실측). 확실한 성공 응답이 있을 때만 인증됨이다(#195).
  it("antigravity는 agy usage --json의 SUCCESS 응답이 있을 때만 로그인됨으로 판정한다", async () => {
    const build = (output: string): CliAuthRuntime => ({
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => true,
      commandOutput: async (command) => (path.basename(command) === "agy" ? output : ""),
      spawn: () => { throw new Error("호출되면 안 됩니다."); },
    });
    const antigravityStatus = async (output: string) => {
      const manager = new CliAuthManager(config(), realtime([]), accounts(), build(output));
      const status = await manager.status();
      return status.providers.find((provider) => provider.provider === "antigravity")!;
    };
    expect((await antigravityStatus('{"conversation_id":"","status":"SUCCESS","command":{"name":"usage"}}')).authenticated).toBe(true);
    expect((await antigravityStatus("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n")).authenticated).toBe(false);
    expect((await antigravityStatus("")).authenticated).toBe(false);
  });

  // claude도 grok과 같은 함정이 있다: "auth status --json"이 로그인하지 않아도 exit 0으로 정상
  // 종료하고 본문에만 loggedIn: false를 찍는다(실사용 보고: 앱이 항상 "인증됨"으로 오판).
  it("claude도 종료 코드가 아니라 loggedIn 값으로 로그인 여부를 판정한다", async () => {
    const build = (output: string): CliAuthRuntime => ({
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => true,
      commandOutput: async (command) => (path.basename(command) === "claude" ? output : ""),
      spawn: () => { throw new Error("호출되면 안 됩니다."); },
    });
    const claudeStatus = async (output: string) => {
      const manager = new CliAuthManager(config(), realtime([]), accounts(), build(output));
      const status = await manager.status();
      return status.providers.find((provider) => provider.provider === "claude")!;
    };
    expect((await claudeStatus('{\n  "loggedIn": true,\n  "authMethod": "claude.ai"\n}')).authenticated).toBe(true);
    expect((await claudeStatus('{\n  "loggedIn": false,\n  "authMethod": "none"\n}')).authenticated).toBe(false);
    // loggedIn: false 문자열이 없다고 "인증됨"으로 오판하면 안 된다 — 예상 밖 출력(에러 메시지, 빈 값,
    // 손상된 JSON 등)은 확실한 "true" 신호가 없으니 미인증으로 본다(실패 시 닫힘).
    expect((await claudeStatus("")).authenticated).toBe(false);
    expect((await claudeStatus("Error: command failed unexpectedly")).authenticated).toBe(false);
  });

  it("로그인 PTY 종료 뒤 해당 공급자만 한 번 재검사한다", async () => {
    const calls: string[] = [];
    const authenticated = new Set(["codex", "gh"]);
    const events: Array<{ type: string; payload: unknown }> = [];
    let exit: ((event: { exitCode: number; signal?: number }) => void) | undefined;
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (command) => {
        const provider = path.basename(command);
        calls.push(provider);
        return authenticated.has(provider);
      },
      spawn: () => terminal((callback) => { exit = callback; }),
    };
    const manager = new CliAuthManager(config(), realtime(events), accounts(), runtime);
    await manager.initialize();
    authenticated.add("claude");

    manager.start("claude", 1);
    exit?.({ exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect((await manager.status()).providers.find((provider) => provider.provider === "claude")).toMatchObject({
      authenticated: true,
      running: false,
      exitCode: 0,
    });
    expect(calls.filter((command) => command === "claude")).toHaveLength(2);
    expect(events).toContainEqual({ type: "cli_auth_changed", payload: { provider: "claude", accountId: 1, exitCode: 0 } });
  });

  it("답이 없는 CLI가 있어도 먼저 확인한 계정부터 알리고, 모르는 계정은 로그인 안 됨으로 답하지 않는다 (#205)", async () => {
    let finish = (): void => undefined; const known: string[] = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (command) => path.basename(command) === "codex",
      commandOutput: async (command) => path.basename(command) === "claude" ? new Promise((resolve) => { finish = () => resolve('{"loggedIn": true}'); }) : "not authenticated",
      spawn: () => terminal(() => undefined),
    };
    const manager = new CliAuthManager(config(), realtime([]), accounts(), runtime, (provider) => known.push(provider));
    const ready = manager.initialize(); await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.isAuthenticatedCached("codex", 2)).toBe(true);
    expect(manager.isAuthenticatedCached("claude", 1)).toBeUndefined();
    expect(known).toContain("codex"); expect(known).not.toContain("claude");
    finish(); await ready;
    expect(manager.isAuthenticatedCached("claude", 1)).toBe(true); expect(known).toContain("claude");
    // 확인을 마친 뒤 모르는 계정은 로그인하지 않은 것이다.
    expect(manager.isAuthenticatedCached("claude", 99)).toBe(false);
    manager.close();
  });

  it("먼저 시작한 확인이 늦게 끝나도 나중에 시작한 확인의 결과를 덮지 않는다", async () => {
    const answers: Array<(output: string) => void> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => true,
      commandOutput: async (command) => path.basename(command) === "claude" ? new Promise((resolve) => { answers.push(resolve); }) : "",
      spawn: () => terminal(() => undefined),
    };
    const manager = new CliAuthManager(config(), realtime(events), accounts(), runtime);
    const ready = manager.initialize();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]('{"loggedIn": false}');
    await ready;
    const first = manager.refreshDefault("claude");
    const second = manager.refreshDefault("claude");
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]('{"loggedIn": true}');
    await second;
    answers[1]('{"loggedIn": false}');
    await first;
    expect(manager.isAuthenticatedCached("claude", 1)).toBe(true);
    // 결과를 버려도 화면에는 다시 읽으라고 알린다.
    expect(events.filter((event) => event.type === "cli_auth_changed")).toHaveLength(2);
    manager.close();
  });

  // 로그인이 성공해도 CLI가 스스로 종료하지 않는 경우가 있다(실측: 기기 코드 인증 완료 뒤 codex TUI가
  // 같은 화면에 계속 떠 있음). onExit만 기다리면 인증 상태가 영원히 안 바뀌어 보이므로, PTY가 살아있는
  // 동안에도 주기적으로 다시 확인해야 한다.
  afterEach(() => {
    vi.useRealTimers();
  });
  it("기본 계정 로그인 PTY는 설치 홈이 달라도 프로세스 HOME을 그대로 쓴다", async () => {
    const spawnEnvs: Array<Record<string, string | undefined>> = [];
    const statusEnvs: Array<Record<string, string> | undefined> = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (_command, _args, _cwd, env) => {
        statusEnvs.push(env);
        return false;
      },
      spawn: (_command, _args, options) => {
        spawnEnvs.push((options.env ?? {}) as Record<string, string | undefined>);
        return terminal(() => undefined);
      },
    };
    const manager = new CliAuthManager(config(), realtime([]), accounts(), runtime);
    await manager.initialize();
    manager.start("codex", 2);

    expect(statusEnvs[0]?.HOME).toBeUndefined();
    expect(statusEnvs[0]?.CODEX_HOME).toBe(path.join(config().homeDir, ".codex"));
    expect(spawnEnvs[0]?.HOME).toBe(process.env.HOME);
    expect(spawnEnvs[0]?.HOME).not.toBe(config().homeDir);
    expect(spawnEnvs[0]?.CODEX_HOME).toBe(path.join(config().homeDir, ".codex"));
  });

  // localhost로 돌아오는 브라우저 로그인은 휴대폰에서 끝낼 수 없다(#240).
  it("모든 공급자의 로그인은 다른 기기에서도 끝낼 수 있는 방식으로 시작한다", async () => {
    const started: string[] = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async () => false,
      spawn: (command, args) => { started.push([path.basename(command), ...args].join(" ")); return terminal(() => undefined); },
    };
    const manager = new CliAuthManager(config(), realtime([]), { list: () => [], requireForProvider: () => ({ id: 1, label: "기본", config_dir: null }) } as never, runtime);
    for (const provider of ["codex", "claude", "grok", "antigravity"] as const) manager.start(provider, null);
    expect(started).toEqual(["codex login --device-auth", "claude auth login --claudeai", "grok login", "agy login --no-browser"]);
  });

  it("로그인 PTY가 안 끝나도 살아있는 동안 주기적으로 재확인해 인증 완료를 반영한다", async () => {
    vi.useFakeTimers();
    const events: Array<{ type: string; payload: unknown }> = [];
    const authenticated = new Set(["gh"]);
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (command) => authenticated.has(path.basename(command)),
      spawn: () => terminal(() => undefined),
    };
    const manager = new CliAuthManager(config(), realtime(events), accounts(), runtime);
    await manager.initialize();

    manager.start("codex", 2);
    let status = await manager.status();
    expect(status.providers.find((provider) => provider.provider === "codex")).toMatchObject({ authenticated: false, running: true });

    // 로그인 PTY는 아직 살아있는 채로(onExit 없이) 실제 로그인만 뒤늦게 완료된 상황을 흉내낸다.
    authenticated.add("codex");
    await vi.advanceTimersByTimeAsync(5_000);

    status = await manager.status();
    expect(status.providers.find((provider) => provider.provider === "codex")).toMatchObject({ authenticated: true, running: true });
    expect(events).toContainEqual({ type: "cli_auth_changed", payload: { provider: "codex", accountId: 2, exitCode: null } });
  });

  // 서버 시작 뒤 gh 토큰이 만료(401)돼도 캐시가 계속 "인증 완료"로 남던 문제의 회귀 테스트다.
  it("서버 시작 뒤 만료된 인증을 주기 재검사로 반영하고 바뀐 대상만 알린다", async () => {
    vi.useFakeTimers();
    const events: Array<{ type: string; payload: unknown }> = [];
    const authenticated = new Set(["codex", "claude", "grok", "gh"]);
    const calls: string[] = [];
    const runtime: CliAuthRuntime = {
      findExecutable: (command) => `/usr/local/bin/${command}`,
      commandSucceeds: async (command) => {
        calls.push(path.basename(command));
        return authenticated.has(path.basename(command));
      },
      commandOutput: async (command) => (path.basename(command) === "claude" ? '{"loggedIn": true}' : "ok"),
      spawn: () => terminal(() => undefined),
    };
    const manager = new CliAuthManager(config(), realtime(events), accounts(), runtime);
    await manager.initialize();

    // 변화가 없으면 재검사해도 이벤트를 보내지 않는다.
    await vi.advanceTimersByTimeAsync(AUTH_RECHECK_INTERVAL_MS);
    expect(events).toEqual([]);

    // gh 토큰 만료와 codex 로그인 진행 중(PTY 실행)을 함께 흉내낸다.
    authenticated.delete("gh");
    manager.start("codex", 2);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(AUTH_RECHECK_INTERVAL_MS - 5_000);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);

    const status = await manager.status();
    expect(status.providers.find((provider) => provider.provider === "github")).toMatchObject({ authenticated: false });
    expect(events).toEqual([{ type: "cli_auth_changed", payload: { provider: "github", accountId: null, exitCode: null } }]);
    // 주기 재검사는 로그인 중인 codex를 건너뛴다(codex 호출은 PTY 자체 5초 폴링 1회뿐).
    expect(calls.filter((name) => name === "codex")).toHaveLength(1);

    manager.close();
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(AUTH_RECHECK_INTERVAL_MS * 2);
    expect(calls.filter((name) => name !== "codex")).toEqual([]);
  });
});
