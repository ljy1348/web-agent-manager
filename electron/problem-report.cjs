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

// 신고 내용을 만든다. 사용자가 보고 고칠 수 있게 GitHub 신고 양식과 같은 모양의 글로 만든다.
function buildReport({ version, installKind, platform = process.platform, release = "", arch = process.arch, logs = [], names = [] }) {
  const sections = logs.map(({ title, text }) => ({ title, lines: pickProblems(text) })).filter(({ lines }) => lines.length)
    .map(({ title, lines }) => `### ${title}\n\`\`\`text\n${redact(lines.map((line) => line.length > 600 ? `${line.slice(0, 600)}…` : line).join("\n"), names).replace(/```/g, "'''")}\n\`\`\``);
  return [
    "## 현상\n(어떤 문제가 있었는지 적어 주세요)", "## 재현 방법\n(어떻게 하면 다시 생기는지 적어 주세요)",
    `## 환경\n- WAM: v${version}\n- 설치 방식: ${installKind}\n- 운영체제: ${platform} ${release} (${arch})`,
    `## 최근 오류\n${sections.length ? sections.join("\n\n") : "기록된 오류가 없습니다."}`,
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

module.exports = { redact, pickProblems, buildReport, issueUrl };
