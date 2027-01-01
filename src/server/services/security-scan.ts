import { PROVIDER_LABELS } from "../../shared/providers";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthUser, Provider } from "../../shared/types";
import { joinTexts, phrase, plainText, type LocalizedText, type Message } from "../../shared/i18n";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { ServerCapacity } from "../core/server-capacity";
import type { Notifier } from "./notifier";
import { isChatIdle } from "./orchestration";
import { confirmPrompt, findPrompt, fixPrompt, mapPrompt, parseCode, parseDeclined, parseFindings, parseJudgements, parseMap, retestPrompt, RETRY_PROMPT, SEVERITIES, type Area, type Finding } from "./security-scan-prompts";
import type { SessionManager } from "./session-manager";
import { codeAge, codePlaces, changeBase, comesAfter, committedFiles, contentIds, EMPTY_BLOBS, blobSizes, committedVersions, contentMarks, marksWith, ANY_CHANGE, exportSnapshot, filesCommittedIn, filesWithMarks, findCode, headCommit, localFiles, newestKnownCommit, outsideFolder, plainIds, repositoryPath, snapshotChanges, snapshotEntries, stashedFiles, stillHeld, unconvertedFiles, folderName, type HeldFile, within, scanPlace, SnapshotChangedError } from "./task-workspaces";
import type { DockerState } from "../../shared/work-routing";
import { assertNoLoop } from "./chat-loops";
import { ComputerUnreachableError, OUTDATED_COMPUTER, placeOptions, readVerification, stopVerifications, type Computer, type DelegationState, type TurnOutcome, type VerificationRequest, type VerificationRun } from "./verification-tasks";
import { TextError, errorValue, savedText, storedDetail } from "../core/text-error";

const log = createLogger("security-scan");
const LOCAL_NAME = phrase("이 컴퓨터");
const STALL_MS = 3 * 60_000;
// 한 채팅이 답하지 않고 계속 일하는 한도. 끝없이 사용량을 쓰지 않게 한다.
const TASK_LIMIT_MS = 90 * 60_000;
// 컴퓨터와 연결이 끊겼을 때 다시 보내는 간격과 기다리는 한도(#266)
const RECONNECT_MS = 30_000;
const RECONNECT_LIMIT_MS = 30 * 60_000;
const BATCH = 8;
// 모두 해결될 때까지 고칠 때의 안전 한도와, 의견이 갈렸다고 보는 횟수(#215).
const MAX_FIX_ROUNDS = 5;
const MAX_DISPUTES = 2;
// 고를 수 있게 보여 줄 최근 브랜치와 작업 폴더 수.
const MAX_CODES = 30;
// 화면에 보여 주고 기억할 커밋하지 않은 파일 수. 넘는 것은 보내지 않는다.
const MAX_FILES = 2_000;
// 고치기 전에 적어 둘 파일 수. 화면에 보여 줄 수보다 많아도 적어 두고, 이보다 많으면 고치기를 시작하지 않는다.
const MAX_RECORDED = 20_000;
// 같은 저장소인지 알아보려고 적어 둘 최근 커밋 수
const MAX_COMMITS = 200;

// 깊이마다 나눠 볼 분야 수. 1이면 정리 없이 한 번에 찾는다.
export const SCAN_DEPTHS = [{ id: "quick", label: phrase("빠르게"), areas: 1 }, { id: "normal", label: phrase("보통"), areas: 3 }, { id: "deep", label: phrase("꼼꼼하게"), areas: 6 }] as const;

type Phase = "map" | "find" | "confirm" | "fix" | "retest";
export type ScanStatus = "running" | "done" | "stopped" | "failed";
interface Settings { depth: typeof SCAN_DEPTHS[number]["id"]; scope: "all" | "recent"; base: string | null; place: string; placeName: string; finders: Provider[]; judge: Provider | null; cores: number | null;
  // 검사한 커밋까지의 코드를 모두 누군가 봤는지(#433). 다음 '최근 변경' 검사는 이런 검사 뒤에 바뀐 것만 본다.
  complete?: boolean;
  // '최근 변경' 검사가 이어서 본, 빠진 곳 없는 앞 검사. 이것이 없으면 그 앞의 코드는 본 적이 없다.
  baseline?: string;
  // 정리한 분야 가운데 한도를 넘어 아무에게도 맡기지 못한 곳
  dropped?: string[];
  // 검사하거나 다시 확인할 브랜치나 작업 폴더. 없으면 이 채팅의 폴더다(#262).
  code?: string | null;
  // 검사를 시작할 때 이 코드가 있던 폴더와 같은 저장소의 작업 폴더들. 이 폴더들을 품은 바깥 폴더가 나중에 저장소가 되면 그 코드는 사용자가 고른 것이 아니다.
  within?: string[];
  // 폴더마다 사용자가 보고 보내기로 한 커밋하지 않은 파일. 여기와 fixed에 없는 파일은 사본에 넣지 않는다.
  seen?: Record<string, string[]>;
  // 폴더마다 고치면서 바뀐 파일과 그 내용번호. 사용자가 본 것이 아니므로 회차마다 다시 견주고, 그 뒤에 내용이 바뀌었으면 사용자가 고친 것으로 본다.
  fixed?: Record<string, Record<string, string>>;
  // 이번 회차의 고치기를 시키기 직전에 폴더마다 있던 커밋하지 않은 파일
  before?: Record<string, Before> | null;
  // 고치기 전에 있던 작업 폴더와, 고치면서 새로 만든 작업 폴더. 새로 만든 것만 나중에 치운다.
  folders?: string[]; made?: string[];
  // 검사를 거절한 공급자와, 거절했거나 한 번도 해내지 못해 더 맡기지 않는 공급자(#256).
  declined?: Provider[]; unusable?: Provider[];
}
// files는 커밋과 다른 파일, outside는 그중 커밋에 없는 파일이다. unseen은 사용자가 본 적 없는 파일의 내용번호다.
// marks는 고쳐 둔 파일마다 사용자가 더한 글의 지문이다.
interface Before { files: string[]; outside: string[]; unseen: string[]; head: string | null; marks?: Record<string, string[]> }
// 고치기 전에 있던 사용자의 파일에 대한 기억. 저장소마다 하나고, 고치기가 어떻게 끝나든 채팅을 지우든 남는다. 멈춘 뒤에도 고치던 쪽은 계속 커밋할 수 있다.
interface Memory {
  // 고치기를 시킬 때마다 적은 것을 폴더별로 더한 것
  earlier: Record<string, Before>;
  // 사용자가 본 적 없는데 고치면서 커밋에 들어간 파일. 보고 고르기 전에는 사본에서 뺀다.
  held: HeldFile[];
  // 고치기를 처음 시키기 전의 커밋. 그 뒤에 커밋된 내용은 원래 저장소에 있던 것으로 치지 않는다.
  heads?: string[];
  // 고친 뒤에 본 커밋. 폴더를 옮기거나 최근 기록만 복제했을 때 같은 저장소인지 알아보는 데만 쓴다.
  commits: string[];
  // 회차가 바뀌어도 기억할, 사용자가 본 적 없는 내용번호와 보고 보내기로 한 내용번호
  unseen: string[]; cleared: string[];
  // 가린 것 중 사용자가 골라 보내기로 한 "파일 이름\n내용번호". 다른 저장소의 기억에 남아 있어도 다시 가리지 않는다.
  picked: string[];
  // 보내기로 고른 파일에 들어 있던, 사용자가 고쳐 둔 글의 지문. 그 글은 다시 가리지 않는다.
  approved: string[];
}
interface Task extends VerificationRun { key: string; name: string; provider: Provider; area: Area | null; ids: number[]; state: "pending" | "running" | "done" | "failed"; startedAt: number | null; retried: boolean; declined?: boolean; error: Message; unreachableAt?: number; retryAt?: number }
interface ScanRow {
  id: string; run_id: string; chat_id: number; settings_json: string; head_commit: string | null; phase: Phase; status: ScanStatus; tasks_json: string; findings_json: string; overview: string; notes_json: string; repeat: number; round: number;
  prompt: string; prompt_at: string | null; idle_since: string | null; detail: string; detail_text: string | null; created_by: number | null; created_at: string; ended_at: string | null;
}
// 실행 하나. 같은 검사 결과에서 고치기나 다시 확인을 시작하면 번호가 바뀐다. 저장, 시키기, 사본은 모두 이 번호로 한다.
type Run = Pick<ScanRow, "id" | "run_id">;
export interface ScanView {
  id: string; status: ScanStatus; phase: Phase; settings: Settings; findings: Finding[]; overview: string; notes: string[]; noteTexts: Message[]; repeat: boolean; round: number; detail: string; detailText?: LocalizedText; createdAt: string; endedAt: string | null;
  tasks: Array<Pick<Task, "name" | "provider" | "state" | "place" | "chatId" | "declined" | "attention"> & { error: string }>;
}

interface Dependencies {
  database: AppDatabase;
  sessions: Partial<Pick<SessionManager, "stop" | "deliverPromptIfRunning">>;
  notifications?: Notifier;
  finishedTurn(chatId: number, prompt: string, since: string): TurnOutcome | null;
  // since를 주면 그 뒤에 띄운 명령의 결과도 기다린다(#359).
  hasOpenWork(chatId: number, since?: string | null): boolean;
  startVerification(request: VerificationRequest): Promise<unknown>;
  verificationStatus(delegationId: string): Promise<unknown>;
  // 다른 컴퓨터에서 연 확인 채팅을 닫는다.
  stopVerification?(delegationId: string): Promise<void>;
  computers(): Promise<Computer[]>;
  docker(place: string): Promise<DockerState | null>;
  // 고쳐 둔 글의 지문에 섞을 비밀키. DB만 읽어서는 지문으로 글을 맞혀 볼 수 없게 DB 밖에 둔다.
  scanSecret(): Buffer;
  // Git이 없는 폴더의 기록과 검사 중인 사본을 둘 곳. 사용자의 폴더에는 만들지 않는다.
  scanFolder: string;
  // 다른 컴퓨터의 CPU 코어 수. 알 수 없으면 null이다.
  computerCores?(place: string): Promise<number | null>;
  validateProvider(provider: unknown): asserts provider is Provider;
  defaultJudge(provider: Provider): Provider;
  capacity(): ServerCapacity;
  now?: () => number;
}

const FRESH = { retest: null, retestNote: "", reply: "", disputed: false, disputes: 0, blocked: false } as const;
const BLOCKED = /flagged for|usage polic|content polic/i;
const SKIPPED = { state: "failed", declined: true, error: phrase("앞에서 거절해 맡기지 않았습니다.") } as const;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
// 회차마다 적은 것을 폴더별로 더한다.
const mergeBefore = (past: Memory["earlier"], next: Memory["earlier"]): Memory["earlier"] => {
  const join = (left: string[], right: string[]): string[] => [...new Set([...left, ...right])]; const result = { ...past };
  for (const [top, item] of Object.entries(next)) { const old = result[top]; result[top] = old ? { files: join(old.files, item.files), outside: join(old.outside, item.outside), unseen: join(old.unseen, item.unseen), head: old.head, marks: Object.fromEntries([...new Set([...Object.keys(old.marks ?? {}), ...Object.keys(item.marks ?? {})])].map((file) => [file, join(old.marks?.[file] ?? [], item.marks?.[file] ?? [])])) } : item; }
  return result;
};
// 두 기억을 더한다. 같은 파일은 앞의 것을 따른다.
const joinMemory = (one: Memory, two: Partial<Memory>): Memory => ({
  earlier: mergeBefore(one.earlier, two.earlier ?? {}), held: [...new Map([...two.held ?? [], ...one.held].map((item) => [item.file, item])).values()],
  heads: one.heads ?? two.heads, commits: [...new Set([...one.commits, ...two.commits ?? []])], unseen: [...new Set([...one.unseen, ...two.unseen ?? []])], cleared: [...new Set([...one.cleared, ...two.cleared ?? []])], picked: [...new Set([...one.picked, ...two.picked ?? []])], approved: [...new Set([...one.approved, ...two.approved ?? []])],
});
const EMPTY_MEMORY: Memory = { earlier: {}, held: [], commits: [], unseen: [], cleared: [], picked: [], approved: [] };
// 기억에서 stash를 적는 자리. 작업 폴더가 아니라 저장소에 하나다.
const STASH = "refs/stash";
// 파일 이름을 열 개까지만 적는다.
const someFiles = (files: string[]): Message => files.length > 10 ? phrase("{files} 등", { files: files.slice(0, 10).join(", ") }) : files.join(", ");
// 분야를 가르는 값. 모델이 지은 이름은 겹칠 수 있어, 찾는 쪽에 맡긴 내용(이름과 볼 것)을 통째로 견준다.
const areaKey = ({ area }: Task): string => JSON.stringify(area);
// 화면과 기록에 보일 분야 이름. 이름이 같은 분야가 있으면 볼 것을 붙여 어느 쪽인지 알게 한다.
const areaLabel = ({ name, focus }: Area, areas: Area[]): string => areas.filter((item) => item.name === name).length > 1 ? `${name} (${focus.replace(/\s+/g, " ").slice(0, 80)})` : name;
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
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    return { depths: SCAN_DEPTHS, finders: [this.defaultFinder(chat.provider)], declined: this.declinedBefore(), code: await codeAge(chat.workspace), codes: (await codePlaces(chat.workspace).catch(() => [])).slice(0, MAX_CODES), ...await placeOptions(this.dependencies) };
  }

  // 사본에 들어갈 커밋하지 않은 파일. 검사하거나 다시 확인하기 전에 보고 뺄 수 있다.
  async files(chatId: number, code: string | null): Promise<{ files: string[]; total: number; unconverted?: number }> {
    const chat = this.dependencies.database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string } | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    const source = await this.source(chat.workspace, code);
    const { shown } = await this.heldIn(await this.memory(source.cwd), {}, source);
    const files = [...new Set([...shown, ...source.ref ? [] : await snapshotChanges(source.cwd)])];
    const unconverted = source.ref ? 0 : (await unconvertedFiles(source.cwd)).length;
    return { files: files.slice(0, MAX_FILES), total: files.length, ...(unconverted ? { unconverted } : {}) };
  }

  // 화면에서 보고 보내기로 한 파일. 목록을 보내지 않은 요청은 아무것도 보지 않은 것으로 다룬다.
  private shown(input: Record<string, unknown>): string[] {
    return Array.isArray(input.files) ? input.files.filter((file): file is string => typeof file === "string" && file !== "").slice(0, MAX_FILES) : [];
  }

  // 보여 준 적이 없어 뺀 파일을 기록에 남긴다. 빠진 파일이 있으면 확인 결과가 다를 수 있다.
  private noteHidden(run: Run, files: string[], held: string[] = []): void {
    if (files.length) this.noteOnce(run, phrase("보여 준 적이 없는 커밋하지 않은 파일 {count}개는 사본에서 뺐습니다. 넣으려면 '이미 고쳤으면 다시 확인만 하기'에서 고르세요: {files}", { count: files.length, files: someFiles(files) }));
    if (held.length) this.noteOnce(run, phrase("보여 준 적이 없는 파일이 고치면서 커밋에 들어갔습니다. 저장소에 올리기 전에 확인하세요. 이 파일 {count}개는 사본에서 뺐습니다. 넣으려면 '이미 고쳤으면 다시 확인만 하기'에서 고르세요: {files}", { count: held.length, files: someFiles(held) }));
  }

  // 폴더 안에 따로 있는 저장소의 코드는 보지 못했다고 남긴다.
  private noteSeparate(run: Run, { separate = [] }: { separate?: string[] }): void {
    if (separate.length) this.noteOnce(run, phrase("이 폴더 안에 따로 있는 Git 저장소 {count}개는 검사하지 않았습니다. 그 폴더를 프로젝트로 추가해 검사하세요: {files}", { count: separate.length, files: someFiles(separate) }));
  }

  // 저장소에만 적힌 변환(암호화 등)을 쓰는 파일은 고쳤어도 커밋된 내용으로 보냈다고 남긴다.
  private noteUnconverted(run: Run, files: string[]): void {
    if (files.length) this.noteOnce(run, phrase("이 저장소에만 적힌 변환 설정을 쓰는 파일 {count}개는 암호화하기 전 내용일 수 있어 커밋된 내용으로 보냈습니다. 고친 내용까지 확인하려면 먼저 커밋하세요: {files}", { count: files.length, files: someFiles(files) }));
  }

  // 같은 글을 되풀이해 남기지 않는다.
  private noteOnce(run: Run, note: Message): void { if (!this.find(run.id)!.notes_json.includes(JSON.stringify(note))) this.note(run, note); }

  // 고치기 직전에 폴더마다 있던 커밋하지 않은 파일을 적어 둔다. 고치면서 바뀐 파일과 원래 있던 사용자의 파일을 가르는 데 쓴다.
  private async uncommitted(folders: string[], { seen = {}, fixed = {} }: Settings, heads: string[]): Promise<Record<string, Before>> {
    const examples = await committedVersions(folders[0], heads); const chosen = new Set(Object.values(seen).flat()); const markOf = marksWith(this.dependencies.scanSecret());
    const shown = new Set<string>(); const approved = new Set<string>();
    const limit = (count: number): void => { if (count > MAX_RECORDED) throw new Error(`${MAX_RECORDED.toLocaleString("ko-KR")}개가 넘습니다`); };
    const read = async (folder: string, top: string): Promise<Before> => {
      const { outside, changed, ids, staged, marks, stagedMarks, hidden, converted } = await localFiles(folder, markOf, examples, chosen); const entries = await snapshotEntries(folder); const files = [...new Set([...entries.keys(), ...changed])];
      limit(Math.max(files.length, outside.length, converted.size));
      // 암호화해 커밋하는 파일은 보내기로 골랐어도 평문을 보내기로 한 것은 아니다. 변환한 뒤에도 그대로 남아 실제로 보내는 글만 허락으로 본다.
      const sent = (seen[top] ?? []).flatMap((file) => { const id = converted.has(file) ? entries.get(file) : undefined; return id ? [[file, id] as const] : []; });
      for (const mark of await contentMarks(folder, markOf, new Map(sent))) approved.add(mark);
      for (const file of seen[top] ?? []) { if (converted.has(file)) continue; const id = ids.get(file); if (id) shown.add(id); for (const mark of marks[file] ?? []) approved.add(mark); }
      const picked = new Set(seen[top]); const known = new Set([...picked, ...Object.entries(fixed[top] ?? {}).filter(([file, id]) => entries.get(file) === id).map(([file]) => file)]); const unknown = (file: string): boolean => !known.has(file);
      const raw = await plainIds(folder, [...ids.keys()].filter(unknown));
      // 보고 고른 것은 작업 폴더의 내용이다. 스테이징에만 남아 있던 내용은 골랐어도 본 적이 없다.
      const kept = [...Object.entries(marks).filter(([file]) => unknown(file) || converted.has(file)), ...Object.entries(stagedMarks).filter(([file]) => unknown(file) || picked.has(file))]; const added: Record<string, string[]> = {};
      for (const [file, list] of kept) added[file] = [...added[file] ?? [], ...list];
      return { files: files.filter(unknown), outside: outside.filter(unknown), unseen: [...new Set([...[...ids].filter(([file]) => unknown(file)), ...[...staged].filter(([file]) => unknown(file) || picked.has(file))].map(([, id]) => id).concat([...raw.values(), ...converted.values()].flat(), hidden))], head: await headCommit(folder), marks: added };
    };
    const result: Record<string, Before> = {};
    for (const folder of folders) {
      // 다 적지 못하면 고친 뒤에 사용자의 파일을 가려낼 수 없으므로 시작하지 않는다.
      try { const top = await folderName(folder); result[top] = await read(folder, top); }
      catch (error) { throw new TextError("작업 폴더의 커밋하지 않은 파일을 다 확인하지 못해 고치기를 시작하지 않았습니다. 필요 없는 파일을 .gitignore에 넣거나 정리한 뒤 다시 누르거나, 직접 고친 뒤 '이미 고쳤으면 다시 확인만 하기'를 쓰세요. 폴더: {path} ({error})", { path: outsideFolder(folder) ?? folder, error: messageOf(error).slice(0, 200) }); }
    }
    const stash = await stashedFiles(folders[0], markOf, examples, chosen).catch((error: unknown) => { throw new TextError("고치기를 시작하지 않았습니다. {error}", { error: messageOf(error).slice(0, 600) }); }); limit(Math.max(stash.outside.length, stash.ids.length));
    if (stash.ids.length) result[STASH] = { files: [], outside: stash.outside, unseen: stash.ids, head: null, marks: stash.marks };
    for (const item of Object.values(result)) {
      item.unseen = item.unseen.filter((id) => !shown.has(id));
      item.marks = Object.fromEntries(Object.entries(item.marks ?? {}).map(([file, list]) => [file, list.filter((mark) => !approved.has(mark))]));
    }
    return result;
  }

  // 고치기 전에 모든 폴더에 있던, 사용자가 본 적 없는 파일을 가려낸다. 어느 폴더로 복사했든 이름이나 내용으로 알아보고, 이미 커밋돼 있던 것은 뺀다.
  private async unseen(memory: Memory, seen: Settings["seen"], cwd: string): Promise<{ named: (file: string) => boolean; ids: Set<string>; known: Map<string, string> }> {
    const folders = Object.values(memory.earlier); const here = new Set(seen?.[await folderName(cwd)]);
    const known = new Map<string, string>(); const ids = new Set([...memory.unseen, ...folders.flatMap((item) => item.unseen)]);
    for (const head of memory.heads ?? []) {
      const files = await committedFiles(cwd, head); const held = new Set(stillHeld(memory.held, files).map((item) => item.file));
      for (const [file, entry] of files) { if (held.has(file)) continue; if (!known.has(file)) known.set(file, entry); ids.delete(entry.split(" ")[1]); }
    }
    for (const id of memory.cleared) ids.delete(id);
    // 어느 폴더의 파일을 보고 골랐으면 그 폴더의 것만 뺀다. 이름이 같은 다른 폴더의 파일은 본 적이 없다.
    const outside = within(Object.entries(memory.earlier).flatMap(([folder, item]) => { const chosen = new Set(seen?.[folder]); return item.outside.filter((file) => !chosen.has(file)); }));
    return { named: (file) => outside(file) && !here.has(file) && !known.has(file), ids, known };
  }

  // 사용자가 고쳐 둔 글이 들어 있는 파일. 새 작업 폴더로 옮겨 더 고쳤거나 커밋을 다시 만들었어도 알아본다. 보고 보내기로 한 글은 뺀다.
  private marked(memory: Memory, cwd: string, files: Map<string, string>): Promise<Set<string>> {
    const approved = new Set(memory.approved); const marks = new Map<string, Set<string>>();
    for (const item of Object.values(memory.earlier)) for (const [file, list] of Object.entries(item.marks ?? {})) marks.set(file, new Set([...marks.get(file) ?? [], ...list.filter((mark) => !approved.has(mark))]));
    return filesWithMarks(cwd, marksWith(this.dependencies.scanSecret()), marks, files);
  }

  // 커밋하지 않은 파일 가운데 사용자가 본 적 없는 내용이 든 것. 앞에서 보고 골랐거나 고치면서 바뀐 파일에도 나중에 들어올 수 있어, 이름이 아니라 지금 내용으로 본다.
  private async carried(memory: Memory, seen: Settings["seen"], cwd: string, files: Map<string, string>): Promise<Set<string>> {
    const { ids } = await this.unseen(memory, seen, cwd); const cleared = new Set(memory.cleared); const marked = await this.marked(memory, cwd, files);
    return new Set([...files].filter(([file, id]) => !cleared.has(id) && (ids.has(id) || marked.has(file))).map(([file]) => file));
  }

  // 앞 회차까지 적은 것 가운데 이름만으로는 더 가리지 않을 파일. 지금은 고쳐 둔 것이 없고, 커밋된 내용도 처음 그대로고, 그 폴더에서 커밋한 적도 없으면 고치는 쪽이 새로 고친 것까지 가리지 않게 뺀다.
  // 사용자의 내용이 다른 브랜치나 저장소 밖에 남아 있을 수 있어 글의 지문은 지우지 않는다.
  private async settled(memory: Memory, now: Record<string, Before>, places: Map<string, string>): Promise<Record<string, Set<string>>> {
    const result: Record<string, Set<string>> = {};
    for (const [top, item] of Object.entries(memory.earlier)) {
      const cwd = places.get(top);
      if (!item.files.length || !now[top] || !cwd) continue;
      const { known } = await this.unseen(memory, {}, cwd); const files = await committedFiles(cwd, "HEAD"); const dirty = new Set(now[top].files);
      const clean = item.files.filter((file) => !dirty.has(file) && files.has(file) && files.get(file) === known.get(file)); const committed = new Set(await filesCommittedIn(cwd, cwd, null, memory.heads ?? [], clean));
      result[top] = new Set(clean.filter((file) => !committed.has(file)));
    }
    return result;
  }

  // 고친 뒤 다시 확인할 폴더에서 보낼 파일. 사용자가 본 것과 고치면서 바뀐 것만 넣는다. 고치기 전에 없던 폴더는 고치면서 만든 것이지만, 사용자의 파일을 복사해 두었을 수 있다.
  private async afterFix(memory: Memory, settings: Settings, cwd: string): Promise<{ top: string; files: Map<string, string>; hidden: string[] }> {
    const others = await this.unseen(memory, settings.seen, cwd); const entries = await snapshotEntries(cwd); const carried = await this.carried(memory, settings.seen, cwd, entries);
    const top = await folderName(cwd); const seen = new Set(settings.seen?.[top]); const files = [...entries.keys()];
    const before = !settings.before ? null : top in settings.before ? settings.before[top] : { files: [], outside: [] };
    // .gitignore가 바뀌면 원래 있던 무시된 파일이 새 파일처럼 나타나므로 그때 무시된 것도 견준다.
    const old = before && within([...before.files, ...before.outside]);
    const allowed = (file: string): boolean => !carried.has(file) && (seen.has(file) || (old !== null && !old(file) && !others.named(file)));
    return { top, files: new Map([...entries].filter(([file]) => allowed(file))), hidden: files.filter((file) => !allowed(file)) };
  }

  // 고치기 전에 커밋하지 않았던 사용자의 파일이 커밋에 들어갔는지 본다. 커밋된 코드는 그대로 보내므로 따로 되돌리거나 빼야 한다.
  // 사용자가 고쳐 둔 파일을 그 폴더에서 더 고쳐 커밋했으면 둘이 섞여 있으므로, 커밋하지 않았을 때와 같이 보내지 않는다.
  // 고치기가 멈췄거나 다른 브랜치에 커밋하고 알리지 않았을 수 있어, 코드를 보내거나 목록을 보여 줄 때마다 그 코드에서 다시 찾는다. shown은 그 코드에서 지금 가리는 파일이다.
  private async heldIn(memory: Memory, seenFiles: Settings["seen"], source: { cwd: string; ref: string | null }): Promise<{ held: HeldFile[]; unseen: string[]; shown: string[] }> {
    if (!Object.keys(memory.earlier).length && !memory.held.length) return { held: [], unseen: memory.unseen, shown: [] };
    const { cwd } = source; const ref = source.ref ?? "HEAD"; const cleared = new Set(memory.cleared); const picked = new Set(memory.picked);
    const others = await this.unseen(memory, seenFiles, cwd); const held = new Map(memory.held.map((item) => [item.file, item]));
    const top = await folderName(cwd); const mixed = new Set<string>();
    // 같은 파일이라도 다른 폴더에서 깨끗한 코드로 고친 것은 가리지 않는다. 고쳐 둔 폴더에서 커밋한 것만 가린다.
    for (const [folder, item] of Object.entries(memory.earlier)) {
      const seen = new Set(seenFiles?.[folder]); const files = item.files.filter((file) => !seen.has(file));
      for (const file of folder === top ? files : await filesCommittedIn(folder, cwd, ref, memory.heads ?? [], files)) mixed.add(file);
    }
    const unseen = new Set(others.ids);
    const files = await committedFiles(cwd, ref);
    for (const file of await this.marked(memory, cwd, new Map([...files].filter(([file, entry]) => entry !== others.known.get(file)).map(([file, entry]) => [file, entry.split(" ")[1]])))) mixed.add(file);
    for (const [file, entry] of files) {
      const id = entry.split(" ")[1]; const old = others.known.get(file) ?? null;
      if (picked.has(`${file}\n${id}`)) { held.delete(file); continue; }
      if (held.has(file) || entry === old || cleared.has(id) || !(others.named(file) || others.ids.has(id) || mixed.has(file))) continue;
      held.set(file, { file, to: old }); if (!EMPTY_BLOBS.includes(id)) unseen.add(id);
    }
    return { held: [...held.values()], unseen: [...unseen], shown: stillHeld([...held.values()], files).map((item) => item.file) };
  }

  // 사용자가 보고 보내기로 한 파일의 내용. 다음 회차에 다시 가리지 않게 기억한다.
  private async chosenIds(memory: Memory, source: { cwd: string; ref: string | null }, files: string[], held: HeldFile[]): Promise<Pick<Memory, "cleared" | "picked" | "approved">> {
    const chosen = new Set(files); const local = source.ref || !files.length ? [] : [...await snapshotEntries(source.cwd)].filter(([file]) => chosen.has(file));
    const committed = held.length ? stillHeld(held, await committedFiles(source.cwd, source.ref ?? "HEAD")).filter((item) => chosen.has(item.file)).map((item) => [item.file, item.entry.split(" ")[1]] as const) : [];
    const known = new Set(Object.values(memory.earlier).flatMap((item) => Object.values(item.marks ?? {}).flat()));
    const approved = known.size ? (await Promise.all([local, committed].map((items) => contentMarks(source.cwd, marksWith(this.dependencies.scanSecret()), new Map(items), known)))).flatMap((marks) => [...marks]) : [];
    return { cleared: [...new Set([...local, ...committed].map(([, id]) => id))], picked: committed.map((item) => item.join("\n")), approved };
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
  // Git이 없는 폴더도 검사한다. separate는 그 안에 따로 있어 담지 못하는 저장소다.
  private async source(workspace: string, code: string | null | undefined): Promise<{ cwd: string; ref: string | null; code: string | null; separate?: string[] }> {
    const { cwd, separate } = await scanPlace(workspace, this.dependencies.scanFolder);
    if (separate.length && !(await snapshotChanges(cwd)).length) throw new TextError("이 폴더에는 따로 만든 Git 저장소만 있습니다. 검사할 폴더를 프로젝트로 추가해 주세요: {items}", { items: separate.slice(0, 10).join(", ") });
    if (!code) return { cwd, ref: null, code: null, separate };
    const place = await findCode(cwd, code);
    if (!place) throw new TextError("이 저장소에서 브랜치나 작업 폴더를 찾지 못했습니다: {code}", { code });
    return { cwd: place.folder ?? cwd, ref: place.folder ? null : `refs/heads/${place.branch}`, code: place.current ? null : place.id };
  }

  async start(chatId: number, input: Record<string, unknown>, user: AuthUser): Promise<ScanView> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT c.provider, c.project_id, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND c.delete_requested_at IS NULL").get(chatId) as { provider: Provider; project_id: number; workspace: string } | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    const depth = SCAN_DEPTHS.find((item) => item.id === (input.depth ?? "normal"));
    if (!depth || !["all", "recent"].includes(String(input.scope ?? "all"))) throw new TextError("검사 범위와 깊이를 골라주세요.");
    const place = String(input.place ?? "");
    const computer = place ? (await this.dependencies.computers()).find((item) => item.id === place) : { name: LOCAL_NAME };
    if (!computer) throw new TextError("검사할 컴퓨터를 골라주세요.");
    if (place && await this.dependencies.docker(place).catch(() => undefined) === null) throw TextError.from({ text: OUTDATED_COMPUTER });
    const wanted: unknown[] = Array.isArray(input.finders) && input.finders.length ? input.finders : [input.finder || this.defaultFinder(chat.provider)];
    const finders = [...new Set(wanted)].map((item) => { this.dependencies.validateProvider(item); return item; });
    const judge: unknown = input.judge || null; if (judge) this.dependencies.validateProvider(judge);
    const source = await this.source(chat.workspace, typeof input.code === "string" ? input.code : null);
    let base: string | null = null; let baseline: string | undefined;
    if (input.scope === "recent") {
      // 같은 프로젝트를 빠진 곳 없이 검사한 적이 있으면 그 뒤에 바뀐 것만 본다. 빠진 곳이 있었는지 모르는 예전 검사는 기준으로 쓰지 않는다(#433).
      // 다른 브랜치에서 한 검사는 이 코드에 이어지지 않으므로, 이 코드의 앞 커밋을 본 것 가운데 마지막 검사를 찾는다.
      const scans = database.prepare(`SELECT s.id, s.head_commit AS head FROM security_scans s JOIN chats c ON c.id = s.chat_id WHERE c.project_id = ? AND s.status = 'done' AND s.head_commit IS NOT NULL
        AND json_extract(s.settings_json, '$.complete') = 1 AND (json_extract(s.settings_json, '$.scope') = 'all' OR json_extract(s.settings_json, '$.baseline') IS NOT NULL) ORDER BY s.created_at DESC`).all(chat.project_id) as Array<{ id: string; head: string }>;
      let previous: string | null = null;
      for (const scan of scans) if (await comesAfter(source.cwd, scan.head, source.ref)) { baseline = scan.id; previous = scan.head; break; }
      base = await changeBase(source.cwd, previous, source.ref);
      if (!base) throw new TextError("바뀐 코드를 찾지 못했습니다. 전체를 검사해주세요.");
    }
    // 보낼 수 있는 폴더인지 먼저 확인해, 채팅을 열기 전에 이유를 알린다.
    const files = this.shown(input);
    await this.checkSource(source, base, files);
    const past = await this.memory(source.cwd); const found = await this.heldIn(past, {}, source); const choice = await this.chosenIds(past, source, files, found.held);
    const hidden = source.ref || Array.isArray(input.files) ? [] : await snapshotChanges(source.cwd);
    if (this.running(chatId)) throw new TextError("이미 검사하고 있습니다.", {}, 409);
    await this.remember(source, { held: found.held, unseen: found.unseen, ...choice }, files);
    const settings: Settings = { code: source.code, within: await this.places(source.cwd), seen: source.ref ? {} : { [await folderName(source.cwd)]: files }, depth: depth.id, scope: base ? "recent" : "all", base, baseline, place, placeName: computer.name, finders, judge: judge as Provider | null, cores: place ? await this.dependencies.computerCores?.(place).catch(() => null) ?? null : null };
    const quick = depth.areas === 1; const id = crypto.randomUUID(); const run: Run = { id, run_id: crypto.randomUUID() };
    const tasks = quick ? finders.map((finder) => this.task(place, "전체", finder)) : [this.task(place, phrase("위험한 곳 정리"), finders[0])];
    const head = await headCommit(source.cwd, source.ref ?? "HEAD");
    // 준비하는 사이 다른 화면에서 먼저 시작했을 수 있다. 여기부터는 기다리지 않는다.
    if (this.running(chatId)) throw new TextError("이미 검사하고 있습니다.", {}, 409);
    database.prepare("INSERT INTO security_scans(id, run_id, chat_id, settings_json, head_commit, phase, tasks_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, run.run_id, chatId, JSON.stringify(settings), head, quick ? "find" : "map", JSON.stringify(tasks), user.id, this.timestamp());
    this.noteHidden(run, hidden, Array.isArray(input.files) ? [] : found.shown);
    writeAudit(database, user.id, "chat.security_scan.start", "chat", chatId, { scanId: id, depth: depth.id, finders, scope: settings.scope, remote: Boolean(place) });
    void this.advanceAll().catch(() => undefined);
    return this.view(this.find(id)!);
  }

  // 사본을 만들 수 있는지 채팅을 열기 전에 확인한다.
  private async checkSource(source: { cwd: string; ref: string | null }, base: string | null, files: string[]): Promise<void> {
    await exportSnapshot(source.cwd, null, base, source.ref, files).catch((error: unknown) => { throw error instanceof TextError ? error : new Error(messageOf(error)); });
  }

  // 고치기를 시키지 않고, 고른 브랜치나 작업 폴더의 코드로 다시 확인만 한다. 이미 고쳐 둔 코드를 반영하기 전에 볼 때 쓴다(#262).
  async retest(chatId: number, input: Record<string, unknown>, user: AuthUser): Promise<ScanView> {
    const { database } = this.dependencies; const row = this.latestRow(chatId);
    if (!row) throw new TextError("검사한 결과가 없습니다.", {}, 404);
    const chat = database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string };
    const source = await this.source(chat.workspace, typeof input.code === "string" ? input.code : null);
    const files = this.shown(input);
    await this.checkSource(source, null, files);
    const hidden = source.ref || Array.isArray(input.files) ? [] : await snapshotChanges(source.cwd); const top = await folderName(source.cwd);
    const memory = await this.memory(source.cwd); const found = await this.heldIn(memory, this.settings(row).seen, source); const choice = await this.chosenIds(memory, source, files, found.held); const known = await this.places(source.cwd);
    // 지금 결과에서 다시 확인할 것을 고른다. 준비하는 사이 사용자가 항목을 빼거나 다른 화면에서 먼저 시작했을 수 있어, 적기 직전에 다시 부르고 그 뒤로는 기다리지 않는다.
    const pick = (): { past: Settings; findings: Finding[]; chosen: Finding[] } => {
      const now = this.latestRow(chatId);
      if (!now || now.status === "running") throw new TextError("진행 중인 검사가 끝난 뒤 다시 확인할 수 있습니다.", {}, 409);
      if (now.id !== row.id) throw new TextError("그사이 새로 검사했습니다. 결과를 확인한 뒤 다시 눌러주세요.", {}, 409);
      const findings = this.findings(now); const ids = Array.isArray(input.ids) && input.ids.length ? input.ids.map(Number) : findings.map((item) => item.id);
      const chosen = findings.filter((item) => ids.includes(item.id) && item.status !== "false" && item.retest !== "fixed");
      if (!chosen.length) throw new TextError("다시 확인할 항목이 없습니다.");
      return { past: this.settings(now), findings, chosen };
    };
    pick();
    await this.remember(source, { held: found.held, unseen: found.unseen, ...choice }, files);
    const { past, findings, chosen } = pick();
    for (const item of chosen) Object.assign(item, { ...FRESH, reply: item.reply, retest: "fixing" });
    const run: Run = { id: row.id, run_id: crypto.randomUUID() };
    database.prepare("UPDATE security_scans SET status = 'running', run_id = ?, phase = 'retest', repeat = 0, round = 1, settings_json = ?, tasks_json = ?, findings_json = ?, prompt = '', prompt_at = NULL, idle_since = NULL, detail = '', detail_text = NULL, ended_at = NULL WHERE id = ? AND status <> 'running'")
      .run(run.run_id, JSON.stringify({ ...past, code: source.code, within: known, seen: { ...past.seen, ...(source.ref ? {} : { [top]: files }) }, fixed: { ...past.fixed, ...(source.ref ? {} : { [top]: {} }) } }), JSON.stringify(this.judgeTasks(row, chosen, "다시 확인", true)), JSON.stringify(findings), row.id);
    this.noteHidden(run, hidden, Array.isArray(input.files) ? [] : found.shown);
    writeAudit(database, user.id, "chat.security_scan.retest", "chat", chatId, { scanId: row.id, count: chosen.length });
    void this.advanceAll().catch(() => undefined);
    return this.latest(chatId)!;
  }

  // 고른 취약점을 이 채팅에서 고치게 하고, 끝나면 새 사본에서 다시 확인한다. repeat이면 모두 해결될 때까지 되풀이하고, 고르지 않으면 남은 것 전부다(#215).
  fix(chatId: number, input: Record<string, unknown>, user: AuthUser): ScanView {
    const { database } = this.dependencies;
    const row = this.latestRow(chatId);
    if (!row) throw new TextError("검사한 결과가 없습니다.", {}, 404);
    if (row.status === "running") throw new TextError("검사가 끝난 뒤 고칠 수 있습니다.", {}, 409);
    const findings = this.findings(row); const repeat = input.repeat === true; const ids = Array.isArray(input.ids) ? input.ids.map(Number) : repeat ? findings.map((item) => item.id) : [];
    const chosen = findings.filter((item) => ids.includes(item.id) && item.status !== "false" && item.retest !== "fixed");
    if (!chosen.length) throw new TextError("고칠 항목을 골라주세요.");
    if ((database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId) as { status: string }).status !== "running") throw new TextError("터미널을 시작한 뒤 다시 눌러주세요.");
    assertNoLoop(database, chatId);
    for (const item of chosen) Object.assign(item, { ...FRESH, retest: "fixing" });
    database.prepare("UPDATE security_scans SET status = 'running', run_id = ?, phase = 'fix', repeat = ?, round = 1, tasks_json = '[]', findings_json = ?, prompt = '', prompt_at = NULL, idle_since = NULL, detail = '', detail_text = NULL, ended_at = NULL WHERE id = ? AND status <> 'running'").run(crypto.randomUUID(), repeat ? 1 : 0, JSON.stringify(findings), row.id);
    writeAudit(database, user.id, "chat.security_scan.fix", "chat", chatId, { scanId: row.id, count: chosen.length, repeat });
    void this.advanceAll().catch(() => undefined);
    return this.latest(chatId)!;
  }

  // 사용자가 문제가 아니라고 정한다. 두 에이전트의 의견이 갈렸을 때 목록에서 뺀다.
  dismiss(chatId: number, input: Record<string, unknown>, user: AuthUser): ScanView {
    const row = this.latestRow(chatId); const findings = row ? this.findings(row) : [];
    const finding = findings.find((item) => item.id === Number(input.id) && item.status !== "false");
    if (!row || !finding) throw new TextError("취약점을 찾을 수 없습니다.", {}, 404);
    if (row.status === "running") throw new TextError("검사가 끝난 뒤 바꿀 수 있습니다.", {}, 409);
    Object.assign(finding, { status: "false", retest: null, evidence: phrase("사용자가 문제가 아니라고 정했습니다.") });
    this.dependencies.database.prepare("UPDATE security_scans SET findings_json = ? WHERE id = ? AND status <> 'running'").run(JSON.stringify(findings), row.id);
    writeAudit(this.dependencies.database, user.id, "chat.security_scan.dismiss", "chat", chatId, { scanId: row.id, findingId: finding.id });
    return this.latest(chatId)!;
  }

  // 검사를 멈춘다. 작업 채팅이 하던 일은 끊지 않고, 검사하던 채팅은 닫는다. 찾은 것은 남긴다.
  async stop(chatId: number, user: AuthUser | null, detail: Message = phrase("사용자가 멈췄습니다.")): Promise<ScanView | null> {
    const row = this.running(chatId);
    if (row) {
      this.end(row, "stopped", detail);
      writeAudit(this.dependencies.database, user?.id ?? null, "chat.security_scan.stop", "chat", chatId, { scanId: row.id, phase: row.phase });
      await this.stopTasks(this.tasks(row));
    }
    return this.latest(chatId);
  }

  // 작업 채팅을 중단했을 때는 고치던 것만 멈춘다. 따로 도는 검사는 그대로 둔다.
  async stopFix(chatId: number, user: AuthUser | null, detail: Message): Promise<void> { if (this.running(chatId)?.phase === "fix") await this.stop(chatId, user, detail); }

  async advanceAll(): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT * FROM security_scans WHERE status = 'running'").all() as ScanRow[];
    await Promise.all(rows.map(async (row) => {
      const key = `${row.id}:${row.run_id}`;
      if (this.advancing.has(key)) return;
      this.advancing.add(key);
      try { await this.advance(row); } catch (error) { this.finish(row, "failed", errorValue(error)); } finally { this.advancing.delete(key); }
    }));
  }

  private async advance(row: ScanRow): Promise<void> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT c.status, c.delete_requested_at, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(row.chat_id) as { status: string; delete_requested_at: string | null; workspace: string } | undefined;
    if (!chat || chat.delete_requested_at) return this.finish(row, "stopped", phrase("채팅을 지워 멈췄습니다."));
    if (row.phase === "fix") return this.advanceFix(row, chat.status, chat.workspace);
    const settings = this.settings(row); const tasks = this.tasks(row); const findings = this.findings(row);
    const save = (): boolean => this.update(row, { tasks_json: JSON.stringify(tasks), findings_json: JSON.stringify(findings) });
    await Promise.all(tasks.filter((task) => task.state === "running").map((task) => this.readTask(row, task, tasks, findings)));
    // 나눠 볼 분야가 정해지면 바로 찾기로 넘어간다. 그대로 두면 분야마다 정리를 다시 시킨다.
    if (row.phase === "map" && tasks.some((task) => task.area)) { if (save()) this.nextPhase(this.find(row.id)!, tasks, findings); return; }
    // 검사하는 컴퓨터의 코어 수에 맞춰 함께 돌린다. 다른 컴퓨터의 사양을 모르면 하나씩 한다.
    const cores = settings.place ? settings.cores ?? 1 : this.dependencies.capacity().cpuCores;
    const limit = Math.max(1, Math.min(Math.max(3, settings.finders.length), Math.floor(cores / 2)));
    const free = limit - tasks.filter((task) => task.state === "running").length;
    const next = tasks.filter((task) => task.state === "pending" && (task.retryAt ?? 0) <= this.now()).slice(0, Math.max(0, free));
    if (next.length) {
      if (!save()) return this.stopTasks(tasks);
      const file = await this.roundCopy(row, settings, chat.workspace);
      if (file === null) return this.stopTasks(tasks);
      await Promise.all(next.map((task) => this.openTask(row, task, file, tasks, findings)));
    }
    // 맡기는 사이 사용자가 멈췄으면 막 연 채팅을 닫는다.
    if (!save()) return this.stopTasks(tasks);
    if (tasks.some((task) => task.state === "pending" || task.state === "running")) return;
    this.nextPhase(this.find(row.id)!, tasks, findings);
  }

  // 한 회차에서 쓰는 사본의 묶음 파일. 정리, 찾기, 확인과 다시 시키기가 모두 처음 만든 것 하나를 본다. 그사이 코드가 바뀌어도 서로 다른 코드를 보고 판정하지 않는다. 고친 뒤에는 새로 만든다. 만드는 사이 멈췄으면 null이다.
  private async roundCopy(row: ScanRow, settings: Settings, workspace: string): Promise<string | null> {
    const file = path.join(this.dependencies.scanFolder, `${this.copyName(row)}${row.phase === "retest" ? `retest-${row.round}` : "find"}.bundle`);
    if (fs.existsSync(file)) return file;
    const source = await this.source(workspace, settings.code);
    this.dropCopies(row);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // 쓰다가 꺼지면 잘린 사본을 쓰게 되므로 다 쓴 뒤에 이름을 붙인다.
    try {
      await this.snapshot(row, settings, source, `${file}.tmp`);
      if (!this.alive(row)) return null;
      this.noteSeparate(row, source);
      fs.chmodSync(`${file}.tmp`, 0o600); fs.renameSync(`${file}.tmp`, file);
    } finally { fs.rmSync(`${file}.tmp`, { force: true }); }
    return file;
  }

  private copyName(run: Run): string { return `copy-${run.id}-${run.run_id}-`; }

  // 끝난 회차의 사본을 남기지 않는다.
  private dropCopies(run: Run): void {
    const { scanFolder } = this.dependencies;
    if (fs.existsSync(scanFolder)) for (const name of fs.readdirSync(scanFolder)) if (name.startsWith(this.copyName(run))) fs.rmSync(path.join(scanFolder, name), { force: true });
  }

  // 검사하는 동안 바깥 폴더가 저장소가 되면 커밋된 다른 폴더의 파일과 보내지 않기로 한 파일까지 따라 나간다. 무엇을 보내도 되는지 알 수 없으므로 멈춘다.
  private assertWithin({ within: known, before }: Settings, top: string): void {
    const folders = known ?? Object.keys(before ?? {});
    if (folders.includes(top) || !folders.some((folder) => folder.startsWith(`${top}/`))) return;
    throw new TextError("검사하던 폴더가 그사이 바깥 폴더의 Git 저장소에 들어갔습니다. 고르지 않은 파일까지 보내지 않도록 멈췄습니다. 보낼 파일을 확인한 뒤 새로 검사해 주세요.");
  }

  // 검사할 코드가 있는 폴더와 같은 저장소의 작업 폴더들
  private async places(cwd: string): Promise<string[]> {
    const folders = (await codePlaces(cwd)).flatMap((item) => item.folder && fs.existsSync(path.join(item.folder, ".git")) ? [item.folder] : []);
    return [...new Set(await Promise.all([cwd, ...folders].map(folderName)))];
  }

  // 검사 채팅에 보낼 사본을 이 파일에 만든다.
  private async snapshot(row: ScanRow, settings: Settings, source: { cwd: string; ref: string | null }, file: string): Promise<void> {
    const ref = source.ref ?? "HEAD";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      this.assertWithin(settings, await folderName(source.cwd));
      const head = await headCommit(source.cwd, ref); const memory = await this.memory(source.cwd); const { held, unseen, shown } = await this.heldIn(memory, settings.seen, source);
      const top = await folderName(source.cwd); const allowed = [...settings.seen?.[top] ?? [], ...Object.keys(settings.fixed?.[top] ?? {})];
      const entries = source.ref || !allowed.length ? new Map<string, string>() : await snapshotEntries(source.cwd); const carried = await this.carried(memory, settings.seen, source.cwd, entries);
      for (const [file, id] of Object.entries(settings.fixed?.[top] ?? {})) if (entries.has(file) && entries.get(file) !== id) carried.add(file);
      const made = await exportSnapshot(source.cwd, file, row.phase === "retest" ? null : settings.base, source.ref, allowed.filter((file) => !carried.has(file)), held, source.ref ? null : entries).then(() => true).catch((error: unknown) => { if (error instanceof SnapshotChangedError) return false; throw error; });
      // 가릴 파일을 고른 뒤에 바뀌거나 새로 커밋된 것이 있으면 그 내용은 보지 못했으므로 다시 만든다.
      if (!made || head !== await headCommit(source.cwd, ref)) continue;
      const known = new Set(memory.held.map((item) => item.file));
      await this.remember(source, { held, unseen }); this.noteHidden(row, allowed.filter((file) => carried.has(file)), shown.filter((file) => !known.has(file)));
      if (!source.ref) this.noteUnconverted(row, await unconvertedFiles(source.cwd));
      return;
    }
    throw new TextError("사본을 만드는 동안 코드가 계속 바뀌어 멈췄습니다. 작업이 끝난 뒤 다시 눌러주세요.");
  }

  // 검사 채팅에 시키는 일은 모두 여기를 지난다. 멈춘 실행의 일은 시작하지 않는다. 준비하는 사이 멈출 수 있어, 확인하는 방법을 실제로 시작하는 곳까지 넘긴다.
  private async ask(run: Run, request: VerificationRequest): Promise<DelegationState> {
    const valid = (): boolean => this.alive(run);
    if (!valid()) throw new TextError("검사를 멈췄습니다.");
    return await this.dependencies.startVerification({ ...request, valid }) as DelegationState;
  }

  private async openTask(row: ScanRow, task: Task, bundleFile: string, tasks: Task[], findings: Finding[]): Promise<void> {
    const { scope } = this.settings(row); const recent = scope === "recent"; const mine = findings.filter((item) => task.ids.includes(item.id));
    const prompt = row.phase === "map" ? mapPrompt(this.areaLimit(row), recent) : row.phase === "find" ? findPrompt(task.area, row.overview, recent) : row.phase === "confirm" ? confirmPrompt(mine) : retestPrompt(mine);
    task.startedAt = this.now();
    try {
      const sent = await this.ask(row, { chatId: row.chat_id, place: task.place, branch: `wam/${row.id.slice(0, 8)}/scan-${task.key.slice(0, 8)}`, bundleFile, prompt, provider: task.provider, key: `scan:${task.key}` });
      Object.assign(task, { state: "running", error: "", delegationId: sent.delegation.id, chatId: sent.delegation.target_chat_id });
    } catch (error) {
      log.warn("task_start_failed", { scanId: row.id, phase: row.phase, remote: Boolean(task.place), error: messageOf(error) });
      // 컴퓨터에 닿지 못한 것은 공급자 탓이 아니므로 같은 공급자로 다시 보낸다. 다른 공급자도 같은 컴퓨터에서 일하므로 넘기지 않는다(#266).
      if (error instanceof ComputerUnreachableError) {
        task.unreachableAt ??= this.now();
        const waiting = this.now() - task.unreachableAt < RECONNECT_LIMIT_MS;
        Object.assign(task, { state: waiting ? "pending" : "failed", retryAt: this.now() + RECONNECT_MS, error: errorValue(error) });
        return;
      }
      Object.assign(task, { state: "failed", error: phrase("검사를 시작하지 못했습니다. {error}", { error: errorValue(error) }) });
      this.handOver(row, task, tasks, findings);
    }
  }

  // 답을 읽어 결과를 모은다. 형식을 읽지 못하면 같은 채팅에 한 번만 다시 묻는다.
  private async readTask(row: ScanRow, task: Task, tasks: Task[], findings: Finding[]): Promise<void> {
    let { response, error, turnError } = await readVerification(this.dependencies.database, task, (id) => this.dependencies.verificationStatus(id), this.now());
    // 한도가 풀리길 기다리지 않고 다른 공급자에게 넘긴다. 넘길 곳이 없으면 그대로 기다린다(#265).
    if (response === undefined && !error && task.attention === "rate_limited" && this.handOver(row, task, tasks, findings)) {
      Object.assign(task, { state: "failed", error: phrase("사용 한도에 걸려 다른 모델에게 넘겼습니다.") });
      await this.stopTasks([task]);
      return;
    }
    if (response === undefined && !error && this.now() - task.startedAt! > TASK_LIMIT_MS) error = phrase("너무 오래 걸려 멈췄습니다.");
    if (response === undefined && !error) return;
    // 공급자가 요청을 막은 것도 거절로 본다(#257).
    const reason = response !== undefined ? parseDeclined(response) : turnError && BLOCKED.test(turnError) ? turnError.slice(0, 300) : null;
    if (reason) {
      Object.assign(task, { state: "failed", declined: true, error: phrase("검사를 거절했습니다. {reason}", { reason }) });
      this.exclude(row, [task.provider], true);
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
          const sent = await this.ask(row, { chatId: row.chat_id, place: task.place, branch: "", bundleFile: "", prompt: RETRY_PROMPT, provider: task.provider, key: `scan:${task.key}:again`, targetChatId: task.chatId });
          Object.assign(task, { delegationId: sent.delegation.id, idleSince: null });
          return;
        } catch (caught) { error = errorValue(caught); }
      }
      error ??= phrase("검사 결과를 읽지 못했습니다.");
    }
    Object.assign(task, { state: "failed", error });
    if (turnError) this.handOver(row, task, tasks, findings);
    await this.stopTasks([task]);
  }

  // 하지 못한 정리와 확인을 아직 맡기지 않은 다른 공급자에게 넘긴다. 사용자가 정한 확인 담당은 바꾸지 않는다(#256).
  private handOver(row: ScanRow, task: Task, tasks: Task[], findings: Finding[]): boolean {
    if (row.phase === "find") return false;
    const settings = this.settings(this.find(row.id)!);
    const tried = tasks.filter((item) => row.phase === "map" || item.ids.some((id) => task.ids.includes(id))).map((item) => item.provider);
    const candidates = row.phase === "map" ? settings.finders.filter((item) => !settings.unusable?.includes(item)) : settings.judge ? [] : this.judges(row.chat_id, settings, findings.filter((item) => task.ids.includes(item.id)), row.phase === "retest");
    const next = candidates.find((item) => !tried.includes(item));
    if (next) tasks.push({ ...this.task(task.place, task.name, next), ids: task.ids });
    return Boolean(next);
  }

  // 이 검사에서 더 맡기지 않을 공급자를 적는다.
  private exclude(run: Run, providers: Provider[], declined = false): void {
    const settings = this.settings(this.find(run.id)!); const add = (list: Provider[] = []): Provider[] => [...new Set([...list, ...providers])];
    this.update(run, { settings_json: JSON.stringify({ ...settings, unusable: add(settings.unusable), ...(declined ? { declined: add(settings.declined) } : {}) }) });
  }

  private accept(row: ScanRow, task: Task, response: string, tasks: Task[], findings: Finding[]): boolean {
    if (row.phase === "map") {
      const map = parseMap(response, this.areaLimit(row));
      if (!map) return false;
      const settings = this.settings(this.find(row.id)!); const { finders, declined = [] } = settings;
      this.update(row, { overview: map.overview, settings_json: JSON.stringify({ ...settings, dropped: map.dropped }) });
      task.area = null;
      tasks.push(...map.areas.flatMap((area) => finders.map((finder) => ({ ...this.task(task.place, areaLabel(area, map.areas), finder), area, ...(declined.includes(finder) ? SKIPPED : {}) }))));
      return true;
    }
    if (row.phase === "find") {
      const found = parseFindings(response);
      if (!found) return false;
      this.note(row, joinTexts([task.name, joinTexts([PROVIDER_LABELS[task.provider], found.covered || phrase("본 범위를 적지 않았습니다.")], ": ")], " · "));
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
    // 고치다가 새로 생긴 문제도 목록에 넣어 이어서 해결한다. 같은 파일의 다른 줄에 생긴 것은 제목이 같아도 다른 문제다.
    if (row.phase === "retest") for (const item of parseFindings(response)?.findings ?? []) {
      if (!findings.some((other) => other.title === item.title && other.file === item.file && other.line === item.line)) findings.push({ ...item, id: findings.length + 1, status: "unconfirmed", evidence: phrase("고친 뒤 다시 확인하다가 찾았습니다."), ...FRESH, retest: "open" });
    }
    return true;
  }

  private nextPhase(row: ScanRow, tasks: Task[], findings: Finding[]): void {
    const errors = tasks.filter((task) => task.state === "failed");
    for (const task of errors) this.note(row, joinTexts([task.name, joinTexts([PROVIDER_LABELS[task.provider], task.error], ": ")], " · "));
    if (row.phase === "map") {
      const areas = tasks.filter((task) => task.area);
      if (!areas.length) return this.finish(row, "failed", errors[0]?.error ?? phrase("검사할 곳을 정하지 못했습니다."));
      this.update(row, { phase: "find", tasks_json: JSON.stringify(areas) });
      return;
    }
    if (row.phase === "find") {
      if (errors.length === tasks.length) return this.finish(row, "failed", errors[0].error);
      // 한 공급자가 실패했어도 다른 공급자가 같은 곳을 끝까지 봤으면 빠진 곳이 아니다.
      const seen = new Set(tasks.filter((task) => task.state === "done").map(areaKey)); const missed = [...new Map(tasks.filter((task) => !seen.has(areaKey(task))).map((task) => [areaKey(task), task.name])).values()];
      const settings = this.settings(this.find(row.id)!); missed.push(...settings.dropped ?? []);
      if (missed.length) this.note(row, phrase("일부만 검사했습니다. 보지 못한 곳: {areas}", { areas: missed.join(", ") }));
      // 이어서 본 앞 검사가 없는 '최근 변경' 검사는 그 앞의 코드를 보지 않았으므로 다음 검사의 기준이 되지 못한다.
      else if (settings.scope === "all" || settings.baseline) this.update(row, { settings_json: JSON.stringify({ ...settings, complete: true }) });
      if (!findings.length) return this.finish(row, "done", joinTexts([phrase("취약점을 찾지 못했습니다."), ...(errors.length ? [phrase("검사 {count}개는 끝내지 못했습니다.", { count: errors.length })] : []), phrase("안전하다는 보장은 아닙니다."), ...this.declinedNote(row.id)]));
      // 맡은 분야를 하나도 해내지 못한 공급자에게는 확인도 맡기지 않는다.
      this.exclude(row, this.settings(row).finders.filter((finder) => tasks.every((task) => task.provider !== finder || task.state === "failed")));
      const sorted = [...findings].sort((left, right) => SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity));
      this.update(row, { phase: "confirm", tasks_json: JSON.stringify(this.judgeTasks(this.find(row.id)!, sorted, "확인")) });
      return;
    }
    if (row.phase === "confirm") {
      for (const item of findings) if (item.status === "new") Object.assign(item, { status: "unconfirmed", evidence: phrase("다른 에이전트가 확인하지 못했습니다.") });
      this.update(row, { findings_json: JSON.stringify(findings) });
      const count = (status: string): number => findings.filter((item) => item.status === status).length;
      const skipped = (JSON.parse(this.find(row.id)!.notes_json) as Message[]).length > 0 && errors.length ? [phrase("일부는 확인하지 못했습니다.")] : [];
      return this.finish(row, "done", count("confirmed") + count("unconfirmed") ? joinTexts([phrase("확인된 취약점 {confirmed}개, 더 봐야 할 것 {unconfirmed}개입니다.", { confirmed: count("confirmed"), unconfirmed: count("unconfirmed") }), ...skipped, ...this.declinedNote(row.id)]) : joinTexts([phrase("찾은 후보가 모두 문제가 아니었습니다. 안전하다는 보장은 아닙니다."), ...this.declinedNote(row.id)]));
    }
    for (const item of findings) if (item.retest === "fixing") Object.assign(item, { retest: "unknown", retestNote: phrase("다시 확인하지 못했습니다.") });
    const left = findings.filter((item) => item.retest === "open");
    const again = left.filter((item) => !item.blocked && item.disputes < MAX_DISPUTES);
    if (row.repeat && again.length && row.round < MAX_FIX_ROUNDS) {
      for (const item of again) item.retest = "fixing";
      this.update(row, { phase: "fix", round: row.round + 1, tasks_json: "[]", findings_json: JSON.stringify(findings), prompt: "", prompt_at: null, idle_since: null });
      return;
    }
    this.update(row, { findings_json: JSON.stringify(findings) });
    const fixed = findings.filter((item) => item.retest === "fixed"); const split = left.filter((item) => item.disputes >= MAX_DISPUTES); const unknown = findings.filter((item) => item.retest === "unknown"); const rest = left.filter((item) => !split.includes(item));
    this.finish(row, "done", joinTexts([phrase("막은 것을 확인한 취약점은 {count}개입니다.", { count: fixed.length }), ...(split.length ? [phrase("{count}개는 의견이 갈려 직접 정해주세요.", { count: split.length })] : []), ...(rest.length ? [phrase("{count}개는 아직 남았습니다.", { count: rest.length })] : []), ...(unknown.length ? [phrase("{count}개는 확인하지 못했습니다.", { count: unknown.length })] : []),
      ...(!left.length && !unknown.length && !findings.some((item) => item.status !== "false" && item.retest !== "fixed") ? [phrase("남은 취약점이 없습니다.")] : []),
      ...(this.settings(row).code ? [phrase("확인한 코드: {code}.", { code: this.settings(row).code! })] : [])]));
  }

  // 작업 채팅이 쉬면 고칠 것을 보내고, 답을 마치면 다시 확인으로 넘어간다.
  private async advanceFix(row: ScanRow, status: string, workspace: string): Promise<void> {
    const { database } = this.dependencies;
    if (["stopped", "stopping", "error"].includes(status)) return this.finish(row, "stopped", phrase("채팅이 종료되어 고치기를 멈췄습니다."));
    const queued = database.prepare("SELECT 1 FROM chat_prompt_queue q WHERE q.chat_id = ? AND q.status IN ('queued', 'sending') AND NOT EXISTS (SELECT 1 FROM chat_prompt_queue_pauses p WHERE p.chat_id = q.chat_id)").get(row.chat_id);
    if (!isChatIdle(database, row.chat_id) || queued || this.dependencies.hasOpenWork(row.chat_id, row.prompt_at)) { if (row.idle_since) this.update(row, { idle_since: null }); return; }
    const fixing = this.findings(row).filter((item) => item.retest === "fixing");
    if (!row.prompt_at) {
      const prompt = fixPrompt(fixing, row.round, this.settings(row).code); const { cwd } = await scanPlace(workspace, this.dependencies.scanFolder);
      // 보내는 도중 서버가 꺼져도 같은 글을 두 번 보내지 않게 먼저 적는다.
      const folders = (await codePlaces(cwd)).flatMap((item) => item.folder ?? []); const settings = this.settings(row);
      // 폴더만 남고 Git 작업 폴더가 아니게 된 곳은 뺀다.
      const places = [...new Set([cwd, ...folders.filter((folder) => fs.existsSync(path.join(folder, ".git")))])];
      const heads = [...new Set((await Promise.all(places.map((folder) => headCommit(folder)))).flatMap((head) => head ?? []))]; const memory = await this.memory(cwd);
      // 다른 저장소에서 이어받은 기준 커밋은 이 저장소에 실제로 있을 때만 쓴다.
      const base = memory.heads && (!memory.heads.length || await newestKnownCommit(cwd, memory.heads)) ? memory.heads : heads;
      const before = await this.uncommitted(places, settings, base);
      await this.remember({ cwd }, { earlier: before, heads: base }, [], await this.settled(memory, before, new Map(await Promise.all(places.map(async (folder) => [await folderName(folder), folder] as const)))));
      if (!this.update(row, { prompt, prompt_at: this.timestamp(), settings_json: JSON.stringify({ ...settings, folders: settings.folders ?? folders, before: Object.fromEntries(Object.entries(before).map(([top, item]) => [top, { ...item, marks: undefined }])) }) })) return;
      const delivered = await this.dependencies.sessions.deliverPromptIfRunning?.(row.chat_id, prompt, null, () => this.alive(row));
      this.update(row, delivered ? { prompt: delivered } : { prompt: "", prompt_at: null });
      return;
    }
    const turn = this.dependencies.finishedTurn(row.chat_id, row.prompt, row.prompt_at); const answer = turn?.answer ?? null;
    if (answer !== null) {
      const { cwd } = await scanPlace(workspace, this.dependencies.scanFolder);
      // 답의 모양을 읽지 못하면 고친 것으로 보고 모두 다시 확인한다.
      const replies = parseJudgements(answer, ["fixed", "rejected", "blocked"]) ?? []; const findings = this.findings(row);
      for (const item of findings.filter((entry) => entry.retest === "fixing")) { const reply = replies.find((entry) => entry.id === item.id); Object.assign(item, { reply: reply?.evidence ?? "", disputed: reply?.verdict === "rejected", blocked: reply?.verdict === "blocked" }); }
      // 고친 쪽이 적은 곳의 코드로 확인한다. 적지 않았으면 앞에서 보던 곳을 그대로 본다.
      const named = parseCode(answer); const place = named ? await findCode(cwd, named).catch(() => null) : null; const settings = this.settings(row);
      if (named && !place) this.note(row, phrase("고친 쪽이 적은 브랜치나 작업 폴더를 이 저장소에서 찾지 못해 {code}의 코드로 확인했습니다: {named}", { code: settings.code || { text: phrase("이 채팅의 폴더") }, named }));
      const code = named === "" || place?.current ? null : place?.id ?? settings.code ?? null;
      const made = [...new Set([...settings.made ?? [], ...place?.folder && !place.current && settings.folders && !settings.folders.includes(place.folder) ? [place.folder] : []])];
      const source = await this.source(workspace, code).catch(() => null);
      const memory = await this.memory(source?.cwd ?? cwd); const kept = source && !source.ref ? await this.afterFix(memory, settings, source.cwd) : null;
      // 고른 것과 고치면서 바뀐 것은 따로 적는다. 가리게 된 파일은 둘 다에서 뺀다.
      const chosen = new Set(kept ? settings.seen?.[kept.top] : []); const seen = kept ? { ...settings.seen, [kept.top]: [...kept.files.keys()].filter((file) => chosen.has(file)) } : settings.seen; const fixed = kept ? { ...settings.fixed, [kept.top]: Object.fromEntries([...kept.files].filter(([file]) => !chosen.has(file))) } : settings.fixed;
      const found = source ? await this.heldIn(memory, settings.seen, source) : null;
      if (source && found) await this.remember(source, { held: found.held, unseen: found.unseen });
      this.noteHidden(row, kept?.hidden ?? [], found?.shown);
      this.update(row, { settings_json: JSON.stringify({ ...settings, code, made, seen, fixed }), findings_json: JSON.stringify(findings), phase: "retest", idle_since: null, tasks_json: JSON.stringify(this.judgeTasks(row, fixing, "다시 확인", true)) });
      return;
    }
    if (!row.idle_since) this.update(row, { idle_since: this.timestamp() });
    else if (turn?.error) this.finish(row, "stopped", phrase("채팅이 오류로 멈췄습니다. 채팅을 확인해 주세요. {error}", { error: turn.error.slice(0, 500) }));
    else if (this.now() - Date.parse(row.idle_since) > STALL_MS) this.finish(row, "stopped", phrase("채팅이 답을 끝내지 않고 멈췄습니다. 채팅을 확인해 주세요."));
  }

  private stopTasks(tasks: Task[]): Promise<void> {
    return stopVerifications(this.dependencies.database, this.dependencies.sessions, tasks, this.dependencies.stopVerification, (chatId, error) => log.warn("task_stop_failed", { chatId, error: messageOf(error) }));
  }

  // 찾은 것을 확인할 공급자별로 나눈다. 정하지 않았으면 그 문제를 찾지 않은 공급자에게 맡긴다(#253).
  private judgeTasks(row: ScanRow, findings: Finding[], name: string, fixed = false): Task[] {
    const settings = this.settings(row); const { judge, place } = settings; const groups = new Map<Provider, number[]>();
    for (const finding of findings) {
      const provider = judge ?? this.judges(row.chat_id, settings, [finding], fixed)[0];
      if (provider) groups.set(provider, [...groups.get(provider) ?? [], finding.id]);
    }
    return [...groups].flatMap(([provider, ids]) => batches(ids).map((part) => ({ provider, part }))).map(({ provider, part }, index) => ({ ...this.task(place, `${name} ${index + 1}`, provider), ids: part }));
  }

  // 확인을 맡길 순서. 찾지 않은 공급자가 먼저고, 없으면 찾은 공급자가 새 채팅에서 확인한다.
  // 고친 뒤에는 찾은 공급자가 먼저고, 고친 공급자는 다른 곳에 맡길 수 없을 때만 확인한다(#265).
  private judges(chatId: number, { finders, unusable = [] }: Settings, findings: Finding[], fixed: boolean): Provider[] {
    const by = findings.flatMap((item) => item.by ?? []);
    if (fixed) {
      const { provider: fixer } = this.dependencies.database.prepare("SELECT provider FROM chats WHERE id = ?").get(chatId) as { provider: Provider };
      return [...new Set([...[...by, ...finders, this.dependencies.defaultJudge(fixer)].filter((item) => item !== fixer), fixer])].filter((item) => !unusable.includes(item));
    }
    return [...new Set([...(by.length ? finders.filter((item) => !by.includes(item)) : []), this.dependencies.defaultJudge(by[0] ?? finders[0]), ...finders])].filter((item) => !unusable.includes(item));
  }

  private declinedNote(id: string): LocalizedText[] {
    const { declined = [] } = this.settings(this.find(id)!);
    return declined.length ? [phrase("검사를 거절한 모델: {models}.", { models: declined.map((item) => PROVIDER_LABELS[item]).join(", ") })] : [];
  }

  private task(place: string, name: string, provider: Provider): Task { return { key: crypto.randomUUID(), name, provider, area: null, ids: [], place, state: "pending", delegationId: null, chatId: null, idleSince: null, startedAt: null, retried: false, error: "" }; }
  private areaLimit(row: ScanRow): number { return SCAN_DEPTHS.find((item) => item.id === this.settings(row).depth)!.areas; }
  // 어디까지 봤는지와 못 본 이유를 남긴다. 찾지 못한 것을 안전하다고 오해하지 않게 한다.
  private note(run: Run, note: Message): void { const row = this.find(run.id)!; this.update(run, { notes_json: JSON.stringify([...JSON.parse(row.notes_json) as Message[], note].slice(-40)) }); }

  // 끝난 이유를 적는다. 고치다 멈춘 항목은 다시 고를 수 있게 되돌린다. 이미 끝났으면 false다.
  private end(row: ScanRow, status: Exclude<ScanStatus, "running">, reason: Message): boolean {
    this.dropCopies(row);
    const findings = this.findings(row).map((item) => item.retest === "fixing" ? { ...item, retest: null } : item.status === "new" ? { ...item, status: "unconfirmed" as const, evidence: phrase("확인하기 전에 멈췄습니다.") } : item);
    return this.update(row, { status, ...storedDetail(reason), findings_json: JSON.stringify(findings), ended_at: this.timestamp() });
  }

  // 끝난 것을 한 번 알린다. 알림에는 취약점 내용을 넣지 않는다.
  private finish(run: Run, status: Exclude<ScanStatus, "running">, reason: Message): void {
    const { id } = run; const row = this.find(id)!;
    if (!this.end({ ...row, run_id: run.run_id }, status, reason)) return;
    log.info("ended", { scanId: id, chatId: row.chat_id, status, phase: row.phase });
    void this.stopTasks(this.tasks(row));
    const title = (this.dependencies.database.prepare("SELECT title FROM chats WHERE id = ?").get(row.chat_id) as { title: string | null } | undefined)?.title || `채팅 #${row.chat_id}`;
    const heading = status === "done" ? "취약점 검사 끝" : "취약점 검사 멈춤";
    void this.dependencies.notifications?.notify(`scan:${id}:${row.phase}:${this.now()}`, status === "done" ? "security_scan_done" : "security_scan_stopped", `${heading}\n${title}\n${plainText(reason)}`, { push: { title: `#${row.chat_id} · ${title}`, body: `${heading} · ${plainText(reason)}`, chatId: row.chat_id } });
  }

  // 공급자를 하나만 저장하던 때의 기록도 읽는다(#253).
  private settings(row: Pick<ScanRow, "settings_json">): Settings { const saved = JSON.parse(row.settings_json) as Settings & { finder?: Provider }; return { ...saved, finders: saved.finders ?? [saved.finder!] }; }
  private tasks(row: ScanRow): Task[] {
    const { finders, judge } = this.settings(row); const old = row.phase === "map" || row.phase === "find" ? finders[0] : judge ?? finders[0];
    return (JSON.parse(row.tasks_json) as Task[]).map((task) => ({ ...task, provider: task.provider ?? old }));
  }
  private findings(row: ScanRow): Finding[] { return JSON.parse(row.findings_json) as Finding[]; }
  private latestRow(chatId: number): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(chatId) as ScanRow | undefined; }
  // 이 저장소의 기억. 같은 기록을 가진 다른 저장소(옮겼거나 복제한 폴더)의 기억도 더한다.
  private async memory(cwd: string): Promise<Memory> {
    const repository = await repositoryPath(cwd); const rows = this.dependencies.database.prepare("SELECT repository, memory_json FROM security_scan_memory ORDER BY updated_at DESC").all() as Array<{ repository: string; memory_json: string }>;
    let memory = this.stored(repository);
    for (const row of rows) {
      if (row.repository === repository) continue;
      const other = this.parsed(row.memory_json); // 보내기로 고른 것은 고른 저장소에만 적용한다.
      if (await this.sameHistory(cwd, other)) memory = joinMemory(memory, { ...other, cleared: [], picked: [], approved: [] });
    }
    return memory;
  }

  // 다른 저장소의 기억이 이 저장소에도 해당하는지 본다. 고치기 전후의 커밋이 있거나, 가려야 할 내용이 이미 저장소 안에 들어와 있으면 같은 기록이다.
  private async sameHistory(cwd: string, { heads = [], commits, unseen, earlier, held }: Memory): Promise<boolean> {
    if (!held.length && !Object.keys(earlier).length) return false;
    if (await newestKnownCommit(cwd, [...heads, ...commits])) return true;
    return (await blobSizes(cwd, [...unseen, ...Object.values(earlier).flatMap((item) => item.unseen)].filter((id) => !EMPTY_BLOBS.includes(id)))).size > 0;
  }

  private stored(repository: string): Memory {
    const row = this.dependencies.database.prepare("SELECT memory_json FROM security_scan_memory WHERE repository = ?").get(repository) as { memory_json: string } | undefined;
    return row ? this.parsed(row.memory_json) : EMPTY_MEMORY;
  }

  // 지문을 만든 비밀키를 알아보는 이름. 키 자체는 적지 않는다.
  private secretName(): string { return crypto.createHmac("sha256", this.dependencies.scanSecret()).update("scan-marks").digest("hex").slice(0, 16); }

  // 저장된 기억을 읽는다. 백업을 되살리거나 키 파일을 잃어 지금 키로 견줄 수 없는 지문은, 그 파일이 어떻게 바뀌어도 가리는 표시로 바꾼다.
  private parsed(json: string): Memory {
    const { secret, ...saved } = JSON.parse(json) as Memory & { secret?: string }; const memory = joinMemory(EMPTY_MEMORY, saved); if (secret === this.secretName()) return memory;
    const closed = (marks: Record<string, string[]> = {}): Record<string, string[]> => Object.fromEntries(Object.entries(marks).filter(([, list]) => list.length).map(([file]) => [file, [ANY_CHANGE]]));
    return { ...memory, approved: [], earlier: Object.fromEntries(Object.entries(memory.earlier).map(([top, item]) => [top, { ...item, marks: closed(item.marks) }])) };
  }

  // 기억에 더한다. 다른 채팅이 함께 적을 수 있어 적기 직전에 다시 읽는다. chosen은 사용자가 보고 보내기로 해 더 가리지 않을 파일, forget은 폴더별로 이름만으로는 더 가리지 않을 파일이다. 글의 지문은 남긴다.
  private async remember({ cwd, ref = null }: { cwd: string; ref?: string | null }, added: Partial<Memory>, chosen: string[] = [], forget: Record<string, Set<string>> = {}): Promise<void> {
    const repository = await repositoryPath(cwd); const { database } = this.dependencies; const head = await headCommit(cwd, ref ?? "HEAD");
    database.transaction(() => {
      const old = this.stored(repository); const earlier = Object.fromEntries(Object.entries(old.earlier).map(([top, item]) => [top, { ...item, files: item.files.filter((file) => !forget[top]?.has(file)) }]));
      const memory = joinMemory({ ...old, earlier, commits: [...new Set([...head ? [head] : [], ...old.commits])].slice(0, MAX_COMMITS) }, added); memory.held = memory.held.filter((item) => !chosen.includes(item.file));
      database.prepare("INSERT INTO security_scan_memory(repository, memory_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(repository) DO UPDATE SET memory_json = excluded.memory_json, updated_at = excluded.updated_at").run(repository, JSON.stringify({ ...memory, secret: this.secretName() }), this.timestamp());
    })();
  }
  private find(id: string): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE id = ?").get(id) as ScanRow | undefined; }
  private running(chatId: number): ScanRow | undefined { return this.dependencies.database.prepare("SELECT * FROM security_scans WHERE chat_id = ? AND status = 'running'").get(chatId) as ScanRow | undefined; }
  private timestamp(): string { return new Date(this.now()).toISOString(); }

  // 그 실행이 아직 진행 중인지 본다. 멈춘 뒤 새로 시작했으면 앞 실행은 끝난 것이다.
  private alive(run: Run): boolean { return Boolean(this.dependencies.database.prepare("SELECT 1 FROM security_scans WHERE id = ? AND run_id = ? AND status = 'running'").get(run.id, run.run_id)); }

  // 그 실행이 진행 중일 때만 고친다. 그사이 멈췄으면 false다.
  private update(run: Run, values: Partial<ScanRow>): boolean {
    const names = Object.keys(values);
    return this.dependencies.database.prepare(`UPDATE security_scans SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ? AND run_id = ? AND status = 'running'`).run(...Object.values(values), run.id, run.run_id).changes > 0;
  }

  private view(row: ScanRow): ScanView {
    // 파일 목록은 길고 화면에 쓰지 않는다.
    const { seen: _seen, fixed: _fixed, before: _before, within: _within, ...settings } = this.settings(row);
    const notes = JSON.parse(row.notes_json) as Message[];
    return {
      id: row.id, status: row.status, phase: row.phase, settings, findings: this.findings(row).sort((left, right) => SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity)), overview: row.overview,
      notes: notes.map(plainText), noteTexts: notes, repeat: row.repeat === 1, round: row.round, detail: row.detail, detailText: savedText(row.detail_text, row.detail), createdAt: row.created_at, endedAt: row.ended_at, tasks: this.tasks(row).map(({ name, provider, state, place, chatId, declined, error, attention }) => ({ name, provider, state, place, chatId, declined, error: plainText(error), attention })),
    };
  }
}
