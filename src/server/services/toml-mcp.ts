import { isDeepStrictEqual } from "node:util";
import { TextError } from "../core/text-error";
import { isBlank, type McpChange } from "./mcp-change";

// Codex와 Grok의 사용자 설정(config.toml)에 적힌 MCP 서버를 읽고 고친다. 사용자의 파일이므로 블록을 다시 쓰지 않고
// 바꿀 값의 자리만 고쳐, 모르는 설정과 주석과 다른 블록을 그대로 둔다(#399).
export type TomlMcpProvider = "codex" | "grok";

export interface TomlMcpServer {
  name: string;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  enabled?: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  envVars?: string[];
  envHttpHeaders?: Record<string, string>;
}

// 항목 하나. start·valueStart·end는 파일 안의 글자 위치이고 path는 표 이름까지 합친 이름이다. children은 { } 안의 항목들이다.
interface TomlEntry { path: string[]; start: number; valueStart: number; end: number; value: unknown; children: TomlEntry[] | null }
// 표 하나. `[[이름]]`이면 array다. 첫 표는 머리말이 없는 맨 위 항목들이다.
interface TomlTable { path: string[]; start: number; bodyStart: number; array: boolean; entries: TomlEntry[] }

class TomlSyntaxError extends Error {}
const ROOT = "mcp_servers";
const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

// 줄이 시작하는 자리와, 줄바꿈까지 지난 자리
const lineStart = (text: string, at: number): number => at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number): number => { const next = text.indexOf("\n", at); return next < 0 ? text.length : next + 1; };
const startsWith = (path: string[], prefix: string[]): boolean => prefix.every((part, index) => path[index] === part);
const same = (left: string[], right: string[]): boolean => left.length === right.length && startsWith(left, right);

// TOML을 글자 위치와 함께 읽는다. 읽지 못한 줄은 건너뛰고 broken으로 알린다.
function parseToml(text: string): { tables: TomlTable[]; broken: boolean } {
  let at = 0;
  const fail: () => never = () => { throw new TomlSyntaxError(); };
  const take = (pattern: RegExp): string | null => { pattern.lastIndex = at; const found = pattern.exec(text)?.[0] ?? null; if (found) at += found.length; return found; };
  const expect = (token: string): void => { if (!text.startsWith(token, at)) fail(); at += token.length; };
  const space = (): void => { take(/[ \t]+/y); };
  // 배열과 { } 안에서는 줄을 바꾸고 주석을 달 수 있다.
  const gap = (): void => { take(/(?:[ \t\r\n]|#[^\n]*)+/y); };

  function string(): string {
    const quote = text[at];
    const long = text.startsWith(quote.repeat(3), at);
    at += long ? 3 : 1;
    if (long) take(/\r?\n/y);
    let result = "";
    for (;;) {
      const letter = text[at];
      if (letter === undefined || (!long && (letter === "\n" || letter === "\r"))) fail();
      if (letter === quote) {
        if (!long) { at += 1; return result; }
        // 닫는 따옴표 바로 앞의 따옴표 두 개까지는 글에 든 것이다.
        const quotes = take(quote === '"' ? /"+/y : /'+/y)!.length;
        if (quotes > 5) fail();
        if (quotes >= 3) return result + quote.repeat(quotes - 3);
        result += quote.repeat(quotes);
        continue;
      }
      if (letter === "\\" && quote === '"') {
        if (long && take(/\\[ \t]*\r?\n[ \t\r\n]*/y)) continue;
        const code = take(/\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2})/y);
        if (code) { const point = parseInt(code.slice(2), 16); if (point > 0x10ffff) fail(); result += String.fromCodePoint(point); continue; }
        const plain = ESCAPES[text[at + 1]];
        if (plain === undefined) fail();
        result += plain;
        at += 2;
        continue;
      }
      result += letter;
      at += 1;
    }
  }

  function key(): string[] {
    const parts: string[] = [];
    do {
      space();
      parts.push(text[at] === '"' || text[at] === "'" ? string() : take(/[A-Za-z0-9_-]+/y) ?? fail());
      space();
    } while (take(/\./y));
    return parts;
  }

  function value(path: string[]): Pick<TomlEntry, "value" | "children"> {
    const first = text[at];
    if (first === '"' || first === "'") return { value: string(), children: null };
    if (first === "[" || first === "{") {
      const close = first === "[" ? "]" : "}";
      const items: unknown[] = [];
      const children: TomlEntry[] = [];
      at += 1;
      for (;;) {
        gap();
        if (text[at] === close) break;
        if (first === "[") items.push(value(path).value); else children.push(entry(path));
        gap();
        if (text[at] !== close) expect(",");
      }
      at += 1;
      return first === "[" ? { value: items, children: null } : { value: null, children };
    }
    const raw = take(/[^\s,\]}#]+(?: \d{2}:\d{2}[^\s,\]}#]*)?/y) ?? fail();
    return { value: raw === "true" ? true : raw === "false" ? false : { raw }, children: null };
  }

  function entry(prefix: string[]): TomlEntry {
    const start = at;
    const path = [...prefix, ...key()];
    expect("=");
    space();
    const valueStart = at;
    const read = value(path);
    return { path, start, valueStart, end: at, ...read };
  }

  const tables: TomlTable[] = [{ path: [], start: 0, bodyStart: 0, array: false, entries: [] }];
  let broken = false;
  take(/\uFEFF/y);
  for (;;) {
    gap();
    if (at >= text.length) return { tables, broken };
    const start = at;
    try {
      let table: TomlTable | null = null;
      let item: TomlEntry | null = null;
      if (text[at] === "[") {
        const array = text[at + 1] === "[";
        at += array ? 2 : 1;
        const path = key();
        expect(array ? "]]" : "]");
        table = { path, start: lineStart(text, start), bodyStart: lineEnd(text, at), array, entries: [] };
      } else item = entry(tables.at(-1)!.path);
      take(/[ \t]*(?:#[^\n]*)?/y);
      if (at < text.length && !take(/\r?\n/y)) fail();
      if (table) tables.push(table);
      if (item) tables.at(-1)!.entries.push(item);
    } catch (error) {
      if (!(error instanceof TomlSyntaxError)) throw error;
      broken = true;
      at = lineEnd(text, start);
    }
  }
}

// { } 안의 항목까지 파일에 적힌 순서로 펼친다.
function flatten(entries: TomlEntry[]): TomlEntry[] {
  return entries.flatMap((entry) => [entry, ...flatten(entry.children ?? [])]);
}

// 글자 그대로 읽을 수 있는 값. 숫자와 참·거짓은 적힌 글자로 읽는다.
function scalarText(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "boolean") return String(value);
  return value && typeof value === "object" && "raw" in value ? String(value.raw) : undefined;
}

// config.toml에서 MCP 서버 목록을 읽는다. 모르는 하위 표를 다른 서버로 보지 않는다.
export function readTomlMcpServers(text: string): TomlMcpServer[] {
  const servers = new Map<string, TomlMcpServer>();
  const serverAt = (name: string): TomlMcpServer => {
    if (!servers.has(name)) servers.set(name, { name });
    return servers.get(name)!;
  };
  for (const table of parseToml(text).tables) {
    if (table.path[0] === ROOT && table.path.length > 1) serverAt(table.path[1]);
    for (const { path, value, children } of flatten(table.entries)) {
      if (path[0] !== ROOT || path.length < 2 || (path.length === 2 && !children)) continue;
      const server = serverAt(path[1]);
      const [field, item] = path.slice(2);
      if (path.length === 3) {
        if ((field === "command" || field === "cwd" || field === "url") && typeof value === "string") server[field] = value;
        if (field === "enabled") server.enabled = value !== false;
        if ((field === "args" || field === "env_vars") && Array.isArray(value)) server[field === "args" ? "args" : "envVars"] = value.filter((part): part is string => typeof part === "string");
      }
      const scalar = path.length === 4 ? scalarText(value) : undefined;
      // 헤더의 이름이 Codex는 http_headers, Grok은 headers다. 어느 쪽 파일이 오든 둘 다 읽는다.
      const map = field === "env" ? "env" : field === "headers" || field === "http_headers" ? "headers" : field === "env_http_headers" ? "envHttpHeaders" : null;
      if (map && scalar !== undefined) server[map] = { ...server[map], [item]: scalar };
    }
  }
  return [...servers.values()];
}

// 글자값을 TOML의 큰따옴표 글자로 적는다.
function quoteToml(value: string): string {
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

// 점으로 이은 이름. 특수 문자가 든 이름만 따옴표로 감싼다.
function keyText(path: string[]): string {
  return path.map((part) => /^[A-Za-z0-9_-]+$/.test(part) ? part : quoteToml(part)).join(".");
}

const headerKey = (provider: TomlMcpProvider): "http_headers" | "headers" => provider === "grok" ? "headers" : "http_headers";

// 바꿀 항목의 파일 안 이름과 값. 화면에서 다루는 순서로 적는다.
function changedFields(change: McpChange, provider: TomlMcpProvider): Array<[string, unknown]> {
  const fields: Array<[string, unknown]> = [
    ["url", change.url], ["command", change.command], ["args", change.args], ["cwd", change.cwd], ["enabled", change.enabled],
    ["env", change.env], [headerKey(provider), change.headers], ["env_vars", change.envVars], ["env_http_headers", change.envHttpHeaders],
  ];
  return fields.filter(([, value]) => value !== undefined);
}

// 글자, 참·거짓, 글자 목록, 이름과 글자의 짝을 TOML 값으로 적는다.
function valueText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(valueText).join(", ")}]`;
  if (value && typeof value === "object") return `{ ${Object.entries(value).map(([key, item]) => `${keyText([key])} = ${valueText(item)}`).join(", ")} }`;
  return typeof value === "string" ? quoteToml(value) : String(value);
}

// 새 MCP 서버 설정 하나를 TOML 블록으로 적는다. 비어 있는 항목과 기본값인 켜짐은 적지 않는다.
export function tomlServerBlock(server: TomlMcpServer, provider: TomlMcpProvider = "codex"): string {
  return [`[${ROOT}.${quoteToml(server.name)}]`, ...changedFields(server, provider).filter(([, value]) => !isBlank(value) && value !== true).map(([key, value]) => `${key} = ${valueText(value)}`)].join("\n");
}

const newline = (text: string): string => text.includes("\r\n") ? "\r\n" : "\n";
const splice = (text: string, from: number, to: number, next: string): string => text.slice(0, from) + next + text.slice(to);

// 이 이름의 표와 항목을 하나씩 찾아 지운다. 다른 표에 붙은 주석은 남긴다.
function removePath(text: string, path: string[]): string {
  const { tables } = parseToml(text);
  const table = tables.find((item) => item.path.length && startsWith(item.path, path));
  if (table) {
    const last = table.entries.at(-1);
    let end = last ? lineEnd(text, last.end) : table.bodyStart;
    const skip = (pattern: RegExp): void => { pattern.lastIndex = end; end += pattern.exec(text)?.[0].length ?? 0; };
    // 마지막 항목에 바로 이어지고 빈 줄로 끝나는 주석은 이 표의 것이다. 다음 표에 붙어 있으면 그 표의 것으로 보고 남긴다.
    skip(/(?:[ \t]*#[^\n]*(?:\n|$))+(?=[ \t]*(?:\r?\n|$))/y);
    skip(/(?:[ \t]*\r?\n)+/y);
    const head = text.slice(0, table.start);
    return removePath(end < text.length ? head + text.slice(end) : head.replace(/(?:\r?\n[ \t]*)+$/, newline(text)), path);
  }
  const cut = (entries: TomlEntry[], parent?: TomlEntry): string | null => {
    for (const [index, entry] of entries.entries()) {
      if (!startsWith(entry.path, path)) {
        const inner = cut(entry.children ?? [], entry);
        if (inner !== null) return inner;
      } else if (!parent) return splice(text, lineStart(text, entry.start), lineEnd(text, entry.end), "");
      else if (index < entries.length - 1) return splice(text, entry.start, entries[index + 1].start, "");
      else return index ? splice(text, entries[index - 1].end, entry.end, "") : splice(text, entry.start, parent.end - 1, "");
    }
    return null;
  };
  for (const item of tables) {
    const next = cut(item.entries);
    if (next !== null) return removePath(next, path);
  }
  return text;
}

// 항목 하나의 값을 바꾼다. 없으면 그 서버가 적힌 방식(표, 점으로 이은 이름, { })에 맞춰 더한다.
function setPath(text: string, path: string[], value: string): string {
  const { tables } = parseToml(text);
  const entries = tables.flatMap((table) => flatten(table.entries));
  const exact = entries.find((entry) => same(entry.path, path));
  if (exact) return splice(text, exact.valueStart, exact.end, value);
  if (tables.some((table) => table.path.length && startsWith(table.path, path)) || entries.some((entry) => startsWith(entry.path, path))) return setPath(removePath(text, path), path, value);
  const parent = path.slice(0, -1);
  const inline = entries.filter((entry) => entry.children && startsWith(parent, entry.path)).at(-1);
  if (inline) {
    const item = `${keyText(path.slice(inline.path.length))} = ${value}`;
    const last = inline.children!.at(-1);
    return last ? splice(text, last.end, last.end, `, ${item}`) : splice(text, inline.valueStart, inline.end, `{ ${item} }`);
  }
  const eol = newline(text);
  const dotted = (table: TomlTable): TomlEntry | undefined => table.entries.filter((entry) => startsWith(entry.path, parent)).at(-1);
  const table = tables.find((item) => !item.array && item.path.length && same(item.path, parent)) ?? tables.find((item) => !startsWith(item.path, parent) && dotted(item));
  if (table) {
    const after = same(table.path, parent) ? table.entries.at(-1) : dotted(table);
    const at = after ? lineEnd(text, after.end) : table.bodyStart;
    const indent = after ? text.slice(lineStart(text, after.start), after.start).replace(/[^ \t]/g, "") : "";
    return splice(text, at, at, `${text[at - 1] === "\n" ? "" : eol}${indent}${keyText(path.slice(table.path.length))} = ${value}${eol}`);
  }
  const block = `[${keyText(parent)}]${eol}${keyText(path.slice(-1))} = ${value}${eol}`;
  const child = tables.find((item) => item.path.length && startsWith(item.path, parent));
  return child ? splice(text, child.start, child.start, block + eol) : appendBlock(text, block);
}

// 파일 끝에 블록을 더한다. 앞의 글은 그대로 두고 한 줄을 띄운다.
function appendBlock(text: string, block: string): string {
  const eol = newline(text);
  return `${text}${!text.trim() || /\n\r?\n$/.test(text) ? "" : text.endsWith("\n") ? eol : eol + eol}${block}`;
}

// 고친 결과를 견주려고 만든 내용. 표는 Map, `[[이름]]`은 Map의 목록이고, 값은 적힌 글자를 함께 둔다.
class TomlLeaf { constructor(readonly text: string, readonly value: unknown) {} }
type TomlNode = Map<string, TomlNode | TomlNode[] | TomlLeaf>;

// 파일 전체를 내용으로 바꾼다. 읽지 못하는 줄이 있거나, CLI가 거부하는 겹친 이름과 겹친 표가 있으면 오류를 낸다.
function readDocument(text: string): TomlNode {
  const { tables, broken } = parseToml(text);
  if (broken) throw new TomlSyntaxError();
  const root: TomlNode = new Map();
  // { }로 적은 표는 밖에서 늘릴 수 없고, 머리말로 연 표와 점으로 이은 이름으로 만든 표는 서로 다시 열 수 없다.
  const madeBy = new WeakMap<TomlNode, "header" | "inline" | "dotted">();
  const inside = (dotted: boolean) => (node: TomlNode, key: string): TomlNode => {
    const found = node.get(key);
    if (found === undefined) { const next: TomlNode = new Map(); if (dotted) madeBy.set(next, "dotted"); node.set(key, next); return next; }
    const next = Array.isArray(found) && !dotted ? found.at(-1) : found;
    if (!(next instanceof Map) || madeBy.get(next) === "inline" || (dotted && madeBy.get(next) === "header")) throw new TomlSyntaxError();
    return next;
  };
  const add = (table: TomlNode, entry: TomlEntry, depth: number): void => {
    const names = entry.path.slice(depth);
    const node = names.slice(0, -1).reduce(inside(true), table);
    if (node.has(names.at(-1)!)) throw new TomlSyntaxError();
    if (!entry.children) { node.set(names.at(-1)!, new TomlLeaf(text.slice(entry.valueStart, entry.end), entry.value)); return; }
    const inner: TomlNode = new Map();
    for (const child of entry.children) add(inner, child, entry.path.length);
    madeBy.set(inner, "inline");
    node.set(names.at(-1)!, inner);
  };
  for (const table of tables) {
    let node = root;
    if (table.path.length) {
      const parent = table.path.slice(0, -1).reduce(inside(false), root);
      const name = table.path.at(-1)!;
      const found = parent.get(name);
      node = found instanceof Map && !table.array ? found : new Map();
      if (table.array ? found !== undefined && !Array.isArray(found) : found !== undefined && (found !== node || madeBy.has(node))) throw new TomlSyntaxError();
      madeBy.set(node, "header");
      if (!table.array) parent.set(name, node); else if (Array.isArray(found)) found.push(node); else parent.set(name, [node]);
    }
    for (const entry of table.entries) add(node, entry, table.path.length);
  }
  return root;
}

// 서버 항목 하나의 값을 화면이 쓰는 모양으로 읽는다.
function fieldValue(item: ReturnType<TomlNode["get"]>): unknown {
  if (item instanceof TomlLeaf) return item.value;
  return item instanceof Map ? Object.fromEntries([...item].map(([key, value]) => [key, fieldValue(value)])) : undefined;
}

// 파일을 고치고, 다시 읽어 요청한 항목만 요청한 값으로 바뀌었는지 견준다. 다르면 쓰지 않는다.
// wanted가 null이면 서버를 통째로 지운다. 값이 undefined인 항목은 지워져야 한다.
function edit(text: string, name: string, wanted: Map<string, unknown> | null, change: (text: string) => string): string {
  const read = (value: string): { server?: TomlNode; rest: TomlNode } => {
    const rest = readDocument(value);
    const servers = rest.get(ROOT);
    const found = servers instanceof Map ? servers.get(name) : undefined;
    const server = found instanceof Map ? new Map(found) : undefined;
    // 바꾸는 항목을 빼고 남는 것이 고치기 전과 같아야 한다. 그래서 비게 된 표는 없는 것과 같다.
    if (servers instanceof Map && found instanceof Map) {
      if (wanted) for (const key of wanted.keys()) found.delete(key);
      if (!wanted || !found.size) servers.delete(name);
    }
    if (servers instanceof Map && !servers.size) rest.delete(ROOT);
    return { server, rest };
  };
  let before: TomlNode;
  try { before = read(text).rest; } catch (error) {
    if (!(error instanceof TomlSyntaxError)) throw error;
    throw new TextError("config.toml에 읽지 못하는 줄이 있어 바꾸지 않았습니다. 파일을 먼저 고쳐주세요.");
  }
  const next = change(text);
  const asWanted = (): boolean => {
    try {
      const { server, rest } = read(next);
      return isDeepStrictEqual(rest, before) && [...wanted ?? []].every(([key, value]) => isDeepStrictEqual(fieldValue(server?.get(key)), value));
    } catch (error) {
      if (error instanceof TomlSyntaxError) return false;
      throw error;
    }
  };
  if (!asWanted()) throw new TextError("config.toml을 안전하게 고칠 수 없어 바꾸지 않았습니다. 파일을 직접 고쳐주세요.");
  return next;
}

// MCP 서버 하나를 그 하위 표까지 지운다.
export function removeTomlServerBlock(text: string, name: string): string {
  return edit(text, name, null, (current) => removePath(current, [ROOT, name]));
}

// 한 가지 연결 방식에서만 쓰는 항목. 방식을 바꾼 뒤에 남으면 Codex가 설정 파일을 읽지 못한다.
const STDIO_KEYS = ["command", "args", "cwd", "env", "env_vars"];
const REMOTE_KEYS = ["url", "headers", "http_headers", "env_http_headers", "bearer_token", "bearer_token_env_var", "oauth", "oauth_resource"];

// 서버 하나에서 값이 달라지는 항목만 고친다. 없는 서버면 새로 더한다.
export function changeTomlServer(text: string, name: string, change: McpChange, provider: TomlMcpProvider): string {
  const existing = readTomlMcpServers(text).find((server) => server.name === name);
  const now = new Map(changedFields(existing ?? {}, provider));
  // 이미 그 값이면 적힌 방식을 바꾸지 않는다. 켜짐은 적지 않아도 켜짐이다.
  const fields = changedFields(change, provider).filter(([key, value]) => key === "enabled" ? value !== (existing?.enabled ?? true) : isBlank(value) ? now.has(key) : !isDeepStrictEqual(value, now.get(key)));
  const wanted = new Map<string, unknown>();
  if (existing && change.remote !== undefined && change.remote !== !!existing.url) for (const key of change.remote ? STDIO_KEYS : REMOTE_KEYS) wanted.set(key, undefined);
  for (const [key, value] of fields) {
    // 헤더는 다른 공급자의 이름으로 적혀 있을 수도 있다.
    if (key === headerKey(provider)) wanted.set(provider === "grok" ? "http_headers" : "headers", undefined);
    wanted.set(key, isBlank(value) ? undefined : value);
  }
  if (existing && !wanted.size) return text;
  return edit(text, name, wanted, (current) => {
    if (!existing) {
      // 서버 목록을 { } 하나로 적은 파일은 밖에서 늘릴 수 없어 그 안에 더한다.
      const list = parseToml(current).tables.flatMap((table) => flatten(table.entries)).find((entry) => entry.children && same(entry.path, [ROOT]));
      if (list) return setPath(current, [ROOT, name], valueText(Object.fromEntries([...wanted].filter(([, value]) => value !== undefined))));
      return appendBlock(current, `${tomlServerBlock({ ...change, name }, provider)}\n`.replaceAll("\n", newline(current)));
    }
    return [...wanted].reduce((next, [key, value]) => value === undefined ? removePath(next, [ROOT, name, key]) : setPath(next, [ROOT, name, key], valueText(value)), current);
  });
}

// 켜고 끄기. 이미 그 상태면 그대로 두고, 아니면 enabled 한 줄만 바꾼다.
export function setTomlServerEnabled(text: string, name: string, enabled: boolean): string {
  if (!readTomlMcpServers(text).some((server) => server.name === name)) throw new TextError("MCP 서버를 찾을 수 없습니다.");
  return changeTomlServer(text, name, { enabled }, "codex");
}
