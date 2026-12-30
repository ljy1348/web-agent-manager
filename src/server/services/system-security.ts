import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { DEFAULT_TRUSTED_NETWORKS, isTrustedNetworkAddress } from "../core/network";
import { openToOthers } from "../core/owner-only";
import type { OpenPort } from "../../shared/host-services";
import type { SecurityCheckItem, SecurityCheckResult } from "../../shared/system-security";
import { joinTexts, phrase, plainText, type Message } from "../../shared/i18n";

const runFile = promisify(execFile);
const LOOPBACK = ["127.0.0.0/8", "::1/128"];
const LISTED = 12;

// 네트워크로 열려 있으면 위험한 서비스. open은 기본 설정에 비밀번호가 없는 것이다.
const RISKY_PORTS: Record<number, { name: string; open?: true }> = {
  21: { name: "FTP" }, 23: { name: "Telnet" }, 445: { name: phrase("윈도우 파일 공유") }, 1433: { name: "SQL Server" }, 2375: { name: phrase("도커 원격 제어"), open: true }, 3306: { name: "MySQL" }, 3389: { name: phrase("원격 데스크톱") },
  5432: { name: "PostgreSQL" }, 5900: { name: phrase("화면 공유(VNC)") }, 6379: { name: "Redis", open: true }, 9200: { name: "Elasticsearch", open: true }, 9229: { name: phrase("Node 디버거"), open: true },
  11211: { name: "Memcached", open: true }, 27017: { name: "MongoDB", open: true }, 33060: { name: "MySQL X" },
};

// 기본 포트가 아니어도 프로그램 이름으로 알아본다.
const RISKY_PROGRAMS: Array<[RegExp, { name: string; open?: true }]> = [[/^redis-server/, { name: "Redis", open: true }], [/^memcached/, { name: "Memcached", open: true }], [/^mongod/, { name: "MongoDB", open: true }], [/^(?:mysqld|mariadbd)/, { name: "MySQL" }], [/^postgres/, { name: "PostgreSQL" }], [/^dockerd/, { name: phrase("도커 원격 제어"), open: true }], [/^smbd/, { name: phrase("파일 공유") }], [/vnc/i, { name: phrase("화면 공유(VNC)") }]];

// 네트워크로 열면 위험한 서비스인지 포트 번호와 프로그램 이름으로 본다.
function riskyService(item: { port: number; process: string | null }): { name: string; open?: true } | undefined {
  return RISKY_PORTS[item.port] ?? RISKY_PROGRAMS.find(([pattern]) => pattern.test(item.process ?? ""))?.[1];
}

export interface Listener { address: string; port: number; process: string | null }
export interface Connection { port: number; remote: string }
export interface Sockets { listeners: Listener[]; connections: Connection[] }
export type CheckRun = (file: string, args: string[]) => Promise<string>;

// 점검용 명령을 창 없이 실행한다. 화면 언어에 따라 출력이 달라지지 않게 영어로 고정한다.
const defaultRun: CheckRun = async (file, args) => (await runFile(file, args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C", LANG: "C" } })).stdout;

// IPv4가 섞인 IPv6 표기와 인터페이스 이름을 떼어 주소를 견주기 쉽게 한다.
function plainAddress(address: string): string {
  return address.replace(/^\[|\]$/g, "").split("%", 1)[0].replace(/^::ffff:(?=\d+\.)/i, "");
}

// 이 컴퓨터 안에서만 접속할 수 있는 주소인지 본다.
function isLoopback(address: string): boolean {
  return isTrustedNetworkAddress(plainAddress(address), LOOPBACK);
}

// /proc/net/tcp의 16진수 주소를 읽는다. 4바이트씩 순서가 뒤집혀 있다.
function procAddress(hex: string): string {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) => (word.match(/../g) ?? []).reverse());
  if (bytes.length === 4) return bytes.map((byte) => parseInt(byte, 16)).join(".");
  if (/^0{20}ffff/i.test(bytes.join(""))) return bytes.slice(12).map((byte) => parseInt(byte, 16)).join(".");
  const groups = Array.from({ length: 8 }, (_, index) => parseInt(bytes[index * 2] + bytes[index * 2 + 1], 16).toString(16));
  return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1);
}

// Linux의 /proc/net/tcp·tcp6에서 접속을 받는 포트와 지금 이어진 접속을 읽는다.
export function parseProcTcp(text: string, processOf: (inode: string) => string | null = () => null): Sockets {
  const listeners: Listener[] = []; const connections: Connection[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (!/^\d+:$/.test(fields[0] ?? "") || fields.length < 10) continue;
    const [address, port] = fields[1].split(":"); const [remote] = fields[2].split(":");
    if (fields[3] === "0A") listeners.push({ address: procAddress(address), port: parseInt(port, 16), process: processOf(fields[9]) });
    else if (fields[3] === "01") connections.push({ port: parseInt(port, 16), remote: procAddress(remote) });
  }
  return { listeners, connections };
}

// 마지막 구분자 앞은 주소, 뒤는 포트로 나눈다(맥은 점, 윈도우는 쌍점을 쓴다).
function splitEndpoint(value: string, separator: "." | ":"): { address: string; port: number } {
  const at = value.lastIndexOf(separator);
  return { address: value.slice(0, at) === "*" ? "0.0.0.0" : plainAddress(value.slice(0, at)), port: Number(value.slice(at + 1)) };
}

// 맥의 netstat 출력을 읽는다. 다른 계정의 프로그램까지 나오지만 이름이 없어 lsof 결과로 채운다.
export function parseMacSockets(netstat: string, lsof: string): Sockets {
  const names = new Map<number, string>();
  for (const line of lsof.split("\n")) {
    const match = line.match(/^(\S+)\s+\d+\s.*:(\d+) \(LISTEN\)$/);
    if (match) names.set(Number(match[2]), match[1].replace(/\\x20/g, " "));
  }
  const listeners: Listener[] = []; const connections: Connection[] = [];
  for (const line of netstat.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (!/^tcp/.test(fields[0] ?? "")) continue;
    const local = splitEndpoint(fields[3], ".");
    if (fields[5] === "LISTEN") listeners.push({ ...local, process: names.get(local.port) ?? null });
    else if (fields[5] === "ESTABLISHED") connections.push({ port: local.port, remote: splitEndpoint(fields[4], ".").address });
  }
  return { listeners, connections };
}

// 윈도우의 netstat 출력을 읽는다. 상태 이름은 언어에 따라 달라 상대 포트가 0인지로 접속을 받는 포트를 가린다.
export function parseWindowsSockets(netstat: string, tasklist: string): Sockets {
  const names = new Map([...tasklist.matchAll(/^"([^"]+)","(\d+)"/gm)].map((match) => [match[2], match[1]]));
  const listeners: Listener[] = []; const connections: Connection[] = [];
  for (const line of netstat.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "TCP" || fields.length < 5) continue;
    const local = splitEndpoint(fields[1], ":"); const remote = splitEndpoint(fields[2], ":");
    if (remote.port === 0) listeners.push({ ...local, process: names.get(fields.at(-1)!) ?? null });
    else if (fields[3] === "ESTABLISHED") connections.push({ port: local.port, remote: remote.address });
  }
  return { listeners, connections };
}

// sshd 설정에서 실제로 쓰이는 값을 읽는다. 같은 항목은 먼저 적힌 것이 쓰이고, Include는 적힌 자리에 끼워 넣는다.
// Match 아래는 일부 사용자나 주소에만 쓰이므로 비밀번호 로그인을 켜는 것만 따로 알린다.
export function parseSshd(file: string, read: (pattern: string) => string[]): { password: boolean; conditional: boolean; root: string } {
  const values = new Map<string, string>(); let conditional = false;
  const visit = (text: string, inMatch: boolean, depth: number): void => {
    let matched = inMatch;
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*([A-Za-z]+)(?:\s+|\s*=\s*)(.*)$/);
      if (!match) continue;
      const name = match[1].toLowerCase(); const words = match[2].replace(/(?:^|\s)#.*$/, "").replace(/"/g, "").trim().split(/\s+/); const value = words[0].toLowerCase();
      if (name === "include") { if (depth < 16) for (const pattern of words) for (const inner of read(pattern)) visit(inner, matched, depth + 1); }
      else if (name === "match") matched = value !== "all";
      else if (!matched) { if (!values.has(name)) values.set(name, value); }
      else if (/^(?:passwordauthentication|kbdinteractiveauthentication|challengeresponseauthentication)$/.test(name) && value === "yes") conditional = true;
    }
  };
  for (const text of read(file)) visit(text, false, 0);
  // PAM을 쓰면 대화형 인증으로도 비밀번호를 물으므로 둘 다 꺼야 키로만 로그인한다.
  const interactive = values.get("kbdinteractiveauthentication") ?? values.get("challengeresponseauthentication");
  const password = values.get("passwordauthentication") !== "no" || interactive === "yes" || interactive === undefined && values.get("usepam") === "yes";
  return { password, conditional, root: values.get("permitrootlogin") ?? "prohibit-password" };
}

// ufw가 들어오는 접속을 기본으로 막는지 본다. 켜져 있어도 기본이 허용이면 막지 않는 것이다.
export function ufwBlocks(status: string): boolean {
  return /^Status: active/m.test(status) && /^Default: (?:deny|reject) \(incoming\)/m.test(status);
}

// nft 규칙이 들어오는 접속을 기본으로 막는지 본다. 조건 없이 모두 받는 줄이 있으면 막지 않는 것이다.
export function nftBlocks(rules: string): boolean {
  return [...rules.matchAll(/chain \S+ \{([^}]*hook input[^}]*)\}/g)].some(([, chain]) => /policy drop/.test(chain) && !/^\s*(?:counter packets \d+ bytes \d+ )?accept\s*$/m.test(chain));
}

// 화면이 고른 언어로 바꿀 수 있게 값이 낀 글은 틀과 값도 함께 담는다.
function item({ title, detail, fix, ...rest }: Omit<SecurityCheckItem, "title" | "detail" | "fix"> & { title: Message; detail?: Message; fix?: Message }): SecurityCheckItem {
  const result: SecurityCheckItem = { ...rest, title: plainText(title) };
  if (typeof title !== "string") result.titleText = title;
  if (detail) { result.detail = plainText(detail); if (typeof detail !== "string") result.detailText = detail; }
  if (fix) { result.fix = plainText(fix); if (typeof fix !== "string") result.fixText = fix; }
  return result;
}

const listed = (items: Message[]): Message => joinTexts([...items.slice(0, LISTED), ...(items.length > LISTED ? [phrase("외 {count}개", { count: items.length - LISTED })] : [])], "\n");

// 네트워크에 열린 포트를 위험한 정도로 나눠 알린다.
export function portItems(sockets: Sockets, ownPort: number, container: boolean): SecurityCheckItem[] {
  const open = [...new Map(sockets.listeners.filter((item) => !isLoopback(item.address)).sort((a, b) => a.port - b.port).map((item) => [item.port, item])).values()];
  const label = (listener: Listener): Message => joinTexts([riskyService(listener) ? joinTexts([String(listener.port), riskyService(listener)!.name]) : String(listener.port), ...(listener.process ? [listener.process] : []), ...(listener.port === ownPort ? [phrase("이 WAM")] : [])], " · ");
  const note = container ? [phrase("컨테이너 안에서 본 것이라, 밖에서도 접속되는지는 도커의 포트 설정에 달려 있습니다.")] : [];
  const risky = open.filter((item) => riskyService(item) && item.port !== ownPort); const rest = open.filter((item) => !risky.includes(item));
  const items: SecurityCheckItem[] = [];
  if (risky.length) items.push(item({ id: "risky-ports", group: "network", level: risky.some((item) => riskyService(item)!.open) ? "danger" : "warn", title: phrase("같은 네트워크에서 접속할 수 있는 위험한 서비스 {count}개", { count: risky.length }), detail: joinTexts([listed(risky.map(label)), ...note], "\n"), fix: phrase("쓰지 않으면 끄고, 이 컴퓨터에서만 쓰면 127.0.0.1에서만 접속을 받게 바꾸세요.") }));
  else items.push(item({ id: "risky-ports", group: "network", level: "ok", title: phrase("데이터베이스·원격 제어 포트가 네트워크에 열려 있지 않습니다") }));
  if (rest.length) items.push(item({ id: "open-ports", group: "network", level: "info", title: phrase("네트워크에 열린 그 밖의 포트 {count}개", { count: rest.length }), detail: joinTexts([listed(rest.map(label)), ...note], "\n"), fix: phrase("모르는 프로그램이 있는지 확인하세요.") }));
  return items;
}

// 지금 내부망의 다른 기기에서 이 컴퓨터로 들어와 있는 접속을 알린다.
export function connectionItem(sockets: Sockets): SecurityCheckItem {
  const ports = new Set(sockets.listeners.filter((item) => !isLoopback(item.address)).map((item) => item.port)); const byRemote = new Map<string, Set<number>>();
  for (const { port, remote } of sockets.connections) {
    if (!ports.has(port) || isLoopback(remote) || !isTrustedNetworkAddress(remote, DEFAULT_TRUSTED_NETWORKS)) continue;
    byRemote.set(remote, (byRemote.get(remote) ?? new Set()).add(port));
  }
  if (!byRemote.size) return item({ id: "connections", group: "network", level: "ok", title: phrase("지금 내부망에서 들어와 있는 접속이 없습니다") });
  return item({ id: "connections", group: "network", level: "info", title: phrase("지금 내부망의 주소 {count}곳에서 들어와 있습니다", { count: byRemote.size }), detail: listed([...byRemote].map(([remote, used]) => phrase("{remote} → {ports}번 포트", { remote, ports: [...used].sort((a, b) => a - b).join(", ") }))), fix: phrase("모르는 주소면 그 기기를 확인하세요. 프록시나 도커의 주소일 수도 있습니다.") });
}

// SSH 기록에서 내부망 주소가 틀린 로그인 시도를 주소별로 센다.
export function sshFailureItem(log: string): SecurityCheckItem {
  const counts = new Map<string, number>(); let outside = 0;
  for (const match of log.matchAll(/(?:Failed (?:password|publickey|none|keyboard-interactive\/pam) for|Invalid user) .*?from (\S+)(?: port \d+|$)/gm)) {
    // 없는 계정으로 시도하면 "Invalid user"와 "Failed … for invalid user" 두 줄이 남아 하나만 센다.
    if (/^Failed .* for invalid user /.test(match[0])) continue;
    if (isTrustedNetworkAddress(plainAddress(match[1]), DEFAULT_TRUSTED_NETWORKS)) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1); else outside += 1;
  }
  const tail = outside ? [phrase("외부 주소에서 온 실패는 {count}번입니다.", { count: outside })] : []; const rows = [...counts].sort((a, b) => b[1] - a[1]);
  if (!rows.length) return item({ id: "ssh-logins", group: "network", level: "ok", title: phrase("지난 7일 동안 내부망에서 실패한 SSH 로그인이 없습니다"), detail: tail[0] });
  return item({ id: "ssh-logins", group: "network", level: rows.some(([, count]) => count >= 5) ? "warn" : "info", title: phrase("지난 7일 동안 내부망에서 SSH 로그인 실패 {count}번", { count: rows.reduce((sum, [, count]) => sum + count, 0) }),
    detail: joinTexts([listed(rows.map(([ip, count]) => phrase("{address} · {count}번", { address: ip, count }))), ...tail], "\n"), fix: phrase("본인이 틀린 것이 아니면 그 기기를 확인하고, SSH는 키로만 로그인하게 바꾸세요.") });
}

// 이 WAM에 들어온 로그인 시도 가운데 내부 주소에서 온 실패를 주소별로 센다.
export function loginItem(database: AppDatabase): SecurityCheckItem {
  const rows = database.prepare(`SELECT COALESCE(json_extract(details, '$.clientIp'), json_extract(details, '$.ip')) AS ip, COUNT(*) AS count, MAX(created_at) AS last FROM audit_logs
    WHERE action IN ('auth.login.failed', 'auth.login.rate_limited', 'auth.one_time_login.failed', 'auth.one_time_login.rate_limited') AND created_at >= datetime('now', '-7 days') AND json_valid(details) GROUP BY 1 ORDER BY 2 DESC`).all() as Array<{ ip: string | null; count: number; last: string }>;
  const inside = rows.filter((row) => row.ip && isTrustedNetworkAddress(row.ip, DEFAULT_TRUSTED_NETWORKS)); const outside = rows.filter((row) => !inside.includes(row)).reduce((sum, row) => sum + row.count, 0);
  const tail = outside ? [phrase("외부 주소로 기록된 실패는 {count}번입니다. 프록시를 거친 접속은 접속한 쪽이 보낸 주소라 정확하지 않을 수 있습니다.", { count: outside })] : [];
  if (!inside.length) return item({ id: "logins", group: "network", level: outside ? "info" : "ok", title: phrase("지난 7일 동안 내부망에서 실패한 WAM 로그인이 없습니다"), detail: tail[0] });
  return item({ id: "logins", group: "network", level: inside.some((row) => row.count >= 5) ? "warn" : "info", title: phrase("지난 7일 동안 내부망에서 WAM 로그인 실패 {count}번", { count: inside.reduce((sum, row) => sum + row.count, 0) }),
    detail: joinTexts([listed(inside.map((row) => phrase("{address} · {count}번 · 마지막 {time} UTC", { address: row.ip!, count: row.count, time: row.last }))), ...tail], "\n"), fix: phrase("본인이 틀린 것이 아니면 그 기기를 확인하고 WAM 비밀번호를 바꾸세요.") });
}

// 내부망이라는 이유만으로 어디까지 할 수 있는지 알린다.
export function trustItem(database: AppDatabase, config: Pick<AppConfig, "host" | "trustedNetworks"> & { publicUrl?: string }): SecurityCheckItem {
  // 이 컴퓨터에서만 받아도 공개 주소가 따로 있으면 프록시를 거쳐 밖에서 들어온다.
  const local = (host: string): boolean => host === "localhost" || isLoopback(host); let address = "localhost";
  try { address = new URL(config.publicUrl ?? "http://localhost").hostname; } catch { address = "?"; }
  if (local(config.host) && local(address)) return item({ id: "trust", group: "network", level: "ok", title: phrase("WAM은 이 컴퓨터에서만 접속할 수 있습니다") });
  const { count } = database.prepare("SELECT COUNT(*) AS count FROM users u LEFT JOIN user_mfa m ON m.user_id = u.id AND m.enabled_at IS NOT NULL WHERE u.role = 'admin' AND u.temporary_expires_at IS NULL AND m.user_id IS NULL").get() as { count: number };
  const wide = !config.trustedNetworks?.length; const range = wide ? phrase("사설 주소 전체(공유기, 회사망, 테일스케일)") : listed(config.trustedNetworks!);
  if (!wide && !count) return item({ id: "trust", group: "network", level: "ok", title: phrase("믿는 내부망을 좁혀 두었고 관리자 모두 2단계 인증을 씁니다"), detail: range });
  return item({ id: "trust", group: "network", level: count ? "warn" : "info", title: count ? phrase("2단계 인증이 없는 관리자 {count}명은 내부망에서 비밀번호만으로 모든 설정을 바꿀 수 있습니다", { count }) : phrase("사설 주소 전체를 내부망으로 믿습니다"),
    detail: phrase("내부망으로 믿는 주소: {range}", { range: typeof range === "string" ? { text: range } : range }), fix: joinTexts([...(count ? [phrase("설정의 2단계 인증을 켜세요.")] : []), ...(wide ? [phrase("WEB_AGENT_MANAGER_TRUSTED_NETWORKS에 실제로 쓰는 주소만 적으면 범위가 좁아집니다.")] : [])]) });
}

// 비밀이 든 파일을 다른 계정이 읽을 수 있는지 권한만 본다. 내용은 열지 않는다.
export function secretFileItem(config: Pick<AppConfig, "homeDir" | "dataDir" | "rootDir">, platform = process.platform, passable = (folder: string): boolean => (fs.statSync(folder).mode & 0o011) !== 0): SecurityCheckItem {
  if (platform === "win32") return item({ id: "files", group: "computer", level: "unknown", title: phrase("비밀 파일의 권한은 윈도우에서 확인하지 못합니다"), fix: phrase("비밀 파일은 사용자 폴더 안에 두세요.") });
  const candidates = [path.join(config.rootDir, ".env"),
    ...[".claude/.credentials.json", ".codex/auth.json", ".grok/auth.json", ".gemini/antigravity-cli/antigravity-oauth-token", ".aws/credentials", ".netrc", ".config/gh/hosts.yml"].map((name) => path.join(config.homeDir, name))];
  // 데이터 폴더의 DB와 서명 키는 이름을 하나씩 적지 않고 모양으로 찾아, 새로 생긴 것도 빠지지 않게 한다.
  try { candidates.push(...fs.readdirSync(config.dataDir).filter((name) => /\.sqlite(?:-wal)?$|(?:-secret|-token|\.key)$/.test(name)).map((name) => path.join(config.dataDir, name))); } catch { /* 없는 폴더 */ }
  for (const folder of [path.join(config.homeDir, ".ssh"), path.join(config.dataDir, "secrets")]) {
    try { candidates.push(...fs.readdirSync(folder).filter((name) => !/\.pub$|^(?:known_hosts|authorized_keys|config)/.test(name)).map((name) => path.join(folder, name))); } catch { /* 없는 폴더 */ }
  }
  // 위 폴더 중 하나라도 다른 계정이 지나갈 수 없으면 파일도 읽을 수 없다.
  const reachable = (file: string): boolean => {
    for (let folder = path.dirname(fs.realpathSync(file)); ; folder = path.dirname(folder)) {
      if (!passable(folder)) return false;
      if (folder === path.dirname(folder)) return true;
    }
  };
  const open = candidates.filter((file) => { try { const stat = fs.statSync(file); return stat.isFile() && openToOthers(stat, platform) && reachable(file); } catch { return false; } });
  if (!open.length) return item({ id: "files", group: "computer", level: "ok", title: phrase("비밀 파일을 다른 계정이 읽을 수 없습니다") });
  return item({ id: "files", group: "computer", level: "warn", title: phrase("다른 계정이 접근할 수 있는 비밀 파일 {count}개", { count: open.length }), detail: listed(open), fix: phrase("파일마다 권한을 600으로 바꾸세요(chmod 600).") });
}

const unknown = (id: string, title: string, fix?: string): SecurityCheckItem => (item({ id, group: "computer", level: "unknown", title, fix }));

// WAM이 도는 컴퓨터의 설정을 읽기만 해서 점검한다(#269). 다른 기기에는 접속하지 않고, 확인하지 못한 것은 문제없다고 하지 않는다.
export class SystemSecurityService {
  private running: Promise<SecurityCheckResult> | null = null;

  constructor(private readonly database: AppDatabase, private readonly config: AppConfig, private readonly run: CheckRun = defaultRun, private readonly platform: NodeJS.Platform = process.platform) {}

  // 여러 화면이 함께 눌러도 한 번만 점검한다.
  check(): Promise<SecurityCheckResult> {
    return this.running ??= this.collect().finally(() => { this.running = null; });
  }

  private async collect(): Promise<SecurityCheckResult> {
    const container = this.platform === "linux" && (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv"));
    const sockets = await this.sockets().catch(() => null);
    const network = sockets ? [...portItems(sockets, this.config.port, container), connectionItem(sockets)] : [{ ...unknown("risky-ports", phrase("열린 포트를 확인하지 못했습니다")), group: "network" as const }];
    const items = [...network, loginItem(this.database), trustItem(this.database, this.config), await this.sshLogins(sockets), await this.firewall(container), this.ssh(sockets), await this.updates(), ...this.privileges(container), secretFileItem(this.config, this.platform)];
    return { checkedAt: new Date().toISOString(), platform: this.platform, container, items: items.flatMap((item) => item ?? []) };
  }

  // 접속을 받는 포트를 번호마다 하나씩 준다. 밖에서도 들어올 수 있는 주소가 하나라도 있으면 outside다(#276).
  async openPorts(): Promise<OpenPort[]> {
    const ports = new Map<number, OpenPort>();
    for (const { address, port, process } of (await this.sockets()).listeners) {
      const known = ports.get(port);
      ports.set(port, { port, process: known?.process ?? process, outside: known?.outside === true || !isLoopback(address) });
    }
    return [...ports.values()].sort((a, b) => a.port - b.port);
  }

  // 운영체제마다 다른 방법으로 포트와 접속을 읽는다.
  private async sockets(): Promise<Sockets> {
    if (this.platform === "darwin") {
      const [netstat, lsof] = await Promise.all([this.run("/usr/sbin/netstat", ["-an", "-p", "tcp"]), this.run("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]).catch(() => "")]);
      return parseMacSockets(netstat, lsof);
    }
    if (this.platform === "win32") {
      const system = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
      const [netstat, tasklist] = await Promise.all([this.run(path.win32.join(system, "netstat.exe"), ["-ano"]), this.run(path.win32.join(system, "tasklist.exe"), ["/fo", "csv", "/nh"]).catch(() => "")]);
      return parseWindowsSockets(netstat, tasklist);
    }
    const owners = this.linuxSocketOwners();
    return parseProcTcp(["tcp", "tcp6"].map((name) => { try { return fs.readFileSync(`/proc/net/${name}`, "utf8"); } catch (error) { if (name === "tcp") throw error; return ""; } }).join("\n"), (inode) => owners.get(inode) ?? null);
  }

  // 소켓 번호로 프로그램 이름을 찾는다. 다른 계정의 프로그램은 읽을 수 없어 이름 없이 남는다.
  private linuxSocketOwners(): Map<string, string> {
    const owners = new Map<string, string>();
    for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        const name = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
          try { const inode = fs.readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1]; if (inode) owners.set(inode, name); } catch { /* 그 사이 닫힌 파일 */ }
        }
      } catch { /* 끝났거나 볼 수 없는 프로그램 */ }
    }
    return owners;
  }

  private async firewall(container: boolean): Promise<SecurityCheckItem> {
    const on = item({ id: "firewall", group: "computer" as const, level: "ok" as const, title: phrase("방화벽이 켜져 있습니다") });
    const off = (detail?: Message): SecurityCheckItem => (item({ id: "firewall", group: "computer", level: "warn", title: phrase("방화벽이 꺼져 있습니다"), detail, fix: phrase("운영체제의 방화벽을 켜고 필요한 포트만 허용하세요.") }));
    if (container) return unknown("firewall", phrase("컨테이너 안이라 실제 서버의 방화벽은 볼 수 없습니다"), phrase("서버에서 직접 확인하세요. 도커가 연 포트는 ufw 규칙을 거치지 않을 수 있습니다."));
    try {
      if (this.platform === "darwin") return /State = [12]/.test(await this.run("/usr/libexec/ApplicationFirewall/socketfilterfw", ["--getglobalstate"])) ? on : off();
      if (this.platform === "win32") {
        const reg = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe"); const closed: string[] = [];
        for (const [profile, name] of [["DomainProfile", phrase("회사 도메인")], ["StandardProfile", phrase("개인 네트워크")], ["PublicProfile", phrase("공용 네트워크")]]) {
          const value = (await this.run(reg, ["query", `HKLM\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\${profile}`, "/v", "EnableFirewall"])).match(/REG_DWORD\s+0x(\d+)/i)?.[1];
          if (value === undefined) throw new Error("방화벽 값을 찾지 못했습니다.");
          if (Number(value) === 0) closed.push(name);
        }
        return closed.length ? off(phrase("꺼진 곳: {names}", { names: joinTexts(closed, ", ") })) : on;
      }
      if (ufwBlocks(await this.run("ufw", ["status", "verbose"]).catch(() => ""))) return on;
      if (/^running/m.test(await this.run("firewall-cmd", ["--state"]).catch(() => "")) && !/^trusted/m.test(await this.run("firewall-cmd", ["--get-default-zone"]).catch(() => "trusted"))) return on;
      return nftBlocks(await this.run("nft", ["list", "ruleset"])) ? on : off(phrase("들어오는 접속을 기본으로 막는 규칙을 찾지 못했습니다."));
    } catch { return unknown("firewall", phrase("방화벽 상태를 확인하지 못했습니다"), phrase("관리자 권한이 필요할 수 있습니다.")); }
  }

  private sshListener(sockets: Sockets | null): Listener | undefined {
    return sockets?.listeners.find((item) => !isLoopback(item.address) && (item.port === 22 || /^sshd/.test(item.process ?? "")));
  }

  // SSH가 네트워크에 열려 있으면 지난 7일의 로그인 실패를 본다. 권한이 없으면 빈 기록이 나오므로 실패가 없다고 하지 않는다.
  private async sshLogins(sockets: Sockets | null): Promise<SecurityCheckItem | null> {
    if (!this.sshListener(sockets)) return null;
    const missing = { ...unknown("ssh-logins", phrase("SSH 로그인 실패 기록을 확인하지 못했습니다")), group: "network" as const };
    if (this.platform !== "linux") return missing;
    const log = await this.run("journalctl", ["-q", "--no-pager", "-o", "cat", "--since", "-7 days", "-n", "20000", "-t", "sshd", "-t", "sshd-session"]).catch(() => "");
    return log.trim() ? sshFailureItem(log) : missing;
  }

  // SSH가 네트워크에 열려 있을 때만 로그인 방식을 본다.
  private ssh(sockets: Sockets | null): SecurityCheckItem | null {
    const listening = this.sshListener(sockets);
    if (!listening) return null;
    const root = this.platform === "win32" ? path.join(process.env.ProgramData || "C:\\ProgramData", "ssh") : "/etc/ssh";
    try {
      // Include는 파일 이름에만 `*`를 쓰는 것이 보통이라 그것만 펼친다. 읽지 못하면 아래에서 확인하지 못했다고 알린다.
      const read = (pattern: string): string[] => {
        const file = path.resolve(root, pattern.replace(/^__PROGRAMDATA__/i, process.env.ProgramData || "C:\\ProgramData")); const folder = path.dirname(file); const name = path.basename(file);
        if (!/[*?[]/.test(name)) return fs.existsSync(file) || file === path.join(root, "sshd_config") ? [fs.readFileSync(file, "utf8")] : [];
        const wanted = new RegExp(`^${name.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
        return fs.existsSync(folder) ? fs.readdirSync(folder).filter((item) => wanted.test(item)).sort().map((item) => fs.readFileSync(path.join(folder, item), "utf8")) : [];
      };
      const { password, conditional, root: rootLogin } = parseSshd("sshd_config", read);
      if (!password && conditional) return item({ id: "ssh", group: "computer", level: "warn", title: phrase("일부 사용자나 주소는 SSH에 비밀번호로 로그인할 수 있습니다"), detail: phrase("{port}번 포트", { port: listening.port }), fix: phrase("sshd_config의 Match 아래에서 PasswordAuthentication yes가 필요한지 확인하세요.") });
      if (!password && rootLogin !== "yes") return item({ id: "ssh", group: "computer", level: "ok", title: phrase("SSH는 키로만 로그인할 수 있습니다") });
      return item({ id: "ssh", group: "computer", level: "warn", title: password ? phrase("SSH에 비밀번호로 로그인할 수 있습니다") : phrase("SSH에 root로 바로 로그인할 수 있습니다"), detail: password && rootLogin === "yes" ? phrase("{port}번 포트, root도 비밀번호로 로그인할 수 있습니다.", { port: listening.port }) : phrase("{port}번 포트", { port: listening.port }), fix: phrase("키 로그인이 되는지 먼저 확인한 뒤 PasswordAuthentication no, KbdInteractiveAuthentication no, PermitRootLogin no로 바꾸세요.") });
    } catch { return unknown("ssh", phrase("SSH가 열려 있지만 설정을 읽지 못했습니다")); }
  }

  private async updates(): Promise<SecurityCheckItem> {
    try {
      if (this.platform === "darwin") {
        const count = Number((await this.run("/usr/bin/defaults", ["read", "/Library/Preferences/com.apple.SoftwareUpdate", "LastUpdatesAvailable"])).trim());
        if (!Number.isInteger(count)) throw new Error("업데이트 수를 읽지 못했습니다.");
        return count ? item({ id: "updates", group: "computer", level: "warn", title: phrase("설치하지 않은 macOS 업데이트 {count}개", { count }), fix: phrase("시스템 설정 → 일반 → 소프트웨어 업데이트에서 설치하세요.") }) : item({ id: "updates", group: "computer", level: "ok", title: phrase("밀린 macOS 업데이트가 없습니다") });
      }
      if (this.platform === "win32") return unknown("updates", phrase("윈도우 업데이트는 확인하지 못합니다"), phrase("설정 → Windows 업데이트에서 확인하세요."));
      const security = (await this.run("apt", ["list", "--upgradable"])).split("\n").filter((line) => /^\S+\/\S*-security/.test(line));
      const age = Math.floor((Date.now() - Math.max(0, ...fs.readdirSync("/var/lib/apt/lists").filter((name) => /_(?:In)?Release$/.test(name)).map((name) => fs.statSync(path.join("/var/lib/apt/lists", name)).mtimeMs))) / 86_400_000);
      const stale = age > 7;
      if (!security.length) return stale ? unknown("updates", phrase("업데이트 목록이 오래돼 밀린 보안 업데이트를 알 수 없습니다"), phrase("sudo apt update를 실행한 뒤 다시 점검하세요.")) : item({ id: "updates", group: "computer", level: "ok", title: phrase("밀린 보안 업데이트가 없습니다") });
      return item({ id: "updates", group: "computer", level: "warn", title: phrase("설치하지 않은 보안 업데이트 {count}개", { count: security.length }), detail: joinTexts([listed(security.map((line) => line.split("/", 1)[0])), ...(stale ? [phrase("업데이트 목록이 오래돼 실제로는 더 많을 수 있습니다.")] : [])], "\n"), fix: phrase("sudo apt update && sudo apt upgrade로 설치하세요. 컨테이너라면 이미지를 새로 만드세요.") });
    } catch { return unknown("updates", phrase("밀린 업데이트를 확인하지 못했습니다")); }
  }

  private privileges(container: boolean): SecurityCheckItem[] {
    const items: SecurityCheckItem[] = [];
    if (this.platform !== "win32") items.push(process.getuid?.() === 0
      ? item({ id: "root", group: "computer", level: "warn", title: phrase("WAM과 에이전트가 관리자(root) 권한으로 돌고 있습니다"), detail: container ? phrase("뚫리면 컨테이너 전체를 바꿀 수 있습니다.") : phrase("뚫리면 컴퓨터 전체를 바꿀 수 있습니다."), fix: phrase("일반 계정을 만들어 그 계정으로 실행하세요.") })
      : item({ id: "root", group: "computer", level: "ok", title: phrase("WAM이 일반 계정으로 돌고 있습니다") }));
    try {
      const socket = fs.statSync("/var/run/docker.sock");
      if (this.platform === "linux" && (container || socket.mode & 0o006)) items.push(item({ id: "docker", group: "computer", level: "danger", title: container ? phrase("컨테이너 안에서 도커를 조종할 수 있습니다") : phrase("모든 계정이 도커를 조종할 수 있습니다"), detail: phrase("도커를 조종하면 서버의 관리자 권한을 가진 것과 같습니다."), fix: container ? phrase("컨테이너에 /var/run/docker.sock을 넘기지 마세요.") : phrase("/var/run/docker.sock의 권한을 660으로 되돌리세요.") }));
      // 도커 그룹에 든 계정도 관리자 권한을 가진 것과 같다. 이미 root면 위에서 알렸다.
      else if (process.getuid?.() !== 0) { fs.accessSync("/var/run/docker.sock", fs.constants.R_OK | fs.constants.W_OK); items.push(item({ id: "docker", group: "computer", level: "warn", title: phrase("WAM과 에이전트가 도커를 조종할 수 있습니다"), detail: phrase("도커를 조종하면 이 컴퓨터의 관리자 권한을 가진 것과 같습니다."), fix: phrase("도커가 필요 없으면 이 계정을 docker 그룹에서 빼세요.") })); }
    } catch { /* 도커가 없거나 조종할 수 없다. */ }
    return items;
  }
}
