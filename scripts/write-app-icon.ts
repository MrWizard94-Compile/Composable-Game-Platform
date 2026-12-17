/**
 * Writes the CMSP window icon. Original mark: a navy rounded tile and a cyan fold.
 * Not a substitute for a Windows installer.
 */

import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  CRC_TABLE[index] = crc;
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  if (rgba.length !== width * height * 4) throw new Error("PNG buffer has the wrong size.");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const start = y * (1 + width * 4);
    raw[start] = 0;
    rgba.copy(raw, start + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function mix(out: Buffer, index: number, rgb: [number, number, number], alpha: number): void {
  const cover = alpha / 255;
  out[index] = Math.round(out[index]! * (1 - cover) + rgb[0] * cover);
  out[index + 1] = Math.round(out[index + 1]! * (1 - cover) + rgb[1] * cover);
  out[index + 2] = Math.round(out[index + 2]! * (1 - cover) + rgb[2] * cover);
  out[index + 3] = 255;
}

function insideRoundRect(x: number, y: number, size: number, radius: number): boolean {
  const inset = 10;
  const left = inset;
  const right = size - inset;
  const top = inset;
  const bottom = size - inset;
  if (x < left || x >= right || y < top || y >= bottom) return false;
  const cx = x < left + radius ? left + radius : x >= right - radius ? right - radius : x;
  const cy = y < top + radius ? top + radius : y >= bottom - radius ? bottom - radius : y;
  const dx = x + 0.5 - cx;
  const dy = y + 0.5 - cy;
  return dx * dx + dy * dy <= radius * radius || (x >= left + radius && x < right - radius) || (y >= top + radius && y < bottom - radius);
}

export function renderIcon(size: number): Buffer {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = Math.round(size * 0.22);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = (y * size + x) * 4;
      if (!insideRoundRect(x, y, size, radius)) continue;
      const shade = y / size;
      const navy: [number, number, number] = [
        Math.round(23 + shade * 8),
        Math.round(38 - shade * 16),
        Math.round(66 - shade * 28),
      ];
      mix(rgba, index, navy, 255);
      const nx = (x / size) * 128;
      const ny = (y / size) * 128;
      const fold = Math.abs(nx - 64) * 0.55 + 28;
      const onTop = ny > fold && ny < fold + 16 && nx > 28 && nx < 100;
      const onLeft = nx > 28 && nx < 44 && ny > 40 && ny < 96 && ny > (nx - 28) * 0.9 + 36;
      const onRight = nx > 84 && nx < 100 && ny > 40 && ny < 96 && ny > (100 - nx) * 0.9 + 36;
      if (onTop) mix(rgba, index, [46, 197, 255], 255);
      else if (onLeft) mix(rgba, index, [22, 123, 232], 255);
      else if (onRight) mix(rgba, index, [115, 92, 235], 255);
    }
  }
  return rgba;
}

export function encodeIco(png: Buffer): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 0;
  header[7] = 0;
  header[8] = 0;
  header[9] = 0;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

const directory = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/brand");
const png = encodePng(256, 256, renderIcon(256));
writeFileSync(join(directory, "icon.png"), png);
writeFileSync(join(directory, "icon.ico"), encodeIco(png));
console.log("Wrote " + join(directory, "icon.png"));
