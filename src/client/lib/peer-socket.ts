// 브라우저의 WebRTC로 서버와 바로 잇는 연결을 WebSocket처럼 쓴다(#367). 접속 정보는 이미 로그인한 원래 연결로만 주고받는다.
// 통로의 약속은 서버의 direct-worker.ts와 같다: 이진 메시지는 내용이고, 글자 메시지의 숫자는 처리한 양이다.
const CHUNK_BYTES = 64 * 1024;
const GATHER_MS = 2_000;

export const canPeer = (): boolean => typeof RTCPeerConnection === "function";

export class PeerSocket extends EventTarget {
  readyState = 0;
  private readonly peer: RTCPeerConnection;
  private channel: RTCDataChannel | null = null;
  private parts: Uint8Array[] = [];
  private size = 0;
  private need = 0;

  constructor(stun: string[]) {
    super();
    this.peer = new RTCPeerConnection({ iceServers: stun.map((urls) => ({ urls })) });
    this.peer.ondatachannel = ({ channel }) => {
      // 서버가 살아 있는지 묻는 통로. 물을 때마다 답한다.
      if (channel.label === "watch") { channel.onmessage = () => this.tell(channel, "p"); return; }
      this.channel = channel;
      channel.binaryType = "arraybuffer";
      channel.onmessage = ({ data }) => { if (typeof data !== "string") this.read(new Uint8Array(data as ArrayBuffer)); else if (data === "E") this.close(); };
      channel.onclose = () => this.close();
    };
    this.peer.onconnectionstatechange = () => { if (["disconnected", "failed", "closed"].includes(this.peer.connectionState)) this.close(); };
  }

  // 서버의 접속 정보를 받아 보낼 답을 만든다. 주소를 다 모으지 못해도 모은 것까지로 진행한다.
  async answer(sdp: string): Promise<string> {
    await this.peer.setRemoteDescription({ type: "offer", sdp });
    const gathered = new Promise<void>((resolve) => {
      const check = (): void => { if (this.peer.iceGatheringState === "complete") resolve(); };
      this.peer.addEventListener("icegatheringstatechange", check);
      setTimeout(resolve, GATHER_MS);
    });
    await this.peer.setLocalDescription(await this.peer.createAnswer());
    await gathered;
    return this.peer.localDescription!.sdp;
  }

  send(text: string): void {
    if (this.readyState !== 1 || this.channel?.readyState !== "open") return;
    const body = new TextEncoder().encode(text); const bytes = new Uint8Array(body.length + 4);
    new DataView(bytes.buffer).setUint32(0, body.length); bytes.set(body, 4);
    for (let at = 0; at < bytes.length; at += CHUNK_BYTES) this.tell(this.channel, bytes.subarray(at, at + CHUNK_BYTES));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.peer.close();
    this.dispatchEvent(new Event("close"));
  }

  // 통로로 보낸다. 막 닫혔거나 더 담지 못하면 던지므로, 끊긴 것으로 보고 다른 길로 넘어가게 한다.
  private tell(channel: RTCDataChannel, data: string | Uint8Array<ArrayBuffer>): void {
    if (channel.readyState !== "open") return;
    try { channel.send(data as never); } catch { this.close(); }
  }

  // 나뉘어 온 조각을 모아 글 하나가 다 차면 알린다. 받은 만큼 바로 알려야 서버가 이어 보낸다.
  private read(chunk: Uint8Array): void {
    if (this.channel) this.tell(this.channel, String(chunk.length));
    this.parts.push(chunk); this.size += chunk.length;
    while (this.readyState !== 3) {
      if (!this.need) {
        if (this.size < 4) return;
        const head = this.take(4);
        this.need = new DataView(head.buffer, head.byteOffset).getUint32(0);
      }
      if (this.size < this.need) return;
      const body = this.take(this.need);
      this.need = 0;
      // 0으로 시작하면 장면이다: 설명의 길이 4바이트, 설명, 사진. 글로 바꾸지 않고 그대로 준다.
      if (body[0] === 0) {
        const end = 5 + new DataView(body.buffer, body.byteOffset).getUint32(1); const about = JSON.parse(new TextDecoder().decode(body.subarray(5, end))) as object;
        this.dispatchEvent(new MessageEvent("frame", { data: { ...about, data: body.subarray(end) } })); continue;
      }
      const data = new TextDecoder().decode(body);
      // 서버 쪽까지 이어졌다는 첫 글을 받은 뒤에 열린 것으로 본다.
      if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event("open")); } else this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }

  private take(length: number): Uint8Array {
    if (this.parts.length > 1) {
      const all = new Uint8Array(this.size); let at = 0;
      for (const part of this.parts) { all.set(part, at); at += part.length; }
      this.parts = [all];
    }
    const [all] = this.parts;
    this.parts = all.length > length ? [all.subarray(length)] : [];
    this.size -= length;
    return all.subarray(0, length);
  }
}
