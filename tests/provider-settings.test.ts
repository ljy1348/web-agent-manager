import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express, { type NextFunction, type Response } from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { requireAuth, requireCsrf, type AuthenticatedRequest } from "../src/server/core/auth";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { CredentialVault } from "../src/server/services/credential-vault";
import { ProviderSettingsService, windowsCompatibilityWarnings } from "../src/server/services/provider-settings";
import { createProviderSettingsRouter } from "../src/server/routes/provider-settings-routes";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// 테스트용 홈 디렉터리에 파일을 만든다.
function put(home: string, relative: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(home, relative)), { recursive: true });
  fs.writeFileSync(path.join(home, relative), content);
}

function read(home: string, relative: string): string | undefined {
  try { return fs.readFileSync(path.join(home, relative), "utf8"); } catch { return undefined; }
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

// 메인 컴퓨터 역할의 홈: 동기화 대상과 제외 대상이 섞여 있다.
function mainHome(): string {
  const home = tempDir("wam-settings-main-");
  const wamSkill = tempDir("wam-skill-src-");
  put(wamSkill, "SKILL.md", "wam skill");
  put(home, ".claude/CLAUDE.md", "main claude rules");
  put(home, ".claude/.credentials.json", "{\"secret\":\"main\"}");
  put(home, ".claude/settings.json", JSON.stringify({ model: "main-model", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo main" }] }] } }));
  put(home, ".claude/skills/review/SKILL.md", "review skill");
  put(home, ".claude/skills/review/scripts/run.sh", "#!/bin/sh\necho hi\n");
  put(home, ".claude/skills/synced/cache/SKILL.md", "claude managed");
  fs.symlinkSync(wamSkill, path.join(home, ".claude/skills/web-agent-manager-delegate"));
  put(home, ".codex/AGENTS.md", "main codex rules");
  put(home, ".codex/auth.json", "{\"token\":\"main\"}");
  put(home, ".codex/config.toml", "model = \"main\"\n");
  put(home, ".codex/hooks.json", "{\"hooks\":{}}");
  put(home, ".codex/skills/.system/builtin/SKILL.md", "codex builtin");
  put(home, ".codex/skills/deploy/SKILL.md", "deploy skill");
  put(home, ".grok/hooks/web-agent-manager.json", "{\"main\":true}");
  put(home, ".grok/hooks/notify.json", "{\"hooks\":{}}");
  return home;
}

// 서브 컴퓨터 역할의 홈: 자체 설정·자격증명·WAM 훅이 이미 있다.
function subHome(): string {
  const home = tempDir("wam-settings-sub-");
  put(home, ".claude/CLAUDE.md", "sub claude rules");
  put(home, ".claude/.credentials.json", "{\"secret\":\"sub\"}");
  put(home, ".claude/settings.json", JSON.stringify({ model: "sub-model", permissions: { allow: ["Bash(ls)"] } }));
  put(home, ".claude/skills/old-skill/SKILL.md", "old");
  put(home, ".codex/AGENTS.override.md", "sub override");
  put(home, ".codex/auth.json", "{\"token\":\"sub\"}");
  put(home, ".codex/config.toml", "model = \"sub\"\n");
  put(home, ".codex/skills/.system/builtin/SKILL.md", "sub builtin");
  put(home, ".grok/hooks/web-agent-manager.json", "{\"sub\":true}");
  put(home, ".grok/hooks/stale.json", "{}");
  return home;
}

describe("provider settings backup and sync", () => {
  it("exports only instructions, user skills and user hooks", () => {
    const home = mainHome();
    const service = new ProviderSettingsService(tempDir("wam-settings-data-"), home);
    const paths = service.exportBundle(["claude", "codex", "grok"]).files.map((file) => file.path).sort();
    expect(paths).toEqual([
      ".claude/CLAUDE.md", ".claude/skills/review/SKILL.md", ".claude/skills/review/scripts/run.sh",
      ".codex/AGENTS.md", ".codex/hooks.json", ".codex/skills/deploy/SKILL.md", ".grok/hooks/notify.json",
    ]);
    expect(service.summary().find((item) => item.provider === "claude")).toMatchObject({ skills: ["review"], hooks: ["settings.json hooks.Stop"] });
  });

  it("mirrors a bundle, keeps credentials and machine-specific files, and restores the safety backup", () => {
    const source = new ProviderSettingsService(tempDir("wam-settings-data-"), mainHome());
    const subHomeDir = subHome();
    const target = new ProviderSettingsService(tempDir("wam-settings-data-"), subHomeDir);
    const result = target.apply(source.exportBundle(["claude", "codex", "grok"]), "before-sync");

    expect(read(subHomeDir, ".claude/CLAUDE.md")).toBe("main claude rules");
    expect(read(subHomeDir, ".claude/skills/review/scripts/run.sh")).toContain("echo hi");
    expect(read(subHomeDir, ".claude/skills/old-skill/SKILL.md")).toBeUndefined();
    const settings = JSON.parse(read(subHomeDir, ".claude/settings.json")!);
    expect(settings).toMatchObject({ model: "sub-model", permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: expect.any(Array) } });
    expect(read(subHomeDir, ".codex/AGENTS.md")).toBe("main codex rules");
    expect(read(subHomeDir, ".codex/AGENTS.override.md")).toBeUndefined();
    expect(read(subHomeDir, ".grok/hooks/stale.json")).toBeUndefined();
    expect(read(subHomeDir, ".grok/hooks/notify.json")).toBe("{\"hooks\":{}}");
    // 자격증명·WAM 자체 훅·Codex 내장 스킬·config.toml은 그대로다.
    expect(read(subHomeDir, ".claude/.credentials.json")).toBe("{\"secret\":\"sub\"}");
    expect(read(subHomeDir, ".codex/auth.json")).toBe("{\"token\":\"sub\"}");
    expect(read(subHomeDir, ".codex/config.toml")).toBe("model = \"sub\"\n");
    expect(read(subHomeDir, ".codex/skills/.system/builtin/SKILL.md")).toBe("sub builtin");
    expect(read(subHomeDir, ".grok/hooks/web-agent-manager.json")).toBe("{\"sub\":true}");
    expect(result.backup.reason).toBe("before-sync");

    target.restore(result.backup.id);
    expect(read(subHomeDir, ".claude/CLAUDE.md")).toBe("sub claude rules");
    expect(read(subHomeDir, ".claude/skills/old-skill/SKILL.md")).toBe("old");
    expect(read(subHomeDir, ".claude/skills/review/SKILL.md")).toBeUndefined();
    expect(JSON.parse(read(subHomeDir, ".claude/settings.json")!)).toEqual({ model: "sub-model", permissions: { allow: ["Bash(ls)"] } });
    expect(read(subHomeDir, ".codex/AGENTS.override.md")).toBe("sub override");
    expect(read(subHomeDir, ".grok/hooks/stale.json")).toBe("{}");
    expect(target.listBackups().map((item) => item.reason)).toEqual(["before-restore", "before-sync"]);
  });

  it("leaves providers outside the bundle untouched and rejects paths outside the managed scope", () => {
    const subHomeDir = subHome();
    const target = new ProviderSettingsService(tempDir("wam-settings-data-"), subHomeDir);
    target.apply(new ProviderSettingsService(tempDir("wam-settings-data-"), mainHome()).exportBundle(["codex"]), "before-sync");
    expect(read(subHomeDir, ".claude/CLAUDE.md")).toBe("sub claude rules");
    expect(read(subHomeDir, ".grok/hooks/stale.json")).toBe("{}");
    const content = Buffer.from("x").toString("base64");
    for (const bad of [".claude/.credentials.json", ".claude/skills/../.credentials.json", ".claude/skills/review", ".grok/hooks/web-agent-manager.json", ".claude/skills/synced/a.md", ".claude/skills/Synced/a.md", ".grok/hooks/Web-Agent-Manager.json", "/etc/passwd"]) {
      expect(() => target.apply({ schemaVersion: 1, providers: ["claude", "grok"], files: [{ provider: bad.startsWith(".grok") ? "grok" : "claude", path: bad, content, mode: 0o600 }] }, "before-sync")).toThrow(/허용되지 않은 설정 경로/);
    }
    expect(read(subHomeDir, ".claude/.credentials.json")).toBe("{\"secret\":\"sub\"}");
  });

  it("링크가 홈 밖을 가리키면 폴더를 만들거나 기존 설정을 지우기 전에 멈춘다", () => {
    const home = subHome(); const outside = tempDir("wam-settings-outside-");
    fs.rmSync(path.join(home, ".gemini"), { recursive: true, force: true }); fs.symlinkSync(outside, path.join(home, ".gemini"));
    const target = new ProviderSettingsService(tempDir("wam-settings-data-"), home);
    const file = (provider: string, name: string) => ({ provider, path: name, content: Buffer.from("x").toString("base64"), mode: 0o600 });
    expect(() => target.apply({ schemaVersion: 1, providers: ["claude", "antigravity"], files: [file("claude", ".claude/CLAUDE.md"), file("antigravity", ".gemini/config/skills/a/SKILL.md")] }, "before-sync")).toThrow("설정 폴더를 벗어납니다");
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(read(home, ".claude/CLAUDE.md")).toBe("sub claude rules");
  });

  it("홈 안의 다른 폴더나 홈 밖을 가리키는 링크로는 훅·지침도 쓰거나 지우지 않는다", () => {
    const apply = (home: string, providers: string[], files: unknown[], extra: object = {}) => new ProviderSettingsService(tempDir("wam-settings-data-"), home).apply({ schemaVersion: 1, providers, files, ...extra }, "before-sync");
    const file = (provider: string, name: string) => ({ provider, path: name, content: Buffer.from("{}").toString("base64"), mode: 0o600 });
    for (const [provider, link, name] of [["claude", ".claude/skills", ".claude/skills/newdir/SKILL.md"], ["grok", ".grok/hooks", ".grok/hooks/injected.json"], ["antigravity", ".gemini/config", ".gemini/config/hooks.json"]]) {
      const home = subHome(); put(home, ".ssh/id", "key"); fs.rmSync(path.join(home, link), { recursive: true, force: true }); fs.mkdirSync(path.dirname(path.join(home, link)), { recursive: true }); fs.symlinkSync(path.join(home, ".ssh"), path.join(home, link));
      expect(() => apply(home, [provider], [file(provider, name)]), link).toThrow("설정 폴더를 벗어납니다");
      expect(fs.readdirSync(path.join(home, ".ssh"))).toEqual(["id"]);
    }
    // 번들에 파일이 없어도 훅을 쓰고 지침을 지우므로 같은 검사를 한다.
    for (const [provider, folder, kept] of [["claude", ".claude", "CLAUDE.md"], ["antigravity", ".gemini", "GEMINI.md"], ["codex", ".codex", "AGENTS.md"]]) {
      const home = subHome(); const outside = tempDir("wam-settings-outside-"); put(outside, kept, "밖"); put(outside, "config/hooks.json", "{}");
      fs.rmSync(path.join(home, folder), { recursive: true, force: true }); fs.symlinkSync(outside, path.join(home, folder));
      expect(() => apply(home, [provider], [], { claudeHooks: { Stop: [] }, instructionScope: [`${folder}/${kept}`] }), folder).toThrow("설정 폴더를 벗어납니다");
      expect([read(outside, kept), read(outside, "config/hooks.json"), fs.existsSync(path.join(outside, "settings.json"))]).toEqual(["밖", "{}", false]);
    }
    // 홈이 링크인 컴퓨터에서 CODEX_HOME이 실제 경로로 적혀 있어도 기본 폴더로 본다.
    const real = subHome(); const linked = path.join(tempDir("wam-settings-home-link-"), "me"); fs.symlinkSync(real, linked); const beyond = tempDir("wam-settings-beyond-"); put(beyond, "AGENTS.md", "밖");
    fs.rmSync(path.join(real, ".codex"), { recursive: true, force: true }); fs.symlinkSync(beyond, path.join(real, ".codex"));
    expect(() => new ProviderSettingsService(tempDir("wam-settings-data-"), linked, path.join(fs.realpathSync(real), ".codex")).apply({ schemaVersion: 1, providers: ["codex"], files: [file("codex", ".codex/AGENTS.md")] }, "before-sync")).toThrow("설정 폴더를 벗어납니다"); expect(read(beyond, "AGENTS.md")).toBe("밖");
    // 설정 폴더를 홈 안의 다른 자리에 모아 두고 링크한 경우는 그대로 쓸 수 있다.
    const home = subHome(); fs.mkdirSync(path.join(home, "dotfiles")); fs.renameSync(path.join(home, ".claude"), path.join(home, "dotfiles", "claude")); fs.symlinkSync("dotfiles/claude", path.join(home, ".claude"));
    apply(home, ["claude"], [file("claude", ".claude/CLAUDE.md")]); expect(read(home, "dotfiles/claude/CLAUDE.md")).toBe("{}");
  });

  it("reads and writes Codex settings under CODEX_HOME when it differs from the process HOME", () => {
    const mainProcessHome = tempDir("wam-settings-main-home-");
    const mainCodexHome = tempDir("wam-settings-main-codex-");
    put(mainCodexHome, "AGENTS.md", "codex home rules");
    put(mainCodexHome, "skills/deploy/SKILL.md", "deploy");
    put(mainProcessHome, ".codex/AGENTS.md", "wrong home");
    const bundle = new ProviderSettingsService(tempDir("wam-settings-data-"), mainProcessHome, mainCodexHome).exportBundle(["codex"]);
    expect(bundle.files.map((file) => [file.path, Buffer.from(file.content, "base64").toString()])).toEqual([[".codex/AGENTS.md", "codex home rules"], [".codex/skills/deploy/SKILL.md", "deploy"]]);
    const subProcessHome = tempDir("wam-settings-sub-home-");
    const subCodexHome = tempDir("wam-settings-sub-codex-");
    new ProviderSettingsService(tempDir("wam-settings-data-"), subProcessHome, subCodexHome).apply(bundle, "before-sync");
    expect(read(subCodexHome, "AGENTS.md")).toBe("codex home rules");
    expect(read(subCodexHome, "skills/deploy/SKILL.md")).toBe("deploy");
    expect(fs.existsSync(path.join(subProcessHome, ".codex"))).toBe(false);
  });

  it("Grok·agy의 지침도 옮기고, 옛 버전 묶음은 새로 다루게 된 지침을 지우지 않는다 (#229)", () => {
    const [source, target] = [tempDir("wam-settings-a-"), tempDir("wam-settings-b-")];
    put(source, ".grok/AGENTS.md", "grok"); put(source, ".gemini/AGENTS.md", "agy"); put(source, ".gemini/config/skills/fix/SKILL.md", "스킬");
    put(source, ".gemini/config/mcp_config.json", "비밀값");
    put(target, ".gemini/GEMINI.md", "지울 것");
    const bundle = new ProviderSettingsService(tempDir("wam-data-a-"), source).exportBundle(["grok", "antigravity"]);
    expect(bundle.files.map((file) => file.path).sort()).toEqual([".gemini/AGENTS.md", ".gemini/config/skills/fix/SKILL.md", ".grok/AGENTS.md"]);
    const service = new ProviderSettingsService(tempDir("wam-data-b-"), target);
    service.apply(bundle, "before-sync", "linux");
    expect([read(target, ".grok/AGENTS.md"), read(target, ".gemini/AGENTS.md"), read(target, ".gemini/GEMINI.md")]).toEqual(["grok", "agy", undefined]);
    // #229 전에 만든 백업에는 Grok 지침이 들어 있지 않다.
    const { instructionScope: _scope, ...old } = { ...bundle, providers: ["grok" as const], files: [] };
    service.apply(old, "before-restore", "linux");
    expect(read(target, ".grok/AGENTS.md")).toBe("grok");
  });

  it("warns about Linux-only hooks and shell scripts only when the target is Windows (#140)", () => {
    const home = tempDir("wam-settings-win-");
    put(home, ".claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "bash /home/me/notify.sh" }, { type: "command", command: "powershell -File C:\\hooks\\notify.ps1" }] }] } }));
    put(home, ".claude/skills/deploy/scripts/run.sh", "#!/bin/sh\n");
    put(home, ".claude/skills/deploy/SKILL.md", "deploy");
    put(home, ".codex/hooks.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/notify" }] }] } }));
    const bundle = new ProviderSettingsService(tempDir("wam-settings-data-"), home).exportBundle(["claude", "codex"]);
    const warnings = windowsCompatibilityWarnings(bundle);
    expect(warnings).toHaveLength(3);
    expect(warnings.join("\n")).toContain("bash /home/me/notify.sh");
    expect(warnings.join("\n")).toContain(".claude/skills/deploy/scripts/run.sh");
    expect(warnings.join("\n")).toContain("/usr/local/bin/notify");
    expect(warnings.join("\n")).not.toContain("powershell");
    const target = new ProviderSettingsService(tempDir("wam-settings-data-"), tempDir("wam-settings-target-"));
    expect(target.apply(bundle, "before-sync", "win32").warnings).toHaveLength(3);
    expect(target.apply(bundle, "before-sync", "linux").warnings).toEqual([]);
  });

  it("sends main settings only to follow-mode computers through the federation relay", async () => {
    const hubData = tempDir("wam-settings-hub-");
    const nodeData = tempDir("wam-settings-node-");
    const config = (dataDir: string): AppConfig => ({ rootDir: dataDir, homeDir: dataDir, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1:9999", allowedRoots: [dataDir], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } });
    const hubDb = openDatabase(config(hubData));
    const nodeDb = openDatabase(config(nodeData));
    for (const db of [hubDb, nodeDb]) db.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const subHomeDir = subHome();
    const nodeApp = express();
    nodeApp.use(authenticateFederationAgent(nodeDb));
    nodeApp.use("/api", requireAuth, requireCsrf);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const federationUnused = new FederationService(nodeDb, new CredentialVault(nodeDb, nodeData), "http://127.0.0.1:9998");
    nodeApp.use("/api", createProviderSettingsRouter(nodeDb, new ProviderSettingsService(nodeData, subHomeDir), federationUnused));
    const server = http.createServer(nodeApp);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const federation = new FederationService(hubDb, new CredentialVault(hubDb, hubData), "http://127.0.0.1:9999");
    const network = { trusted: true };
    const hubApp = express();
    hubApp.use(express.json());
    hubApp.use((request: AuthenticatedRequest, _response: Response, next: NextFunction) => {
      request.authUser = { id: 1, username: "admin", role: "admin" } as AuthenticatedRequest["authUser"];
      request.authSession = { id: 1, csrfToken: "", expiresAt: "", temporary: false, reauthenticatedAt: null };
      request.trustedNetwork = network.trusted;
      next();
    });
    hubApp.use("/api", createProviderSettingsRouter(hubDb, new ProviderSettingsService(hubData, mainHome()), federation));
    hubApp.use((error: Error & { statusCode?: number }, _request: express.Request, response: Response, _next: NextFunction) => response.status(error.statusCode ?? 500).json({ error: error.message }));
    const hub = http.createServer(hubApp);
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    const hubUrl = `http://127.0.0.1:${(hub.address() as { port: number }).port}`;
    try {
      const node = await federation.add("sub", `http://127.0.0.1:${address.port}/`, createFederationAgentToken(nodeDb, 1), 1);
      expect(federation.list()[0].settings_mode).toBe("independent");
      const refused = await fetch(`${hubUrl}/api/federation/nodes/${node.id}/provider-settings/sync`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(refused.status).toBe(409);
      expect(read(subHomeDir, ".claude/CLAUDE.md")).toBe("sub claude rules");

      const mode = await fetch(`${hubUrl}/api/federation/nodes/${node.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settingsMode: "follow" }) });
      expect(mode.status).toBe(200);
      const synced = await fetch(`${hubUrl}/api/federation/nodes/${node.id}/provider-settings/sync`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ providers: ["claude"] }) });
      expect(synced.status).toBe(200);
      expect(await synced.json()).toMatchObject({ sentFiles: 3, backup: { reason: "before-sync" } });
      expect(read(subHomeDir, ".claude/CLAUDE.md")).toBe("main claude rules");
      expect(read(subHomeDir, ".codex/AGENTS.override.md")).toBe("sub override");
      // MFA로 확인하지 않은 외부 접속은 컴퓨터들의 설정을 바꾸거나 되돌리거나 백업을 지우지 못한다.
      network.trusted = false;
      for (const [method, route, body] of [["PATCH", `/federation/nodes/${node.id}`, { settingsMode: "independent" }], ["POST", `/federation/nodes/${node.id}/provider-settings/sync`, {}], ["POST", "/provider-settings/backups/x/restore", {}], ["DELETE", "/provider-settings/backups/x", undefined]] as const) {
        const reply = await fetch(`${hubUrl}/api${route}`, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
        expect(reply.status, `${method} ${route}`).toBe(403);
      }
      expect(federation.list()[0].settings_mode).toBe("follow");
      // 서브의 백업 목록도 중계 경로로 조회할 수 있다.
      const backups = await federation.request(node.id, "/provider-settings/backups");
      expect(JSON.parse(Buffer.from(backups.body).toString()).backups).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => hub.close(() => resolve()));
      hubDb.close(); nodeDb.close();
    }
  });
});
