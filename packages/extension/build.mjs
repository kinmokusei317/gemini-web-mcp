import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const distDir = path.join(__dirname, "dist");

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const half = (size - 1) / 2;
  const cornerRadius = size * 0.22;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      const dx = Math.abs(x - half);
      const dy = Math.abs(y - half);
      const limit = half - cornerRadius;
      const cornerDist = Math.hypot(Math.max(0, dx - limit), Math.max(0, dy - limit));
      if (cornerDist > cornerRadius) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Draw a dark slate rounded tile with a four-point star in the center.
      const nx = (x - half) / half;
      const ny = (y - half) / half;
      const starScore = Math.pow(Math.abs(nx), 0.65) + Math.pow(Math.abs(ny), 0.65);

      if (starScore < 0.72) {
        raw[px] = 56;
        raw[px + 1] = 189;
        raw[px + 2] = 248;
        raw[px + 3] = 255;
      } else {
        raw[px] = 15;
        raw[px + 1] = 23;
        raw[px + 2] = 42;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // Bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function ensureIcons() {
  const iconsDir = path.join(publicDir, "icons");
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    const iconPath = path.join(iconsDir, `icon${size}.png`);
    if (!fs.existsSync(iconPath)) {
      fs.writeFileSync(iconPath, createIconPng(size));
    }
  }
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function build() {
  ensureIcons();
  fs.rmSync(distDir, { recursive: true, force: true });
  copyDirRecursive(publicDir, distDir);

  await Promise.all([
    esbuild.build({
      entryPoints: [path.join(__dirname, "src", "background.ts")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "chrome120",
      outfile: path.join(distDir, "background.js"),
      sourcemap: true
    }),
    esbuild.build({
      entryPoints: [path.join(__dirname, "src", "content.ts")],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: "chrome120",
      outfile: path.join(distDir, "content.js"),
      sourcemap: true
    }),
    esbuild.build({
      entryPoints: [path.join(__dirname, "src", "popup.ts")],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: "chrome120",
      outfile: path.join(distDir, "popup.js"),
      sourcemap: true
    })
  ]);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
