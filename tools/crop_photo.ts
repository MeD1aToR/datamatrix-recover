/**
 * Кроп фото с увеличением и поворотом — для разглядывания повреждённого кода.
 * node --experimental-strip-types tools/crop_photo.ts <фото> <x> <y> <w> <h> <scale> <поворот> <out.png>
 */
import { readFileSync, writeFileSync } from 'node:fs';

import { decodePng, grayToPng } from './png.ts';

const [, , src, xs, ys, ws, hs, ss, rs, out] = process.argv;
const x0 = Number(xs);
const y0 = Number(ys);
const w = Number(ws);
const h = Number(hs);
const n = Number(ss);
const rot = Number(rs);

const { width, height, gray } = decodePng(readFileSync(src));

// кроп
const cw = w * n;
const ch = h * n;
const crop = new Uint8Array(cw * ch);
for (let y = 0; y < ch; y += 1) {
  for (let x = 0; x < cw; x += 1) {
    const px = Math.min(width - 1, x0 + Math.floor(x / n));
    const py = Math.min(height - 1, y0 + Math.floor(y / n));
    crop[y * cw + x] = gray[py * width + px];
  }
}

// поворот на 90° по часовой стрелке rot раз
let rw = cw;
let rh = ch;
let img = crop;
for (let k = 0; k < rot; k += 1) {
  const next = new Uint8Array(img.length);
  for (let y = 0; y < rh; y += 1) {
    for (let x = 0; x < rw; x += 1) next[x * rh + (rh - 1 - y)] = img[y * rw + x];
  }
  img = next;
  const t = rw;
  rw = rh;
  rh = t;
}

writeFileSync(out as string, grayToPng(img, rw, rh));
console.log(`исходник ${width}x${height}, кроп ${x0},${y0} ${w}x${h} x${n} rot=${rot * 90} -> ${out} (${rw}x${rh})`);
