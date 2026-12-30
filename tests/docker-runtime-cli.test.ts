import { execFileSync, spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });

// 빈 홈에서 설치 스크립트를 돌린다. 내려받기는 공식 파일이 아닌 압축을 주는 가짜 curl로 바꾼다.
function installAntigravity(machine: string, installed?: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wam-agy-install-")); homes.push(home);
  const bin = path.join(home, "stub"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(home, "antigravity"), "#!/bin/sh\n");
  execFileSync("tar", ["-czf", path.join(home, "fake.tar.gz"), "-C", home, "antigravity"]);
  fs.writeFileSync(path.join(bin, "uname"), `#!/bin/sh\necho ${machine}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nfor last; do :; done\necho "$last" >> "$HOME/urls"\nwhile [ "$1" != --output ]; do shift; done\ncp "$HOME/fake.tar.gz" "$2"\n`, { mode: 0o755 });
  const local = path.join(home, ".local/bin");
  if (installed) { fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, "agy"), installed); }
  const result = spawnSync("sh", ["docker/install-antigravity.sh"], { encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
  return { status: result.status, stderr: result.stderr, files: fs.existsSync(local) ? fs.readdirSync(local) : [], urls: fs.existsSync(path.join(home, "urls")) ? readFileSync(path.join(home, "urls"), "utf8").trim() : "", local };
}

describe("Docker 런타임 이미지 CLI", () => {
  it("Grok CLI를 Codex·Claude와 함께 전역 설치한다", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    expect(dockerfile).toMatch(/ARG GROK_VERSION=/);
    expect(dockerfile).toContain("@xai-official/grok@${GROK_VERSION}");
    expect(dockerfile).toContain("@openai/codex@${CODEX_VERSION}");
    expect(dockerfile).toContain("@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}");
  });

  it("Antigravity CLI는 이미지에 넣지 않고, 처음 켤 때 홈 볼륨에 받는다(#285)", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    expect(dockerfile).not.toMatch(/antigravity-public|cli_linux/);
    expect(dockerfile).toContain("COPY docker/install-antigravity.sh /usr/local/bin/web-agent-manager-install-antigravity");
    expect(dockerfile).toMatch(/PATH=\S+:\/home\/wam\/\.local\/bin/);
    expect(dockerfile).toMatch(/VOLUME .*"\/home\/wam"/);
    expect(readFileSync("docker/entrypoint.sh", "utf8")).toMatch(/gosu wam web-agent-manager-install-antigravity &\nfi\n\nexec gosu wam "\$@"/);
    expect(readFileSync("docker-compose.yml", "utf8")).toContain("WEB_AGENT_MANAGER_INSTALL_ANTIGRAVITY");
  });

  it.skipIf(process.platform !== "linux")("CPU에 맞는 파일을 받고, 정해 둔 해시와 다르면 아무것도 남기지 않는다", () => {
    for (const [machine, file] of [["x86_64", "linux-x64/cli_linux_x64.tar.gz"], ["aarch64", "linux-arm/cli_linux_arm64.tar.gz"]]) {
      const result = installAntigravity(machine);
      expect(result.urls).toMatch(new RegExp(`^https://storage\\.googleapis\\.com/antigravity-public/\\S+/${file}$`));
      expect(result).toMatchObject({ status: 1, files: [] });
      expect(result.stderr).toContain("정해 둔 파일과 달라");
    }
    expect(installAntigravity("riscv64")).toMatchObject({ status: 1, urls: "", files: [] });
  });

  it.skipIf(process.platform !== "linux")("이미 설치돼 있으면 업데이트된 파일을 옛 버전으로 덮어쓰지 않는다", () => {
    const result = installAntigravity("x86_64", "새 버전");
    expect(result).toMatchObject({ status: 0, urls: "", files: ["agy"] });
    expect(readFileSync(path.join(result.local, "agy"), "utf8")).toBe("새 버전");
  });
});
