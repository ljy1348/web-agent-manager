import { isMoneySite, parseCode, siteOf, siteOrigins } from "./rules.js";

const $ = (id) => document.getElementById(id);
let current = "";

function say(text, failed = false) { $("message").textContent = text; $("message").className = failed ? "error" : ""; }

// 뒤쪽 작업에 맡기고 결과를 보여준다.
async function ask(action, extra = {}) {
  const result = await chrome.runtime.sendMessage({ action, ...extra });
  if (!result?.ok) throw new Error(result?.error || "처리하지 못했습니다.");
  return result;
}

// 단추를 누른 자리에서 권한을 묻는다. 권한 창 때문에 이 창이 닫혀도 뒤쪽에서 마저 한다.
async function withPermission(pending, permissions) {
  const id = crypto.randomUUID();
  const begun = ask("begin", { pending: { ...pending, id } });
  begun.catch(() => undefined);
  const allowed = await chrome.permissions.request(permissions);
  await begun;
  if (!allowed) { await ask("cancel", { id }); throw new Error("허용하지 않아 보내지 않았습니다."); }
  return ask("finish", { id });
}

function when(at) { return at ? `${new Date(at).toLocaleString()}에 보냄` : "보내는 중"; }

async function render() {
  const { link, sites = {} } = await chrome.storage.local.get(["link", "sites"]);
  $("unlinked").hidden = Boolean(link);
  $("linked").hidden = !link;
  if (!link) return;
  $("project").textContent = link.computer ? `${link.project} · ${link.computer}` : link.project;
  $("address").textContent = link.origin;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = /^https?:/.test(tab?.url ?? "") ? new URL(tab.url) : null;
  current = url && url.origin !== link.origin ? siteOf(url.hostname) : "";
  $("current").textContent = current || "보낼 사이트를 연 탭에서 눌러 주세요.";
  $("add").hidden = !current || Boolean(sites[current] && !sites[current].removing);
  $("money").hidden = $("add").hidden || !isMoneySite(current);
  $("add").disabled = !$("money").hidden && !$("money-ok").checked;
  $("note").textContent = sites[current] && !sites[current].removing ? "로그인이 바뀌면 자동으로 다시 보냅니다." : "";
  $("list").hidden = !Object.keys(sites).length;
  $("sites").replaceChildren(...Object.entries(sites).map(([site, item]) => {
    const row = document.createElement("li"); const text = document.createElement("div"); const status = document.createElement("small"); const stop = document.createElement("button");
    status.textContent = item.removing ? "WAM에 연결되면 지웁니다" : item.error || when(item.at); status.className = item.error ? "error" : "";
    text.append(site, status);
    stop.className = "link"; stop.textContent = "그만 보내기";
    stop.addEventListener("click", () => run(() => ask("remove", { site }), `${site}의 로그인을 WAM에서 지웠습니다.`));
    row.append(text, ...(item.removing ? [] : [stop]));
    return row;
  }));
}

async function run(work, done = "") {
  say("");
  try { const result = await work(); say(typeof done === "function" ? done(result) : done); } catch (error) { say(error.message, true); }
  await render();
}

$("connect").addEventListener("click", () => run(() => {
  const link = parseCode($("code").value);
  return withPermission({ kind: "link", link }, { origins: [`${link.origin}/*`] });
}));
$("add").addEventListener("click", () => run(() => withPermission({ kind: "site", site: current }, { origins: siteOrigins(current) })));
$("bookmarks").addEventListener("click", () => run(() => withPermission({ kind: "bookmarks" }, { permissions: ["bookmarks"] }), "북마크를 보냈습니다."));
$("unlink").addEventListener("click", () => run(() => ask("unlink"), "연결을 끊었습니다. 이미 보낸 로그인은 WAM에서 지울 수 있습니다."));
$("money-ok").addEventListener("change", () => void render());
chrome.storage.onChanged.addListener(() => void render());
void render();
