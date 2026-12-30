import net from "node:net";
import ndc, { type DataChannel, type PeerConnection } from "node-datachannel";

// 컴퓨터끼리 직접 연결하는 별도 프로세스(#167). 네이티브 라이브러리가 멈추거나 죽어도 서버는 계속 돈다.
// 여기로는 서버가 이미 암호화한 내용만 지나가며, 열쇠는 서버에만 있다.
export type DirectCommand =
  | { type: "listen"; path: string; secret: string }
  | { type: "start"; link: string; role: "main" | "pc"; stun: string[]; sdp?: string; window?: number }
  | { type: "remote"; link: string; sdp: string }
  | { type: "channel"; link: string }
  | { type: "close"; link: string };
export type DirectEvent =
  | { type: "local"; link: string; sdp: string }
  | { type: "open"; link: string; via: string }
  // 부탁받은 통로를 열지 못했다. 열면 대신 서버의 로컬 주소로 접속한다.
  | { type: "refused"; link: string }
  | { type: "closed"; link: string; reason: string };

interface Link { peer: PeerConnection; role: "main" | "pc"; channels: Set<DataChannel>; heartbeat?: NodeJS.Timeout; heardAt: number; window: number }

const CHUNK_BYTES = 64 * 1024;
// 상대가 처리했다고 알리지 않은 양이 이만큼 쌓이면 멈춘다. 받는 쪽이 느려도 메모리가 불어나지 않는다.
const WINDOW_BYTES = 4 * 1024 * 1024;
const MAX_CHANNELS = 64;
const GATHER_MS = 4_000;
const HEARTBEAT_MS = 10_000;
const SILENCE_MS = 25_000;

// 기본값은 한 번에 12KB쯤만 내보내, 30KB인 브라우저 장면 하나에 왕복이 서너 번 든다. 장면 하나가 한 번에 나가게 한다(#367).
ndc.setSctpSettings({ initialCongestionWindow: 64, maxBurst: 64 });

const links = new Map<string, Link>();
let local = { path: "", secret: "" };

function emit(event: DirectEvent): void { process.send?.(event); }

// 연결 하나를 정리하고 이유를 알린다. 상대 채널은 라이브러리가 함께 닫는다.
function drop(id: string, reason: string): void {
  const link = links.get(id);
  if (!link) return;
  links.delete(id);
  clearInterval(link.heartbeat);
  for (const channel of link.channels) try { channel.close(); } catch { /* 이미 닫혔다. */ }
  try { link.peer.close(); } catch { /* 이미 닫혔다. */ }
  emit({ type: "closed", link: id, reason });
}

// 데이터 채널 하나를 서버의 로컬 연결 하나와 잇는다. 글자 메시지는 제어용이다: 숫자는 처리한 양, "E"는 보내기 끝.
// up은 PC가 메인 쪽으로 연 통로다(#334).
function bridge(id: string, link: Link, channel: DataChannel, up: boolean): void {
  if (link.channels.size >= MAX_CHANNELS) {
    if (up === (link.role === "pc")) emit({ type: "refused", link: id });
    channel.close();
    return;
  }
  link.channels.add(channel);
  const socket = net.connect({ path: local.path, allowHalfOpen: true });
  let sent = 0; let acknowledged = 0; let taken = 0; let ackQueued = false; let localEnded = false; let remoteEnded = false; let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    link.channels.delete(channel);
    socket.destroy();
    try { channel.close(); } catch { /* 이미 닫혔다. */ }
  };
  const send = (message: string | Buffer): void => {
    if (closed) return;
    try { if (typeof message === "string") channel.sendMessage(message); else channel.sendMessageBinary(message); } catch { close(); }
  };
  // 양쪽이 다 보냈고 상대가 전부 처리했을 때 닫아야 끝부분이 잘리지 않는다.
  const finish = (): void => { if (localEnded && remoteEnded && acknowledged >= sent && !ackQueued && !socket.writableNeedDrain) socket.end(() => close()); };
  const acknowledge = (): void => {
    if (ackQueued || !taken || socket.writableNeedDrain) return;
    ackQueued = true;
    setImmediate(() => { ackQueued = false; const bytes = taken; taken = 0; if (bytes) send(String(bytes)); finish(); });
  };
  socket.write(`${local.secret} ${id}${up ? " up" : ""}\n`);
  socket.on("data", (chunk: Buffer) => {
    for (let at = 0; at < chunk.length; at += CHUNK_BYTES) send(chunk.subarray(at, at + CHUNK_BYTES));
    sent += chunk.length;
    if (sent - acknowledged >= link.window) socket.pause();
  });
  socket.on("drain", () => { acknowledge(); finish(); });
  socket.on("end", () => { localEnded = true; send("E"); finish(); });
  socket.on("error", close);
  socket.on("close", close);
  channel.onMessage((message) => {
    if (closed) return;
    if (typeof message !== "string") {
      const bytes = Buffer.from(message as Buffer);
      // 약속한 양을 넘겨 보내는 상대는 끊는다.
      if (socket.writableLength > WINDOW_BYTES * 2) return close();
      socket.write(bytes); taken += bytes.length; acknowledge();
    } else if (message === "E") { remoteEnded = true; if (!localEnded) socket.end(); finish(); }
    else if (/^\d{1,12}$/.test(message)) { acknowledged += Number(message); if (sent - acknowledged < link.window) socket.resume(); finish(); }
  });
  channel.onClosed(close);
  channel.onError(close);
}

// 첫 채널은 살아 있는지 확인하는 데만 쓴다. 신호가 끊기면 바로 기존 방식으로 돌아가게 한다.
function watch(id: string, link: Link, channel: DataChannel): void {
  const opened = (): void => {
    link.heardAt = Date.now();
    link.heartbeat ??= setInterval(() => {
      if (Date.now() - link.heardAt > SILENCE_MS) return drop(id, "상대의 응답이 끊겼습니다.");
      try { channel.sendMessage("p"); } catch { drop(id, "연결이 끊겼습니다."); }
    }, HEARTBEAT_MS);
    const pair = link.peer.getSelectedCandidatePair();
    emit({ type: "open", link: id, via: pair ? `${pair.local.type}/${pair.remote.type}` : "" });
  };
  channel.onMessage(() => { link.heardAt = Date.now(); });
  channel.onClosed(() => drop(id, "연결이 끊겼습니다."));
  if (channel.isOpen()) opened(); else channel.onOpen(opened);
}

// 회선이 끊긴 것인지, 회선은 살아 있는데 상대가 닫은 것인지 본다(#378).
function lineLost(peer: PeerConnection): boolean { try { return ["disconnected", "failed"].includes(peer.iceState()); } catch { return true; } }

function start(command: Extract<DirectCommand, { type: "start" }>): void {
  const { link: id, role, stun, sdp } = command;
  const peer = new ndc.PeerConnection(role, { iceServers: stun, maxMessageSize: CHUNK_BYTES * 2 });
  const link: Link = { peer, role, channels: new Set(), heardAt: 0, window: command.window ?? WINDOW_BYTES };
  links.set(id, link);
  let answered = false;
  // 주소를 모두 모은 뒤 한 번에 보낸다. 일부 서버가 답하지 않아도 모은 것까지로 진행한다.
  const reply = (): void => {
    if (answered || !links.has(id)) return;
    const description = peer.localDescription();
    if (!description?.sdp) return;
    answered = true;
    emit({ type: "local", link: id, sdp: description.sdp });
  };
  peer.onGatheringStateChange((state) => { if (state === "complete") reply(); });
  setTimeout(reply, GATHER_MS);
  peer.onStateChange((state) => { if (["disconnected", "failed", "closed"].includes(state)) drop(id, state === "failed" ? "직접 연결할 길을 찾지 못했습니다." : lineLost(peer) ? "회선이 끊겼습니다." : "상대가 연결을 닫았습니다."); });
  if (role === "main") {
    watch(id, link, peer.createDataChannel("watch"));
    peer.onDataChannel((channel) => { if (channel.getLabel() === "up") bridge(id, link, channel, true); else channel.close(); });
  } else {
    peer.onDataChannel((channel) => { if (channel.getLabel() === "watch") watch(id, link, channel); else bridge(id, link, channel, false); });
    peer.setRemoteDescription(sdp!, "offer");
  }
}

function handle(command: DirectCommand): void {
  if (command.type === "listen") { local = command; return; }
  try {
    if (command.type === "start") return start(command);
    const link = links.get(command.link);
    if (!link) return;
    if (command.type === "remote") link.peer.setRemoteDescription(command.sdp, "answer");
    else if (command.type === "close") drop(command.link, "연결을 닫았습니다.");
    else {
      const up = link.role === "pc"; const channel = link.peer.createDataChannel(up ? "up" : "wam"); let opened = false;
      channel.onClosed(() => { if (!opened) emit({ type: "refused", link: command.link }); });
      channel.onOpen(() => { opened = true; bridge(command.link, link, channel, up); });
    }
  } catch (error) { drop(command.link, error instanceof Error ? error.message : String(error)); }
}

process.on("message", handle);
// 서버가 꺼지면 함께 끝난다.
process.on("disconnect", () => { for (const id of [...links.keys()]) drop(id, "서버가 종료됐습니다."); process.exit(0); });
