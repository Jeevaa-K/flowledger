// Generates clean indigo brand icons for FlowLedger (pure Node.js, no deps)
// Output: square, fully-opaque icons suitable as PWA maskable icons
const fs   = require('fs');
const zlib = require('zlib');
const path = require('path');

// ── PNG helpers ───────────────────────────────────────────────────────────────
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c;
}
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ crcTable[(c ^ buf[i]) & 0xFF];
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const l = Buffer.alloc(4); l.writeUInt32BE(data.length, 0);
  const cr = Buffer.alloc(4); cr.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([l, t, data, cr]);
}
function encodePNG(w, h, rgba) {
  const SIG = Buffer.from([137,80,78,71,13,10,26,10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8]=8; ihdr[9]=6; // RGBA
  // Build raw scanlines
  const raw = Buffer.alloc(h * (1 + w*4));
  for (let y=0; y<h; y++) {
    raw[y*(1+w*4)] = 0;             // filter: None
    for (let x=0; x<w; x++) {
      const s=(y*w+x)*4, d=y*(1+w*4)+1+x*4;
      raw[d]=rgba[s]; raw[d+1]=rgba[s+1]; raw[d+2]=rgba[s+2]; raw[d+3]=rgba[s+3];
    }
  }
  const idat = zlib.deflateSync(raw, { level:9 });
  return Buffer.concat([SIG, pngChunk('IHDR',ihdr), pngChunk('IDAT',idat), pngChunk('IEND',Buffer.alloc(0))]);
}

// ── Math helpers ─────────────────────────────────────────────────────────────
const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
const lerp  = (a, b, t) => a + (b - a) * t;

function distSeg(px, py, ax, ay, bx, by) {
  const dx=bx-ax, dy=by-ay;
  const len2 = dx*dx+dy*dy;
  if (len2 === 0) return Math.hypot(px-ax, py-ay);
  const t = Math.max(0, Math.min(1, ((px-ax)*dx+(py-ay)*dy)/len2));
  return Math.hypot(px-(ax+t*dx), py-(ay+t*dy));
}

// ── Icon renderer ─────────────────────────────────────────────────────────────
// Fully-opaque square icon (safe zone ~80% of canvas for maskable)
// Brand indigo gradient #6366F1 → #4338CA, white logo on top
function renderIcon(size) {
  const S   = size;
  const buf = new Uint8Array(S * S * 4);

  // Background gradient stops  (DO NOT use floating point channel values)
  // Top-left  #6366F1 = 99, 102, 241
  // Bot-right #4338CA = 67,  56, 202
  const r0=99, g0=102, b0=241;
  const r1=67, g1=56,  b1=202;

  // Safe-zone 80% → logo fits within that
  // All coords are fractions of S
  const dCx = S*0.500, dCy = S*0.360;
  const dHw = S*0.290, dHh = S*0.145;  // diamond half-extents

  const m1Lx=S*0.185, m1Ly=S*0.530;
  const m1Mx=S*0.500, m1My=S*0.625;
  const m1Rx=S*0.815, m1Ry=S*0.530;

  const m2Lx=S*0.185, m2Ly=S*0.650;
  const m2Mx=S*0.500, m2My=S*0.745;
  const m2Rx=S*0.815, m2Ry=S*0.650;

  const sw = S * 0.058; // stroke width in pixels

  for (let y=0; y<S; y++) {
    for (let x=0; x<S; x++) {
      const t = (x + y) / (2*(S-1));       // 0 at top-left, 1 at bot-right
      let r = clamp(lerp(r0, r1, t));
      let g = clamp(lerp(g0, g1, t));
      let b = clamp(lerp(b0, b1, t));

      // ── White foreground shapes (antialiased) ─────────────────────
      const px = x+0.5, py = y+0.5;
      let fgA = 0;

      // Diamond
      const dd = Math.abs(px-dCx)/dHw + Math.abs(py-dCy)/dHh;
      if (dd < 1.3) {
        const edge = (1 - dd) * Math.min(dHw, dHh);
        fgA = Math.max(fgA, Math.min(1, edge + 0.5));
      }

      // Middle chevron
      const d1 = Math.min(
        distSeg(px,py, m1Lx,m1Ly, m1Mx,m1My),
        distSeg(px,py, m1Mx,m1My, m1Rx,m1Ry)
      );
      fgA = Math.max(fgA, Math.max(0, Math.min(1, sw/2 + 0.75 - d1)));

      // Bottom chevron
      const d2 = Math.min(
        distSeg(px,py, m2Lx,m2Ly, m2Mx,m2My),
        distSeg(px,py, m2Mx,m2My, m2Rx,m2Ry)
      );
      fgA = Math.max(fgA, Math.max(0, Math.min(1, sw/2 + 0.75 - d2)));

      // Blend white over gradient bg
      if (fgA > 0) {
        r = clamp(lerp(r, 255, fgA));
        g = clamp(lerp(g, 255, fgA));
        b = clamp(lerp(b, 255, fgA));
      }

      const idx = (y*S + x)*4;
      buf[idx]=r; buf[idx+1]=g; buf[idx+2]=b; buf[idx+3]=255; // fully opaque
    }
  }
  return buf;
}

// ── Generate files ────────────────────────────────────────────────────────────
const outDir = path.join(__dirname, '..', 'frontend');

const sizes = [
  { file:'favicon-512.png', size:512 },
  { file:'favicon-192.png', size:192 },
  { file:'favicon.png',     size:192 },
];

for (const { file, size } of sizes) {
  const rgba = renderIcon(size);
  const png  = encodePNG(size, size, rgba);
  fs.writeFileSync(path.join(outDir, file), png);
  console.log(`✓ ${file}  (${size}×${size})  ${(png.length/1024).toFixed(1)} KB`);
}
console.log('\nAll icons generated  — indigo #6366F1 → #4338CA');
