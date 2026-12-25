import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePowerShell } from "./powershell";

// 하드웨어처럼 입력하는 Interception 드라이버(비상업용 무료, LGPL)의 공식 배포 파일(#216).
// 저장소에는 넣지 않고 사용자가 설치를 누를 때만 받는다. 다른 파일이 설치되지 않게 지문을 고정한다.
export const DRIVER_ARCHIVE = { url: "https://github.com/oblitum/Interception/releases/download/v1.0.1/Interception.zip", sha256: "ad038963d6413055765128b0b931f6e765147c9916dba79e65d872b261f9af10", limit: 2 * 1024 * 1024 };
export const DRIVER_LIBRARY_SHA256 = "ab88164c11b1b48488772d4c3bfaa4509d5b0ae9dbc5a691dc4f96f0260443c8";
const TIMEOUT_MS = 3 * 60_000;

export interface InputDriverState { supported: boolean; installed: boolean; needsRestart: boolean; busy: boolean }
interface Dependencies { dataDir: string; platform?: NodeJS.Platform; arch?: string; programFiles?: string; request?: typeof fetch; run?: (script: string) => Promise<number>; bootedAt?: () => number }

// 윈도우에서 드라이버를 설치하고 지운다. 관리자 권한 확인은 윈도우가 사용자에게 직접 묻는다.
export class InputDriverService {
  readonly library: string;
  private readonly folder: string;
  private busy = false;

  constructor(private readonly dependencies: Dependencies) {
    // 관리자만 쓸 수 있는 폴더에 두어 다른 프로그램이 바꿔치기하지 못하게 한다.
    this.folder = path.join(dependencies.programFiles ?? process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files", "WAM Input Driver");
    this.library = path.join(this.folder, "interception.dll");
  }

  state(): InputDriverState {
    const library = fs.statSync(this.library, { throwIfNoEntry: false });
    const booted = this.dependencies.bootedAt?.() ?? Date.now() - os.uptime() * 1000;
    return { supported: (this.dependencies.platform ?? process.platform) === "win32" && (this.dependencies.arch ?? process.arch) === "x64", installed: library !== undefined, needsRestart: library !== undefined && library.mtimeMs > booted, busy: this.busy };
  }

  async install(): Promise<InputDriverState> {
    return this.once(async () => {
      if (this.state().installed) return;
      const response = await (this.dependencies.request ?? fetch)(DRIVER_ARCHIVE.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`드라이버를 내려받지 못했습니다(HTTP ${response.status}).`);
      const archive = Buffer.from(await response.arrayBuffer());
      if (archive.length > DRIVER_ARCHIVE.limit || createHash("sha256").update(archive).digest("hex") !== DRIVER_ARCHIVE.sha256) throw new Error("내려받은 드라이버가 확인된 파일과 다릅니다.");
      const file = path.join(this.dependencies.dataDir, "input-driver.zip");
      fs.writeFileSync(file, archive, { mode: 0o600 });
      try { await this.elevate(installScript(file, this.folder)); } finally { fs.rmSync(file, { force: true }); }
      if (!this.state().installed) throw new Error("드라이버를 설치하지 못했습니다.");
    });
  }

  async remove(): Promise<InputDriverState> {
    return this.once(async () => {
      if (!this.state().installed) return;
      await this.elevate(removeScript(this.folder));
    });
  }

  private async once(work: () => Promise<void>): Promise<InputDriverState> {
    if (!this.state().supported) throw new Error("이 드라이버는 64비트 윈도우에서만 쓸 수 있습니다.");
    if (this.busy) throw new Error("드라이버 작업이 이미 진행 중입니다.");
    this.busy = true;
    try { await work(); } finally { this.busy = false; }
    return this.state();
  }

  private async elevate(inner: string): Promise<void> {
    const code = await (this.dependencies.run ?? runPowerShell)(`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try { $process = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encodePowerShell(inner)}' } catch { exit 5 }
exit $process.ExitCode`);
    if (code === 5) throw new Error("관리자 권한을 받지 못했습니다. 그 컴퓨터 화면의 확인 창에서 '예'를 눌러야 합니다.");
    if (code !== 0) throw new Error(`드라이버 작업이 실패했습니다(코드 ${code}).`);
  }
}

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

// 관리자 권한으로 압축 파일의 지문을 다시 확인하고, 메모리에서 꺼낸 파일만 설치한다.
function installScript(file: string, folder: string): string {
  return `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$bytes = [IO.File]::ReadAllBytes(${quote(file)}); $hash = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
if ($hash -ne '${DRIVER_ARCHIVE.sha256}') { exit 6 }
Add-Type -AssemblyName System.IO.Compression
$zip = New-Object IO.Compression.ZipArchive (New-Object IO.MemoryStream (,$bytes))
$folder = ${quote(folder)}; New-Item -ItemType Directory -Force $folder | Out-Null
foreach ($item in @(@('Interception/command line installer/install-interception.exe', 'install-interception.exe'), @('Interception/licenses/non-commercial-usage/LGPL 3.0.txt', 'LGPL 3.0.txt'), @('Interception/library/x64/interception.dll', 'interception.dll'))) {
  if ($item[1] -eq 'interception.dll') { $setup = Start-Process (Join-Path $folder 'install-interception.exe') -ArgumentList '/install' -WindowStyle Hidden -Wait -PassThru; if ($setup.ExitCode -ne 0) { exit 7 } }
  $source = $zip.GetEntry($item[0]).Open(); $target = [IO.File]::Create((Join-Path $folder $item[1])); $source.CopyTo($target); $target.Close(); $source.Close()
}
exit 0`;
}

function removeScript(folder: string): string {
  return `$ErrorActionPreference = 'Stop'
$folder = ${quote(folder)}; $setup = Start-Process (Join-Path $folder 'install-interception.exe') -ArgumentList '/uninstall' -WindowStyle Hidden -Wait -PassThru
if ($setup.ExitCode -ne 0) { exit 7 }
foreach ($name in 'interception.dll', 'install-interception.exe', 'LGPL 3.0.txt') { Remove-Item -Force (Join-Path $folder $name) }
Remove-Item $folder
exit 0`;
}

function runPowerShell(script: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => { child.kill(); reject(new Error("드라이버 작업이 끝나지 않았습니다.")); }, TIMEOUT_MS);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("exit", (code) => { clearTimeout(timer); resolve(code ?? 1); });
  });
}
