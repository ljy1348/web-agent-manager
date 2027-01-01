import { expect, test, type Page } from "@playwright/test";

// 설정·대시보드와 나머지 화면(#280)을 다른 언어로 열어, 한국어가 남거나 글이 넘치지 않는지 본다.
// 자료의 이름은 모두 영문이라, 화면에 한글이 보이면 옮기지 않은 문구다.
type Json = Record<string, unknown>;
const GIB = 1024 ** 3;
const later = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
const LONG = "customer-billing-and-settlement-service-with-a-long-name";
const OFFICE = "office-workstation-with-a-long-name";
const chat = (id: number, provider: string, title: string, extra: Json = {}): Json => ({ id, project_id: 1, project_name: LONG, provider, status: "running", title, busy: 1, ...extra });
const chats = [chat(21, "claude", "Stop double payments when the pay button is pressed twice and add regression tests"), chat(22, "codex", "Speed up order search"), chat(23, "grok", "Translate the install guide", { busy: 0 })];
const usage = (provider: string, id: number, label: string, session: number, extra: Json = {}): Json => ({ provider, account_id: id, account_label: label, account_key: `${provider}${id}`, monitor_status: "ready", data_status: "fresh", error_code: null, last_checked_at: later(-0.1), last_success_at: later(-0.1),
  details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: session, resetAt: later(2) }, { id: "weekly", label: "주간", usedPercent: 46, resetAt: later(70) }], ...extra }) });
const group = (pid: number, name: string, kind: string, key: string, label: string, chatId: number | null = null): Json => ({ pid, name, cpu: 4.2, memory: 380 * 1024 ** 2, chat: null, group: { key, kind, label, chatId } });
const tokens = (label: string, total: number, extra: Json = {}): Json => ({ key: label, label, detail: `/workspace/${label}`, totalTokens: total, inputTokens: total * 0.04, cacheReadInputTokens: total * 0.94, cacheCreationInputTokens: total * 0.01, outputTokens: total * 0.02, messageCount: 1_284, ...extra });
const signIn = (provider: string, authenticated: boolean): Json => ({ provider, accountId: null, accountLabel: null, key: provider, installed: true, authenticated, running: false, exitCode: null });
const messenger = { enabled: true, botTokenConfigured: true, appTokenConfigured: true, allowedUsers: ["U04ABCDEF12"], approvers: [], allowedChannels: ["C04WORKROOM"], projectId: 1, provider: "claude", state: "connected", error: null, rejected: [{ userId: "U09NEWUSER34", channelId: "C04WORKROOM", at: later(-5) }] };
const kinds = ["implement", "debug", "ui", "review", "research", "docs"];
const modelProviders = [{ provider: "codex", label: "Codex", models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }], efforts: ["low", "medium", "high", "extra-high"] }, { provider: "claude", label: "Claude", models: [{ id: "alias:opus", label: "Opus" }], efforts: ["low", "max"] }];
const schedule = (id: number, extra: Json): Json => ({ id, name: `Nightly report ${id}`, project_id: 1, project_name: LONG, provider: "claude", mode: "new_chat", prompt: "Summarize today's failures and open an issue for each one.", timezone: "Asia/Seoul", daily_time: "09:00", enabled: 1, last_status: "success", last_chat_id: 21, ...extra });

const RESPONSES: Json = {
  "/api/auth/me": { user: { id: 1, username: "sample", role: "admin", access_scope: "standard" }, csrfToken: "sample", temporary: false },
  "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsCliUpdate: true })) },
  "/api/projects": { projects: [{ id: 1, name: LONG, path: `/workspace/${LONG}` }, { id: 2, name: "design-system", path: "/workspace/design-system" }], defaultPath: "/workspace" },
  "/api/chats": { chats }, "/api/slack": { enabled: true }, "/api/ntfy": { enabled: false },
  "/api/approvals": { approvals: [] }, "/api/agent-accounts": { accounts: [], usageScope: "default" },
  "/api/usage": { usage: [usage("claude", 1, "personal", 21, { resetCredits: { availableCount: 1, expiresAt: later(200) } }), usage("claude", 5, "company-shared-account", 87), usage("codex", 2, "personal", 12), { ...usage("antigravity", 3, "personal", 63), data_status: "stale", error_code: "timeout" }] },
  "/api/system": { latest: { cpuPercent: 31.4, memory: { total: 16 * GIB, available: 9.3 * GIB }, disks: [{ mount: "/", used: 84 * GIB, usePercent: 42 }],
    processes: [group(1, "claude", "chat", "chat:21", "Stop double payments", 21), group(3, "node", "system", "system", "web-agent-manager 시스템"), group(4, "chrome", "other", "other", "기타 프로세스 (앱이 띄우지 않음)")] } },
  "/api/runtime": { claude: "2.1.356 (Claude Code)", codex: "codex-cli 0.179.0", grok: "1.0.116", antigravity: null },
  "/api/token-usage": { summary: { ...tokens("", 71_300_000, { cost: 182.4 }), chatCount: 46, projectCount: 3, unpricedTokens: 1_200_000 }, rows: [tokens(LONG, 51_250_000), tokens("design-system", 16_900_000)], pricesCheckedOn: "2026-12-01", subagentsIncluded: true },
  "/api/auth/sessions": { sessions: [1, 2, 3].map((id) => ({ id, current: id === 1, mobileTrusted: id === 2, deviceLabel: id === 1 ? null : "Firefox · Ubuntu workstation", lastSeenAt: "2026-09-27 01:00:00", expiresAt: "2026-10-04 01:00:00" })), hasMore: false },
  "/api/auth/mfa": { enabled: true, recoveryCodesRemaining: 6 },
  "/api/federation/nodes": { nodes: [{ id: "n1", name: OFFICE, base_url: "http://192.0.2.1:14003", settings_mode: "follow" }, { id: "n2", name: "home-nas", base_url: "https://nas.example.com", settings_mode: "separate" },
    { id: "n3", name: "customer-support-laptop-second-floor", base_url: "http://tunnel.invalid", tunnel: 1, direct: true, access: "full" }, { id: "n4", name: "accounting-server-view-only-seoul-idc-02", base_url: "http://tunnel.invalid", tunnel: 1, access: "view" }] },
  "/api/federation/uplinks": { uplinks: [{ id: "u1", token_id: "t1", access: "full", main_url: "https://headquarters-main-wam.example.com:14003", created_at: "", state: "connected", direct: true }, { id: "u2", token_id: "t2", access: "view", main_url: "https://old-main.example.com", created_at: "", state: "rejected" }] },
  "/api/federation/agent-tokens": { tokens: [1, 2].map((id) => ({ id: `t${id}`, access: id === 1 ? "full" : "view", created_at: "2026-12-20 01:00:00", revoked_at: null })) },
  "/api/federation/settings": { direct: true }, "/api/federation/pairings": { link: `wam://pair/${"a1b2c3d4".repeat(12)}`, expiresAt: later(0.2) },
  "/api/logs/server": { lines: ["2026-09-27T01:00:00.000Z INFO http GET /api/chats/1 200 12ms"], dates: ["2026-09-27", "2026-09-26"], date: "2026-09-27", matched: 300, truncated: false },
  "/api/mobile/push": { enabled: true, projectConfigured: true, registeredDevices: 2 },
  "/api/admin/webhook-settings": { enabled: true, endpointConfigured: true, signingSecretConfigured: true, endpointHost: "hooks.example.com" },
  "/api/admin/slack-settings": { botTokenConfigured: true, channelId: "C0123456" }, "/api/admin/ntfy-settings": { topic: null, serverUrl: "https://ntfy.sh" },
  "/api/admin/idle-chat-settings": { enabled: true, timeoutHours: 24 }, "/api/admin/cli-prompt-settings": { autoTrust: true, autoUpdate: true },
  "/api/admin/full-backups": { backups: [{ id: "b1", createdAt: "2026-09-27T01:00:00.000Z", sizeBytes: 4_200_000, counts: { projects: 3, chats: 46 } }] },
  "/api/admin/messengers": { messengers: [{ ...messenger, service: "slack" }, { ...messenger, service: "discord", enabled: false, state: "off", botTokenConfigured: false, rejected: [] }] },
  "/api/admin/work-routing": { settings: { preference: "balanced", computer: "auto", reservePercent: 10, rules: {} }, automatic: Object.fromEntries(kinds.flatMap((kind) => ["easy", "medium", "hard"].map((level) => [`${kind}:${level}`, { providerLabel: "Codex", modelLabel: "GPT-6.3-Astra", effort: "xhigh" }]))), providers: modelProviders,
    computers: [{ id: null, name: "main", machine: { os: "linux", cpuModel: "x", cpuCores: 2, cpuUsage: 0.42, totalMemory: 16 * GIB, availableMemory: 6.2 * GIB, diskFree: 1e11, gpu: null, docker: "missing", busyChats: 3 } }], unavailable: [{ id: "n2", name: "home-nas", reason: "Not connected" }], benchmarks: { fetchedAt: "2026-12-23T03:00:00.000Z", error: null, source: { name: "Epoch AI, Capabilities & benchmarking", url: "https://epoch.ai/benchmarks", license: "CC BY 4.0" } } },
  "/api/admin/review-models": { defaults: [{ provider: "claude", model: "alias:opus", effort: null }], chat: null, providers: modelProviders },
  "/api/provider-settings/summary": { providers: [{ provider: "claude", instructions: [".claude/CLAUDE.md"], skills: ["company-internal-release-checklist", "review"], hooks: ["settings.json hooks.Stop"] }] },
  "/api/provider-settings/backups": { backups: Array.from({ length: 7 }, (_, index) => ({ id: `s${index}`, createdAt: "2026-12-01T00:00:00.000Z", reason: ["manual", "before-restore", "before-sync"][index % 3], fileCount: 58, bytes: 120_000, providers: ["claude"] })) },
  "/api/admin/updates": { enabled: true, current: "0.9.0", installKind: "archive", canInstall: true, autoPatch: false, checkedAt: "2026-12-23T00:00:00.000Z", checkError: null, required: false, advisories: [], choices: [], progress: null, installError: null, lastResult: null },
  "/api/projects/1/profiles": { profiles: [{ id: "p1", name: "shop implementation", taskKind: "implementation", status: "active", activeVersion: 1, versions: [1, 2].map((version) => ({ id: `v${version}`, version, configSnapshot: { schemaVersion: 1, taskKind: "implementation", verification: { steps: [] } }, note: "owner review" })) }] },
  "/api/admin/project-profiles/readiness": { readiness: { totalProjects: 1, readyProjects: 0, requiredTaskKinds: ["analysis", "implementation"], projects: [{ projectId: 1, projectName: LONG, ready: false, taskKinds: [{ taskKind: "analysis", issues: ["active_profile_missing", "verification_steps_missing"] }] }] } },
  "/api/admin/providers/codex/shadow": { enabled: true, mode: "read_only_shadow", readiness: { status: "not_ready", reasons: ["insufficient_days", "mismatch_observed", "turn_terminal_pair_missing"], interactiveCandidateEnabled: false, interactiveCandidateCohort: null, interactiveCandidateMaxNewChats: 0, candidateEligible: false, candidateBlockers: ["interactive_transport_candidate_flag_required"], transitionEligible: false,
    threadStatus: { status: "not_ready", reasons: ["insufficient_days"], metrics: { observedDays: 3, observations: 45, observedChats: 1, eligibleChats: 2, busySamples: 20, idleSamples: 25, p95LatencyMs: 123 } }, turnHistory: { status: "not_ready", reasons: [], metrics: { observedDays: 3, scans: 44, pairedTurns: 7, terminalTurns: 8, missingPairs: 1, invalidTurns: 0, p95LatencyMs: 130 } } } },
  "/api/cli-auth": { providers: ["codex", "claude", "grok", "github"].map((provider) => signIn(provider, true)) },
  "/api/federation/nodes/n1/api/cli-auth": { providers: ["codex", "claude", "grok", "github"].map((provider) => signIn(provider, false)) },
  "/api/system/security-check": { checkedAt: later(0), platform: "linux", container: false, items: [{ id: "ports", group: "network", level: "danger", title: "Port 3306 is open", detail: "mysqld", fix: "Close it." }, { id: "fw", group: "computer", level: "ok", title: "Firewall is on" }] },
  "/api/instructions/catalog": { project: ["AGENTS.md", "CLAUDE.md"], global: ["codex/AGENTS.md"] }, "/api/instructions": { content: "# Project guide\n\n- Check the screen first.\n" },
  "/api/instructions/memories": { memories: [{ id: 1, text: "Write commit messages in English.", scope: "all", source: "user", active: true }, { id: 2, text: "Run related tests only.", scope: "project", source: "agent", chatId: 21, active: false }], usedBytes: 900, maxBytes: 8_000 },
  "/api/tools/catalog": { items: ["active", "disabled", "needs_auth", "not_installed"].map((status, index) => ({ id: `claude:mcp:${index}`, provider: "claude", kind: "mcp", label: `company-knowledge-search-${index}`, name: `search-${index}`, description: "Searches documents.", source: "project", scope: "project", status, editable: true, details: { config: { command: "npx" } } })) },
  "/api/prompt-schedules": { schedules: [schedule(1, {}), schedule(2, { weekdays: "1,3,5", last_status: "error" }), schedule(3, { interval_minutes: 90, enabled: 0, last_status: null }), schedule(4, { run_date: "2027-01-05", mode: "existing_chat", chat_id: 22, chat_title: "Speed up order search", last_status: "running" })] },
  "/api/projects/1/files": { path: "", entries: [{ name: "docs", directory: true, size: 0, modifiedAt: "2026-12-01T00:00:00.000Z" }, { name: "quarterly-settlement-report-final-reviewed.md", directory: false, size: 4_096, modifiedAt: "2026-12-02T00:00:00.000Z" }] },
  "/api/projects/1/files/preview": { previewable: true, kind: "text", content: "hello\nworld", size: 11, truncated: true, modifiedAt: "2026-12-02T00:00:00.000Z" },
  "/api/projects/1/git": { status: "## feature/review", remotes: "", hasMoreCommits: true, commits: [{ hash: "c0001", author: "tester", date: "2026-08-10T00:00:00+09:00", subject: "Fix payment retries" }] },
  "/api/projects/1/git/changes": { changes: [["src/app.ts", " ", "M"], ["src/new.ts", "?", "?"], ["src/old.ts", " ", "D"]].map(([file, indexStatus, worktreeStatus]) => ({ path: file, indexStatus, worktreeStatus })) },
  "/api/projects/1/git/workspaces": { workspaces: [{ path: "/workspace/wt-1", branch: "feature/review", dirty: true, managed: true, chats: [{ id: 21, title: "Stop double payments", provider: "claude" }] }] },
  "/api/projects/1/git/workspace": { branch: "main", defaultBranch: "main", branches: [{ name: "main" }, { name: "origin/feature/review", remote: true }] },
  "/api/projects/1/git/review": { diff: "", files: [] },
  "/api/projects/1/github": { repository: { nameWithOwner: "example/shop", url: "https://example.com" }, issues: [{ number: 4, title: "Payment is charged twice", state: "OPEN", updatedAt: "2026-08-10T00:00:00Z" }], hasMore: { issues: true, pullRequests: true, runs: true }, errors: {},
    pullRequests: [{ number: 7, title: "Speed up order search", state: "OPEN", headRefName: "feature/qa", baseRefName: "main", updatedAt: "2026-09-13T00:00:00Z" }], runs: [] },
  "/api/projects/1/github/runs": { runs: [{ databaseId: 9, displayTitle: "CI", workflowName: "CI", status: "in_progress", conclusion: "", createdAt: "2026-09-13T00:00:00Z", url: "https://example.com" }], hasMore: true },
  "/api/projects/1/github/issue/4": { issue: { number: 4, title: "Payment is charged twice", state: "OPEN", body: "", comments: [], url: "https://example.com" } },
  "/api/projects/1/github/pr/7": { pullRequest: { number: 7, title: "Speed up order search", state: "OPEN", url: "https://example.com", body: "", headRefName: "feature/qa", baseRefName: "main", headRefOid: "a".repeat(40), isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "", autoMergeEnabled: false, checkSummary: { state: "pending", totalCount: 3, passedCount: 2, pendingCount: 1, failedCount: 0, unavailableCount: 0 }, comments: [], reviews: [], updatedAt: "2026-09-13T00:00:00Z" } },
  "/api/projects/1/github/pr/7/diff": { diff: "" },
};

// 컴퓨터 관리 화면(#299)의 자료. 항목이 많고 이름이 길다.
const summary = (cpu: number, disks: Array<[string, number]>): Json => ({ measuredAt: later(0), version: "1.0.1", platform: "linux", container: false, uptimeSeconds: 90_000, cpu: { percent: cpu, cores: 8, scope: "computer" }, memory: { total: 32 * GIB, available: 3 * GIB, scope: "computer" }, disks: disks.map(([mount, usePercent]) => ({ mount, size: 500 * GIB, used: 5 * GIB * usePercent, usePercent })) });
const ARCHIVE = "/srv/very/long/mount/path/for/customer/backup/archive";
const computer = (id: string, name: string, state: string, extra: Json = {}): Json => ({ id, name, mode: "sometimes", state, access: "full", checkedAt: later(0), lastResponseAt: later(-3), summary: state === "online" ? summary(37, [["/", 41], [ARCHIVE, 96]]) : null, mutedUntil: null, limits: { memory: true, disks: [] }, alerts: [], ...extra });
const container = (name: string, extra: Json = {}): Json => ({ kind: "container", name, title: name, state: "running", detail: "Up 3 days (healthy)", image: `registry.example.com/team/platform/${name}:2026.12.30`, ports: ["0.0.0.0:8080->80/tcp"], project: "shop", restart: { allowed: false, blocked: null, last: null }, ...extra });
const service = (name: string, restart: Json): Json => ({ kind: "service", name, title: "Nightly database backup to the external storage", state: "running", detail: "active (running)", restart: { allowed: true, blocked: null, last: null, ...restart } });
const restarted = (state: string): Json => ({ allowed: true, last: { id: state, state, error: "", startedAt: later(-1), finishedAt: state === "running" ? null : later(-1) } });
const watch = (id: number, kind: string, name: string, target: string, result: Json | null, extra: Json = {}): Json => ({ id, kind, name, target, hidden: false, maxAgeDays: 1, enabled: true, restoreCheckedOn: null, result: result && { checkedAt: later(0), ok: true, reason: null, responseMs: null, certificate: null, newest: null, ...result }, ...extra });
const alert = (id: number, extra: Json): Json => ({ id, kind: "received", origin: "Uptime Kuma", title: "", body: "", level: "danger", note: false, count: 1, openedAt: later(-0.5), lastAt: later(0), closedAt: null, ...extra });
Object.assign(RESPONSES, {
  "/api/system/summary": summary(37, [["/", 41], [ARCHIVE, 96]]),
  "/api/federation/computers": { channelReady: true, computers: [computer("local", "", "online", { mode: "always" }), computer("n1", OFFICE, "online", { alerts: [{ id: 3, kind: "disk", target: ARCHIVE, level: "danger", percent: 96, openedAt: later(-1), closedAt: null }] }), computer("n2", "home-nas", "outdated"), computer("n3", "customer-support-laptop-second-floor", "offline"), computer("n4", "accounting-server-view-only-seoul-idc-02", "online", { access: "view" })] },
  "/api/system/services": { enabled: true, container: false, checkedAt: later(0), ports: Array.from({ length: 24 }, (_, index) => ({ port: 8080 + index, process: index ? "customer-notification-dispatcher" : null, outside: index < 4 })),
    docker: { state: "ok", error: "", items: [container("shop-web-1"), container("customer-notification-dispatcher-with-a-very-long-compose-service-name-1", { state: "failed", detail: "Exited (1) 3 minutes ago" }), container("shop-worker-1", { restart: { allowed: false, blocked: "wam", last: null } })] },
    services: { manager: "systemd", state: "ok", error: "", items: [service("backup.service", restarted("done")), service("queue.service", restarted("failed")), service("customer-billing-settlement-worker.service", restarted("running")), service("nginx.service", { allowed: false, blocked: "connection" })] } },
  "/api/system/services/history": { points: Array.from({ length: 200 }, (_, index) => ({ at: Math.floor(Date.now() / 300_000 - 200 + index) * 300_000, cpu: 30 + index % 40, memory: 55, disk: 71 })) },
  "/api/chats/21/terminal-screen": { capturedAt: "", busy: true, screen: "Working... (12s)" },
  "/api/admin/data-summary": { counts: { projects: 12, chats: 12_345, auditLogs: 900 }, databaseBytes: 5e7, folders: ["logs", "session-backups", "full-backups", "browser-profiles"].map((name, index) => ({ name, bytes: 2e6 * (index + 1), partial: index === 3 })) },
  "/api/admin/audit-logs": { hasMore: true, logs: Array.from({ length: 12 }, (_, index) => ({ id: 100 - index, action: "project.file.move", target_type: "project", target_id: "1", username: "administrator-seoul", created_at: "2026-12-28 03:00:00", details: JSON.stringify({ path: "src/client/features/settlement/quarterly-report.ts", to: "src/client/features/billing/quarterly-report.ts" }) })) },
  "/api/watches": { channelReady: true, sources: [{ id: 1, name: "Uptime Kuma", createdAt: later(-900), lastReceivedAt: later(0) }, { id: 2, name: "Pulse home server", createdAt: later(-900), lastReceivedAt: null }],
    items: [watch(1, "web", "Customer checkout page in the Seoul region (production)", "https://checkout-production-seoul.shop.example.com/health/readiness/very/long/path", { responseMs: 128, certificate: { issuedAt: later(-900), expiresAt: later(1500) } }, { hidden: true }), watch(2, "web", "Company blog", "https://blog.example.com/", { ok: false, reason: { text: "오류 {status}로 답했습니다.", values: { status: 502 } }, certificate: { issuedAt: later(-900), expiresAt: later(200) } }),
      watch(3, "device", "Living room router", "192.168.0.1", { responseMs: 3 }), watch(4, "backup", "Orders database, nightly", ARCHIVE, { newest: { name: "2026/12/orders-2026-12-30-full-dump.sql.zst", at: later(-7), bytes: 7.3e9 } }, { restoreCheckedOn: "2026-11-02" }), watch(5, "web", "Paused", "https://old.example.com/", null, { enabled: false })],
    alerts: [alert(1, { title: "customer-checkout-production-seoul-idc-02-very-long-monitor-name", body: "connect ECONNREFUSED 10.0.0.7:443", count: 12 }), ...Array.from({ length: 8 }, (_, index) => alert(20 + index, { origin: "Pulse", title: `db-vm-${index} memory`, level: "warn", closedAt: later(-0.1) }))] },
  // 설치할 수 있는 컴퓨터는 고를 것이 모두 있고, 다른 컴퓨터는 직접 업데이트해야 한다.
  "/api/federation/nodes/n1/api/admin/updates": { enabled: true, current: "1.0.0", installKind: "desktop", canInstall: true, restartStopsChats: true, busy: true, autoPatch: true, checkedAt: later(-1), checkError: null, required: false, advisories: [], releasesUrl: "https://example.com/releases", choices: [{ version: "1.0.4", kind: "patch" }, { version: "1.1.0", kind: "minor" }], preview: { version: "1.2.0-preview.3" }, previews: true, localBuilds: { mode: "manual", version: "1.0.5-local.20261230", builtAt: later(-2), error: null, folder: "/workspace/builds" }, progress: null, installError: null, lastResult: null },
  "/api/federation/nodes/n2/api/admin/updates": { enabled: true, current: "0.9.0", installKind: "source", canInstall: false, choices: [{ version: "1.1.0", kind: "minor" }], progress: null },
});

// 설정 안이 아니라 따로 뜨는 창을 여는 항목이라 건너뛴다.
const CLI_SIGN_IN = ["CLI accounts and sign-in", "CLIアカウント・認証", "CLI 账号与登录"];

// 고른 언어와 폭으로 앱을 연다.
async function open(page: Page, language: string, width: number): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), language);
  await page.setViewportSize({ width, height: 844 });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    // 연결된 컴퓨터로 보낸 요청은 따로 정한 답이 없으면 메인과 같은 자료로 답한다.
    return route.fulfill({ json: RESPONSES[pathname] ?? RESPONSES[pathname.replace(/\/federation\/nodes\/\w+\/api/, "")] ?? (pathname.endsWith("/messages") ? { messages: [], hasMore: false } : {}) });
  });
}

// 맡은 화면 안에 남은 한국어와, 화면 밖으로 나가거나 단추 안에서 넘친 글을 찾는다.
async function problems(page: Page, where: string): Promise<string[]> {
  return page.locator("main.main:visible").last().evaluate((main, label) => {
    const found: string[] = [];
    for (const element of [main, ...main.querySelectorAll("*")]) {
      if (element.closest("[lang=ko]")) continue;
      const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent ?? "").join(" ").trim();
      const labels = ["aria-label", "title", "placeholder"].map((name) => element.getAttribute(name) ?? "");
      for (const text of [own, ...labels]) if (/[가-힣]/.test(text)) found.push(`${label} 한국어: ${text.slice(0, 60)}`);
      const box = element.getBoundingClientRect();
      if (!box.width) continue;
      // 옆 글이 길어져 고른 값이 안 보일 만큼 줄어든 칸과, 자기 칸을 넘어 옆의 표시와 겹친 목록 제목
      if (element.matches("select") && box.width < 64) found.push(`${label} 좁은 칸: ${element.getAttribute("aria-label")}`);
      if (element.matches(".settings-menu-text b") && element.scrollWidth > element.clientWidth + 1) found.push(`${label} 제목 겹침: ${own}`);
      if (!own) continue;
      const scrolls = (node: Element | null): boolean => !!node && node !== main && (/auto|scroll|hidden/.test(getComputedStyle(node).overflowX) || scrolls(node.parentElement));
      if ((box.right > innerWidth + 1 || box.left < -1) && !scrolls(element)) found.push(`${label} 화면 밖: ${own.slice(0, 60)}`);
      if (element.matches("button") && element.scrollWidth > element.clientWidth + 2 && getComputedStyle(element).textOverflow !== "ellipsis") found.push(`${label} 단추 넘침: ${own.slice(0, 60)}`);
    }
    // PC 폭에서는 표의 단추가 옆으로 밀려 잘리지 않아야 한다.
    if (innerWidth >= 1440) for (const table of main.querySelectorAll(".table-wrap")) if (table.scrollWidth > table.clientWidth + 1) found.push(`${label} 표 잘림 ${table.scrollWidth}/${table.clientWidth}`);
    if (document.documentElement.scrollWidth > innerWidth) found.push(`${label} 가로 넘침 ${document.documentElement.scrollWidth}`);
    return found;
  }, where);
}

// 확인용 그림. 평소에는 남기지 않는다.
async function shot(page: Page, name: string): Promise<void> {
  if (process.env.LANGUAGE_SHOTS) await page.screenshot({ path: `${process.env.LANGUAGE_SHOTS}/${name}.png`, fullPage: true });
}

test.use({ actionTimeout: 10_000 });

for (const [language, width] of [["en", 390], ["en", 1440], ["ja", 390], ["ja", 1440], ["zh-CN", 390], ["zh-CN", 1440]] as const) {
  const name = `${language}-${width}`;
  test(`${name}: 설정의 모든 항목이 고른 언어로 넘치지 않게 보인다`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await open(page, language, width);
    await page.goto("/?tab=settings");
    const items = page.locator(".settings-menu-group button");
    await expect(items.first()).toBeVisible();
    const found = await problems(page, "목록");
    await shot(page, `${name}-settings`);
    const count = await items.count();
    expect(count).toBeGreaterThan(20);
    for (let index = 0; index < count; index++) {
      const title = (await items.nth(index).locator("b").textContent())?.trim() ?? String(index);
      if (CLI_SIGN_IN.includes(title)) continue;
      await items.nth(index).click();
      const detail = page.locator(".settings-detail");
      // 하나가 안 떠도 나머지 항목까지 본다.
      if (!await detail.locator(".card, section, article").first().waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
        found.push(`${title} 안 뜸: ${errors.splice(0).join(" / ")}`);
        await page.goto("/?tab=settings"); await expect(items.first()).toBeVisible();
        continue;
      }
      if (await detail.locator(".security-check-card").count()) await detail.locator(".security-check-card button.primary").click();
      if (await detail.locator(".federation-settings-card").count()) await detail.locator(".federation-link button.primary").click();
      await detail.evaluate((element) => element.querySelectorAll("details").forEach((item) => { item.open = true; }));
      await page.waitForTimeout(150);
      found.push(...await problems(page, title));
      await shot(page, `${name}-settings-${String(index).padStart(2, "0")}`);
      if (width < 700) { await page.goBack(); await expect(items.first()).toBeVisible(); }
    }
    expect([...new Set(found)]).toEqual([]);
  });

  test(`${name}: 대시보드와 나머지 화면이 고른 언어로 넘치지 않게 보인다`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, language, width);
    const found: string[] = [];
    for (const tab of ["overview", "files", "instructions", "git", "schedules", "tools"]) {
      await page.goto(`/?project=1&tab=${tab}`);
      await expect(page.locator("main.main h2, main.main h3").first()).toBeVisible();
      await page.waitForTimeout(400);
      if (tab === "tools") await page.locator(".segmented button", { hasText: "MCP" }).click();
      found.push(...await problems(page, tab));
      await shot(page, `${name}-${tab}`);
      if (tab === "files") {
        await page.getByText("quarterly-settlement-report-final-reviewed.md").first().click();
        await page.waitForTimeout(300);
        found.push(...await problems(page, "files-preview")); await shot(page, `${name}-files-preview`);
      }
      if (tab === "git") {
        await page.locator(".git-tabs button").nth(1).click();
        for (const [index, row] of ["#4 Payment is charged twice", "#7 Speed up order search", ""].entries()) {
          const views = page.locator(".git-subtabs button");
          await views.nth(index).click();
          // 휴대폰에서는 하나를 고르면 목록이 접힌다.
          const list = page.locator(".github-list-toggle[aria-expanded=false]");
          if (row && await list.isVisible()) await list.click();
          if (row) await page.getByText(row).locator("visible=true").first().click();
          await page.waitForTimeout(300);
          found.push(...await problems(page, `git-${index}`)); await shot(page, `${name}-git-${index}`);
        }
      }
    }
    expect([...new Set(found)]).toEqual([]);
  });

  test(`${name}: 컴퓨터 관리 화면이 고른 언어로 넘치지 않게 보인다`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, language, width);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.goto("/?tab=computers");
    await expect(page.locator(".federation-project-chip").first()).toBeVisible();
    await expect(page.locator(".computer-status-card")).toHaveCount(5);
    const found = await problems(page, "computers");
    await shot(page, `${name}-computers`);
    await page.locator(".federation-computer-card", { hasText: OFFICE }).locator(".federation-card-actions button").nth(1).click();
    const tabs = page.locator(".computer-manage > .git-tabs button");
    await expect(tabs).toHaveCount(8);
    for (const [index, section] of ["status", "usage", "services", "terminals", "logs", "settings", "data", "watches"].entries()) {
      await tabs.nth(index).click();
      await page.waitForTimeout(400);
      if (section === "terminals") await page.locator(".computer-manage-row button").first().click();
      const items = section === "settings" ? page.locator(".computer-manage-settings > .computer-scope-picker select") : null;
      const count = items ? await items.locator("option").count() : 1;
      for (let item = 0; item < count; item++) {
        await items?.selectOption({ index: item });
        await page.locator(".computer-manage-body").evaluate((body) => body.querySelectorAll("details").forEach((entry) => { entry.open = true; }));
        await page.waitForTimeout(200);
        const where = `manage-${section}${items ? `-${await items.inputValue()}` : ""}`;
        // 고른 컴퓨터의 자료가 실제로 떠야 한다.
        if (!(await page.locator(".computer-manage-body").innerText()).trim() || await page.locator(".computer-manage-body [role=alert]").count()) found.push(`${where} 안 뜸`);
        found.push(...await problems(page, where)); await shot(page, `${name}-${where}`);
      }
    }
    expect([...new Set(found)]).toEqual([]);
  });
}
