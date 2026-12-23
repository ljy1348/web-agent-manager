import fs from "node:fs";
import path from "node:path";
import type { ProviderLaunch } from "../providers/provider";
import { findExecutable } from "./agent-integration";

// Homebrew로 설치한 CLI면 `brew upgrade --cask` 명령으로 바꾸고, 아니면 받은 명령을 그대로 돌려준다(#143).
// Homebrew가 관리하는 실행 파일은 자체 업데이트가 꺼져 있거나 Homebrew 기록과 어긋난다.
export function resolveCliUpdate(launch: ProviderLaunch, find: (command: string) => string | null = findExecutable): ProviderLaunch {
  const executable = find(launch.command);
  if (!executable) return launch;
  let real: string;
  try { real = fs.realpathSync(executable); } catch { return launch; }
  const match = real.match(/^(.*)\/Caskroom\/([^/]+)\//);
  if (!match) return launch;
  const brew = path.join(match[1], "bin", "brew");
  return { command: fs.existsSync(brew) ? brew : "brew", args: ["upgrade", "--cask", match[2]], env: { NONINTERACTIVE: "1", HOMEBREW_NO_ENV_HINTS: "1" } };
}
