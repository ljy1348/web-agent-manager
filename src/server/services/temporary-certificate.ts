import crypto from "node:crypto";

// 앱과 이 컴퓨터의 WAM 사이에서만 쓰는 인증서를 만든다(#334). 켤 때마다 새로 만들고 디스크에 저장하지 않는다.
// 앱은 이름이나 발급자가 아니라 지문이 정확히 같은지만 본다.
const DAY_MS = 86_400_000;

// DER 값 하나. 길이가 65535를 넘는 값은 쓰지 않는다.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts); const { length } = body;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, "hex"));
const time = (at: number): Buffer => der(0x18, Buffer.from(`${new Date(at).toISOString().slice(0, 19).replace(/[-:T]/g, "")}Z`));

export interface TemporaryCertificate { key: string; cert: string; fingerprint: string }

// 한 호스트에만 맞는 자체 서명 인증서와 지문(크롬이 알려 주는 모양 그대로)을 만든다.
export function createTemporaryCertificate(host: string, now = Date.now()): TemporaryCertificate {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = sequence(oid("2a8648ce3d040302")); // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from("web-agent-manager")))));
  const serial = crypto.randomBytes(16); serial[0] = (serial[0] & 0x7f) | 0x40;
  const alternativeName = sequence(oid("551d11"), der(0x04, sequence(der(0x82, Buffer.from(host, "ascii")))));
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), algorithm, name,
    sequence(time(now - DAY_MS), time(now + 365 * DAY_MS)), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(alternativeName)),
  );
  const certificate = sequence(body, algorithm, der(0x03, Buffer.from([0]), crypto.sign("sha256", body, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").replace(/(.{64})/g, "$1\n").trimEnd()}\n-----END CERTIFICATE-----\n`,
    fingerprint: `sha256/${crypto.createHash("sha256").update(certificate).digest("base64")}`,
  };
}
