import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Provider } from "../../shared/types";
import { TextError } from "../core/text-error";
import { resolveExecutableCommand } from "../core/windows-command";
import type { ProviderAdapter } from "../providers/provider";
import { findExecutable } from "./agent-integration";
import { resolveCliUpdate } from "./homebrew-update";
import type { UsageMonitor } from "./usage-monitor";

const runFile = promisify(execFile);
const UPDATE_TIMEOUT_MS = 5 * 60_000;

// 버전 조회와 업데이트 명령 실행기. 시험에서 바꿔 끼운다.
export type ReadCliVersion = (command: string, args: string[]) => Promise<string | null>;
export type RunCliUpdate = (command: string, args: string[], env?: Record<string, string>) => Promise<void>;

// 설치 명령이 실패하면 error에 오류 원문이 들어간다. 설치했지만 새 버전을 읽지 못하면 currentVersion이 null이다.
export type CliUpdateResult =
  | { ok: true; previousVersion: string | null; currentVersion: string | null; restartedMonitorCount: number }
  | { ok: false; previousVersion: string | null; error: string };

// CLI 버전 명령을 실행하고 첫 출력 줄만 반환한다.
export async function readCliVersion(command: string, args: string[]): Promise<string | null> {
  try {
    const resolved = resolveExecutableCommand(command, args, findExecutable);
    const { stdout, stderr } = await runFile(resolved.command, resolved.args, { timeout: 5_000, windowsVerbatimArguments: resolved.verbatim, windowsHide: true });
    return `${stdout}${stderr}`.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

// 어댑터가 선언한 고정 명령만 직접 실행한다. 셸을 거치지 않아 공급자·요청값이 임의 명령으로
// 해석되지 않으며, 설치 파일 다운로드 시간을 고려해 버전 조회보다 긴 제한을 둔다.
async function runCliUpdate(command: string, args: string[], env?: Record<string, string>): Promise<void> {
  ({ command, args, env } = resolveCliUpdate({ command, args, env }));
  const resolved = resolveExecutableCommand(command, args, findExecutable);
  await runFile(resolved.command, resolved.args, { timeout: UPDATE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsVerbatimArguments: resolved.verbatim, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
}

// 오류 원문에서 사람에게 보일 이유를 고른다. 첫 줄은 대개 "Command failed: …"라 마지막 두 줄을 쓴다.
export function cliUpdateReason(error: string): string {
  return error.split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 300);
}

// 수동·자동 업데이트가 함께 쓰는 공급자 CLI 업데이트. 같은 설치 파일을 동시에 바꾸지 않도록
// 잠금이 하나여야 하므로 서버에 하나만 만든다(#385).
export class CliUpdateService {
  // 공급자별 CLI 버전. 만들 때 한 번 읽고 업데이트한 뒤에만 고친다.
  readonly versions: Promise<Record<string, string | null>>;
  private readonly updating = new Set<Provider>();

  constructor(
    private readonly adapters: ProviderAdapter[],
    private readonly usage: Pick<UsageMonitor, "restartProviderTerminals">,
    private readonly readVersion: ReadCliVersion = readCliVersion,
    private readonly runUpdate: RunCliUpdate = runCliUpdate,
  ) {
    this.versions = Promise.all(adapters.map(async ({ id, cliVersionCommand }) => [id, await readVersion(cliVersionCommand.command, cliVersionCommand.args)] as const))
      .then((entries) => Object.fromEntries(entries));
  }

  // 이 공급자의 업데이트가 진행 중인지 알려준다.
  isUpdating(provider: Provider): boolean { return this.updating.has(provider); }

  // 업데이트 명령을 실행하고, 성공하면 버전을 다시 읽고 조회 터미널을 새 버전으로 다시 띄운다.
  // 실행 중인 채팅은 끊지 않는다. 이미 진행 중이면 409 오류를 낸다.
  async update(provider: Provider): Promise<CliUpdateResult> {
    const adapter = this.adapters.find((candidate) => candidate.id === provider);
    const launch = adapter?.cliUpdateCommand;
    if (!adapter || !launch) throw new TextError("이 공급자는 CLI 업데이트를 지원하지 않습니다.");
    if (this.updating.has(provider)) throw new TextError("이 공급자의 CLI 업데이트가 이미 진행 중입니다.", {}, 409);
    this.updating.add(provider);
    try {
      const versions = await this.versions;
      const previousVersion = versions[provider] ?? null;
      try {
        await this.runUpdate(launch.command, launch.args, launch.env);
      } catch (error) {
        return { ok: false, previousVersion, error: error instanceof Error ? error.message : String(error) };
      }
      const currentVersion = await this.readVersion(adapter.cliVersionCommand.command, adapter.cliVersionCommand.args);
      if (currentVersion) versions[provider] = currentVersion;
      return { ok: true, previousVersion, currentVersion, restartedMonitorCount: this.usage.restartProviderTerminals(provider) };
    } finally {
      this.updating.delete(provider);
    }
  }
}
