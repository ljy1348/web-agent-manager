import { PROVIDER_LABELS } from "../../shared/providers";
import crypto from "node:crypto";
import type { AuthUser, Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { ServerCapacity } from "../core/server-capacity";
import type { Notifier } from "./notifier";
import { isChatIdle } from "./orchestration";
import { confirmPrompt, findPrompt, fixPrompt, mapPrompt, parseCode, parseDeclined, parseFindings, parseJudgements, parseMap, retestPrompt, RETRY_PROMPT, SEVERITIES, type Area, type Finding } from "./security-scan-prompts";
import type { SessionManager } from "./session-manager";
import { codeAge, codePlaces, changeBase, committedFiles, contentIds, EMPTY_BLOBS, exportSnapshot, findCode, headCommit, localFiles, snapshotChanges, stillHeld, workspaceTop, type HeldFile } from "./task-workspaces";
import type { DockerState } from "../../shared/work-routing";
import { OUTDATED_COMPUTER, placeOptions, readVerification, stopVerifications, type Computer, type DelegationState, type VerificationRequest, type VerificationRun } from "./verification-tasks";

const log = createLogger("security-scan");
const LOCAL_NAME = "이 컴퓨터";
const STALL_MS = 3 * 60_000;
// 한 채팅이 답하지 않고 계속 일하는 한도. 끝없이 사용량을 쓰지 않게 한다.
const TASK_LIMIT_MS = 90 * 60_000;
const BATCH = 8;
// 모두 해결될 때까지 고칠 때의 안전 한도와, 의견이 갈렸다고 보는 횟수(#215).
const MAX_FIX_ROUNDS = 5;
const MAX_DISPUTES = 2;
// 고를 수 있게 보여 줄 최근 브랜치와 작업 폴더 수.
const MAX_CODES = 30;
// 화면에 보여 주고 기억할 커밋하지 않은 파일 수. 넘는 것은 보내지 않는다.
const MAX_FILES = 2_000;
const MAX_OUTSIDE = 20_000;

// 깊이마다 나눠 볼 분야 수. 1이면 정리 없이 한 번에 찾는다.
export const SCAN_DEPTHS = [{ id: "quick", label: "빠르게", areas: 1 }, { id: "normal", label: "보통", areas: 3 }, { id: "deep", label: "꼼꼼하게", areas: 6 }] as const;

type Phase = "map" | "find" | "confirm" | "fix" | "retest";
export type ScanStatus = "running" | "done" | "stopped" | "failed";
interface Settings { depth: typeof SCAN_DEPTHS[number]["id"]; scope: "all" | "recent"; base: string | null; place: string; placeName: string; finders: Provider[]; judge: Provider | null; cores: number | null;
  // 검사하거나 다시 확인할 브랜치나 작업 폴더. 없으면 이 채팅의 폴더다(#262).
  code?: string | null;
  // 폴더마다 사용자가 보고 보내기로 했거나 고치면서 바뀐 커밋하지 않은 파일. 여기에 없는 파일은 사본에 넣지 않는다.
  seen?: Record<string, string[]>;
  // 고치기를 시키기 직전에 폴더마다 있던 커밋하지 않은 파일과, 그중 저장소에 없거나 무시된 파일. 읽지 못했거나 너무 많으면 null이다.
  // 고치기가 어떻게 끝나든 지우지 않는다. 멈춘 뒤에도 고치던 쪽은 계속 커밋할 수 있다.
  before?: Record<string, Before | null> | null;
  // 앞 회차와 앞 검사의 before를 폴더별로 더한 것
  earlier?: Record<string, Before>;
  // 사용자가 본 적 없는데 고치면서 커밋에 들어간 파일. 보고 고르기 전에는 사본에서 뺀다.
  held?: HeldFile[];
  // 고치기를 처음 시키기 전의 커밋. 그 뒤에 커밋된 내용은 원래 저장소에 있던 것으로 치지 않는다.
  heads?: string[];
  // 회차가 바뀌어도 기억할, 사용자가 본 적 없는 내용번호와 보고 보내기로 한 내용번호.
  unseen?: string[]; cleared?: string[];
  // 한 번이라도 before를 다 읽지 못한 적이 있다.
  partial?: boolean;
  // 고치기 전에 있던 작업 폴더와, 고치면서 새로 만든 작업 폴더. 새로 만든 것만 나중에 치운다.
  folders?: string[]; made?: string[];
  // 검사를 거절한 공급자와, 거절했거나 한 번도 해내지 못해 더 맡기지 않는 공급자(#256).
  declined?: Provider[]; unusable?: Provider[];
}
// files는 커밋과 다른 파일, outside는 그중 커밋에 없는 파일이다. unseen은 사용자가 본 적 없는 파일의 내용번호다.
interface Before { files: string[]; outside: string[]; unseen: string[]; head: string | null }
interface Task extends VerificationRun { key: string; name: string; provider: Provider; area: Area | null; ids: number[]; state: "pending" | "running" | "done" | "failed"; startedAt: number | null; retried: boolean; declined?: boolean; error: string }
interface ScanRow {
  id: string; chat_id: number; settings_json: string; head_commit: string | null; phase: Phase; status: ScanStatus; tasks_json: string; findings_json: string; overview: string; notes_json: string; repeat: number; round: number;
  prompt: string; prompt_at: string | null; idle_since: string | null; detail: string; created_by: number | null; created_at: string; ended_at: string | null;
}
export interface ScanView {
  id: string; status: ScanStatus; phase: Phase; settings: Settings; findings: Finding[]; overview: string; notes: string[]; repeat: boolean; round: number; detail: string; createdAt: string; endedAt: string | null;
  tasks: Array<Pick<Task, "name" | "provider" | "state" | "place" | "chatId" | "declined" | "error" | "attention">>;
}

interface Dependencies {
  database: AppDatabase;
  sessions: Partial<Pick<SessionManager, "stop" | "deliverPromptIfRunning">>;
  notifications?: Notifier;
  finishedAnswer(chatId: number, prompt: string, since: string): string | null;
  hasOpenWork(chatId: number): boolean;
  startVerification(request: VerificationRequest): Promise<unknown>;
  verificationStatus(delegationId: string): Promise<unknown>;
  // 다른 컴퓨터에서 연 확인 채팅을 닫는다.
  stopVerification?(delegationId: string): Promise<void>;
  computers(): Promise<Computer[]>;
  docker(place: string): Promise<DockerState | null>;
  // 다른 컴퓨터의 CPU 코어 수. 알 수 없으면 null이다.
  computerCores?(place: string): Promise<number | null>;
  validateProvider(provider: unknown): asserts provider is Provider;
  defaultJudge(provider: Provider): Provider;
  capacity(): ServerCapacity;
  now?: () => number;
}

const FRESH = { retest: null, retestNote: "", reply: "", disputed: false, disputes: 0, blocked: false } as const;
const BLOCKED = /flagged for|usage polic|content polic/i;
const SKIPPED = { state: "failed", declined: true, error: "앞에서 거절해 맡기지 않았습니다." } as const;
// 고치기 전에 있던 사용자의 파일에 대한 기억. 검사가 바뀌어도 이어받는다.
const MEMORY = ["before", "earlier", "held", "heads", "unseen", "cleared", "partial"] as const;
type Memory = Pick<Settings, typeof MEMORY[number] | "seen">;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const fail = (message: string, statusCode: number): Error => Object.assign(new Error(message), { statusCode });
// 목록에 있는 파일이거나 목록에 있는 폴더("/"로 끝남) 안의 파일인지 본다.
const within = (paths: string[]): ((file: string) => boolean) => { const known = new Set(paths); return (file) => known.has(file) || file.split("/").some((_, index, parts) => index > 0 && known.has(`${parts.slice(0, index).join("/")}/`)); };
// 회차마다 적은 것을 폴더별로 더한다.
const mergeBefore = (past: Settings["earlier"], next: Settings["before"]): Record<string, Before> => {
  const join = (left: string[], right: string[]): string[] => [...new Set([...left, ...right])]; const result = { ...past };
  for (const [top, item] of Object.entries(next ?? {})) { const old = result[top]; if (item) result[top] = old ? { files: join(old.files, item.files), outside: join(old.outside, item.outside), unseen: join(old.unseen, item.unseen), head: old.head } : item; }
  return result;
};
const batches = <Item>(items: Item[]): Item[][] => Array.from({ length: Math.ceil(items.length / BATCH) }, (_, index) => items.slice(index * BATCH, (index + 1) * BATCH));

// 내 프로젝트의 사본에서 취약점을 찾고, 다른 에이전트가 확인하고, 고른 것을 고친 뒤 다시 확인한다(#213).
export class SecurityScanService {
  private readonly advancing = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly dependencies: Dependencies) { this.now = dependencies.now ?? Date.now; }

  latest(chatId: number): ScanView | null { const row = this.latestRow(chatId); return row ? this.view(row) : null; }

  // 고를 수 있는 설정. 처음에는 이 채팅과 다른 공급자가 찾게 골라 둔다(#253).
  async options(chatId: number): Promise<unknown> {
    const chat = this.dependencies.database.prepare("SELECT c.provider, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { provider: Provider; workspace: string } | undefined;
    if (!chat) throw fail("채팅을 찾을 수 없습니다.", 404);
    return { depths: SCAN_DEPTHS, finders: [this.defaultFinder(chat.provider)], declined: this.declinedBefore(), code: await codeAge(chat.workspace), codes: (await codePlaces(chat.workspace).catch(() => [])).slice(0, MAX_CODES), ...await placeOptions(this.dependencies) };
  }

  // 사본에 들어갈 커밋하지 않은 파일. 검사하거나 다시 확인하기 전에 보고 뺄 수 있다.
  async files(chatId: number, code: string | null): Promise<{ files: string[]; total: number }> {
    const chat = this.dependencies.database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string } | undefined;
    if (!chat) throw fail("채팅을 찾을 수 없습니다.", 404);
    const source = await this.source(chat.workspace, code);
    const { shown } = await this.heldIn(this.memory(chatId), source);
    const files = [...new Set([...shown, ...source.ref ? [] : await snapshotChanges(source.cwd)])];
    return { files: files.slice(0, MAX_FILES), total: files.length };
  }

  // 화면에서 보고 보내기로 한 파일. 목록을 보내지 않은 요청은 아무것도 보지 않은 것으로 다룬다.
  private shown(input: Record<string, unknown>): string[] {
    return Array.isArray(input.files) ? input.files.filter((file): file is string => typeof file === "string" && file !== "").slice(0, MAX_FILES) : [];
  }

  // 보여 준 적이 없어 뺀 파일을 기록에 남긴다. 빠진 파일이 있으면 확인 결과가 다를 수 있다.
  private noteHidden(id: string, files: string[], held: string[] = []): void {
    for (const [paths, what] of [[files, "커밋하지 않은 파일"], [held, "파일이 고치면서 커밋에 들어갔습니다. 저장소에 올리기 전에 확인하세요. 이 파일"]] as const) {
      if (!paths.length) continue;
      const note = `보여 준 적이 없는 ${what} ${paths.length}개는 사본에서 뺐습니다. 넣으려면 '이미 고쳤으면 다시 확인만 하기'에서 고르세요: ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? " 등" : ""}`;
      this.noteOnce(id, note);
    }
  }

  // 같은 글을 되풀이해 남기지 않는다.
  private noteOnce(id: string, note: string): void { if (!this.find(id)!.notes_json.includes(JSON.stringify(note))) this.note(id, note); }

  // 고치기 직전에 폴더마다 있던 커밋하지 않은 파일을 적어 둔다. 고치면서 바뀐 파일과 원래 있던 사용자의 파일을 가르는 데 쓴다.
  private async uncommitted(folders: string[], seen: Settings["seen"] = {}): Promise<Record<string, Before | null>> {
    const shown = new Set<string>();
    const read = async (folder: string, top: string): Promise<Before | null> => {
      const { outside, changed, ids, staged } = await localFiles(folder); const files = [...new Set([...await snapshotChanges(folder), ...changed])];
      if (files.length > MAX_FILES || outside.length > MAX_OUTSIDE) return null;
      for (const file of seen[top] ?? []) { const id = ids.get(file); if (id) shown.add(id); }
      const known = new Set(seen[top]); const unknown = (file: string): boolean => !known.has(file);
      return { files: files.filter(unknown), outside: outside.filter(unknown), unseen: [...new Set([...ids.values(), ...staged])], head: await headCommit(folder) };
    };
    const result: Record<string, Before | null> = {};
    for (const folder of folders) { const top = await workspaceTop(folder).catch(() => folder); result[top] = await read(folder, top).catch(() => null); }
    for (const item of Object.values(result)) if (item) item.unseen = item.unseen.filter((id) => !shown.has(id));
    return result;
  }

  // 고치기 전에 모든 폴더에 있던, 사용자가 본 적 없는 파일을 가려낸다. 어느 폴더로 복사했든 이름이나 내용으로 알아보고, 이미 커밋돼 있던 것은 뺀다.
  private async unseen(settings: Memory, cwd: string): Promise<{ named: (file: string) => boolean; ids: Set<string>; known: Map<string, string> }> {
    const folders = [settings.before, settings.earlier].flatMap((group) => Object.values(group ?? {})).flatMap((item) => item ?? []); const shown = new Set(Object.values(settings.seen ?? {}).flat());
    const known = new Map<string, string>(); const ids = new Set([...settings.unseen ?? [], ...folders.flatMap((item) => item.unseen)]);
    for (const head of settings.heads ?? new Set(folders.flatMap((item) => item.head ?? []))) {
      const files = await committedFiles(cwd, head); const held = new Set(stillHeld(settings.held ?? [], files).map((item) => item.file));
      for (const [file, entry] of files) { if (held.has(file)) continue; if (!known.has(file)) known.set(file, entry); ids.delete(entry.split(" ")[1]); }
    }
    for (const id of settings.cleared ?? []) ids.delete(id);
    const outside = within(folders.flatMap((item) => item.outside));
    return { named: (file) => outside(file) && !shown.has(file) && !known.has(file), ids, known };
  }

  // 앞 회차까지 적은 것. 지금은 고쳐 둔 것이 없고 커밋된 내용도 처음 그대로인 파일은 사용자의 내용이 남지 않았으므로, 고치는 쪽이 새로 고친 것을 가리지 않게 뺀다.
  private async settled(settings: Memory, now: Record<string, Before | null>): Promise<Record<string, Before>> {
    const earlier = mergeBefore(settings.earlier, settings.before);
    for (const [top, item] of Object.entries(earlier)) {
      if (!item.files.length || !now[top]) continue;
      const { known } = await this.unseen(settings, top); const files = await committedFiles(top, "HEAD"); const dirty = new Set(now[top].files);
      earlier[top] = { ...item, files: item.files.filter((file) => dirty.has(file) || !files.has(file) || files.get(file) !== known.get(file)) };
    }
    return earlier;
  }

  // 고친 뒤 다시 확인할 폴더에서 보낼 파일. 사용자가 본 것과 고치면서 바뀐 것만 넣는다. 고치기 전에 없던 폴더는 고치면서 만든 것이지만, 사용자의 파일을 복사해 두었을 수 있다.
  private async afterFix(settings: Settings, cwd: string): Promise<{ top: string; files: string[]; hidden: string[] }> {
    const others = await this.unseen(settings, cwd);
    const top = await workspaceTop(cwd); const seen = new Set(settings.seen?.[top]); const files = await snapshotChanges(cwd);
    const before = !settings.before ? null : top in settings.before ? settings.before[top] : { files: [], outside: [] };
    // .gitignore가 바뀌면 원래 있던 무시된 파일이 새 파일처럼 나타나므로 그때 무시된 것도 견준다.
    const old = before && within([...before.files, ...before.outside]);
    const ids = await contentIds(cwd, files);
    const allowed = (file: string): boolean => seen.has(file) || (old !== null && !old(file) && !others.named(file) && !others.ids.has(ids.get(file) ?? ""));
    return { top, files: files.filter(allowed), hidden: files.filter((file) => !allowed(file)) };
  }

  // 고치기 전에 커밋하지 않았던 사용자의 파일이 커밋에 들어갔는지 본다. 커밋된 코드는 그대로 보내므로 따로 되돌리거나 빼야 한다.
  // 사용자가 고쳐 둔 파일을 그 폴더에서 더 고쳐 커밋했으면 둘이 섞여 있으므로, 커밋하지 않았을 때와 같이 보내지 않는다.
  // 고치기가 멈췄거나 다른 브랜치에 커밋하고 알리지 않았을 수 있어, 코드를 보내거나 목록을 보여 줄 때마다 그 코드에서 다시 찾는다. shown은 그 코드에서 지금 가리는 파일이다.
  private async heldIn(settings: Memory, source: { cwd: string; ref: string | null }): Promise<{ held: HeldFile[]; unseen: string[]; shown: string[] }> {
    if (!settings.before && !settings.earlier && !settings.held?.length) return { held: [], unseen: settings.unseen ?? [], shown: [] };
    const { cwd } = source; const cleared = new Set(settings.cleared);
    const others = await this.unseen(settings, cwd); const held = new Map((settings.held ?? []).map((item) => [item.file, item]));
    const top = await workspaceTop(cwd); const seen = new Set(settings.seen?.[top]); const mixed = new Set([settings.before, settings.earlier].flatMap((group) => group?.[top]?.files ?? []).filter((file) => !seen.has(file)));
    const unseen = new Set(others.ids);
    const files = await committedFiles(cwd, source.ref ?? "HEAD");
    for (const [file, entry] of files) {
      const id = entry.split(" ")[1]; const old = others.known.get(file) ?? null;
      if (held.has(file) || entry === old || cleared.has(id) || !(others.named(file) || others.ids.has(id) || mixed.has(file))) continue;
      held.set(file, { file, to: old }); if (!EMPTY_BLOBS.includes(id)) unseen.add(id);
    }
    return { held: [...held.values()], unseen: [...unseen], shown: stillHeld([...held.values()], files).map((item) => item.file) };
  }

  // 사용자가 보고 보내기로 한 파일의 내용번호. 다음 회차에 다시 가리지 않게 기억한다.
  private async chosenIds(source: { cwd: string; ref: string | null }, files: string[], held: HeldFile[] = []): Promise<string[]> {
    const chosen = new Set(files); const local = source.ref ? [] : (await snapshotChanges(source.cwd)).filter((file) => chosen.has(file));
    const committed = held.length ? stillHeld(held, await committedFiles(source.cwd, source.ref ?? "HEAD")).filter((item) => chosen.has(item.file)).map((item) => item.entry.split(" ")[1]) : [];
    return [...new Set([...(await contentIds(source.cwd, local)).values(), ...committed])];
  }

  // 이 채팅과 다른 공급자를 고르되, 지난 검사에서 거절한 공급자는 피한다(#256).
  private defaultFinder(provider: Provider): Provider {
    const other = this.dependencies.defaultJudge(provider); const declined = this.declinedBefore();
    return [other, provider].find((item) => !declined.includes(item)) ?? other;
  }

  // 가장 최근에 맡겼을 때 거절한 공급자들. 그 뒤 검사를 끝까지 해냈으면 뺀다.
  private declinedBefore(): Provider[] {
    const rows = this.dependencies.database.prepare("SELECT status, settings_json FROM security_scans ORDER BY created_at DESC, rowid DESC LIMIT 50").all() as Array<Pick<ScanRow, "status" | "settings_json">>;
    const latest = new Map<Provider, boolean>();
    for (const row of rows) {
      const { finders, declined = [], unusable = [] } = this.settings(row);
      for (const item of [...declined, ...row.status === "done" ? finders.filter((finder) => !unusable.includes(finder)) : []]) if (!latest.has(item)) latest.set(item, declined.includes(item));
    }
    return [...latest].filter(([, value]) => value).map(([item]) => item);
  }

  // 고른 브랜치나 작업 폴더의 코드를 꺼낼 곳. 작업 폴더가 있으면 커밋하지 않은 것까지, 없으면 브랜치의 마지막 커밋을 쓴다.
  private async source(workspace: string, code: string | null | undefined): Promise<{ cwd: string; ref: string | null; code: string | null }> {
    if (!code) return { cwd: workspace, ref: null, code: null };
    const place = await findCode(workspace, code);
    if (!place) throw fail(`이 저장소에서 브랜치나 작업 폴더를 찾지 못했습니다: ${code}`, 400);
    return { cwd: place.folder ?? workspace, ref: place.folder ? null : `refs/heads/${place.branch}`, code: place.current ? null : place.id };
  }

  async start(chatId: number, input: Record<string, unknown>, user: AuthUser): Promise<ScanView> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT c.provider, c.project_id, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND c.delete_requested_at IS NULL").get(chatId) as { provider: Provider; project_id: number; workspace: string } | undefined;
    if (!chat) throw fail("채팅을 찾을 수 없습니다.", 404);
    const depth = SCAN_DEPTHS.find((item) => item.id === (input.depth ?? "normal"));
    if (!depth || !["all", "recent"].includes(String(input.scope ?? "all"))) throw fail("검사 범위와 깊이를 골라주세요.", 400);
    const place = String(input.place ?? "");
    const computer = place ? (await this.dependencies.computers()).find((item) => item.id === place) : { name: LOCAL_NAME };
    if (!computer) throw fail("검사할 컴퓨터를 골라주세요.", 400);
    if (place && await this.dependencies.docker(place).catch(() => undefined) === null) throw fail(OUTDATED_COMPUTER, 400);
    const wanted: unknown[] = Array.isArray(input.finders) && input.finders.length ? input.finders : [input.finder || this.defaultFinder(chat.provider)];
    const finders = [...new Set(wanted)].map((item) => { this.dependencies.validateProvider(item); return item; });
    const judge: unknown = input.judge || null; if (judge) this.dependencies.validateProvider(judge);
    const source = await this.source(chat.workspace, typeof input.code === "string" ? input.code : null);
    let base: string | null = null;
    if (input.scope === "recent") {
      // 같은 프로젝트를 끝까지 검사한 적이 있으면 그 뒤에 바뀐 것만 본다.
      const previous = database.prepare("SELECT s.head_commit AS head FROM security_scans s JOIN chats c ON c.id = s.chat_id WHERE c.project_id = ? AND s.status = 'done' AND s.head_commit IS NOT NULL ORDER BY s.created_at DESC LIMIT 1").get(chat.project_id) as { head: string } | undefined;
      base = await changeBase(source.cwd, previous?.head ?? null, source.ref);
      if (!base) throw fail("바뀐 코드를 찾지 못했습니다. 전체를 검사해주세요.", 400);
    }
    // 보낼 수 있는 폴더인지 먼저 확인해, 채팅을 열기 전에 이유를 알린다.
    const files = this.shown(input);
    await this.checkSource(source, base, files);
    const past = this.memory(chatId); const found = await this.heldIn(past, source); const held = found.held.filter((item) => !files.includes(item.file));
    const cleared = [...new Set([...past.cleared ?? [], ...await this.chosenIds(source, files, found.held)])];
    const hidden = source.ref || Array.isArray(input.files) ? [] : await snapshotChanges(source.cwd);
    if (this.running(chatId)) throw fail("이미 검사하고 있습니다.", 409);
    const settings: Settings = { ...past, code: source.code, seen: source.ref ? {} : { [await workspaceTop(source.cwd)]: files }, held, cleared, unseen: found.unseen, depth: depth.id, scope: base ? "recent" : "all", base, place, placeName: computer.name, finders, judge: judge as Provider | null, cores: place ? await this.dependencies.computerCores?.(place).catch(() => null) ?? null : null };
    const quick = depth.areas === 1; const id = crypto.randomUUID();
    const tasks = quick ? finders.map((finder) => this.task(place, "전체", finder)) : [this.task(place, "위험한 곳 정리", finders[0])];
    database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, head_commit, phase, tasks_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, chatId, JSON.stringify(settings), await headCommit(source.cwd, source.ref ?? "HEAD"), quick ? "find" : "map", JSON.stringify(tasks), user.id, this.timestamp());
    this.noteHidden(id, hidden, Array.isArray(input.files) ? [] : found.shown);
    writeAudit(database, user.id, "chat.security_scan.start", "chat", chatId, { scanId: id, depth: depth.id, finders, scope: settings.scope, remote: Boolean(place) });
    void this.advanceAll().catch(() => undefined);
    return this.view(this.find(id)!);
  }

  // 사본을 만들 수 있는지 채팅을 열기 전에 확인한다.
  private async checkSource(source: { cwd: string; ref: string | null }, base: string | null, files: string[]): Promise<void> {
    await exportSnapshot(source.cwd, base, source.ref, files).catch((error: unknown) => { throw fail(/not a git repository/i.test(messageOf(error)) ? "Git 저장소가 아니어서 검사할 수 없습니다. 채팅에서 `git init`을 먼저 해주세요." : messageOf(error), 400); });
  }

  // 고치기를 시키지 않고, 고른 브랜치나 작업 폴더의 코드로 다시 확인만 한다. 이미 고쳐 둔 코드를 반영하기 전에 볼 때 쓴다(#262).
  async retest(chatId: number, input: Record<string, unknown>, user: AuthUser): Promise<ScanView> {
    const { database } = this.dependencies; const row = this.latestRow(chatId);
    if (!row) throw fail("검사한 결과가 없습니다.", 404);
    const chat = database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string };
    const source = await this.source(chat.workspace, typeof input.code === "string" ? input.code : null);
    const files = this.shown(input);
    await this.checkSource(source, null, files);
    const hidden = source.ref || Array.isArray(input.files) ? [] : await snapshotChanges(source.cwd); const top = await workspaceTop(source.cwd);
    const past = this.settings(row); const memory = this.memory(chatId); const found = await this.heldIn({ ...memory, seen: past.seen }, source); const cleared = [...new Set([...memory.cleared ?? [], ...await this.chosenIds(source, files, found.held)])];
    if (this.running(chatId)) throw fail("진행 중인 검사가 끝난 뒤 다시 확인할 수 있습니다.", 409);
    const findings = this.findings(this.find(row.id)!); const ids = Array.isArray(input.ids) && input.ids.length ? input.ids.map(Number) : findings.map((item) => item.id);
    const chosen = findings.filter((item) => ids.includes(item.id) && item.status !== "false" && item.retest !== "fixed");
    if (!chosen.length) throw fail("다시 확인할 항목이 없습니다.", 400);
    for (const item of chosen) Object.assign(item, { ...FRESH, reply: item.reply, retest: "fixing" });
    database.prepare("UPDATE security_scans SET status = 'running', phase = 'retest', repeat = 0, round = 1, settings_json = ?, tasks_json = ?, findings_json = ?, prompt = '', prompt_at = NULL, idle_since = NULL, detail = '', ended_at = NULL WHERE id = ? AND status <> 'running'")
      .run(JSON.stringify({ ...past, ...memory, code: source.code, seen: { ...past.seen, ...(source.ref ? {} : { [top]: files }) }, held: found.held.filter((item) => !files.includes(item.file)), unseen: found.unseen, cleared }), JSON.stringify(this.judgeTasks(row, chosen, "다시 확인")), JSON.stringify(findings), row.id);
    this.noteHidden(row.id, hidden, Array.isArray(input.files) ? [] : found.shown);
    writeAudit(database, user.id, "chat.security_scan.retest", "chat", chatId, { scanId: row.id, count: chosen.length });
    void this.advanceAll().catch(() => undefined);
    return this.latest(chatId)!;
  }

  // 고른 취약점을 이 채팅에서 고치게 하고, 끝나면 새 사본에서 다시 확인한다. repeat이면 모두 해결될 때까지 되풀이하고, 고르지 않으면 남은 것 전부다(#215).
  fix(chatId: number, input: Record<string, unknown>, user: AuthUser): ScanView {
    const { database } = this.dependencies;
    const row = this.latestRow(chatId);
    if (!row) throw fail("검사한 결과가 없습니다.", 404);
    if (row.status === "running") throw fail("검사가 끝난 뒤 고칠 수 있습니다.", 409);
    const findings = this.findings(row); const repeat = input.repeat === true; const ids = Array.isArray(input.ids) ? input.ids.map(Number) : repeat ? findings.map((item) => item.id) : [];
    const chosen = findings.filter((item) => ids.includes(item.id) && item.status !== "false" && item.retest !== "fixed");
    if (!chosen.length) throw fail("고칠 항목을 골라주세요.", 400);
    if ((database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId) as { status: string }).status !== "running") throw fail("터미널을 시작한 뒤 다시 눌러주세요.", 400);
    if (database.prepare("SELECT 1 FROM goal_runs WHERE chat_id = ? AND status = 'running' UNION ALL SELECT 1 FROM assignment_runs WHERE chat_id = ? AND status = 'running'").get(chatId, chatId)) throw fail("이 채팅에서 진행 중인 과제나 목표 반복이 끝난 뒤 고칠 수 있습니다.", 409);
    for (const item of chosen) Object.assign(item, { ...FRESH, retest: "fixing" });
    database.prepare("UPDATE security_scans SET status = 'running', phase = 'fix', repeat = ?, round = 1, tasks_json = '[]', findings_json = ?, prompt = '', prompt_at = NULL, idle_since = NULL, detail = '', ended_at = NULL WHERE id = ? AND status <> 'running'").run(repeat ? 1 : 0, JSON.stringify(findings), row.id);
    writeAudit(database, user.id, "chat.security_scan.fix", "chat", chatId, { scanId: row.id, count: chosen.length, repeat });
    void this.advanceAll().catch(() => undefined);
    return this.latest(chatId)!;
  }

  // 사용자가 문제가 아니라고 정한다. 두 에이전트의 의견이 갈렸을 때 목록에서 뺀다.
  dismiss(chatId: number, input: Record<string, unknown>, user: AuthUser): ScanView {
    const row = this.latestRow(chatId); const findings = row ? this.findings(row) : [];
    const finding = findings.find((item) => item.id === Number(input.id) && item.status !== "false");
    if (!row || !finding) throw fail("취약점을 찾을 수 없습니다.", 404);
    if (row.status === "running") throw fail("검사가 끝난 뒤 바꿀 수 있습니다.", 409);
    Object.assign(finding, { status: "false", retest: null, evidence: "사용자가 문제가 아니라고 정했습니다." });
    this.dependencies.database.prepare("UPDATE security_scans SET findings_json = ? WHERE id = ? AND status <> 'running'").run(JSON.stringify(findings), row.id);
    writeAudit(this.dependencies.database, user.id, "chat.security_scan.dismiss", "chat", chatId, { scanId: row.id, findingId: finding.id });
    return this.latest(chatId)!;
  }

  // 검사를 멈춘다. 작업 채팅이 하던 일은 끊지 않고, 검사하던 채팅은 닫는다. 찾은 것은 남긴다.
  async stop(chatId: number, user: AuthUser | null, detail = "사용자가 멈췄습니다."): Promise<ScanView | null> {
    const row = this.running(chatId);
    if (row) {
      this.end(row, "stopped", detail);
      writeAudit(this.dependencies.database, user?.id ?? null, "chat.security_scan.stop", "chat", chatId, { scanId: row.id, phase: row.phase });
      await this.stopTasks(this.tasks(row));
    }
    return this.latest(chatId);
  }

  // 작업 채팅을 중단했을 때는 고치던 것만 멈춘다. 따로 도는 검사는 그대로 둔다.
  async stopFix(chatId: number, user: AuthUser | null, detail: string): Promise<void> { if (this.running(chatId)?.phase === "fix") await this.stop(chatId, user, detail); }

  async advanceAll(): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT id FROM security_scans WHERE status = 'running'").all() as Array<{ id: string }>;
    await Promise.all(rows.map(async ({ id }) => {
      if (this.advancing.has(id)) return;
      this.advancing.add(id);
      try { await this.advance(this.find(id)!); } catch (error) { this.finish(id, "failed", messageOf(error)); } finally { this.advancing.delete(id); }
    }));
  }

  private async advance(row: ScanRow): Promise<void> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT c.status, c.delete_requested_at, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(row.chat_id) as { status: string; delete_requested_at: string | null; workspace: string } | undefined;
    if (!chat || chat.delete_requested_at) return this.finish(row.id, "stopped", "채팅을 지워 멈췄습니다.");
    if (row.phase === "fix") return this.advanceFix(row, chat.status, chat.workspace);
    const settings = this.settings(row); const tasks = this.tasks(row); const findings = this.findings(row);
    const save = (): boolean => this.update(row.id, { tasks_json: JSON.stringify(tasks), findings_json: JSON.stringify(findings) });
    await Promise.all(tasks.filter((task) => task.state === "running").map((task) => this.readTask(row, task, tasks, findings)));
    // 나눠 볼 분야가 정해지면 바로 찾기로 넘어간다. 그대로 두면 분야마다 정리를 다시 시킨다.
    if (row.phase === "map" && tasks.some((task) => task.area)) { if (save()) this.nextPhase(this.find(row.id)!, tasks, findings); return; }
    // 검사하는 컴퓨터의 코어 수에 맞춰 함께 돌린다. 다른 컴퓨터의 사양을 모르면 하나씩 한다.
    const cores = settings.place ? settings.cores ?? 1 : this.dependencies.capacity().cpuCores;
    const limit = Math.max(1, Math.min(Math.max(3, settings.finders.length), Math.floor(cores / 2)));
    const free = limit - tasks.filter((task) => task.state === "running").length;
    const next = tasks.filter((task) => task.state === "pending").slice(0, Math.max(0, free));
    if (next.length) {
      if (!save()) return this.stopTasks(tasks);
      const source = await this.source(chat.workspace, settings.code);
      const bundle = await exportSnapshot(source.cwd, row.phase === "retest" ? null : settings.base, source.ref, settings.seen?.[await workspaceTop(source.cwd)] ?? [], (await this.heldIn(settings, source)).held);
      await Promise.all(next.map((task) => this.openTask(row, task, bundle, tasks, findings)));
    }
    // 맡기는 사이 사용자가 멈췄으면 막 연 채팅을 닫는다.
    if (!save()) return this.stopTasks(tasks);
    if (tasks.some((task) => task.state === "pending" || task.state === "running")) return;
    this.nextPhase(this.find(row.id)!, tasks, findings);
  }

  private async openTask(row: ScanRow, task: Task, bundle: string, tasks: Task[], findings: Finding[]): Promise<void> {
    const { scope } = this.settings(row); const recent = scope === "recent"; const mine = findings.filter((item) => task.ids.includes(item.id));
    const prompt = row.phase === "map" ? mapPrompt(this.areaLimit(row), recent) : row.phase === "find" ? findPrompt(task.area, row.overview, recent) : row.phase === "confirm" ? confirmPrompt(mine) : retestPrompt(mine);
    task.startedAt = this.now();
    try {
      const sent = await this.dependencies.startVerification({ chatId: row.chat_id, place: task.place, branch: `wam/${row.id.slice(0, 8)}/scan-${task.key.slice(0, 8)}`, bundle, prompt, provider: task.provider, key: `scan:${task.key}` }) as DelegationState;
      Object.assign(task, { state: "running", delegationId: sent.delegation.id, chatId: sent.delegation.target_chat_id });
    } catch (error) {
      log.warn("task_start_failed", { scanId: row.id, phase: row.phase, remote: Boolean(task.place), error: messageOf(error) });
      Object.assign(task, { state: "failed", error: `검사를 시작하지 못했습니다. ${messageOf(error)}` });
      this.handOver(row, task, tasks, findings);
    }
  }

  // 답을 읽어 결과를 모은다. 형식을 읽지 못하면 같은 채팅에 한 번만 다시 묻는다.
  private async readTask(row: ScanRow, task: Task, tasks: Task[], findings: Finding[]): Promise<void> {
    let { response, error, turnError } = await readVerification(this.dependencies.database, task, (id) => this.dependencies.verificationStatus(id), this.now());
    if (response === undefined && !error && this.now() - task.startedAt! > TASK_LIMIT_MS) error = "너무 오래 걸려 멈췄습니다.";
    if (response === undefined && !error) return;
    // 공급자가 요청을 막은 것도 거절로 본다(#257).
    const reason = response !== undefined ? parseDeclined(response) : turnError && BLOCKED.test(turnError) ? turnError.slice(0, 300) : null;
    if (reason) {
      Object.assign(task, { state: "failed", declined: true, error: `검사를 거절했습니다. ${reason}` });
      this.exclude(row.id, [task.provider], true);
      // 거절한 공급자에게 남은 분야를 또 보내 사용량을 쓰지 않는다.
      if (row.phase === "find") for (const item of tasks) if (item.state === "pending" && item.provider === task.provider) Object.assign(item, SKIPPED);
      this.handOver(row, task, tasks, findings);
      await this.stopTasks([task]);
      return;
    }
    if (response !== undefined) {
      if (this.accept(row, task, response, tasks, findings)) { task.state = "done"; await this.stopTasks([task]); return; }
      if (!task.retried && task.chatId) {
        task.retried = true;
        try {
          const sent = await this.dependencies.startVerification({ chatId: row.chat_id, place: task.place, branch: "", bundle: "", prompt: RETRY_PROMPT, provider: task.provider, key: `scan:${task.key}:again`, targetChatId: task.chatId }) as DelegationState;
          Object.assign(task, { delegationId: sent.delegation.id, idleSince: null });
          return;
        } catch (caught) { error = messageOf(caught); }
      }
      error ??= "검사 결과를 읽지 못했습니다.";
    }
    Object.assign(task, { state: "failed", error });
    if (turnError) this.handOver(row, task, tasks, findings);
    await this.stopTasks([task]);
  }

  // 하지 못한 정리와 확인을 아직 맡기지 않은 다른 공급자에게 넘긴다. 사용자가 정한 확인 담당은 바꾸지 않는다(#256).
  private handOver(row: ScanRow, task: Task, tasks: Task[], findings: Finding[]): void {
    if (row.phase === "find") return;
    const settings = this.settings(this.find(row.id)!);
    const tried = tasks.filter((item) => row.phase === "map" || item.ids.some((id) => task.ids.includes(id))).map((item) => item.provider);
    const candidates = row.phase === "map" ? settings.finders.filter((item) => !settings.unusable?.includes(item)) : settings.judge ? [] : this.judges(settings, findings.filter((item) => task.ids.includes(item.id)));
    const next = candidates.find((item) => !tried.includes(item));
    if (next) tasks.push({ ...this.task(task.place, task.name, next), ids: task.ids });
  }

  // 이 검사에서 더 맡기지 않을 공급자를 적는다.
  private exclude(id: string, providers: Provider[], declined = false): void {
    const settings = this.settings(this.find(id)!); const add = (list: Provider[] = []): Provider[] => [...new Set([...list, ...providers])];
    this.update(id, { settings_json: JSON.stringify({ ...settings, unusable: add(settings.unusable), ...(declined ? { declined: add(settings.declined) } : {}) }) });
  }

  private accept(row: ScanRow, task: Task, response: string, tasks: Task[], findings: Finding[]): boolean {
    if (row.phase === "map") {
      const map = parseMap(response, this.areaLimit(row));
      if (!map) return false;
      this.update(row.id, { overview: map.overview });
      task.area = null;
      const { finders, declined = [] } = this.settings(this.find(row.id)!);
      tasks.push(...map.areas.flatMap((area) => finders.map((finder) => ({ ...this.task(task.place, area.name, finder), area, ...(declined.includes(finder) ? SKIPPED : {}) }))));
      return true;
    }
    if (row.phase === "find") {
      const found = parseFindings(response);
      if (!found) return false;
      this.note(row.id, `${task.name} · ${PROVIDER_LABELS[task.provider]}: ${found.covered || "본 범위를 적지 않았습니다."}`);
      for (const item of found.findings) {
        // 나눠 찾은 에이전트가 같은 곳을 함께 적으면 하나로 합치고 더 심각한 쪽을 따른다.
        const same = findings.find((other) => other.file === item.file && other.line !== null && other.line === item.line);
        if (same) { same.by = [...new Set([...same.by ?? [], task.provider])]; if (SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(same.severity)) Object.assign(same, item); continue; }
        findings.push({ ...item, id: findings.length + 1, status: "new", evidence: "", ...FRESH, by: [task.provider] });
      }
      return true;
    }
    const results = parseJudgements(response, row.phase === "confirm" ? ["confirmed", "unconfirmed", "false"] : ["fixed", "false", "open", "unknown"]);
    if (!results) return false;
    for (const result of results.filter((item) => task.ids.includes(item.id))) {
      const finding = findings.find((item) => item.id === result.id)!;
      if (row.phase === "confirm") Object.assign(finding, { status: result.verdict, evidence: result.evidence, severity: result.severity ?? finding.severity });
      else if (result.verdict === "false") Object.assign(finding, { status: "false", retest: null, evidence: result.evidence || finding.reply });
      else Object.assign(finding, { retest: result.verdict, retestNote: result.evidence, disputes: finding.disputes + (finding.disputed && result.verdict === "open" ? 1 : 0) });
    }
    // 고치다가 새로 생긴 문제도 목록에 넣어 이어서 해결한다.
    if (row.phase === "retest") for (const item of parseFindings(response)?.findings ?? []) {
      if (!findings.some((other) => other.title === item.title && other.file === item.file)) findings.push({ ...item, id: findings.length + 1, status: "unconfirmed", evidence: "고친 뒤 다시 확인하다가 찾았습니다.", ...FRESH, retest: "open" });
    }
    return true;
  }

  private nextPhase(row: ScanRow, tasks: Task[], findings: Finding[]): void {
    const errors = tasks.filter((task) => task.state === "failed");
    for (const task of errors) this.note(row.id, `${task.name} · ${PROVIDER_LABELS[task.provider]}: ${task.error}`);
    if (row.phase === "map") {
      const areas = tasks.filter((task) => task.area);
      if (!areas.length) return this.finish(row.id, "failed", errors[0]?.error ?? "검사할 곳을 정하지 못했습니다.");
      this.update(row.id, { phase: "find", tasks_json: JSON.stringify(areas) });
      return;
    }
    if (row.phase === "find") {
      if (errors.length === tasks.length) return this.finish(row.id, "failed", errors[0].error);
      if (!findings.length) return this.finish(row.id, "done", `취약점을 찾지 못했습니다.${errors.length ? ` 검사 ${errors.length}개는 끝내지 못했습니다.` : ""} 안전하다는 보장은 아닙니다.${this.declinedNote(row.id)}`);
      // 맡은 분야를 하나도 해내지 못한 공급자에게는 확인도 맡기지 않는다.
      this.exclude(row.id, this.settings(row).finders.filter((finder) => tasks.every((task) => task.provider !== finder || task.state === "failed")));
      const sorted = [...findings].sort((left, right) => SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity));
      this.update(row.id, { phase: "confirm", tasks_json: JSON.stringify(this.judgeTasks(this.find(row.id)!, sorted, "확인")) });
      return;
    }
    if (row.phase === "confirm") {
      for (const item of findings) if (item.status === "new") Object.assign(item, { status: "unconfirmed", evidence: "다른 에이전트가 확인하지 못했습니다." });
      this.update(row.id, { findings_json: JSON.stringify(findings) });
      const count = (status: string): number => findings.filter((item) => item.status === status).length;
      const skipped = (JSON.parse(this.find(row.id)!.notes_json) as string[]).length > 0 && errors.length ? " 일부는 확인하지 못했습니다." : "";
      return this.finish(row.id, "done", count("confirmed") + count("unconfirmed") ? `확인된 취약점 ${count("confirmed")}개, 더 봐야 할 것 ${count("unconfirmed")}개입니다.${skipped}${this.declinedNote(row.id)}` : `찾은 후보가 모두 문제가 아니었습니다. 안전하다는 보장은 아닙니다.${this.declinedNote(row.id)}`);
    }
    for (const item of findings) if (item.retest === "fixing") Object.assign(item, { retest: "unknown", retestNote: "다시 확인하지 못했습니다." });
    const left = findings.filter((item) => item.retest === "open");
    const again = left.filter((item) => !item.blocked && item.disputes < MAX_DISPUTES);
    if (row.repeat && again.length && row.round < MAX_FIX_ROUNDS) {
      for (const item of again) item.retest = "fixing";
      this.update(row.id, { phase: "fix", round: row.round + 1, tasks_json: "[]", findings_json: JSON.stringify(findings), prompt: "", prompt_at: null, idle_since: null });
      return;
    }
    this.update(row.id, { findings_json: JSON.stringify(findings) });
    const count = (items: Finding[]): string => `${items.length}개`;
    const fixed = findings.filter((item) => item.retest === "fixed"); const split = left.filter((item) => item.disputes >= MAX_DISPUTES); const unknown = findings.filter((item) => item.retest === "unknown"); const rest = left.filter((item) => !split.includes(item));
    this.finish(row.id, "done", [`막은 것을 확인한 취약점은 ${count(fixed)}입니다.`, ...(split.length ? [`${count(split)}는 의견이 갈려 직접 정해주세요.`] : []), ...(rest.length ? [`${count(rest)}는 아직 남았습니다.`] : []), ...(unknown.length ? [`${count(unknown)}는 확인하지 못했습니다.`] : []),
      ...(!left.length && !unknown.length && !findings.some((item) => item.status !== "false" && item.retest !== "fixed") ? ["남은 취약점이 없습니다."] : []),
      ...(this.settings(row).code ? [`확인한 코드: ${this.settings(row).code}.`] : [])].join(" "));
  }

  // 작업 채팅이 쉬면 고칠 것을 보내고, 답을 마치면 다시 확인으로 넘어간다.
  private async advanceFix(row: ScanRow, status: string, workspace: string): Promise<void> {
    const { database } = this.dependencies;
    if (["stopped", "stopping", "error"].includes(status)) return this.finish(row.id, "stopped", "채팅이 종료되어 고치기를 멈췄습니다.");
    const queued = database.prepare("SELECT 1 FROM chat_prompt_queue q WHERE q.chat_id = ? AND q.status IN ('queued', 'sending') AND NOT EXISTS (SELECT 1 FROM chat_prompt_queue_pauses p WHERE p.chat_id = q.chat_id)").get(row.chat_id);
    if (!isChatIdle(database, row.chat_id) || queued || this.dependencies.hasOpenWork(row.chat_id)) { if (row.idle_since) this.update(row.id, { idle_since: null }); return; }
    const fixing = this.findings(row).filter((item) => item.retest === "fixing");
    if (!row.prompt_at) {
      const prompt = fixPrompt(fixing, row.round, this.settings(row).code);
      // 보내는 도중 서버가 꺼져도 같은 글을 두 번 보내지 않게 먼저 적는다.
      const folders = (await codePlaces(workspace).catch(() => [])).flatMap((item) => item.folder ?? []); const settings = { ...this.settings(row), ...this.memory(row.chat_id) };
      const before = await this.uncommitted([...new Set([workspace, ...folders])], settings.seen);
      if (!this.update(row.id, { prompt, prompt_at: this.timestamp(), settings_json: JSON.stringify({ ...settings, folders: settings.folders ?? folders, before, earlier: await this.settled(settings, before), partial: settings.partial || Object.values(before).includes(null), heads: settings.heads ?? [...new Set(Object.values(before).flatMap((item) => item?.head ?? []))] }) })) return;
      const delivered = await this.dependencies.sessions.deliverPromptIfRunning?.(row.chat_id, prompt, null);
      this.update(row.id, delivered ? { prompt: delivered } : { prompt: "", prompt_at: null });
      return;
    }
    const answer = this.dependencies.finishedAnswer(row.chat_id, row.prompt, row.prompt_at);
    if (answer !== null) {
      // 답의 모양을 읽지 못하면 고친 것으로 보고 모두 다시 확인한다.
      const replies = parseJudgements(answer, ["fixed", "rejected", "blocked"]) ?? []; const findings = this.findings(row);
      for (const item of findings.filter((entry) => entry.retest === "fixing")) { const reply = replies.find((entry) => entry.id === item.id); Object.assign(item, { reply: reply?.evidence ?? "", disputed: reply?.verdict === "rejected", blocked: reply?.verdict === "blocked" }); }
      // 고친 쪽이 적은 곳의 코드로 확인한다. 적지 않았으면 앞에서 보던 곳을 그대로 본다.
      const named = parseCode(answer); const place = named ? await findCode(workspace, named).catch(() => null) : null; const settings = this.settings(row);
      if (named && !place) this.note(row.id, `고친 쪽이 적은 브랜치나 작업 폴더를 이 저장소에서 찾지 못해 ${settings.code || "이 채팅의 폴더"}의 코드로 확인했습니다: ${named}`);
      const code = named === "" || place?.current ? null : place?.id ?? settings.code ?? null;
      const made = [...new Set([...settings.made ?? [], ...place?.folder && settings.folders && !settings.folders.includes(place.folder) ? [place.folder] : []])];
      const source = await this.source(workspace, code).catch(() => null);
      const kept = source && !source.ref ? await this.afterFix(settings, source.cwd) : null;
      const seen = kept ? { ...settings.seen, [kept.top]: kept.files } : settings.seen;
      const { held, unseen, shown } = source ? await this.heldIn(settings, source) : { ...settings, shown: [] };
      this.noteHidden(row.id, kept?.hidden ?? [], shown);
      if (settings.partial) this.noteOnce(row.id, "커밋하지 않은 파일이 너무 많거나 읽지 못한 작업 폴더가 있어, 고치면서 복사하거나 커밋한 사용자의 파일을 다 가려내지 못했을 수 있습니다.");
      this.update(row.id, { settings_json: JSON.stringify({ ...settings, code, made, seen, held, unseen }), findings_json: JSON.stringify(findings), phase: "retest", idle_since: null, tasks_json: JSON.stringify(this.judgeTasks(row, fixing, "다시 확인")) });
      return;
    }
    if (!row.idle_since) this.update(row.id, { idle_since: this.timestamp() });
    else if (this.now() - Date.parse(row.idle_since) > STALL_MS) this.finish(row.id, "stopped", "채팅이 답을 끝내지 않고 멈췄습니다. 채팅을 확인해 주세요.");
  }

  private stopTasks(tasks: Task[]): Promise<void> {
    return stopVerifications(this.dependencies.database, this.dependencies.sessions, tasks, this.dependencies.stopVerification, (chatId, error) => log.warn("task_stop_failed", { chatId, error: messageOf(error) }));
  }

  // 찾은 것을 확인할 공급자별로 나눈다. 정하지 않았으면 그 문제를 찾지 않은 공급자에게 맡긴다(#253).
  private judgeTasks(row: ScanRow, findings: Finding[], name: string): Task[] {
    const settings = this.settings(row); const { judge, place } = settings; const groups = new Map<Provider, number[]>();
    for (const finding of findings) {
      const provider = judge ?? this.judges(settings, [finding])[0];
      if (provider) groups.set(provider, [...groups.get(provider) ?? [], finding.id]);
    }
    return [...groups].flatMap(([provider, ids]) => batches(ids).map((part) => ({ provider, part }))).map(({ provider, part }, index) => ({ ...this.task(place, `${name} ${index + 1}`, provider), ids: part }));
  }

  // 확인을 맡길 순서. 찾지 않은 공급자가 먼저고, 없으면 찾은 공급자가 새 채팅에서 확인한다.
  private judges({ finders, unusable = [] }: Settings, findings: Finding[]): Provider[] {
    const by = findings.flatMap((item) => item.by ?? []);
    return [...new Set([...(by.length ? finders.filter((item) => !by.includes(item)) : []), this.dependencies.defaultJudge(by[0] ?? finders[0]), ...finders])].filter((item) => !unusable.includes(item));
  }

  private declinedNote(id: string): string {
    const { declined = [] } = this.settings(this.find(id)!);
    return declined.length ? ` 검사를 거절한 모델: ${declined.map((item) => PROVIDER_LABELS[item]).join(", ")}.` : "";
  }

  private task(place: string, name: string, provider: Provider): Task { return { key: crypto.randomUUID(), name, provider, area: null, ids: [], place, state: "pending", delegationId: null, chatId: null, idleSince: null, startedAt: null, retried: false, error: "" }; }
  private areaLimit(row: ScanRow): number { return SCAN_DEPTHS.find((item) => item.id === this.settings(row).depth)!.areas; }
  // 어디까지 봤는지와 못 본 이유를 남긴다. 찾지 못한 것을 안전하다고 오해하지 않게 한다.
  private note(id: string, note: string): void { const row = this.find(id)!; this.update(id, { notes_json: JSON.stringify([...JSON.parse(row.notes_json) as string[], note].slice(-40)) }); }

  // 끝난 이유를 적는다. 고치다 멈춘 항목은 다시 고를 수 있게 되돌린다. 이미 끝났으면 false다.
  private end(row: ScanRow, status: Exclude<ScanStatus, "running">, detail: string): boolean {
    const findings = this.findings(row).map((item) => item.retest === "fixing" ? { ...item, retest: null } : item.status === "new" ? { ...item, status: "unconfirmed" as const, evidence: "확인하기 전에 멈췄습니다." } : item);
    return this.update(row.id, { status, detail: detail.slice(0, 500), findings_json: JSON.stringify(findings), ended_at: this.timestamp() });
  }

  // 끝난 것을 한 번 알린다. 알림에는 취약점 내용을 넣지 않는다.
  private finish(id: string, status: Exclude<ScanStatus, "running">, detail: string): void {
    const row = this.find(id)!;
    if (!this.end(row, status, detail)) return;
    log.info("ended", { scanId: id, chatId: row.chat_id, status, phase: row.phase });
    void this.stopTasks(this.tasks(row));
    const title = (this.dependencies.database.prepare("SELECT title FROM chats WHERE id = ?").get(row.chat_id) as { title: string | null } | undefined)?.title || `채팅 #${row.chat_id}`;
    const heading = status === "done" ? "취약점 검사 끝" : "취약점 검사 멈춤";
    void this.dependencies.notifications?.notify(`scan:${id}:${row.phase}:${this.now()}`, status === "done" ? "security_scan_done" : "security_scan_stopped", `${heading}\n${title}\n${detail}`, { push: { title: `#${row.chat_id} · ${title}`, body: `${heading} · ${detail}`, chatId: row.chat_id } });
  }

  // 공급자를 하나만 저장하던 때의 기록도 읽는다(#253).
  private settings(row: Pick<ScanRow, "settings_json">): Settings { const saved = JSON.parse(row.settings_json) as Settings & { finder?: Provider }; return { ...saved, finders: saved.finders ?? [saved.finder!] }; }
  private tasks(row: ScanRow): Task[] {
    const { finders, judge } = this.settings(row); const old = row.phase === "map" || row.phase === "find" ? finders[0] : judge ?? finders[0];
    return (JSON.parse(row.tasks_json) as Task[]).map((task) => ({ ...task, provider: task.provider ?? old }));
  }
  private findings(row: ScanRow): Finding[] { return JSON.parse(row.findings_json) as Finding[]; }
  private latestRow(chatId: number): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(chatId) as ScanRow | undefined; }
  // 고치기 전에 있던 파일의 기억. 같은 프로젝트의 다른 채팅에서 고치다 커밋했을 수도 있어, 채팅마다 마지막 검사에 적힌 것을 더한다.
  private memory(chatId: number): Memory {
    const own = this.latestRow(chatId); const saved = own ? this.settings(own) : undefined;
    const rows = this.dependencies.database.prepare("SELECT s.settings_json FROM security_scans s JOIN chats c ON c.id = s.chat_id WHERE c.project_id = (SELECT project_id FROM chats WHERE id = ?) AND c.id <> ? AND s.rowid = (SELECT x.rowid FROM security_scans x WHERE x.chat_id = c.id ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1) ORDER BY s.created_at DESC").all(chatId, chatId) as Array<Pick<ScanRow, "settings_json">>;
    const others = rows.map((row) => this.settings(row)).filter((item) => item.before || item.earlier || item.held?.length);
    const all = saved ? [saved, ...others] : others; const memory = Object.fromEntries(MEMORY.flatMap((name) => saved?.[name] === undefined ? [] : [[name, saved[name]]])) as Memory;
    if (!others.length) return memory;
    const join = (name: "unseen" | "cleared"): string[] => [...new Set(all.flatMap((item) => item[name] ?? []))];
    return { ...memory, earlier: others.reduce((sum, item) => mergeBefore(mergeBefore(sum, item.earlier), item.before), saved?.earlier ?? {}),
      held: [...new Map([...all].reverse().flatMap((item) => item.held ?? []).map((item) => [item.file, item])).values()],
      heads: all.find((item) => item.heads)?.heads, unseen: join("unseen"), cleared: join("cleared"), partial: all.some((item) => item.partial) };
  }
  private find(id: string): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE id = ?").get(id) as ScanRow | undefined; }
  private running(chatId: number): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE chat_id = ? AND status = 'running'").get(chatId) as ScanRow | undefined; }
  private timestamp(): string { return new Date(this.now()).toISOString(); }

  // 진행 중일 때만 고친다. 그사이 멈췄으면 false다.
  private update(id: string, values: Partial<ScanRow>): boolean {
    const names = Object.keys(values);
    return this.dependencies.database.prepare(`UPDATE security_scans SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ? AND status = 'running'`).run(...Object.values(values), id).changes > 0;
  }

  private view(row: ScanRow): ScanView {
    // 파일 목록은 길고 화면에 쓰지 않는다.
    const { seen: _seen, before: _before, held: _held, heads: _heads, unseen: _unseen, cleared: _cleared, partial: _partial, earlier: _earlier, ...settings } = this.settings(row);
    return {
      id: row.id, status: row.status, phase: row.phase, settings, findings: this.findings(row).sort((left, right) => SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity)), overview: row.overview,
      notes: JSON.parse(row.notes_json) as string[], repeat: row.repeat === 1, round: row.round, detail: row.detail, createdAt: row.created_at, endedAt: row.ended_at, tasks: this.tasks(row).map(({ name, provider, state, place, chatId, declined, error, attention }) => ({ name, provider, state, place, chatId, declined, error, attention })),
    };
  }
}
