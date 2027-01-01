import { TextError } from "../core/text-error";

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

// 서버 설정에서 적을 항목의 이름과 값. 비어 있는 것은 적지 않는다.
function serverFields(server: TomlMcpServer, provider: TomlMcpProvider): Array<[string, string]> {
  const text = (value?: string): string | undefined => value ? quoteToml(value) : undefined;
  const list = (items?: string[]): string | undefined => items?.length ? `[${items.map(quoteToml).join(", ")}]` : undefined;
  const map = (items: Record<string, string> = {}): string | undefined => Object.keys(items).length ? `{ ${Object.entries(items).map(([key, value]) => `${keyText([key])} = ${quoteToml(value)}`).join(", ")} }` : undefined;
  const fields: Array<[string, string | undefined]> = [
    ["url", text(server.url)], ["command", text(server.command)], ["args", list(server.args)], ["cwd", text(server.cwd)],
    ["enabled", server.enabled === false ? "false" : undefined], ["env", map(server.env)], [headerKey(provider), map(server.headers)],
    ["env_vars", list(server.envVars)], ["env_http_headers", map(server.envHttpHeaders)],
  ];
  return fields.filter((field): field is [string, string] => field[1] !== undefined);
}

// 새 MCP 서버 설정 하나를 TOML 블록으로 적는다.
export function tomlServerBlock(server: TomlMcpServer, provider: TomlMcpProvider = "codex"): string {
  return [`[${ROOT}.${quoteToml(server.name)}]`, ...serverFields(server, provider).map(([key, value]) => `${key} = ${value}`)].join("\n");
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

// 읽지 못하는 줄이 있는 파일은 잘못 고칠 수 있어 건드리지 않는다. 고친 결과도 다시 읽어 확인한다.
function edit(text: string, change: (text: string) => string): string {
  const assertReadable = (value: string): void => { if (parseToml(value).broken) throw new TextError("config.toml에 읽지 못하는 줄이 있어 바꾸지 않았습니다. 파일을 먼저 고쳐주세요."); };
  assertReadable(text);
  const next = change(text);
  assertReadable(next);
  return next;
}

// MCP 서버 하나를 그 하위 표까지 지운다.
export function removeTomlServerBlock(text: string, name: string): string {
  return edit(text, (current) => removePath(current, [ROOT, name]));
}

// 켜고 끄기. 이미 그 상태면 그대로 두고, 아니면 enabled 한 줄만 바꾼다.
export function setTomlServerEnabled(text: string, name: string, enabled: boolean): string {
  const server = readTomlMcpServers(text).find((item) => item.name === name);
  if (!server) throw new TextError("MCP 서버를 찾을 수 없습니다.");
  return edit(text, (current) => (server.enabled !== false) === enabled ? current : setPath(current, [ROOT, name, "enabled"], String(enabled)));
}

// 한 가지 연결 방식에서만 쓰는 항목. 방식을 바꾼 뒤에 남으면 Codex가 설정 파일을 읽지 못한다.
const STDIO_KEYS = ["command", "args", "cwd", "env", "env_vars"];
const REMOTE_KEYS = ["url", "headers", "http_headers", "env_http_headers", "bearer_token", "bearer_token_env_var", "oauth", "oauth_resource"];

// 서버 하나를 더하거나, 이미 있으면 값이 달라진 항목만 고친다. server에 비어 있는 항목은 지운다.
export function putTomlServer(text: string, server: TomlMcpServer, provider: TomlMcpProvider): string {
  const existing = readTomlMcpServers(text).find((item) => item.name === server.name);
  if (!existing) return edit(text, (current) => appendBlock(current, `${tomlServerBlock(server, provider)}\n`.replaceAll("\n", newline(current))));
  const before = new Map(serverFields(existing, provider));
  const after = new Map(serverFields(server, provider));
  return edit(text, (current) => {
    let next = current;
    const remove = (key: string): void => { next = removePath(next, [ROOT, server.name, key]); };
    if (!!existing.url !== !!server.url) (server.url ? STDIO_KEYS : REMOTE_KEYS).forEach(remove);
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (key === "enabled" || before.get(key) === after.get(key)) continue;
      // 헤더는 다른 공급자의 이름으로 적혀 있을 수도 있다.
      if (key === headerKey(provider)) remove(provider === "grok" ? "http_headers" : "headers");
      const value = after.get(key);
      if (value === undefined) remove(key);
      else next = setPath(next, [ROOT, server.name, key], value);
    }
    const enabled = server.enabled !== false;
    return enabled === (existing.enabled !== false) ? next : setPath(next, [ROOT, server.name, "enabled"], String(enabled));
  });
}
