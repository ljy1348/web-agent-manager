import { SUFFIXES } from "./suffixes.js";

// 확장 프로그램의 창과 뒤쪽 작업이 함께 쓰는 규칙(#290). siteOf와 isSharedDomain은 서버도 쓴다.
const RULES = new Set(SUFFIXES.split("\n"));

// 여러 사람이 나눠 쓰는 도메인(com, co.kr, github.io)이 이름의 몇 번째 칸에서 시작하는지
function suffixStart(labels) {
  for (let index = 0; index < labels.length; index += 1) {
    const name = labels.slice(index).join(".");
    if (RULES.has(`!${name}`)) return index + 1;
    if (RULES.has(name) || RULES.has(`*.${labels.slice(index + 1).join(".")}`)) return index;
  }
  return labels.length - 1;
}

const isAddress = (name) => name.includes(":") || /^[\d.]+$/.test(name);
const MONEY = /(?:^|[.-])(?:toss|paypal|stripe|wise|payco|inicis|kcp|kakaopay|naverpay|alipay|venmo|revolut|coinbase|binance|upbit|bithumb|kbstar|shinhan|wooribank|kebhana|hanabank|ibk|nonghyup|epostbank|kbanknow|citi|chase|wellsfargo|hsbc|barclays|samsungpop|kiwoom|miraeasset|schwab|fidelity|robinhood)(?:[.-]|$)|bank|securities|creditcard|은행|증권/i;

// 로그인을 함께 쓰는 사이트 이름. 크롬이 쿠키를 나누는 기준과 같다. team-a.github.io와 team-b.github.io는 서로 다른 사이트다.
export function siteOf(host) {
  const name = host.toLowerCase().replace(/^\./, "").replace(/\.$/, "");
  if (isAddress(name)) return name;
  const labels = name.split(".");
  return labels.slice(Math.max(0, suffixStart(labels) - 1)).join(".");
}

// 여러 사람이 나눠 쓰는 도메인 자체인지. 하위 주소는 남의 사이트다.
export function isSharedDomain(site) { return site.includes(".") && !isAddress(site) && suffixStart(site.split(".")) === 0; }

// 그 주소에만 보내는 쿠키인지. WAM 자신의 로그인을 골라내는 데 쓴다.
export function belongsTo(cookieDomain, host) {
  const domain = cookieDomain.toLowerCase().replace(/^\./, "");
  return domain === host || domain.endsWith(`.${host}`);
}

// 은행과 결제 사이트로 보이는지. 기본으로 보내지 않는다.
export function isMoneySite(site) { return MONEY.test(site); }

// 이 컴퓨터나 집·회사 안의 주소인지
function isPrivateHost(host) {
  return /^(?:localhost|.+\.localhost|127\.[\d.]+|\[::1\]|10\.[\d.]+|192\.168\.[\d.]+|172\.(?:1[6-9]|2\d|3[01])\.[\d.]+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.[\d.]+)$/.test(host);
}

// WAM에서 복사한 연결 코드를 읽는다. 로그인 정보가 암호화되지 않은 채 인터넷을 지나지 않게 주소도 확인한다.
export function parseCode(code) {
  let value;
  try {
    const text = code.trim();
    if (!text.startsWith("wamb1.")) throw new Error();
    value = JSON.parse(atob(text.slice(6).replaceAll("-", "+").replaceAll("_", "/")));
    value = { origin: new URL(value.u).origin, token: value.t };
    if (typeof value.token !== "string" || value.token.length < 32) throw new Error();
  } catch { throw new Error("연결 코드가 올바르지 않습니다. WAM에서 다시 복사해 주세요."); }
  const { protocol, hostname } = new URL(value.origin);
  if (protocol !== "https:" && !(protocol === "http:" && isPrivateHost(hostname))) throw new Error("이 WAM 주소는 암호화되지 않아 로그인을 보낼 수 없습니다. https 주소로 접속해 코드를 다시 만들어 주세요.");
  return value;
}

// 그 사이트와 하위 주소의 접근 권한
export function siteOrigins(site) {
  const hosts = isAddress(site) || !site.includes(".") || isSharedDomain(site) ? [site] : [site, `*.${site}`];
  return hosts.flatMap((host) => [`https://${host}/*`, `http://${host}/*`]);
}
