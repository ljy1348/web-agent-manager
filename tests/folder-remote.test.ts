import { describe, expect, it } from "vitest";
import { assertRemoteRoute } from "../src/server/services/federation";

describe("연결된 컴퓨터의 폴더 고르기 (#326)", () => {
  it("메인이 폴더 조회와 생성을 다른 컴퓨터에 전한다", () => {
    for (const route of ["/folders", "/folders?path=%2FUsers", "/folders/create"]) expect(() => assertRemoteRoute(route)).not.toThrow();
    expect(() => assertRemoteRoute("/foldersx")).toThrow("사용할 수 없습니다");
  });
});
