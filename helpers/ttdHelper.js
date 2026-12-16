/**
 * helpers/ttdHelper.js
 *
 * Memuat gambar tanda tangan + stempel Kaprodi (public/images/ttd.png, atau
 * env TTD_PATH) dan MEMOTONG otomatis area kosong/transparan di sekelilingnya.
 *
 * Kenapa dipotong: berkas ttd.png punya ruang kosong yang besar di sekitar isinya,
 * sehingga isi (tanda tangan + stempel) tampak kecil dan posisinya sulit diatur.
 * Setelah dipotong, ukuran & letaknya bisa ditentukan dari ISI gambar - dipakai
 * bersama oleh halaman cetak (HTML) dan berkas Word supaya tampilannya sama.
 *
 * Tanpa dependensi tambahan (hanya 'zlib' bawaan Node). Mendukung PNG 8-bit
 * tanpa interlace (umum dipakai). Bila format lain / gagal dibaca, gambar asli
 * dipakai apa adanya (tanpa dipotong) - dokumen tetap jadi.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Ukuran isi gambar (setelah dipotong) di dokumen, dalam cm.
const TINGGI_CM = 3.0;   // tinggi tanda tangan + stempel
const LEBAR_MAKS_CM = 6.2;

const CRC_TABEL = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABEL[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(tipe, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(tipe, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Urai PNG -> { w, h, rgba } (8-bit, tanpa interlace) */
function urai(buf) {
  if (buf.length < 33 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error('bukan PNG');
  let pos = 8, w, h, depth, ctype, interlace, plte = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const tipe = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (tipe === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (tipe === 'PLTE') plte = data;
    else if (tipe === 'tRNS') trns = data;
    else if (tipe === 'IDAT') idat.push(data);
    else if (tipe === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error('format PNG tidak didukung');
  const saluran = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!saluran) throw new Error('tipe warna tidak didukung');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * saluran;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const baris = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= saluran ? px[y * stride + x - saluran] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = (x >= saluran && y > 0) ? px[(y - 1) * stride + x - saluran] : 0;
      let v = baris[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      px[y * stride + x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    let r, g, bl, al = 255;
    if (ctype === 6) { r = px[i * 4]; g = px[i * 4 + 1]; bl = px[i * 4 + 2]; al = px[i * 4 + 3]; }
    else if (ctype === 2) { r = px[i * 3]; g = px[i * 3 + 1]; bl = px[i * 3 + 2]; }
    else if (ctype === 0) { r = g = bl = px[i]; }
    else if (ctype === 4) { r = g = bl = px[i * 2]; al = px[i * 2 + 1]; }
    else { const k = px[i]; r = plte[k * 3]; g = plte[k * 3 + 1]; bl = plte[k * 3 + 2]; al = trns && k < trns.length ? trns[k] : 255; }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = bl; rgba[i * 4 + 3] = al;
  }
  return { w, h, rgba };
}

/** Kotak isi: piksel yang terlihat (tidak transparan dan bukan putih polos) */
function kotakIsi({ w, h, rgba }) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (rgba[i + 3] > 24 && !(rgba[i] > 238 && rgba[i + 1] > 238 && rgba[i + 2] > 238)) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/** Potong ke kotak (+ margin kecil) lalu simpan sebagai PNG RGBA */
function potongKePng(gambar, k, margin = 3) {
  const x0 = Math.max(0, k.x0 - margin), y0 = Math.max(0, k.y0 - margin);
  const x1 = Math.min(gambar.w - 1, k.x1 + margin), y1 = Math.min(gambar.h - 1, k.y1 + margin);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const baris = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    baris[y * (w * 4 + 1)] = 0; // filter: none
    gambar.rgba.copy(baris, y * (w * 4 + 1) + 1, ((y0 + y) * gambar.w + x0) * 4, ((y0 + y) * gambar.w + x1 + 1) * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(baris, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
  return { buf: png, w, h };
}

let cache = null; // { kunci, nilai }

/**
 * @returns {{buf: Buffer, w: number, h: number, dataUri: string, wCm: number, hCm: number, dipotong: boolean}|null}
 *   null bila berkas gambar tidak ada.
 */
function muatTtd() {
  const kandidat = [process.env.TTD_PATH, path.join(__dirname, '../public/images/ttd.png')].filter(Boolean);
  const file = kandidat.find((f) => { try { return fs.existsSync(f); } catch (e) { return false; } });
  if (!file) return null;
  const kunci = file + '|' + fs.statSync(file).mtimeMs;
  if (cache && cache.kunci === kunci) return cache.nilai;

  const asli = fs.readFileSync(file);
  let hasil;
  try {
    const gambar = urai(asli);
    const k = kotakIsi(gambar);
    hasil = k ? { ...potongKePng(gambar, k), dipotong: true } : { buf: asli, w: gambar.w, h: gambar.h, dipotong: false };
  } catch (e) {
    // Format tak didukung: pakai apa adanya (ukuran dibaca dari header bila PNG)
    const png = asli.length > 24 && asli.toString('ascii', 1, 4) === 'PNG';
    if (!png) return null;
    hasil = { buf: asli, w: asli.readUInt32BE(16), h: asli.readUInt32BE(20), dipotong: false };
  }

  // Ukuran di dokumen: tinggi tetap, lebar mengikuti rasio (dibatasi)
  let hCm = TINGGI_CM, wCm = hCm * hasil.w / hasil.h;
  if (wCm > LEBAR_MAKS_CM) { wCm = LEBAR_MAKS_CM; hCm = wCm * hasil.h / hasil.w; }
  const nilai = { ...hasil, wCm: +wCm.toFixed(3), hCm: +hCm.toFixed(3), dataUri: 'data:image/png;base64,' + hasil.buf.toString('base64') };
  cache = { kunci, nilai };
  return nilai;
}

module.exports = { muatTtd, TINGGI_CM, LEBAR_MAKS_CM };
