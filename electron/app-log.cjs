// 서버가 켜지기 전이나 앱이 죽을 때도 원인이 남는 데스크톱 앱 기록(#180). 형식은 서버 로그(logger.ts)와 같다.
const fs = require("node:fs");
const path = require("node:path");

const MAX_BYTES = 2 * 1024 * 1024;

// 파일이 한도를 넘으면 이전 것 하나만 남기고 새로 시작한다.
function appendCapped(file, text, maxBytes = MAX_BYTES) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(text) > maxBytes) {
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
    }
    // 앱이 곧 끝날 수 있어 바로 쓴다.
    fs.appendFileSync(file, text, { mode: 0o600 });
  } catch { /* 기록 실패가 앱을 막으면 안 된다. */ }
}

// 로그 파일의 끝부분만 읽는다. 없거나 읽지 못하면 빈 글이다.
function readTail(file, maxBytes = 512 * 1024) {
  try {
    const size = fs.statSync(file).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const handle = fs.openSync(file, "r");
    try { fs.readSync(handle, buffer, 0, buffer.length, size - buffer.length); } finally { fs.closeSync(handle); }
    return buffer.toString("utf8");
  } catch { return ""; }
}

// 앱 기록을 남기는 함수를 만든다. 같은 내용이 이어지면 10분에 한 번만 남긴다.
function createAppLog(directory, { now = () => Date.now(), maxBytes } = {}) {
  const file = path.join(directory, "app.log");
  let last = { key: "", at: 0 };
  return (level, scope, message) => {
    const text = message instanceof Error ? message.stack || message.message : String(message);
    const key = `${level}${scope}${text}`;
    if (key === last.key && now() - last.at < 10 * 60_000) return;
    last = { key, at: now() };
    appendCapped(file, `${new Date(now()).toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${text.slice(0, 4000)}\n`, maxBytes);
  };
}

module.exports = { appendCapped, readTail, createAppLog };
