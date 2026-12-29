import { belongsTo, siteOf, siteOrigins } from "./rules.js";

// 고른 사이트의 쿠키가 바뀌면 모아서 보낸다. 로그인 정보는 저장하지 않고 보낼 때마다 브라우저에서 읽는다(#290).
const FLUSH_DELAY_MS = 3_000;
let timer = 0;
let queue = Promise.resolve();

// 저장한 상태를 한 번에 하나씩 고친다. 겹치면 앞의 변경이 사라진다.
function update(change) {
  const task = queue.then(async () => {
    const state = { link: null, sites: {}, pending: null, ...await chrome.storage.local.get(["link", "sites", "pending"]) };
    const result = await change(state);
    await chrome.storage.local.set({ link: state.link, sites: state.sites, pending: state.pending });
    return result;
  });
  queue = task.catch(() => undefined);
  return task;
}

async function send(link, body) {
  let response;
  try {
    response = await fetch(`${link.origin}/api/browser-link/sync`, { method: "POST", credentials: "omit", redirect: "error", headers: { "Content-Type": "application/json", Authorization: `Bearer ${link.token}` }, body: JSON.stringify(body) });
  } catch { throw new Error("WAM에 연결하지 못했습니다. 연결되면 다시 보냅니다."); }
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;
  throw Object.assign(new Error(data.error || `WAM이 받지 못했습니다(${response.status}).`), { status: response.status });
}

// 그 사이트의 쿠키. 같은 사이트 아래에 WAM이 있으면 WAM의 로그인은 뺀다.
async function cookiesOf(site, link) {
  const cookies = await chrome.cookies.getAll({ domain: site });
  const own = new URL(link.origin).hostname;
  return cookies.filter((cookie) => siteOf(cookie.domain) === site && !belongsTo(cookie.domain, own)).map(({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate }) => ({ name, value, domain, path, secure, httpOnly, sameSite, expires: expirationDate ?? -1 }));
}

// 바뀐 사이트를 한 번에 하나씩 보낸다. 겹쳐 보내면 늦게 도착한 옛 로그인이 로그아웃을 되돌린다.
let flushing = Promise.resolve();
function flush() { flushing = flushing.then(sendChanged).catch(() => undefined); return flushing; }

async function sendChanged() {
  const { link, sites = {} } = await chrome.storage.local.get(["link", "sites"]);
  if (!link) return;
  const changed = Object.keys(sites).filter((name) => sites[name].dirty);
  // 보내는 도중에 뒤쪽 작업이 꺼져도 다시 보내게 먼저 알람을 건다.
  if (changed.length) await chrome.alarms.create("flush", { delayInMinutes: 1 });
  for (const site of changed) {
    const { rev, removing } = sites[site];
    let error = "";
    // order는 보낸 순서다. 서버는 이미 받은 것보다 앞선 요청을 버린다.
    try { await send(link, { kind: "site", site, order: Date.now(), cookies: removing ? [] : await cookiesOf(site, link) }); } catch (caught) { error = caught.message; }
    await update((state) => {
      const item = state.sites[site];
      if (!item) return;
      item.error = error;
      if (error) return;
      item.at = Date.now();
      // 보내는 사이 또 바뀌었으면 다시 보낸다.
      if (item.rev !== rev) return;
      if (item.removing) delete state.sites[site]; else item.dirty = false;
    });
  }
  const left = Object.values((await chrome.storage.local.get("sites")).sites ?? {}).some((item) => item.dirty);
  if (!left) await chrome.alarms.clear("flush");
}

// 보낼 것이 생겼다고 표시한다. 보냈다는 확인을 받을 때까지 남는다.
function mark(state, site, removing = false) {
  const { at = 0, rev = 0 } = state.sites[site] ?? {};
  state.sites[site] = { at, error: "", dirty: true, rev: rev + 1, removing };
}

function flushSoon() { clearTimeout(timer); timer = setTimeout(() => { void flush(); }, FLUSH_DELAY_MS); }

// 창에서 시작한 일을 권한을 받은 뒤 마친다. 권한을 묻는 창이 뜨면 확장 프로그램 창이 닫힐 수 있어 여기에서 한다.
let finishing = null;
function finishPending() { finishing ??= completePending().finally(() => { finishing = null; }); return finishing; }

async function completePending() {
  const { pending } = await chrome.storage.local.get("pending");
  if (!pending) return;
  if (pending.kind === "link") {
    if (!await chrome.permissions.contains({ origins: [`${pending.link.origin}/*`] })) return;
    await update((state) => { state.pending = null; });
    const { project, computer } = await send(pending.link, { kind: "hello" });
    await update((state) => { state.link = { ...pending.link, project, computer }; state.sites = {}; });
  } else if (pending.kind === "site") {
    if (!await chrome.permissions.contains({ origins: siteOrigins(pending.site) })) return;
    await update((state) => { state.pending = null; mark(state, pending.site); });
    await flush();
  } else if (pending.kind === "bookmarks") {
    if (!await chrome.permissions.contains({ permissions: ["bookmarks"] })) return;
    const { link } = await update((state) => { state.pending = null; return state; });
    const list = [];
    const walk = (nodes) => nodes.forEach((node) => { if (/^https?:/.test(node.url ?? "")) list.push({ title: node.title, url: node.url }); walk(node.children ?? []); });
    walk(await chrome.bookmarks.getTree());
    await send(link, { kind: "bookmarks", bookmarks: list.slice(0, 1_000) });
    return list.length;
  }
}

chrome.cookies.onChanged.addListener(({ cookie }) => {
  const site = siteOf(cookie.domain);
  void update((state) => { if (!state.sites[site] || state.sites[site].removing) return false; mark(state, site); return true; }).then((changed) => {
    if (!changed) return;
    // 뒤쪽 작업이 잠들어도 잊지 않게 알람도 걸어 둔다.
    void chrome.alarms.create("flush", { delayInMinutes: 1 });
    flushSoon();
  });
});
chrome.alarms.onAlarm.addListener(() => { void flush(); });
chrome.runtime.onStartup.addListener(() => { void flush(); });
chrome.permissions.onAdded.addListener(() => { void finishPending().catch(() => undefined); });

const actions = {
  finish: async () => ({ count: await finishPending() }),
  // 그만 보내고, WAM에 보낸 로그인도 지운다.
  remove: async ({ site }) => {
    await update((state) => mark(state, site, true));
    await chrome.permissions.remove({ origins: siteOrigins(site) }).catch(() => undefined);
    await flush();
    const { sites } = await chrome.storage.local.get("sites");
    if (sites[site]?.removing) throw new Error("아직 WAM에서 지우지 못했습니다. 연결되면 자동으로 지웁니다.");
  },
  unlink: async () => { await update((state) => { state.link = null; state.sites = {}; state.pending = null; }); await chrome.alarms.clear("flush"); },
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const run = actions[message.action];
  if (!run) return false;
  void run(message).then((result) => respond({ ok: true, ...result }), (error) => respond({ ok: false, error: error.message }));
  return true;
});
