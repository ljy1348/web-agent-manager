import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { SystemSecurityService, connectionItem, loginItem, nftBlocks, parseMacSockets, parseProcTcp, parseSshd, parseWindowsSockets, portItems, secretFileItem, sshFailureItem, trustItem, ufwBlocks, type CheckRun } from "../src/server/services/system-security";
import { WINDOWS } from "./support/platform";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function setup(values: Partial<AppConfig> = {}): { database: AppDatabase; config: AppConfig; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-security-check-"));
  const config = { dataDir: path.join(root, "data"), homeDir: path.join(root, "home"), rootDir: path.join(root, "app"), port: 14003, host: "0.0.0.0", ...values } as AppConfig;
  for (const folder of [config.dataDir, config.homeDir, config.rootDir]) fs.mkdirSync(folder, { recursive: true });
  const database = openDatabase(config);
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, config, root };
}

const row = (local: string, remote: string, state: string, inode = "0"): string => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000 100 0 0 10 0`;

describe("서버 보안 점검 (#269)", () => {
  it("Linux·macOS·윈도우의 출력에서 열린 포트와 접속을 읽는다", () => {
    const linux = parseProcTcp(["  sl  local_address rem_address   st", row("00000000:0CEA", "00000000:0000", "0A", "77"), row("0100007F:18EB", "00000000:0000", "0A"), row("0201A8C0:36B3", "0901A8C0:D431", "01"),
      row("00000000000000000000000000000000:0016", "00000000000000000000000000000000:0000", "0A"), row("0000000000000000FFFF00000201A8C0:0016", "0000000000000000FFFF00000A00000A:D431", "01"), row("B80D0120000000000000000001000000:0050", "00000000000000000000000000000000:0000", "0A")].join("\n"), (inode) => inode === "77" ? "mysqld" : null);
    expect(linux.listeners).toEqual([{ address: "0.0.0.0", port: 3306, process: "mysqld" }, { address: "127.0.0.1", port: 6379, process: null }, { address: "::", port: 22, process: null }, { address: "2001:db8::1", port: 80, process: null }]);
    expect(linux.connections).toEqual([{ port: 14003, remote: "192.168.1.9" }, { port: 22, remote: "10.0.0.10" }]);

    const mac = parseMacSockets(["Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)", "tcp46      0      0  *.14003                *.*                    LISTEN", "tcp4       0      0  127.0.0.1.6379         *.*                    LISTEN", "tcp6       0      0  fe80::1%lo0.5900       *.*                    LISTEN", "tcp4       0      0  192.168.0.64.14003     192.168.0.7.51000      ESTABLISHED"].join("\n"),
      "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nweb\\x20agent 501 me 23u IPv6 0x1 0t0 TCP *:14003 (LISTEN)");
    expect(mac).toEqual({ listeners: [{ address: "0.0.0.0", port: 14003, process: "web agent" }, { address: "127.0.0.1", port: 6379, process: null }, { address: "fe80::1", port: 5900, process: null }], connections: [{ port: 14003, remote: "192.168.0.7" }] });

    // 상태 이름은 화면 언어에 따라 달라진다.
    const windows = parseWindowsSockets(["  프로토콜  로컬 주소  외부 주소  상태  PID", "  TCP    0.0.0.0:3389    0.0.0.0:0    수신 대기    1204", "  TCP    [::1]:9229    [::]:0    LISTENING    99", "  TCP    192.168.0.5:3389    192.168.0.9:52100    ESTABLISHED    1204", "  UDP    0.0.0.0:53    *:*    1204"].join("\r\n"), '"svchost.exe","1204","Services","0","10 K"\r\n');
    expect(windows).toEqual({ listeners: [{ address: "0.0.0.0", port: 3389, process: "svchost.exe" }, { address: "::1", port: 9229, process: null }], connections: [{ port: 3389, remote: "192.168.0.9" }] });
  });

  it("밖에서 접속할 수 있는 위험한 포트만 알리고, 비밀번호가 없는 서비스는 더 심하게 본다", () => {
    const listener = (port: number, address = "0.0.0.0") => ({ address, port, process: null });
    expect(portItems({ listeners: [listener(6379, "127.0.0.1"), listener(6379, "::1"), listener(14003)], connections: [] }, 14003, false)).toMatchObject([{ id: "risky-ports", level: "ok" }, { id: "open-ports", level: "info", detail: "14003 · 이 WAM" }]);
    expect(portItems({ listeners: [listener(3306), listener(3306, "::")], connections: [] }, 14003, false)).toMatchObject([{ level: "warn", title: expect.stringContaining("1개"), detail: "3306 MySQL" }]);
    expect(portItems({ listeners: [{ ...listener(6380), process: "redis-server" }], connections: [] }, 14003, false)[0]).toMatchObject({ level: "danger", detail: "6380 Redis · redis-server" });
    expect(portItems({ listeners: [listener(3306), listener(6379, "192.168.0.2")], connections: [] }, 14003, true)[0]).toMatchObject({ level: "danger", detail: expect.stringContaining("컨테이너 안에서") });
  });

  it("내부망의 다른 기기에서 들어온 접속과 로그인 실패만 주소별로 센다", () => {
    const listeners = [{ address: "0.0.0.0", port: 14003, process: null }];
    // 이 컴퓨터가 밖으로 나간 접속(받는 포트가 아님), 자기 자신, 외부 주소는 넣지 않는다.
    expect(connectionItem({ listeners, connections: [{ port: 14003, remote: "192.168.0.9" }, { port: 14003, remote: "::ffff:192.168.0.9" }, { port: 51000, remote: "192.168.0.10" }, { port: 14003, remote: "127.0.0.1" }, { port: 14003, remote: "8.8.8.8" }].map((item) => ({ ...item, remote: item.remote.replace("::ffff:", "") })) }))
      .toMatchObject({ level: "info", title: expect.stringContaining("1곳"), detail: "192.168.0.9 → 14003번 포트" });
    const { database } = setup();
    const add = database.prepare("INSERT INTO audit_logs(action, target_type, details, created_at) VALUES (?, 'user', ?, datetime('now', ?))");
    expect(loginItem(database).level).toBe("ok");
    add.run("auth.login.failed", JSON.stringify({ ip: "172.17.0.1", clientIp: "192.168.0.9" }), "-1 day"); add.run("auth.login.failed", JSON.stringify({ ip: "172.17.0.1", clientIp: "8.8.8.8" }), "-1 day");
    add.run("auth.login.failed", JSON.stringify({ ip: "192.168.0.9" }), "-8 days"); add.run("auth.login", JSON.stringify({ ip: "192.168.0.9" }), "-1 day");
    expect(loginItem(database)).toMatchObject({ level: "info", title: expect.stringContaining("실패 1번"), detail: expect.stringMatching(/^192\.168\.0\.9 · 1번.*\n외부 주소로 기록된 실패는 1번/) });
    for (let index = 0; index < 4; index += 1) add.run("auth.one_time_login.failed", JSON.stringify({ ip: "192.168.0.9" }), "-1 hour");
    expect(loginItem(database).level).toBe("warn");
  });

  it("SSH 실패는 같은 시도를 두 번 세지 않고 내부망과 외부를 나눈다", () => {
    const log = ["Invalid user admin from 192.168.0.9 port 1", "Failed password for invalid user admin from 192.168.0.9 port 1 ssh2", "Failed password for root from 192.168.0.9 port 2 ssh2", "Failed password for root from 8.8.8.8 port 2 ssh2", "Accepted publickey for me from 192.168.0.7 port 3 ssh2"].join("\n");
    expect(sshFailureItem(log)).toMatchObject({ level: "info", title: expect.stringContaining("실패 2번"), detail: "192.168.0.9 · 2번\n외부 주소에서 온 실패는 1번입니다." });
    expect(sshFailureItem("Accepted publickey for me from 192.168.0.7 port 3 ssh2")).toMatchObject({ level: "ok" });
  });

  it("내부망이라는 이유로 할 수 있는 일을 2단계 인증과 허용 범위로 판단한다", () => {
    const { database } = setup();
    const id = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('boss', 'x', 'admin')").run().lastInsertRowid);
    // 임시 계정은 곧 사라지고 민감한 설정을 바꿀 수 없어 세지 않는다.
    database.prepare("INSERT INTO users(username, password_hash, role, temporary_expires_at) VALUES ('temp', 'x', 'admin', '2099-01-01')").run();
    expect(trustItem(database, { host: "127.0.0.1" })).toMatchObject({ level: "ok" });
    // 프록시나 터널로 공개한 주소가 있으면 이 컴퓨터에서만 접속하는 것이 아니다.
    expect(trustItem(database, { host: "127.0.0.1", publicUrl: "https://wam.example.com" })).toMatchObject({ level: "warn" });
    expect(trustItem(database, { host: "0.0.0.0" })).toMatchObject({ level: "warn", title: expect.stringContaining("관리자 1명"), fix: expect.stringContaining("TRUSTED_NETWORKS") });
    expect(trustItem(database, { host: "0.0.0.0", trustedNetworks: ["192.168.0.0/24"] })).toMatchObject({ level: "warn", detail: expect.stringContaining("192.168.0.0/24") });
    database.prepare("INSERT INTO user_mfa(user_id, encrypted_secret, nonce, auth_tag, enabled_at) VALUES (?, 'x', 'x', 'x', '2026-01-01')").run(id);
    expect(trustItem(database, { host: "0.0.0.0" })).toMatchObject({ level: "info" });
    expect(trustItem(database, { host: "0.0.0.0", trustedNetworks: ["192.168.0.0/24"] })).toMatchObject({ level: "ok" });
  });

  it("sshd 설정은 먼저 적힌 값을 쓰고 Match 아래와 주석은 보지 않는다", () => {
    const parse = (main: string, extra: Record<string, string> = {}) => parseSshd("main", (name) => name === "main" ? [main] : extra[name] === undefined ? [] : [extra[name]]);
    expect(parse("Include d/*.conf\nPasswordAuthentication yes\nPermitRootLogin yes\n", { "d/*.conf": "PasswordAuthentication no # 키만\n" })).toEqual({ password: false, conditional: false, root: "yes" });
    // Include가 없거나 뒤에 있으면 앞에 적힌 값이 쓰인다.
    expect(parse("PasswordAuthentication yes\nInclude d/*.conf\n", { "d/*.conf": "PasswordAuthentication no\n" }).password).toBe(true);
    expect(parse("# PasswordAuthentication no\nMatch User a\n  PasswordAuthentication no\n")).toEqual({ password: true, conditional: false, root: "prohibit-password" });
    expect(parse("PasswordAuthentication no\nMatch Address 192.168.0.0/16\n  PasswordAuthentication yes\n")).toMatchObject({ password: false, conditional: true });
    // PAM을 쓰면 대화형 인증으로도 비밀번호를 묻는다.
    for (const [text, password] of [["KbdInteractiveAuthentication yes", true], ["ChallengeResponseAuthentication yes", true], ["UsePAM yes", true], ["UsePAM yes\nKbdInteractiveAuthentication no", false]] as const) expect(parse(`PasswordAuthentication no\n${text}\n`).password, text).toBe(password);
  });

  it("방화벽이 켜져 있어도 기본으로 받아들이면 막는 것으로 보지 않는다", () => {
    expect([ufwBlocks("Status: active\nDefault: deny (incoming), allow (outgoing)"), ufwBlocks("Status: active\nDefault: allow (incoming), allow (outgoing)"), ufwBlocks("Status: inactive")]).toEqual([true, false, false]);
    const nft = (policy: string, rule: string): string => `table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy ${policy};\n\t\t${rule}\n\t}\n}`;
    expect([nftBlocks(nft("drop", "tcp dport 22 accept")), nftBlocks(nft("drop", "counter packets 3 bytes 9 accept")), nftBlocks(nft("accept", "tcp dport 22 drop")), nftBlocks("")]).toEqual([true, false, false, false]);
  });

  it.skipIf(WINDOWS)("비밀 파일은 권한만 보고, 막힌 폴더 안의 파일은 알리지 않는다", () => {
    const { config, root } = setup(); for (const folder of [root, config.rootDir, config.homeDir]) fs.chmodSync(folder, 0o755); fs.chmodSync(config.dataDir, 0o700);
    const env = path.join(config.rootDir, ".env"); fs.writeFileSync(env, "SECRET=절대보이면안됨"); fs.chmodSync(env, 0o644);
    const ssh = path.join(config.homeDir, ".ssh"); fs.mkdirSync(ssh); fs.writeFileSync(path.join(ssh, "id_ed25519"), "x"); fs.chmodSync(path.join(ssh, "id_ed25519"), 0o644); fs.writeFileSync(path.join(ssh, "id_ed25519.pub"), "x"); fs.chmodSync(ssh, 0o700);
    // 시험 폴더의 위쪽 권한은 컴퓨터마다 달라 시험 폴더 안만 본다.
    const check = () => secretFileItem(config, "linux", (folder) => !folder.startsWith(fs.realpathSync(root)) || (fs.statSync(folder).mode & 0o011) !== 0);
    const item = check();
    expect(item).toMatchObject({ level: "warn", title: expect.stringContaining("1개"), detail: expect.stringContaining(".env") });
    expect(JSON.stringify(item)).not.toContain("절대보이면안됨");
    fs.chmodSync(env, 0o600); expect(check().level).toBe("ok");
    // 데이터 폴더에 새로 생긴 서명 키도 이름으로 찾는다.
    fs.chmodSync(config.dataDir, 0o755); for (const name of fs.readdirSync(config.dataDir)) fs.chmodSync(path.join(config.dataDir, name), 0o600);
    fs.writeFileSync(path.join(config.dataDir, "login-device-secret"), "x"); fs.chmodSync(path.join(config.dataDir, "login-device-secret"), 0o644); expect(check()).toMatchObject({ level: "warn", detail: expect.stringContaining("login-device-secret") });
    expect(secretFileItem(config, "win32").level).toBe("unknown");
  });

  it("확인하지 못한 것은 괜찮다고 하지 않고, 다른 기기로 나가는 명령을 쓰지 않는다", async () => {
    const { database, config } = setup(); const used: string[] = [];
    const failing: CheckRun = async (file, args) => { used.push([file, ...args].join(" ")); throw new Error("없음"); };
    for (const platform of ["darwin", "win32"] as const) {
      const { items } = await new SystemSecurityService(database, config, failing, platform).check();
      for (const id of ["risky-ports", "firewall", "updates"]) expect(items.find((item) => item.id === id), `${platform} ${id}`).toMatchObject({ level: "unknown" });
    }
    const outputs: Record<string, string> = { netstat: "tcp4 0 0 *.22 *.* LISTEN", socketfilterfw: "Firewall is disabled. (State = 0)", defaults: "3\n" };
    const mac = await new SystemSecurityService(database, config, async (file, args) => { used.push([file, ...args].join(" ")); return outputs[path.basename(file)] ?? ""; }, "darwin").check();
    expect(mac.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: "firewall", level: "warn" }), expect.objectContaining({ id: "updates", level: "warn", title: expect.stringContaining("3개") }), expect.objectContaining({ id: "ssh-logins", level: "unknown" })]));
    const registry = await new SystemSecurityService(database, config, async (file, args) => /reg\.exe$/.test(file) ? `    EnableFirewall    REG_DWORD    0x${args[1].includes("PublicProfile") ? 0 : 1}` : "", "win32").check();
    expect(registry.items.find((item) => item.id === "firewall")).toMatchObject({ level: "warn", detail: "꺼진 곳: 공용 네트워크" });
    expect(used.filter((command) => /nmap|arp|ping|\bnc\b|curl|ssh /.test(command))).toEqual([]);
  });

  it("관리자만 점검할 수 있고, 임시 로그인에서는 막는다", async () => {
    const { database } = setup(); let user: Record<string, unknown> = { id: 1, role: "user" }; let temporary = false;
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'boss', 'x', 'admin')").run();
    const app = express(); app.use((request, _response, next) => { Object.assign(request, { authUser: user, authSession: { temporary } }); next(); });
    app.use(createOperationsRouter(database, {} as never, {} as never, {} as never, {} as never, {} as never, [], {} as never, undefined, undefined, undefined, { check: async () => ({ checkedAt: "", platform: "linux", container: false, items: [{ id: "a", group: "network", level: "danger", title: "t" }] }) }));
    const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve)); cleanups.push(() => { server.close(); });
    const get = async (): Promise<number> => (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/system/security-check`)).status;
    expect(await get()).toBe(403);
    user = { id: 1, role: "admin" }; temporary = true; expect(await get()).toBe(403);
    temporary = false; expect(await get()).toBe(200);
    expect(database.prepare("SELECT details FROM audit_logs WHERE action = 'system.security_check'").get()).toEqual({ details: JSON.stringify({ danger: 1, warn: 0 }) });
  });
});
