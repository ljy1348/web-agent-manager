// 마이크 소리를 16kHz 16비트로 줄여 0.1초씩 화면 코드로 보낸다(#216).
class SpeechCapture extends AudioWorkletProcessor {
  constructor() { super(); this.step = sampleRate / 16000; this.position = 0; this.sum = 0; this.count = 0; this.block = new Int16Array(1600); this.length = 0; }
  process(inputs) {
    for (const value of inputs[0]?.[0] ?? []) {
      this.sum += value; this.count += 1; this.position += 1;
      if (this.position < this.step) continue;
      this.position -= this.step;
      this.block[this.length] = Math.round(Math.max(-1, Math.min(1, this.sum / this.count)) * 32767); this.length += 1; this.sum = 0; this.count = 0;
      if (this.length < this.block.length) continue;
      this.port.postMessage(this.block.buffer, [this.block.buffer]); this.block = new Int16Array(1600); this.length = 0;
    }
    return true;
  }
}
registerProcessor("speech-capture", SpeechCapture);
