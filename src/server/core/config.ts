import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { parseEnv } from "node:util";
import { openToOthers } from "./owner-only";

export interface AppConfig {
  rootDir: string;
  dataDir: string;
  homeDir: string;
  projectsDir?: string;
  host: string;
  port: number;
  publicUrl: string;
  allowedRoots: string[];
  trustedNetworks?: string[];
  trustedProxies?: string[];
  sessionTtlHours: number;
  sessionIdleMinutes?: number;
  reauthenticationWindowMinutes?: number;
  allowInsecureHttp?: boolean;
  runtimeEnabled: boolean;
  // 새 버전과 필수 업데이트를 GitHub에서 확인할지. 직접 배포를 관리하는 서버는 끌 수 있다(#118).
  updateCheckEnabled?: boolean;
  // WAM 밖(Claude 앱·Codex 앱·터미널)에서 한 대화를 일반 채팅 목록에 보일지. 기본은 Windows 노드에서만 켠다(#142).
  // 다른 설치본은 #61 결정대로 목록에서 숨긴다.
  showExternalChats?: boolean;
  // 운영체제의 임시 폴더. 여기에서 한 대화는 프로젝트를 새로 만들지 않는다(#330).
  temporaryRoots?: string[];
  // Codex 채팅을 TUI(tmux) 대신 항상 app-server로 실행할지. tmux가 없는 Windows 노드에서 기본으로 켠다(#143).
  codexAppServerOnly?: boolean;
  // 채팅 CLI를 띄우는 터미널 백엔드. tmux가 없는 Windows 노드는 node-pty(ConPTY)로 직접 띄운다(#144).
  terminalBackend?: "tmux" | "direct";
  taskLedgerEnabled?: boolean;
  codexAppServerShadowEnabled?: boolean;
  codexInteractiveTransportCandidateEnabled?: boolean;
  codexInteractiveTransportCandidateCohort?: string;
  codexInteractiveTransportMaxNewChats?: number;
  sshExecutable?: string;
  slack: {
    botToken?: string;
    userToken?: string;
    channelId?: string;
  };
  ntfy: {
    topic?: string;
    serverUrl: string;
  };
  fcm?: {
    enabled: boolean;
    projectId?: string;
  };
}

// 새 제품 환경변수를 우선하고 기존 MyAgent 변수는 업그레이드 호환값으로 읽는다.
export function readProductEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`WEB_AGENT_MANAGER_${suffix}`] ?? env[`MYAGENT_${suffix}`];
}

// 데이터 폴더에 있는 환경 파일의 경로. 없으면 null이고, 실행 계정만 읽을 수 있는 파일이 아니면 거부한다.
function ownerOnlyEnvFile(relativePath: string, label: string): string | null {
  const dataDir = path.resolve(readProductEnv("DATA_DIR") ?? path.join(process.cwd(), "data"));
  const filename = path.join(dataDir, relativePath);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || openToOthers(stat) || (typeof process.geteuid === "function" && stat.uid !== process.geteuid())) {
    throw new Error(`${label} 환경 파일은 현재 사용자만 읽을 수 있는 일반 파일이어야 합니다.`);
  }
  return filename;
}

// 데이터 폴더의 환경 파일을 읽는다. 이미 지정된 환경변수는 덮어쓰지 않는다.
function loadOwnerOnlyEnv(relativePath: string, label: string): boolean {
  const filename = ownerOnlyEnvFile(relativePath, label);
  if (filename) process.loadEnvFile(filename);
  return filename !== null;
}

// 감시 프로세스를 재구성하지 않고도 서버 전용 FCM 환경을 유지한다. 비밀 키 원문은 이 파일이 아닌
// GOOGLE_APPLICATION_CREDENTIALS가 가리키는 별도 owner-only JSON에 보관한다.
export function loadPrivateFcmEnv(): boolean {
  return loadOwnerOnlyEnv(path.join("secrets", "fcm.env"), "FCM");
}

// 접속 주소·신뢰 프록시 같은 서버 설정을 감시 프로세스를 새로 띄우지 않고 재시작만으로 바꾼다(#140).
export function loadServerEnv(): boolean {
  return loadOwnerOnlyEnv("server.env", "서버");
}

// 서버가 loadServerEnv 뒤에 볼 환경변수. 실행기의 환경변수를 바꾸면 파일을 고쳐도 옛 값이 새 서버에 이어지므로 값만 돌려준다.
export function serverEnv(): NodeJS.ProcessEnv {
  const filename = ownerOnlyEnvFile("server.env", "서버");
  return filename ? { ...parseEnv(fs.readFileSync(filename, "utf8")), ...process.env } : process.env;
}

// web-agent-manager 설치 경로(rootDir)에서 "/home/계정" 부분을 뽑아 설치 계정의 홈을 구한다. systemd 등으로
// root 권한으로 프로세스를 띄우는 배포가 흔해 os.homedir()(프로세스 실행 계정의 홈, 예: /root)은
// 실제 설치 계정의 홈과 다를 수 있어 신뢰할 수 없다 — 대신 코드가 실제로 놓인 경로에서 역산한다.
export function resolveHomeDir(rootDir: string): string {
  const match = rootDir.match(/^(\/home\/[^/]+)/);
  return match ? match[1] : os.homedir();
}

// 쉼표로 구분된 허용 루트를 절대 경로로 정규화한다. 미설정 시 특정 홈 디렉터리로 제한하지 않고
// 파일시스템 전체("/")를 기본 허용 루트로 삼는다 — 관리자만 프로젝트를 등록할 수 있으므로(requireAdmin)
// 홈 디렉터리 밖(예: /home/test처럼 다른 계정 폴더)도 매번 WEB_AGENT_MANAGER_ALLOWED_ROOTS를 설정하지 않고 바로
// 추가할 수 있어야 한다. 특정 경로로 좁히고 싶으면 WEB_AGENT_MANAGER_ALLOWED_ROOTS를 명시적으로 설정하면 된다.
// Windows에는 단일 "/" 루트가 없어("/"는 현재 드라이브만 뜻함) 존재하는 모든 드라이브 루트를 기본값으로 쓴다(#142).
export function parseAllowedRoots(value: string | undefined, platform: NodeJS.Platform = process.platform, driveExists: (root: string) => boolean = fs.existsSync): string[] {
  const roots = value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  if (roots.length) return roots.map((root) => path.resolve(root));
  if (platform !== "win32") return [path.resolve("/")];
  const drives = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `${letter}:\\`).filter((root) => driveExists(root));
  return drives.length ? drives : [path.resolve("/")];
}

// 쉼표로 구분된 프록시·네트워크 설정을 공백 없이 배열로 변환한다.
export function parseList(value: string | undefined): string[] {
  return value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
}

// 개인 PC인 Windows와 macOS에서는 그 PC의 Claude·Codex 앱에서 한 대화도 목록에 보인다(#142, #145).
export function showsExternalChatsByDefault(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

// 환경변수에서 애플리케이션 설정을 구성한다.
export function loadConfig(): AppConfig {
  const rootDir = process.cwd();
  const homeDir = resolveHomeDir(rootDir);
  const dataDir = path.resolve(readProductEnv("DATA_DIR") ?? path.join(rootDir, "data"));
  const projectsDir = path.resolve(readProductEnv("PROJECTS_DIR") ?? path.join(homeDir, "Projects"));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectsDir, { recursive: true });
  const port = Number.parseInt(readProductEnv("PORT") ?? "4317", 10);
  const host = readProductEnv("HOST") ?? "127.0.0.1";

  return {
    rootDir,
    dataDir,
    homeDir,
    projectsDir,
    host,
    port,
    publicUrl: readProductEnv("PUBLIC_URL") ?? `http://${host}:${port}`,
    allowedRoots: parseAllowedRoots(readProductEnv("ALLOWED_ROOTS")),
    trustedNetworks: parseList(readProductEnv("TRUSTED_NETWORKS")),
    trustedProxies: parseList(readProductEnv("TRUSTED_PROXIES")),
    sessionTtlHours: Number.parseInt(readProductEnv("SESSION_TTL_HOURS") ?? "168", 10),
    sessionIdleMinutes: Math.min(10_080, Math.max(5, Number.parseInt(readProductEnv("SESSION_IDLE_MINUTES") ?? "720", 10) || 720)),
    reauthenticationWindowMinutes: Math.min(60, Math.max(1, Number.parseInt(readProductEnv("REAUTH_WINDOW_MINUTES") ?? "15", 10) || 15)),
    allowInsecureHttp: readProductEnv("ALLOW_INSECURE_HTTP") === "1",
    runtimeEnabled: readProductEnv("DISABLE_RUNTIME") !== "1",
    updateCheckEnabled: readProductEnv("UPDATE_CHECK") ? readProductEnv("UPDATE_CHECK") !== "0" : readProductEnv("DISABLE_RUNTIME") !== "1",
    showExternalChats: readProductEnv("SHOW_EXTERNAL_CHATS") ? readProductEnv("SHOW_EXTERNAL_CHATS") === "1" : showsExternalChatsByDefault(),
    temporaryRoots: [...new Set([os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])])],
    codexAppServerOnly: readProductEnv("CODEX_APP_SERVER_ONLY") === "1",
    terminalBackend: readProductEnv("TERMINAL_BACKEND") === "direct" || (!readProductEnv("TERMINAL_BACKEND") && process.platform === "win32") ? "direct" : "tmux",
    taskLedgerEnabled: readProductEnv("TASK_LEDGER_V1") !== "0",
    codexAppServerShadowEnabled: readProductEnv("CODEX_APP_SERVER_SHADOW") === "1",
    codexInteractiveTransportCandidateEnabled: readProductEnv("CODEX_INTERACTIVE_TRANSPORT_CANDIDATE") === "1",
    codexInteractiveTransportCandidateCohort: readProductEnv("CODEX_INTERACTIVE_TRANSPORT_COHORT")?.trim() || undefined,
    codexInteractiveTransportMaxNewChats: Math.min(20, Math.max(0, Number.parseInt(readProductEnv("CODEX_INTERACTIVE_TRANSPORT_MAX_NEW_CHATS") ?? "0", 10) || 0)),
    sshExecutable: readProductEnv("SSH_EXECUTABLE") ? path.resolve(readProductEnv("SSH_EXECUTABLE")!) : undefined,
    slack: {
      botToken: process.env.SLACK_BOT_TOKEN,
      userToken: process.env.SLACK_USER_TOKEN,
      channelId: process.env.SLACK_CHANNEL_ID,
    },
    ntfy: {
      topic: process.env.NTFY_TOPIC,
      serverUrl: process.env.NTFY_SERVER_URL || "https://ntfy.sh",
    },
    fcm: {
      enabled: readProductEnv("FCM_ENABLED") === "1",
      projectId: readProductEnv("FCM_PROJECT_ID"),
    },
  };
}
