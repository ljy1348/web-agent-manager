import type { AppDatabase } from "../core/database";

export interface QuickPrompt { id: number; text: string }

const MAX_PROMPTS = 100;
const MAX_LENGTH = 4_000;

function invalid(message: string, statusCode = 400): Error {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_LENGTH) throw invalid(`문구는 1자 이상 ${MAX_LENGTH.toLocaleString("ko-KR")}자 이하여야 합니다.`);
  return text;
}

// 계정마다 자주 쓰는 문구를 저장한다(#160). 다른 계정의 문구는 보거나 바꿀 수 없다.
export class QuickPromptService {
  constructor(private readonly database: AppDatabase) {}

  list(userId: number): QuickPrompt[] {
    return this.database.prepare("SELECT id, text FROM quick_prompts WHERE user_id = ? ORDER BY id").all(userId) as QuickPrompt[];
  }

  // 같은 문구가 이미 있으면 새로 만들지 않고 그 문구를 돌려준다.
  create(userId: number, value: unknown): QuickPrompt {
    const text = normalizeText(value);
    const prompts = this.list(userId);
    const existing = prompts.find((prompt) => prompt.text === text);
    if (existing) return existing;
    if (prompts.length >= MAX_PROMPTS) throw invalid(`문구는 ${MAX_PROMPTS}개까지 저장할 수 있습니다.`);
    const result = this.database.prepare("INSERT INTO quick_prompts(user_id, text) VALUES (?, ?)").run(userId, text);
    return { id: Number(result.lastInsertRowid), text };
  }

  update(userId: number, id: number, value: unknown): QuickPrompt {
    const text = normalizeText(value);
    const result = this.database.prepare("UPDATE quick_prompts SET text = ? WHERE id = ? AND user_id = ?").run(text, id, userId);
    if (!result.changes) throw invalid("문구를 찾을 수 없습니다.", 404);
    return { id, text };
  }

  delete(userId: number, id: number): void {
    const result = this.database.prepare("DELETE FROM quick_prompts WHERE id = ? AND user_id = ?").run(id, userId);
    if (!result.changes) throw invalid("문구를 찾을 수 없습니다.", 404);
  }
}
