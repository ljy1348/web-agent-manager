import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { AppDatabase } from "../src/server/core/database";
import { QuickPromptService } from "../src/server/services/quick-prompts";

function createService(): QuickPromptService {
  const database = new Database(":memory:");
  database.exec("CREATE TABLE quick_prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, text TEXT NOT NULL)");
  return new QuickPromptService(database as unknown as AppDatabase);
}

describe("자주 쓰는 문구 #160", () => {
  it("저장·수정·삭제하고, 같은 문구는 두 번 저장하지 않는다", () => {
    const service = createService();
    const first = service.create(1, "  운영 반영하고 재시작해줘  ");
    expect(service.create(1, "운영 반영하고 재시작해줘")).toEqual(first);
    service.create(1, "테스트 돌려줘");
    service.update(1, first.id, "운영 반영해줘");
    expect(service.list(1).map((prompt) => prompt.text)).toEqual(["운영 반영해줘", "테스트 돌려줘"]);
    service.delete(1, first.id);
    expect(service.list(1)).toHaveLength(1);
  });

  it("다른 계정의 문구는 보거나 바꾸거나 지울 수 없다", () => {
    const service = createService();
    const mine = service.create(1, "내 문구");
    expect(service.list(2)).toEqual([]);
    expect(() => service.update(2, mine.id, "바꿈")).toThrow("찾을 수 없습니다");
    expect(() => service.delete(2, mine.id)).toThrow("찾을 수 없습니다");
    expect(service.list(1)).toEqual([mine]);
  });

  it("빈 글, 너무 긴 글, 개수 초과를 거부한다", () => {
    const service = createService();
    expect(() => service.create(1, " ")).toThrow("1자 이상");
    expect(() => service.create(1, "가".repeat(4001))).toThrow("4,000자");
    for (let index = 0; index < 100; index += 1) service.create(1, `문구 ${index}`);
    expect(() => service.create(1, "하나 더")).toThrow("100개");
  });
});
