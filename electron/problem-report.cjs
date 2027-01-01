// 문제 신고에 넣을 내용을 모으고 개인정보를 가린다(#181). 서버가 켜지지 않아도 쓰도록 앱과 서버가 이 파일을 함께 쓴다.
// 서버(ESM)로 묶으면 require를 쓸 수 없으므로 여기서는 글만 다루고, 파일은 부르는 쪽이 읽어 넘긴다.

const ISSUE_URL = "https://github.com/ljy1348/web-agent-manager/issues/new";
// 이보다 긴 주소는 GitHub이나 브라우저가 거부할 수 있다.
const MAX_URL_LENGTH = 7_000;
const MAX_LINES = 40;
const LEVEL = /^\d{4}-\d{2}-\d{2}T\S+ (DEBUG|INFO|WARN|ERROR)\b/;
const PUBLIC_HOSTS = new Set(["github.com", "api.github.com", "raw.githubusercontent.com", "registry.npmjs.org", "localhost", "127.0.0.1"]);

// 로그 어디에나 나오는 낱말은 프로젝트 이름과 같아도 가리지 않는다. 가리면 원인을 읽을 수 없다.
const COMMON_WORDS = new Set(["admin", "api", "app", "chat", "client", "error", "main", "node", "server", "test", "web-agent-manager"]);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 폴더 경로는 가리되, 원인을 찾는 데 필요한 이 프로그램 안의 위치는 남긴다.
function hidePath(text) {
  const own = /app\.asar|web-agent-manager|Resources[\\/]+app[\\/]/.test(text) ? /[\\/](?:dist|electron|node_modules)[\\/].*$/.exec(text) : null;
  return `<경로>${own ? own[0].replace(/\\+/g, "/") : ""}`;
}

// 토큰, 주소, 이메일, IP, 폴더, 이름을 가린다. names에는 사용자·컴퓨터·프로젝트 이름처럼 형식으로 알 수 없는 것을 넣는다.
function redact(text, names = []) {
  let result = String(text)
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, "<비밀 값>")
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>()[\]{}/?#]*(?:[/?#][^\s"'<>)\]}]*)?/gi, (url) => {
      try { const { protocol, hostname, port, pathname } = new URL(url); return PUBLIC_HOSTS.has(hostname) ? `${protocol}//${hostname}${port ? `:${port}` : ""}${pathname}` : `${protocol}//<주소>`; }
      catch { return "<주소>"; }
    })
    .replace(/\b(Bearer|Basic)\s+[^\s"',}]+/gi, "$1 <비밀 값>")
    .replace(/((?:token|passw(?:or)?d|secret|authorization|cookie|api[_-]?key|credential|csrf)[\w-]*\\?["']?\s*[:=]\s*)(\\?["'])(?!<비밀).*?\2/gi, "$1$2<비밀 값>$2")
    .replace(/((?:token|passw(?:or)?d|secret|authorization|cookie|api[_-]?key|credential|csrf)[\w-]*\s*[:=]\s*)(?![<"'\\]|Bearer|Basic)[^\s"',}\\]+/gi, "$1<비밀 값>")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[a-z]-|AIza|eyJ)[\w.-]{8,}/g, "<비밀 값>")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<이메일>")
    .replace(/(?:file:\/+)?\b[A-Za-z]:(?:[\\/]{1,2}[^\\/:*?"<>|\r\n]+)+/g, hidePath)
    .replace(/(?:file:\/\/)?\/(?:home|Users|root|mnt|media|opt|srv|data|var|tmp|private|Volumes|Applications|workspace)(?:\/(?:[^/"'\r\n]*(?=\/)|[^/\s"'),;:\]}]+))*/g, hidePath)
    .replace(/\?[^\s"']*=[^\s"']*/g, "?…");
  for (const name of [...new Set(names.filter((item) => typeof item === "string" && item.trim().length > 1 && !COMMON_WORDS.has(item.toLowerCase())))].sort((a, b) => b.length - a.length)) {
    const edge = /^[\w.-]+$/.test(name) ? ["(?<![\\w])", "(?![\\w])"] : ["", ""];
    result = result.replace(new RegExp(`${edge[0]}${escapeRegExp(name)}${edge[1]}`, "gi"), "<이름>");
  }
  return result
    .replace(/\b(?!127\.0\.0\.1\b)\d{1,3}(?:\.\d{1,3}){3}\b/g, "<IP>")
    .replace(/(?<![\w:.])[0-9a-f]*(?::[0-9a-f]*){2,7}(?![\w:])/gi, (value) => (value.includes("::") || value.split(":").length === 8) && value !== "::1" && /[0-9a-f]/i.test(value) ? "<IP>" : value)
    .replace(/(?<![\w-])[\w-]{32,}(?![\w-])/g, "<긴 값>");
}

// 로그에서 경고와 오류만 고른다. 시각이 없는 줄(스택 등)은 앞 줄에 딸린 것으로 본다. 형식이 없는 server.log는 마지막 줄들을 그대로 쓴다.
function pickProblems(text, limit = MAX_LINES) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.some((line) => LEVEL.test(line))) return lines.slice(-limit);
  let keep = false;
  return lines.filter((line) => { const level = LEVEL.exec(line)?.[1]; if (level) keep = level === "WARN" || level === "ERROR"; return keep; }).slice(-limit);
}

// 파일 이름 목록에서 그 종류의 날짜별 기록이 있는 날짜를 최신순으로 고른다.
function logDates(files, kind) {
  const pattern = new RegExp(`^${kind}-(\\d{4}-\\d{2}-\\d{2})\\.log$`);
  return files.map((name) => pattern.exec(name)?.[1]).filter(Boolean).sort().reverse();
}

const OMITTED = "<뺀 값>";
const OMITTED_NOTE = "(이름 목록을 읽지 못해, 프로젝트 이름이나 채팅 제목이 들어 있을 수 있는 값은 뺐습니다. 서버를 켜고 앱에서 관리자로 로그인한 뒤 신고하면 더 자세히 담깁니다.)";
// 이름일 수 없는 오류 종류와 코드. 목록에 없는 것은 이름일 수 있어 남기지 않는다.
const ERROR_CLUES = /(?<![\w-])(?:(?:Type|Range|Syntax|Reference|URI|Aggregate|Sqlite|Abort|Timeout)?Error|E(?:ACCES|ADDRINUSE|ADDRNOTAVAIL|AGAIN|BUSY|CONNABORTED|CONNREFUSED|CONNRESET|EXIST|HOSTUNREACH|INVAL|IO|ISDIR|MFILE|NETUNREACH|NOENT|NOMEM|NOSPC|NOTDIR|NOTEMPTY|NOTFOUND|PERM|PIPE|ROFS|TIMEDOUT)|(?:ERR|SQLITE)_[A-Z_]+)(?![\w-])/g;
// 스택 줄에서 이 프로그램이나 Node 안의 위치. 앞쪽 폴더에는 이름이 있을 수 있어 가장 뒤의 것만 쓴다.
const STACK_PLACE = /^\s+at .*(?<![\w-])((?:node:[\w/]+|(?:node_modules|electron|assets|dist[\\/](?:server|client))[\\/][\w@.\\/+-]+):\d+:\d+)\)?$/;
const LOG_LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z (?:DEBUG|INFO|WARN|ERROR)\s+\[[\w:-]+\]) (.*)$/;
// 서버 코드에 적힌 낱말만 들어가는 항목.
const CODE_KEYS = new Set(["code", "eventName", "method", "outcome", "phase", "provider", "service", "signal", "step", "version"]);

// 어떤 이름이 들었는지 모르는 글에서 오류 종류, 코드, 스택 위치만 남긴다.
function clues(text) {
  const places = text.split(/\r?\n/).flatMap((line) => STACK_PLACE.exec(line)?.[1].replace(/\\+/g, "/") ?? []);
  return [...new Set(text.match(ERROR_CLUES) ?? []), OMITTED, ...places.slice(0, 5).map((place) => `at ${place}`)].join(" ");
}

// 기록에 딸린 항목 하나에서 이름일 수 없는 값만 남긴다.
function omitValue(key, value) {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "object") return typeof value.stack === "string" ? clues(`${value.name}: ${value.message}\n${value.stack}`) : OMITTED;
  if (CODE_KEYS.has(key) && /^[\w.:-]{1,40}$/.test(value)) return value;
  // 요청 주소는 뒤쪽에 이름이 올 수 있어 어떤 API인지만 남긴다.
  const api = key === "path" ? /^\/api\/[a-z-]+(?=[/?]|$)/.exec(value) : null;
  return api ? (api[0] === value ? value : `${api[0]}/…`) : clues(value);
}

// 서버 기록의 문구 뒤에 딸린 JSON에서 이름이 들어갈 수 있는 값을 뺀다. 읽을 수 없으면 통째로 뺀다.
function omitDetails(text) {
  let details;
  try { details = JSON.parse(text); } catch { return clues(text); }
  if (!details || typeof details !== "object" || Array.isArray(details) || typeof details.stack === "string") return String(omitValue("", details));
  return JSON.stringify(Object.fromEntries(Object.entries(details).map(([key, value]) => [key, omitValue(key, value)])));
}

// 이름 목록 없이 기록 한 줄에서 이름이 들어갈 수 있는 값을 뺀다. 종류를 모르는 기록은 문구까지 뺀다.
function omitNamed(line, kind) {
  // 앱 기록은 앱이 스스로 적은 것이라 프로젝트나 채팅 이름이 없다. 어디에 있는 폴더든 경로만 가린다.
  if (kind === "app") return line.replace(/(?<![\w:/.>\\])(?:\/[^\s/'"()]+\/|\\\\[^\s\\'"()]+\\)[^\r\n'"()]*/g, hidePath);
  const [, head, body] = LOG_LINE.exec(line) ?? [];
  if (!head) { const place = STACK_PLACE.exec(line)?.[1]; return place ? `    at ${place.replace(/\\+/g, "/")}` : clues(line); }
  if (kind !== "server") return `${head} ${clues(body)}`;
  // 서버 기록의 문구는 코드에 적힌 글이고 값은 뒤의 JSON에 있다. console은 아무 글이나 오므로 머리표와 사건 이름만 믿는다.
  const fixed = (head.endsWith("[console]") ? /^\[web-agent-manager:[\w-]+\] [a-z-]+(?= |$)/ : /^[^{["]*/).exec(body)?.[0].trimEnd() ?? "";
  const rest = body.slice(fixed.length).trim();
  return [head, fixed, rest && (fixed ? omitDetails(rest) : clues(rest))].filter(Boolean).join(" ");
}

// 신고 내용을 만든다. 사용자가 보고 고칠 수 있게 GitHub 신고 양식과 같은 모양의 글로 만든다. 가릴 이름을 다 모르면 namesKnown을 false로 넘긴다.
function buildReport({ version, installKind, platform = process.platform, release = "", arch = process.arch, logs = [], names = [], namesKnown = true }) {
  const sections = logs.map(({ title, kind, text }) => {
    const lines = pickProblems(text);
    // 남은 것이 없는 줄이 이어지면 하나만 둔다.
    return { title, lines: namesKnown ? lines : lines.map((line) => omitNamed(line, kind)).filter((line, index, all) => line !== OMITTED || all[index - 1] !== OMITTED) };
  }).filter(({ lines }) => lines.length)
    .map(({ title, lines }) => `### ${title}\n\`\`\`text\n${redact(lines.map((line) => line.length > 600 ? `${line.slice(0, 600)}…` : line).join("\n"), names).replace(/```/g, "'''")}\n\`\`\``);
  return [
    "## 현상\n(어떤 문제가 있었는지 적어 주세요)", "## 재현 방법\n(어떻게 하면 다시 생기는지 적어 주세요)",
    `## 환경\n- WAM: v${version}\n- 설치 방식: ${installKind}\n- 운영체제: ${platform} ${release} (${arch})`,
    `## 최근 오류\n${namesKnown ? "" : `${OMITTED_NOTE}\n\n`}${sections.length ? sections.join("\n\n") : "기록된 오류가 없습니다."}`,
  ].join("\n\n");
}

// 채워진 GitHub 신고 화면 주소를 만든다. 길면 오래된 기록부터 덜어 낸다.
function issueUrl(report) {
  const make = (body) => `${ISSUE_URL}?${new URLSearchParams({ title: "[Bug] ", body })}`;
  const lines = String(report).split("\n");
  let cut = false;
  while (make(lines.join("\n")).length > MAX_URL_LENGTH && lines.length > 1) {
    const start = lines.indexOf("```text");
    // 첫 기록 묶음에서 가장 오래된 줄을 지우고, 비면 묶음째 지운다.
    if (start < 0) { lines.pop(); continue; }
    cut = true;
    if (lines[start + 1] === "```" || lines[start + 1] === undefined) lines.splice(Math.max(0, start - 1), 3); else lines.splice(start + 1, 1);
  }
  // 줄을 나누지 않은 긴 글은 뒤를 자른다. 전체 내용은 복사 버튼으로 붙여 넣을 수 있다.
  while (make(lines.join("\n")).length > MAX_URL_LENGTH) lines[0] = lines[0].slice(0, Math.floor(lines[0].length / 2));
  if (cut) lines.push("", "(길어서 오래된 기록은 뺐습니다)");
  return make(lines.join("\n"));
}

module.exports = { redact, pickProblems, logDates, buildReport, issueUrl };
