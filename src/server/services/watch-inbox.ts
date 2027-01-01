import type { AlertLevel } from "../../shared/computer-status";

const MAX_EVENTS = 50;
const MAX_TITLE = 200;
const MAX_BODY = 2_000;

// 다른 감시 도구가 보낸 알림 하나. note는 문제가 생겼는지 끝났는지 알 수 없는 알림이다.
export interface ReceivedEvent { key: string; state: "open" | "closed" | "note"; level: AlertLevel; title: string; body: string }
type Fields = Record<string, unknown>;

const record = (value: unknown): Fields | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null);

// 받은 글을 한 줄이나 여러 줄의 보통 글로 바꾼다. 주소의 물음표 뒤는 비밀값일 수 있어 빼고, Slack이 전체 호출로 읽는 꺾쇠는 바꾼다.
export function receivedText(value: unknown, max: number, lines = false): string {
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return text.slice(0, max * 4)
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#@"'<>]*@/gi, "$1")
    .replace(/\b(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, "$1?…")
    .replace(/</g, "‹").replace(/>/g, "›")
    .replace(lines ? /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]+/g : /[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .trim().slice(0, max);
}
const pick = (fields: Fields, names: string[], max: number, lines = false): string => {
  for (const name of names) { const text = receivedText(fields[name], max, lines); if (text) return text; }
  return "";
};

// 상태를 적은 말로 생긴 알림인지 끝난 알림인지 본다. 모르는 말이면 null이다.
function stateOf(fields: Fields): "open" | "closed" | null {
  for (const name of ["status", "state", "event", "event_type", "action"]) {
    const word = typeof fields[name] === "string" ? (fields[name] as string).trim().toLowerCase() : "";
    if (/^(?:resolved?|ok|okay|up|recover(?:ed|y)|closed?|normal|healthy|success|succeeded)$/.test(word)) return "closed";
    if (/^(?:firing|alert(?:ing)?|down|triggere?d?|critical|warn(?:ing)?|error|failed|failure|open(?:ed)?|problem|unhealthy|offline)$/.test(word)) return "open";
  }
  return null;
}
const levelOf = (value: unknown): AlertLevel => (/^(?:info|low|minor|warn(?:ing)?)$/i.test(String(value ?? "")) ? "warn" : "danger");

// Uptime Kuma: { msg, monitor, heartbeat }. heartbeat.status는 0이 멈춤, 1이 정상, 2가 확인 중, 3이 점검이다.
// 시험 전송과 인증서 만료 안내는 msg만 채워 보낸다.
function fromUptimeKuma(body: Fields): ReceivedEvent[] | null {
  if (!("msg" in body) || !("heartbeat" in body) || !("monitor" in body)) return null;
  const heartbeat = record(body.heartbeat);
  const monitor = record(body.monitor);
  if (!heartbeat || !monitor) { const text = receivedText(body.msg, MAX_TITLE); return text ? [{ key: `msg:${text}`, state: "note", level: "warn", title: text, body: "" }] : []; }
  if (heartbeat.status !== 0 && heartbeat.status !== 1) return [];
  return [{
    key: `monitor:${receivedText(heartbeat.monitorID ?? monitor.id, 100)}`, state: heartbeat.status === 0 ? "open" : "closed", level: "danger",
    title: pick(monitor, ["name"], MAX_TITLE) || "Uptime Kuma", body: pick(heartbeat, ["msg"], MAX_BODY, true) || receivedText(body.msg, MAX_BODY, true),
  }];
}

// Pulse 기본 형식: { event: "alert" | "resolved", alerts: [...], source: "pulse-monitoring" }.
// 시험 전송은 alerts 대신 밑줄 이름을 쓰는 alert 하나를 담는다.
function fromPulse(body: Fields): ReceivedEvent[] | null {
  const single = record(body.alert);
  if (body.source !== "pulse-monitoring" && !(single && "resource_name" in single)) return null;
  const alerts = (Array.isArray(body.alerts) ? body.alerts : [single]).map(record).filter((item): item is Fields => item !== null);
  return alerts.slice(0, MAX_EVENTS).map((alert) => {
    const name = pick(alert, ["resourceName", "resource_name", "node"], 120);
    const type = pick(alert, ["type"], 60);
    const text = pick(alert, ["message"], MAX_BODY, true);
    // 알림 번호가 다른 서버로 옮겨 가며 바뀌면 처음 보낸 번호를 deliveryId에 남긴다.
    return { key: `alert:${pick(alert, ["deliveryId", "id"], 300) || `${name}:${type}`}`, state: body.event === "resolved" ? "closed" as const : "open" as const, level: levelOf(alert.level), title: [name, type].filter(Boolean).join(" · ") || text.split("\n")[0].slice(0, MAX_TITLE) || "Pulse", body: text };
  });
}

// 모르는 형식에서 흔한 이름으로 제목과 내용을 찾는다. 바깥에 없으면 한 단계 안쪽까지만 본다.
function fromUnknown(body: Fields): ReceivedEvent[] {
  const inner = ["alert", "data", "incident", "event", "payload"].map((name) => record(body[name])).filter((item): item is Fields => item !== null);
  const first = (name: string): Fields[] => (Array.isArray(body[name]) ? [record((body[name] as unknown[])[0])] : []).filter((item): item is Fields => item !== null);
  const places = [body, ...inner, ...first("embeds"), ...first("attachments")];
  const find = (names: string[], max: number, lines = false): string => { for (const place of places) { const text = pick(place, names, max, lines); if (text) return text; } return ""; };
  const text = find(["message", "msg", "text", "body", "description", "content", "summary", "details", "reason"], MAX_BODY, true);
  const title = find(["title", "subject", "name", "alertname", "monitorName", "heading"], MAX_TITLE) || text.split("\n")[0].slice(0, MAX_TITLE);
  if (!title) return [];
  const id = find(["id", "alertId", "alert_id", "incident_id", "fingerprint", "groupKey", "dedup_key", "key"], 300);
  const state = places.map(stateOf).find((item) => item !== null) ?? null;
  const level = levelOf(find(["severity", "level", "priority"], 40) || (state === "open" ? "danger" : "warn"));
  // 번호가 없으면 같은 제목을 같은 일로 본다.
  return [{ key: id ? `id:${id}` : `title:${title}`, state: state ?? "note", level, title, body: text === title ? "" : text }];
}

// 폼으로 온 값에서 알림을 꺼낸다. Uptime Kuma의 form-data는 data 칸에 JSON을 넣는다.
async function formFields(contentType: string, raw: Buffer): Promise<Fields | null> {
  try {
    const fields: Fields = {};
    for (const [name, value] of await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData()) if (typeof value === "string") fields[name] = value;
    for (const name of ["data", "payload"]) { const parsed = json(fields[name]); if (parsed) return parsed; }
    return fields;
  } catch { return null; }
}
function json(value: unknown): Fields | null { try { return typeof value === "string" ? record(JSON.parse(value)) : null; } catch { return null; } }

// 다른 도구가 보낸 요청을 알림으로 바꾼다. 읽을 수 있는 제목이나 내용이 없으면 null이다.
export async function parseReceived(contentType: string, raw: Buffer): Promise<ReceivedEvent[] | null> {
  const text = raw.toString("utf8");
  // 직접 쓴 본문은 종류를 틀리게 적는 일이 많아 JSON인지부터 본다.
  const body = json(text) ?? (/^(?:multipart\/form-data|application\/x-www-form-urlencoded)/i.test(contentType) ? await formFields(contentType, raw) : null);
  if (body) {
    const known = fromUptimeKuma(body) ?? fromPulse(body);
    if (known) return known;
    const events = fromUnknown(body);
    return events.length ? events : null;
  }
  const first = /^\s*[[{<]/.test(text) ? "" : receivedText(text.trim().split(/\r?\n/)[0], MAX_TITLE);
  return first ? [{ key: `title:${first}`, state: "note", level: "warn", title: first, body: receivedText(text.trim().split(/\r?\n/).slice(1).join("\n"), MAX_BODY, true) }] : null;
}
