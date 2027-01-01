import { belongsTo, isSharedDomain, siteOf, siteOrigins } from "./rules.js";

// 고른 사이트의 쿠키가 바뀌면 모아서 보낸다. 로그인 정보는 저장하지 않고 보낼 때마다 브라우저에서 읽는다(#290).
const FLUSH_DELAY_MS = 3_000;
// 사이트를 나누는 규칙의 번호. 바꾸면 앞서 고른 사이트를 다시 골라야 한다.
const SITE_RULES = 2;
let timer = 0;
let queue = Promise.resolve();

// 저장한 상태를 한 번에 하나씩 고친다. 겹치면 앞의 변경이 사라진다.
function update(change) {
  const task = queue.then(async () => {
    const state = { link: null, sites: {}, pending: null, linking: null, ...await chrome.storage.local.get(["link", "sites", "pending", "linking", "rules"]) };
    if (state.rules !== SITE_RULES) dropOldSites(state);
    const result = await change(state);
    await chrome.storage.local.set({ link: state.link, sites: state.sites, pending: state.pending, linking: state.linking, rules: SITE_RULES });
    return result;
  });
  queue = task.catch(() => undefined);
  return task;
}

// 예전 규칙으로 고른 이름은 지금 규칙의 어느 사이트인지 알 수 없다. WAM에서 지우고, 필요하면 그 사이트에서 다시 고르게 한다.
function dropOldSites(state) {
  for (const name of Object.keys(state.sites)) {
    if (siteOf(name) === name && !isSharedDomain(name)) continue;
    delete state.sites[name];
    mark(state, siteOf(name), true);
  }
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

// 로그인과 북마크를 보내는 일은 모두 여기를 지난다. 보낼 것을 다 모은 뒤, 지금도 그 연결이고 still이 참일 때만 보내기 시작한다.
// 확인과 시작이 한 번에 일어나므로, 연결을 끊거나 그만 보내기를 누른 뒤에는 새로 보내지 않는다.
async function deliver(link, body, still = () => true) {
  const { reply } = await update((state) => {
    if (state.link?.sender !== link.sender || state.link.token !== link.token || !still(state)) throw new Error("그사이 연결이나 고른 사이트가 바뀌어 보내지 않았습니다. 다시 눌러 주세요.");
    const reply = send(link, body);
    reply.catch(() => undefined);
    return { reply };
  });
  return reply;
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
  const changed = await update(({ link, sites }) => link ? Object.keys(sites).filter((name) => sites[name].dirty) : []);
  // 보내는 도중에 뒤쪽 작업이 꺼져도 다시 보내게 먼저 알람을 건다.
  if (changed.length) await chrome.alarms.create("flush", { delayInMinutes: 1 });
  for (const site of changed) {
    // 보내기 직전에 지금 연결과 상태를 다시 읽고 보낼 차례를 정한다. order는 시계가 뒤로 가도 늘 커진다. 서버는 앞선 요청을 거절한다.
    const job = await update(({ link, sites }) => {
      if (!link || !sites[site]?.dirty) return null;
      link.order = Math.max((link.order ?? 0) + 1, Date.now());
      return { link: { ...link }, rev: sites[site].rev, removing: sites[site].removing, renewed: sites[site].renewed === true };
    });
    if (!job) continue;
    const { link, rev, removing, renewed } = job;
    let error = "";
    try { await deliver(link, { kind: "site", site, sender: link.sender, order: link.order, renewed, cookies: removing ? [] : await cookiesOf(site, link) }, ({ sites }) => sites[site]?.rev === rev); } catch (caught) { error = caught.message; }
    await update((state) => {
      const item = state.sites[site];
      // 그사이 연결을 바꿨으면 앞 연결의 답이다.
      if (!item || state.link?.sender !== link.sender || state.link.token !== link.token) return;
      if (!error) item.at = Date.now();
      // 보내는 사이 또 바뀌었으면 곧 다시 보낸다. 옛 값을 보내려다 멈춘 것은 실패가 아니다.
      if (item.rev !== rev) { flushSoon(); return; }
      item.error = error;
      if (error) return;
      if (item.removing) delete state.sites[site]; else item.dirty = false;
    });
  }
  const left = Object.values((await chrome.storage.local.get("sites")).sites ?? {}).some((item) => item.dirty);
  if (!left) await chrome.alarms.clear("flush");
}

// 보낼 것이 생겼다고 표시한다. 보냈다는 확인을 받을 때까지 남는다.
// renewed는 지워진 쿠키 없이 값만 바뀌었다는 뜻이다. 모아 보내는 사이 하나라도 지워졌으면 다른 계정으로 로그인했을 수 있어 거짓으로 남긴다.
function mark(state, site, removing = false, renewed = false) {
  const { at = 0, rev = 0, dirty = false, renewed: before = false } = state.sites[site] ?? {};
  state.sites[site] = { at, error: "", dirty: true, rev: rev + 1, removing, renewed: renewed && (!dirty || before) };
}

function flushSoon() { clearTimeout(timer); timer = setTimeout(() => { void flush(); }, FLUSH_DELAY_MS); }

// 창에서 시작한 일을 권한을 받은 뒤 마친다. 권한을 묻는 창이 뜨면 확장 프로그램 창이 닫힐 수 있어 여기에서 한다.
// 일마다 번호가 있어, 창과 권한 알림이 함께 불러도 한 번만 하고 같은 결과를 준다. 앞의 일이 늦어지는 사이 새로 시작한 일은 기다리지 않는다.
const finishing = new Map();
async function finishPending(id) {
  const pending = await update((state) => state.pending);
  const key = id ?? pending?.id;
  if (pending && pending.id === key && !finishing.has(key)) finishing.set(key, completePending(pending));
  if (id && !finishing.has(id)) throw new Error("그사이 취소됐거나 다른 일을 시작했습니다. 다시 눌러 주세요.");
  return finishing.get(key);
}

// 할 일을 꺼낸다. 취소됐거나 다른 일로 바뀌었으면 하지 않는다. 시작할 때의 연결이 아니면 다른 곳으로 보내게 되므로 멈춘다.
function claim(state, pending) {
  if (state.pending?.id !== pending.id) throw new Error("그사이 취소됐거나 다른 일을 시작했습니다. 다시 눌러 주세요.");
  state.pending = null;
  if (pending.kind !== "link" && (!state.link || state.link.sender !== pending.sender)) throw new Error("그사이 연결이 바뀌어 보내지 않았습니다. 다시 눌러 주세요.");
}

async function completePending(pending) {
  const needed = pending.kind === "link" ? { origins: [`${pending.link.origin}/*`] } : pending.kind === "site" ? { origins: siteOrigins(pending.site) } : { permissions: ["bookmarks"] };
  // 아직 허용하지 않았으면 허용한 뒤 다시 부른다.
  if (!await chrome.permissions.contains(needed)) { finishing.delete(pending.id); return; }
  if (pending.kind === "link") {
    await update((state) => claim(state, pending));
    const { project, computer } = await send(pending.link, { kind: "hello" });
    // 답을 기다리는 사이 다른 곳에 연결했거나 끊었으면 늦은 답으로 되돌리지 않는다.
    const linked = await update((state) => {
      if (state.linking !== pending.id) return false;
      state.linking = null; state.link = { ...pending.link, project, computer, sender: crypto.randomUUID() }; state.sites = {};
      return true;
    });
    if (!linked) throw new Error("그사이 연결을 바꿔 이 연결은 쓰지 않았습니다.");
  } else if (pending.kind === "site") {
    await update((state) => { claim(state, pending); mark(state, pending.site); });
    await flush();
  } else if (pending.kind === "bookmarks") {
    const link = await update((state) => { claim(state, pending); return state.link; });
    const list = [];
    const walk = (nodes) => nodes.forEach((node) => { if (/^https?:/.test(node.url ?? "")) list.push({ title: node.title, url: node.url }); walk(node.children ?? []); });
    walk(await chrome.bookmarks.getTree());
    await deliver(link, { kind: "bookmarks", bookmarks: list.slice(0, 1_000) });
    return list.length;
  }
}

chrome.cookies.onChanged.addListener(({ cookie, removed, cause }) => {
  const site = siteOf(cookie.domain);
  void update((state) => { if (!state.sites[site] || state.sites[site].removing) return false; mark(state, site, false, !removed || cause === "overwrite"); return true; }).then((changed) => {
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
  // 할 일과 연결은 여기에서만 바꾼다. 마지막에 시작한 연결만 확정된다.
  begin: ({ pending }) => update((state) => { state.pending = { ...pending, sender: state.link?.sender }; if (pending.kind === "link") state.linking = pending.id; }),
  cancel: ({ id }) => update((state) => { if (state.pending?.id === id) state.pending = null; if (state.linking === id) state.linking = null; }),
  finish: async ({ id }) => ({ count: await finishPending(id) }),
  // 그만 보내고, WAM에 보낸 로그인도 지운다.
  remove: async ({ site }) => {
    await update((state) => mark(state, site, true));
    await chrome.permissions.remove({ origins: siteOrigins(site) }).catch(() => undefined);
    await flush();
    const { sites } = await chrome.storage.local.get("sites");
    if (sites[site]?.removing) throw new Error("아직 WAM에서 지우지 못했습니다. 연결되면 자동으로 지웁니다.");
  },
  unlink: async () => { await update((state) => { state.link = null; state.linking = null; state.sites = {}; state.pending = null; }); await chrome.alarms.clear("flush"); },
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const run = actions[message.action];
  if (!run) return false;
  void run(message).then((result) => respond({ ok: true, ...result }), (error) => respond({ ok: false, error: error.message }));
  return true;
});
