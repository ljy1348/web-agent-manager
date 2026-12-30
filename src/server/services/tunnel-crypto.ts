import crypto from "node:crypto";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { createWebSocketStream, type WebSocket } from "ws";
import { TextError } from "../core/text-error";

// 메인과 PC가 짝을 맺을 때 양쪽에서 같은 값으로 만들어 내는 비밀. 네트워크로는 보내지 않는다.
export interface TunnelSecrets { psk: Buffer; token: string; box: Buffer }
export interface PairingLink { origin: string; id: string; publicKey: string; code: string }

// TLS 1.2의 ECDHE-PSK만 쓴다. 양쪽이 서로를 확인하고, 나중에 열쇠가 새어도 지난 통신은 풀 수 없다.
const TLS_OPTIONS = { ciphers: "ECDHE-PSK-CHACHA20-POLY1305", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" } as const;
// 프록시마다 한 메시지의 크기 한도가 달라 넉넉히 작은 크기로 나눠 보낸다.
const MESSAGE_BYTES = 256 * 1024;
export const TUNNEL_MAX_PAYLOAD = 1024 * 1024;
const LINK_PATH = "/connect";
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function createKeyPair(): { privateKey: crypto.KeyObject; publicKey: string } {
  const pair = crypto.generateKeyPairSync("x25519");
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ format: "jwk" }).x! };
}

// 두 공개키와 링크의 일회용 코드로 통로 열쇠, 접속 토큰, 짝 맺기 봉투 열쇠를 만든다.
export function deriveTunnelSecrets(privateKey: crypto.KeyObject, peerPublicKey: string, code: string, context: string[]): TunnelSecrets {
  if (!BASE64URL.test(peerPublicKey) || Buffer.from(peerPublicKey, "base64url").length !== 32) throw new TextError("연결 열쇠 형식이 올바르지 않습니다.");
  const publicKey = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: peerPublicKey }, format: "jwk" });
  const shared = crypto.diffieHellman({ privateKey, publicKey });
  const material = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(code, "base64url"), ["wam-tunnel-v1", ...context].join("|"), 96));
  return { psk: material.subarray(0, 32), token: material.subarray(32, 64).toString("base64url"), box: material.subarray(64, 96) };
}

// 짝 맺기 메시지를 암호화한다. direction을 함께 묶어 상대가 보낸 것을 되돌려 보내는 공격을 막는다.
export function seal(box: Buffer, direction: "pc" | "main", value: unknown): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", box, nonce);
  cipher.setAAD(Buffer.from(direction));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal(box: Buffer, direction: "pc" | "main", sealed: string): Record<string, unknown> {
  const data = Buffer.from(sealed, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", box, data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(direction));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")) as Record<string, unknown>;
}

// 링크의 내용은 # 뒤에 둔다. 실수로 브라우저에서 열어도 서버나 프록시 기록에 남지 않는다.
export function formatPairingLink(link: PairingLink): string {
  return `${link.origin}${LINK_PATH}#${Buffer.from(JSON.stringify({ v: 1, i: link.id, k: link.publicKey, c: link.code })).toString("base64url")}`;
}

export function parsePairingLink(input: string): PairingLink {
  try {
    const url = new URL(input.trim());
    const value = JSON.parse(Buffer.from(url.hash.slice(1), "base64url").toString("utf8")) as Record<string, unknown>;
    if (url.pathname !== LINK_PATH || value.v !== 1 || ![value.i, value.k, value.c].every((item) => typeof item === "string" && item.length <= 100)) throw new Error();
    return { origin: url.origin, id: value.i as string, publicKey: value.k as string, code: value.c as string };
  } catch {
    throw new TextError("연결 링크 형식이 올바르지 않습니다. 메인 WAM에서 만든 링크 전체를 붙여넣어 주세요.");
  }
}

// WebSocket을 바이트 스트림으로 바꾼다. 큰 응답 하나가 메시지 한도를 넘지 않게 나눠 보낸다.
export function tunnelByteStream(webSocket: WebSocket): Duplex {
  const stream = createWebSocketStream(webSocket);
  const write = stream._write.bind(stream);
  stream._write = (chunk: Buffer, encoding, callback) => {
    const sendFrom = (offset: number): void => {
      const end = offset + MESSAGE_BYTES;
      write(chunk.subarray(offset, end), encoding, (error) => { if (error || end >= chunk.length) callback(error); else sendFrom(end); });
    };
    sendFrom(0);
  };
  return stream;
}

// 메인 쪽: PC가 걸어 온 연결을 암호화한다. 열쇠를 모르는 상대는 여기서 끊긴다.
export function secureMainSide(stream: Duplex, nodeId: string, psk: Buffer): tls.TLSSocket {
  return new tls.TLSSocket(stream as never, { ...TLS_OPTIONS, isServer: true, pskCallback: (_socket: unknown, identity: string) => identity === nodeId ? psk : null } as never);
}

// PC 쪽: 메인으로 건 연결을 암호화한다. 메인도 같은 열쇠를 알아야 연결된다.
export function securePcSide(stream: Duplex, nodeId: string, psk: Buffer): tls.TLSSocket {
  return tls.connect({ ...TLS_OPTIONS, socket: stream as never, pskCallback: () => ({ psk, identity: nodeId }), checkServerIdentity: () => undefined });
}
