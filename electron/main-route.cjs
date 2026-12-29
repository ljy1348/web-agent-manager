// 이 컴퓨터의 서버가 메인과 직접 연결돼 있으면, 앱 화면이 메인 주소로 보내는 접속을 그 길로 보낸다(#334).
// 주소는 그대로라 로그인과 저장된 설정이 유지된다. 길이 없어지면 원래 설정(시스템 프록시)으로 돌아간다.

// 서버가 알려 준 값 가운데 이 컴퓨터의 포트와 지문이 제대로 적힌 것만 쓴다.
function validRoutes(routes) {
  return (Array.isArray(routes) ? routes : []).flatMap((route) => {
    try {
      const url = new URL(route.origin);
      if (url.protocol !== "https:" || !Number.isInteger(route.port) || route.port < 1 || route.port > 65535 || !/^sha256\/[A-Za-z0-9+/]{43}=$/.test(route.fingerprint)) return [];
      return [{ host: url.hostname, target: `${url.hostname}:${url.port || 443}`, port: route.port, fingerprint: route.fingerprint }];
    } catch { return []; }
  });
}

// 메인 주소만 이 컴퓨터의 서버로 보내고 나머지는 그대로 두는 프록시 설정. 서버에 닿지 않으면 원래 길로 간다.
function pacScript(routes) {
  const table = JSON.stringify(Object.fromEntries(routes.map(({ target, port }) => [target, `PROXY 127.0.0.1:${port}; DIRECT`])));
  return `var routes = ${table};
function FindProxyForURL(url) {
  var match = /^(?:https|wss):\\/\\/(\\[[^\\]]+\\]|[^\\/:?#]+)(:\\d+)?/i.exec(url);
  return (match && routes[match[1].toLowerCase() + (match[2] || ":443")]) || "DIRECT";
}`;
}

// 지금 쓸 수 있는 길을 창에 적용한다. 진행 중이던 요청은 끊지 않고 새 접속부터 옮긴다.
async function applyMainRoutes(session, announced) {
  const routes = validRoutes(announced);
  // 서버가 방금 만든 인증서와 지문이 똑같을 때만 믿는다. 그 밖에는 크롬의 판단을 그대로 쓴다(-3).
  session.setCertificateVerifyProc(routes.length ? (request, done) => {
    done(routes.some(({ host, fingerprint }) => host === request.hostname && fingerprint === request.certificate.fingerprint) ? 0 : -3);
  } : null);
  await session.setProxy(routes.length ? { mode: "pac_script", pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pacScript(routes)).toString("base64")}` } : { mode: "system" });
}

// 보고 있는 주소가 쓰는 길을 글로 나타낸다. 앞뒤가 다를 때만 화면의 실시간 연결을 옮긴다.
function routeKey(announced, viewedUrl) {
  try {
    const url = new URL(viewedUrl);
    const route = validRoutes(announced).findLast(({ target }) => url.protocol === "https:" && target === `${url.hostname}:${url.port || 443}`);
    return route ? `${route.port} ${route.fingerprint}` : "";
  } catch { return ""; }
}

module.exports = { applyMainRoutes, pacScript, routeKey, validRoutes };
