import { siteOf, siteOrigins } from "./rules.js";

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

async function cookiesOf(site) {
  const cookies = await chrome.cookies.getAll({ domain: site });
  return cookies.filter((cookie) => siteOf(cookie.domain) === site).map(({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate }) => ({ name, value, domain, path, secure, httpOnly, sameSite, expires: expirationDate ?? -1 }));
}

// 바뀐 사이트를 보낸다. 실패하면 표시를 남겨 1분 뒤에 다시 보낸다.
async function flush() {
  const { link, sites = {} } = await chrome.storage.local.get(["link", "sites"]);
  if (!link) return;
  for (const site of Object.keys(sites).filter((name) => sites[name].dirty)) {
    await update((state) => { if (state.sites[site]) state.sites[site].dirty = false; });
    let error = "";
    try { await send(link, { kind: "site", site, cookies: await cookiesOf(site) }); } catch (caught) { error = caught.message; }
    await update((state) => {
      const item = state.sites[site];
      if (!item) return;
      item.error = error;
      if (error) item.dirty = true; else item.at = Date.now();
    });
  }
  const left = Object.values((await chrome.storage.local.get("sites")).sites ?? {}).some((item) => item.dirty);
  if (left) await chrome.alarms.create("flush", { delayInMinutes: 1 }); else await chrome.alarms.clear("flush");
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
    await update((state) => { state.pending = null; state.sites[pending.site] = { at: 0, error: "", dirty: true }; });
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
  void update((state) => { if (!state.sites[site]) return false; state.sites[site].dirty = true; return true; }).then((changed) => {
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
    const { link } = await update((state) => { delete state.sites[site]; return state; });
    await chrome.permissions.remove({ origins: siteOrigins(site) }).catch(() => undefined);
    await send(link, { kind: "site", site, cookies: [] });
  },
  unlink: async () => { await update((state) => { state.link = null; state.sites = {}; state.pending = null; }); await chrome.alarms.clear("flush"); },
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const run = actions[message.action];
  if (!run) return false;
  void run(message).then((result) => respond({ ok: true, ...result }), (error) => respond({ ok: false, error: error.message }));
  return true;
});
