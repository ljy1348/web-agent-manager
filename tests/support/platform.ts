import path from "node:path";
import { expect } from "vitest";

export const WINDOWS = process.platform === "win32";
// 파일시스템 전체를 허용하는 설정에 쓰는 루트. Windows는 드라이브마다 다르다.
export const allRoots = (inside: string): string[] => [path.parse(path.resolve(inside)).root];
// Windows는 유닉스 권한 값을 돌려주지 않아 값이 있는지만 본다.
export const mode = (expected: number): unknown => WINDOWS ? expect.any(Number) : expected;
