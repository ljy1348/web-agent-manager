import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TextError } from "./text-error";

const DUMMY_PASSWORD_SALT = Buffer.alloc(16);
const DUMMY_PASSWORD_HASH = `scrypt:${DUMMY_PASSWORD_SALT.toString("base64")}:${crypto.scryptSync("invalid-password", DUMMY_PASSWORD_SALT, 64).toString("base64")}`;

// 비밀번호를 scrypt로 해시해 저장 가능한 문자열로 만든다.
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key));
  });
  return `scrypt:${salt.toString("base64")}:${derived.toString("base64")}`;
}

// 입력 비밀번호가 저장된 scrypt 해시와 일치하는지 검증한다.
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltValue, hashValue] = encoded.split(":");
  if (algorithm !== "scrypt" || !saltValue || !hashValue) return false;
  const salt = Buffer.from(saltValue, "base64");
  const expected = Buffer.from(hashValue, "base64");
  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, expected.length, (error, key) => error ? reject(error) : resolve(key));
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// 존재하지 않는 계정도 실제 계정과 같은 scrypt 비용을 사용하도록 더미 해시를 반환한다.
export function dummyPasswordHash(): string {
  return DUMMY_PASSWORD_HASH;
}

// 브라우저에 전달할 임의 토큰을 생성한다.
export function createToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

// 원문 토큰을 저장하지 않도록 SHA-256 해시를 계산한다.
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// 길이가 다른 문자열도 해시 후 고정 길이 버퍼로 바꿔 타이밍 차이를 줄여 비교한다.
export function timingSafeEqualString(actual: string, expected: string): boolean {
  const actualDigest = crypto.createHash("sha256").update(actual).digest();
  const expectedDigest = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

// Cookie 값을 디코딩한다. 형식이 깨진 값은 예외를 던지지 않고 원문 그대로 둔다(#176).
function decodeCookieValue(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

// Cookie 헤더를 키와 값의 객체로 변환한다.
export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  return Object.fromEntries(header.split(";").map((part) => {
    const index = part.indexOf("=");
    if (index < 0) return [part.trim(), ""];
    return [part.slice(0, index).trim(), decodeCookieValue(part.slice(index + 1))];
  }));
}

// Windows Rust/Win32 API가 반환하는 verbatim 접두사(`\\?\C:\...`, `\\?\UNC\host\share`)를 일반 경로로 정규화한다.
export function stripWindowsVerbatimPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) return value.slice(4);
  return value;
}

// OS가 지원하는 경우 실제 경로의 대소문자까지 정규화한다(Windows 드라이브·폴더 대소문자 통일).
export function canonicalPath(target: string): string {
  const cleaned = stripWindowsVerbatimPrefix(target);
  const realpath = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  return stripWindowsVerbatimPrefix(realpath(cleaned));
}

// 대상 경로가 허용된 루트 내부인지 실제 경로 기준으로 검증한다.
// 실제 경로가 허용 루트(실제 경로) 안인지 판단한다. 파일시스템 루트("/", Windows의 "C:\\")는 이미 구분자로
// 끝나므로 구분자를 덧붙이지 않는다 — 예전 비교("/"만 루트로 인정)는 Windows에서 모든 경로를 거부했다(#142).
export function isInsideRoot(candidate: string, actualRoot: string, pathApi: typeof path = path): boolean {
  const cleanCandidate = stripWindowsVerbatimPrefix(candidate);
  const cleanRoot = stripWindowsVerbatimPrefix(actualRoot);
  const caseInsensitive = pathApi.sep === "\\";
  const left = caseInsensitive ? cleanCandidate.toLowerCase() : cleanCandidate;
  const right = caseInsensitive ? cleanRoot.toLowerCase() : cleanRoot;
  if (pathApi.parse(cleanRoot).root === cleanRoot) return left.startsWith(right);
  return left === right || left.startsWith(`${right}${pathApi.sep}`);
}

export function assertAllowedPath(target: string, allowedRoots: string[], mustExist = true): string {
  const resolved = path.resolve(stripWindowsVerbatimPrefix(target));
  const candidate = mustExist
    ? canonicalPath(resolved)
    : path.join(canonicalPath(path.dirname(resolved)), path.basename(resolved));
  const allowed = allowedRoots.some((root) => {
    return isInsideRoot(candidate, canonicalPath(root));
  });
  if (!allowed) throw new TextError("허용된 프로젝트 경로를 벗어났습니다.");
  return candidate;
}

// 새로 만들 경로의 가장 가까운 실제 조상을 먼저 검증한 뒤 부모 폴더를 만든다. 순서를 바꾸면 허용되지 않은 곳에 폴더가 생긴다.
export function prepareNewPath(target: string, allowedRoots: string[]): string {
  const requested = path.resolve(target);
  if (fs.existsSync(requested)) return assertAllowedPath(requested, allowedRoots);
  let ancestor = path.dirname(requested);
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  assertAllowedPath(ancestor, allowedRoots);
  fs.mkdirSync(path.dirname(requested), { recursive: true });
  return assertAllowedPath(requested, allowedRoots, false);
}

// 파일 시스템이 같은 이름으로 여는 글자를 하나로 맞춘다. macOS는 대소문자뿐 아니라 ſ와 s, ﬁ와 fi, ß와 ẞ와 ss도 같게 보고, HFS+는 보이지 않는 글자를 무시한다.
export function foldFileName(value: string): string {
  return value.replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().normalize("NFKC").toUpperCase().toLowerCase();
}

// 사용자 제공 파일명이 디렉터리 이동을 포함하지 않는지 검증한다.
export function safeBasename(value: string): string {
  const basename = value.normalize("NFC").trim();
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  if (!basename || basename !== path.basename(basename) || basename.includes("\\") || basename === "." || basename === ".." || /[\x00-\x1f\x7f]/.test(basename) || /[. ]$/.test(basename) || reserved.test(basename)) {
    throw new TextError("유효하지 않은 파일명입니다.");
  }
  return basename;
}

// ANSI와 OSC 제어 시퀀스를 제거해 터미널 텍스트를 정규화한다.
export function stripAnsi(value: string): string {
  return value
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -\/]*[@-~]/g, "")
    .replace(/\r/g, "");
}
