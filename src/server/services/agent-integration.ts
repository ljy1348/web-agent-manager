import { isProvider, PROVIDER_IDS, PROVIDER_INFO } from "../../shared/providers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { agentSocketPath } from "../core/agent-socket";
import { configuredExecutable, resolveCommand } from "../core/windows-command";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { globalAgentSkillsInstalled, installGlobalAgentSkills, type AgentSkillProvider, type SkillInstallResult } from "./agent-skill-installer";
import { defaultCodexHome } from "./agent-accounts";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

export type AgentIntegrationProvider = AgentSkillProvider;

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface AgentIntegrationRuntime {
  findExecutable(command: string): string | null;
  run(command: string, args: string[], env?: Record<string, string>): Promise<CommandResult>;
}

export interface AgentIntegrationStatus {
  provider: AgentIntegrationProvider;
  cliInstalled: boolean;
  cliPath: string | null;
  version: string | null;
  skillsInstalled: boolean;
  mcpInstalled: boolean;
  ready: boolean;
}

// 이 플랫폼에서 실행할 수 있는 파일 이름 후보. Windows는 확장자 없는 파일을 실행할 수 없는데, npm·Volta 전역 설치는
// 같은 폴더에 확장자 없는 셸 스크립트(codex)와 codex.cmd를 함께 두고 X_OK 검사는 존재 여부만 보므로,
// 확장자 없는 후보를 먼저 보면 실행 불가 스크립트를 골라(spawn ENOENT) 로그인 상태가 "인증 필요"로 보였다(#155, Windows 실측).
export function executableCandidates(command: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32" || /\.(exe|cmd|bat|com)$/i.test(command)) return [command];
  return [".exe", ".cmd", ".bat"].map((extension) => `${command}${extension}`);
}

// Windows 공식 설치 스크립트가 쓰는 사용자별 기본 CLI 경로(프로세스 PATH 갱신 전에도 찾게 보강).
export function windowsExtraBinDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32") return [];
  const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
  return [
    path.win32.join(localAppData, "agy", "bin"),
    path.win32.join(homeDir, ".local", "bin"),
    path.win32.join(homeDir, ".grok", "bin"),
    // Codex 설치 프로그램이 쓰는 위치와 npm 전역 설치 위치(#122).
    path.win32.join(localAppData, "Programs", "OpenAI", "Codex", "bin"),
    path.win32.join(env.APPDATA || path.win32.join(homeDir, "AppData", "Roaming"), "npm"),
  ];
}

// PATH의 실행 파일을 셸 없이 찾아 공급자 CLI 설치 여부를 판정한다.
export function findExecutable(command: string): string | null {
  // Codex 앱과 같은 환경변수로 실행 파일을 직접 지정할 수 있다(#122).
  const configured = configuredExecutable(command);
  if (configured) return configured;
  const directories = [
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    ...windowsExtraBinDirs(),
  ];
  for (const directory of directories) {
    for (const name of executableCandidates(command)) {
      const candidate = path.join(directory, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // 다음 PATH 후보를 확인한다.
      }
    }
  }
  return null;
}

// 공급자 CLI 명령을 이벤트 루프를 막지 않고 제한 시간·출력 길이 안에서 실행한다.
function runCommand(command: string, args: string[], env: Record<string, string> = {}): Promise<CommandResult> {
  return new Promise((resolve) => {
    const resolved = resolveCommand(command, args);
    execFile(resolved.command, resolved.args, {
      windowsVerbatimArguments: resolved.verbatim,
      windowsHide: true,
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, ...env },
    }, (error, stdout, stderr) => {
      resolve({
        status: error ? typeof error.code === "number" ? error.code : null : 0,
        stdout: String(stdout || "").slice(0, 20_000),
        stderr: String(stderr || error?.message || "").slice(0, 20_000),
      });
    });
  });
}

const DEFAULT_RUNTIME: AgentIntegrationRuntime = { findExecutable, run: runCommand };

const MCP_SERVER_NAME = "web-agent-manager";
const LEGACY_MCP_SERVER_NAME = "myagent";
const PROVIDERS: readonly AgentIntegrationProvider[] = PROVIDER_IDS;

// 연동 API 경계에서 알 수 없는 공급자 문자열을 걸러낸다.
export function isAgentIntegrationProvider(value: unknown): value is AgentIntegrationProvider {
  return isProvider(value);
}

// 공급자마다 MCP 하위 명령 표면이 달라 확인·삭제·추가 argv를 한곳에서 만든다(실측 기준:
// Codex `mcp get --json`, Claude `mcp get`, Grok은 `mcp get`이 없어 `mcp list`).
function mcpCheckArgs(provider: AgentIntegrationProvider): string[] {
  if (provider === "codex") return ["mcp", "get", MCP_SERVER_NAME, "--json"];
  if (provider === "grok") return ["mcp", "list", "--json"];
  if (provider === "antigravity") return ["mcp", "list"];
  return ["mcp", "get", MCP_SERVER_NAME];
}

// Grok `mcp list --json`은 `[{ name, command, url, enabled, scope }]`를 준다. 출력 전체에서 이름을
// 부분 문자열로 찾으면 다른 서버의 실행 경로에 같은 문자열이 들어 있을 때 연동됐다고 오판하므로
// (실측: `grok mcp add other -- /tmp/web-agent-manager-agent.js`만 있어도 참이 된다) name을 정확히 비교한다.
function grokMcpInstalled(stdout: string): boolean {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) && parsed.some((entry) => {
      const server = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
      return server?.name === MCP_SERVER_NAME;
    });
  } catch {
    return false;
  }
}

// agy `mcp list`는 "NAME TYPE STATUS COMMAND/URL" 표를 준다. 첫 칸의 이름과 활성 상태를 정확히 비교한다.
function agyMcpInstalled(stdout: string): boolean {
  return stdout.split("\n").some((line) => {
    const [name, , status] = line.trim().split(/\s+/);
    return name === MCP_SERVER_NAME && status === "enabled";
  });
}

// Codex와 agy는 scope 인자가 없고 Claude·Grok은 사용자 범위를 명시해야 한다.
function mcpRemoveArgs(provider: AgentIntegrationProvider, serverName: string): string[] {
  return provider === "codex" || provider === "antigravity" ? ["mcp", "remove", serverName] : ["mcp", "remove", "--scope", "user", serverName];
}

// stdio 실행 명령과 소켓 환경변수를 공급자 문법에 맞춰 붙인다(Codex는 `--env`, 나머지는 `-e`).
function mcpAddArgs(provider: AgentIntegrationProvider, socketVariable: string, launch: { command: string; args: string[] }): string[] {
  if (provider === "codex") return ["mcp", "add", MCP_SERVER_NAME, "--env", socketVariable, "--", launch.command, ...launch.args];
  // agy는 옵션이 이름보다 앞에 와야 한다.
  if (provider === "antigravity") return ["mcp", "add", "--env", socketVariable, MCP_SERVER_NAME, "--", launch.command, ...launch.args];
  return ["mcp", "add", "--scope", "user", MCP_SERVER_NAME, "-e", socketVariable, "--", launch.command, ...launch.args];
}

// 아직 확인하지 않은 공급자의 기본 표시 상태를 만든다.
function emptyStatus(provider: AgentIntegrationProvider): AgentIntegrationStatus {
  return { provider, cliInstalled: false, cliPath: null, version: null, skillsInstalled: false, mcpInstalled: false, ready: false };
}

// 설치 시점이 다른 공급자들의 글로벌 스킬과 web-agent-manager MCP 연결 상태를 감지·설치한다.
export class AgentIntegrationManager {
  private readonly statuses = new Map<AgentIntegrationProvider, AgentIntegrationStatus>(
    PROVIDERS.map((provider) => [provider, emptyStatus(provider)]),
  );
  private initialization: Promise<void> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly database: AppDatabase,
    private readonly runtime: AgentIntegrationRuntime = DEFAULT_RUNTIME,
    // Claude·Grok CLI가 쓰는 프로세스 HOME. 테스트는 실제 홈을 건드리지 않도록 임시 폴더를 넘긴다(#148).
    private readonly processHome: string = os.homedir(),
  ) {}

  // 저장되지 않은 공급자만 서버 생명주기에서 한 번 확인한다.
  initialize(): Promise<void> {
    if (!this.initialization) this.initialization = this.initializeOnce();
    return this.initialization;
  }

  // 각 공급자의 시작 시점 확인 결과를 반환하고 CLI를 다시 실행하지 않는다.
  async status(): Promise<{ integrations: AgentIntegrationStatus[] }> {
    await this.initialize();
    // 설치 스크립트 등 서버 밖에서 연동을 마친 경우, 시작 때 기억한 "연결 필요"가 남지 않도록
    // DB 성공 기록과 실제 파일을 가볍게 다시 확인해 맞춘다(CLI는 실행하지 않는다).
    for (const provider of PROVIDERS) {
      if (this.statuses.get(provider)?.ready) continue;
      // 켤 때 없던 CLI가 그 뒤에 설치됐으면 한 번만 다시 확인한다. 도커의 첫 실행은 agy를 뒤에서 내려받는다(#285).
      if (!this.statuses.get(provider)?.cliInstalled && this.runtime.findExecutable(PROVIDER_INFO[provider].command)) this.statuses.set(provider, await this.inspectProvider(provider));
      const saved = this.database.prepare("SELECT cli_path, version FROM agent_integration_status WHERE provider = ?")
        .get(provider) as { cli_path: string; version: string | null } | undefined;
      if (saved && this.savedLayoutValid(provider)) {
        this.statuses.set(provider, { provider, cliInstalled: true, cliPath: saved.cli_path, version: saved.version, skillsInstalled: true, mcpInstalled: true, ready: true });
      }
    }
    return { integrations: PROVIDERS.map((provider) => this.statuses.get(provider) ?? emptyStatus(provider)) };
  }

  // DB 성공 기록을 우선 복원하고 나머지 공급자만 실제로 검사한다.
  private async initializeOnce(): Promise<void> {
    await Promise.all(PROVIDERS.map(async (provider) => {
      const saved = this.database.prepare(
        "SELECT cli_path, version FROM agent_integration_status WHERE provider = ?",
      ).get(provider) as { cli_path: string; version: string | null } | undefined;
      // 저장된 성공 기록은 예전 버전이 다른 홈에 설치한 것일 수 있다(#148). 파일만 보는 가벼운 확인으로
      // 실제 위치에 스킬·Codex MCP가 있을 때만 믿고, 아니면 기록을 지우고 CLI로 다시 검사한다.
      if (saved && !this.savedLayoutValid(provider)) {
        this.database.prepare("DELETE FROM agent_integration_status WHERE provider = ?").run(provider);
      } else if (saved) {
        this.statuses.set(provider, {
          provider,
          cliInstalled: true,
          cliPath: saved.cli_path,
          version: saved.version,
          skillsInstalled: true,
          mcpInstalled: true,
          ready: true,
        });
        return;
      }
      const status = await this.inspectProvider(provider);
      this.statuses.set(provider, status);
      if (status.ready) this.saveSuccess(status);
    }));
  }

  private savedLayoutValid(provider: AgentIntegrationProvider): boolean {
    if (!globalAgentSkillsInstalled(provider, this.skillHome(provider), this.config.rootDir)) return false;
    if (provider !== "codex") return true;
    try {
      const config = fs.readFileSync(path.join(defaultCodexHome(this.config.homeDir), "config.toml"), "utf8");
      return new RegExp(`^\\[mcp_servers\\.(?:"${MCP_SERVER_NAME}"|${MCP_SERVER_NAME})\\]`, "m").test(config);
    } catch {
      return false;
    }
  }

  // WAM이 이 공급자 CLI를 실행할 때 쓰는 설정 홈. Claude·Grok은 프로세스 HOME, Codex는 설치 계정 홈의
  // ~/.codex(CODEX_HOME)다 — 연동을 다른 홈에 설치하면 실제 채팅이 스킬·MCP를 못 본다(#148).
  private skillHome(provider: AgentIntegrationProvider): string {
    return provider === "codex" ? this.config.homeDir : this.processHome;
  }

  // 공급자 CLI 명령에 줄 환경. Codex는 채팅 실행과 같은 CODEX_HOME에 MCP를 확인·등록해야 한다.
  private cliEnv(provider: AgentIntegrationProvider): Record<string, string> {
    return provider === "codex" ? { CODEX_HOME: defaultCodexHome(this.config.homeDir) } : {};
  }

  // 한 공급자의 설치 여부와 web-agent-manager 연동 완성 여부를 실제 CLI로 계산한다.
  private async inspectProvider(provider: AgentIntegrationProvider): Promise<AgentIntegrationStatus> {
    const executable = this.runtime.findExecutable(PROVIDER_INFO[provider].command);
    const skillsInstalled = globalAgentSkillsInstalled(provider, this.skillHome(provider), this.config.rootDir);
    if (!executable) {
      return { provider, cliInstalled: false, cliPath: null, version: null, skillsInstalled, mcpInstalled: false, ready: false };
    }
    const mcpResult = await this.runtime.run(executable, mcpCheckArgs(provider), this.cliEnv(provider));
    // Grok에는 `mcp get`이 없어 `mcp list`로 확인하는데, 이 명령은 서버가 하나도 없어도 0으로 끝나므로
    // 종료 코드만 보면 항상 설치된 것처럼 보인다. 목록에서 이름이 정확히 일치하는지까지 확인한다.
    const mcpInstalled = mcpResult.status === 0
      && (provider !== "grok" || grokMcpInstalled(mcpResult.stdout))
      && (provider !== "antigravity" || agyMcpInstalled(mcpResult.stdout));
    return {
      provider,
      cliInstalled: true,
      cliPath: executable,
      version: null,
      skillsInstalled,
      mcpInstalled,
      ready: skillsInstalled && mcpInstalled,
    };
  }

  // 정상 검증된 공급자 상태를 영속화하고 현재 메모리 상태도 갱신한다.
  private saveSuccess(status: AgentIntegrationStatus): void {
    if (!status.ready || !status.cliPath) return;
    this.database.prepare(`
      INSERT INTO agent_integration_status(provider, cli_path, version, verified_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(provider) DO UPDATE SET
        cli_path = excluded.cli_path,
        version = excluded.version,
        verified_at = CURRENT_TIMESTAMP
    `).run(status.provider, status.cliPath, status.version);
    this.statuses.set(status.provider, status);
  }

  // 명시적으로 선택한 공급자에 글로벌 스킬과 사용자 범위 stdio MCP를 설치한다.
  async install(provider: AgentIntegrationProvider): Promise<{ integration: AgentIntegrationStatus; skills: SkillInstallResult }> {
    const executable = this.runtime.findExecutable(PROVIDER_INFO[provider].command);
    if (!executable) throw new TextError("{provider} CLI가 설치되어 있지 않습니다.", { provider });
    const skills = installGlobalAgentSkills(provider, this.skillHome(provider), this.config.rootDir);
    if (skills.errors.length) throw new Error(skills.errors.join("\n"));
    const current = await this.inspectProvider(provider);
    if (current.ready) {
      this.saveSuccess(current);
      return { integration: current, skills };
    }
    const launch = this.mcpLaunch();
    for (const serverName of [MCP_SERVER_NAME, LEGACY_MCP_SERVER_NAME]) {
      await this.runtime.run(executable, mcpRemoveArgs(provider, serverName), this.cliEnv(provider));
    }
    const socketVariable = `WEB_AGENT_MANAGER_BRIDGE_SOCKET=${agentSocketPath(this.config.dataDir)}`;
    const result = await this.runtime.run(executable, mcpAddArgs(provider, socketVariable, launch), this.cliEnv(provider));
    if (result.status !== 0) throw new Error((result.stderr || result.stdout || phrase("MCP 설치에 실패했습니다.")).trim());
    const integration = await this.inspectProvider(provider);
    this.statuses.set(provider, integration);
    if (!integration.ready) throw new TextError("MCP 설치 후 연동 상태를 확인하지 못했습니다.");
    this.saveSuccess(integration);
    return { integration, skills };
  }

  // production 빌드가 있으면 Node 진입점을, 개발 환경이면 로컬 tsx 진입점을 사용한다.
  private mcpLaunch(): { command: string; args: string[] } {
    const productionEntry = path.join(this.config.rootDir, "dist", "server", "scripts", "web-agent-manager-agent.js");
    if (fs.existsSync(productionEntry)) return { command: process.execPath, args: [productionEntry, "--mcp"] };
    const tsxEntry = path.join(this.config.rootDir, "node_modules", "tsx", "dist", "cli.mjs");
    if (!fs.existsSync(tsxEntry)) throw new TextError("MCP 실행 파일을 찾을 수 없습니다. 먼저 npm run build를 실행해주세요.");
    return { command: process.execPath, args: [tsxEntry, path.join(this.config.rootDir, "scripts", "web-agent-manager-agent.ts"), "--mcp"] };
  }
}
