/** PCM WAV decoder. Stereo is averaged to one channel. Float WAV is refused. */

export type WavPcm = { sampleRate: number; pcm: number[] };

export function decodeWavPcm(bytes: Uint8Array): WavPcm {
  if (bytes.byteLength < 44) throw new Error("WAV file is too small.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, length: number) => String.fromCharCode(...bytes.slice(offset, offset + length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") throw new Error("WAV header is invalid.");
  let offset = 12;
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataStart = 0;
  let dataBytes = 0;
  while (offset + 8 <= bytes.byteLength) {
    const id = text(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > bytes.byteLength) throw new Error("WAV chunk is truncated.");
    if (id === "fmt ") {
      if (size < 16) throw new Error("WAV format chunk is invalid.");
      format = view.getUint16(start, true);
      channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      bits = view.getUint16(start + 14, true);
    } else if (id === "data") {
      dataStart = start;
      dataBytes = size;
      break;
    }
    offset = start + size + (size % 2);
  }
  if (format !== 1 || (bits !== 16 && bits !== 8)) throw new Error("WAV must be 8-bit or 16-bit PCM.");
  if (channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 48000) throw new Error("WAV rate or channel count is unsupported.");
  if (dataBytes < 1) throw new Error("WAV data is empty.");
  const width = bits / 8;
  const frame = width * channels;
  const frames = Math.floor(dataBytes / frame);
  if (frames < 1 || frames > 48000) throw new Error("WAV length is out of range.");
  const pcm: number[] = [];
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataStart + index * frame + channel * width;
      const sample = bits === 8 ? (bytes[at] - 128) / 128 : view.getInt16(at, true) / 32768;
      sum += sample;
    }
    pcm.push(Math.max(-1, Math.min(1, sum / channels)));
  }
  return { sampleRate, pcm };
}

export function bytesFromBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
