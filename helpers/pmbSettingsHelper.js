/**
 * helpers/pmbSettingsHelper.js
 * Pengaturan halaman PMB yang bisa diubah admin: periode (gelombang + tahun akademik),
 * biaya pendaftaran, persentase minimal SPP, SPP per prodi, dan flyer.
 *
 * - Teks/angka disimpan di Firestore: pengaturan/pmb
 * - Flyer disimpan di Google Drive (folder "Data WEB" > "Flyer PMB") dan TIDAK dibagikan
 *   publik (tanpa permission "anyone"). Halaman publik menayangkannya lewat route
 *   /pmb/flyer yang membaca berkas dari Drive memakai kredensial server.
 */
const { Readable } = require('stream');
const sharp = require('sharp');
const { db } = require('../config/firebaseAdmin');

const DATA_WEB_FOLDER_ID = '17Z02_5zOImG1GYfi_5gvWL97-p6dW5t0';
const NAMA_FOLDER = 'Flyer PMB';
const DOC = () => db.collection('pengaturan').doc('pmb');
const getDrive = () => require('../config/googleDrive');

// Daftar prodi (kode = kunci tetap di Firestore). Admin hanya mengubah SPP-nya.
const PRODI = [
  { kode: 'sipil',        jenjang: 'd3', nama: 'Teknik Sipil',                        gelar: 'A.Md.T',    icon: 'bi-bricks',              spp: 1200000 },
  { kode: 'mesin',        jenjang: 'd3', nama: 'Mesin Otomotif',                      gelar: 'A.Md.T',    icon: 'bi-gear-wide-connected', spp: 1200000 },
  { kode: 'elektronika',  jenjang: 'd3', nama: 'Teknik Elektronika',                  gelar: 'A.Md.T',    icon: 'bi-cpu',                 spp: 1200000 },
  { kode: 'multimedia',   jenjang: 'd4', nama: 'Teknologi Rekayasa Multimedia',       gelar: 'S.Tr.Kom',  icon: 'bi-film',                spp: 1200000 },
  { kode: 'pangan',       jenjang: 'd4', nama: 'Teknologi Rekayasa Pangan',           gelar: 'S.Tr.P',    icon: 'bi-egg-fried',           spp: 1200000 },
  { kode: 'arsitektur',   jenjang: 'd4', nama: 'Arsitektur Bangunan Gedung',          gelar: 'S.Tr.Ars',  icon: 'bi-buildings',           spp: 1200000 },
  { kode: 'tambang',      jenjang: 'd4', nama: 'Teknologi Pertambangan (Metalurgi)',  gelar: 'S.Tr.T',    icon: 'bi-minecart-loaded',     spp: 1800000 }
];

// Jenis beasiswa + tautan grup WhatsApp. Pendaftar jalur Beasiswa memilih salah satu,
// lalu setelah mendaftar diarahkan bergabung ke grup yang sesuai.
const BEASISWA = [
  { nama: 'KIP Kuliah',       link: 'https://chat.whatsapp.com/BOi2ISglh2GHOwZpPSwgfy' },
  { nama: 'Tahfidz',          link: 'https://chat.whatsapp.com/DVGBvmco6rlFUU25Bj8Om4' },
  { nama: 'Kredit Mahasiswa', link: 'https://chat.whatsapp.com/I83I3L3ltEe7Cjvv55HnyR' },
  { nama: 'Prestasi',         link: 'https://chat.whatsapp.com/GoU9KVxSaYM3PpGsTsCnN1' }
];
/** Cari beasiswa menurut nama persis (hasil pilihan dropdown); undefined bila tidak dikenal. */
const cariBeasiswa = (nama) => BEASISWA.find(b => b.nama === String(nama || '').trim());

const DEFAULTS = {
  gelombang: 'Gelombang II',
  tanggalTutup: '2026-12-31', // YYYY-MM-DD; kosong = tanpa batas
  tahunAkademik: '2027/2028',
  biayaPendaftaran: 200000,
  sppMinPersen: 50,
  spp: Object.fromEntries(PRODI.map(p => [p.kode, p.spp])),
  flyerFileId: null,
  flyerVersion: 0,
  flyerW: 1024,
  flyerH: 1280
};

const BATAS_RUPIAH = 100000000;

// ---- tanggal penutupan pendaftaran (YYYY-MM-DD, zona waktu WITA / Palopo) ----
const BULAN = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
function tanggalValid(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function tglIndo(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${+m[3]} ${BULAN[+m[2] - 1]} ${m[1]}` : '';
}
const rupiah = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');

// ---------------------------------------------------------------- baca (cache 60 dtk)
let cache = null;
let cacheAt = 0;
const TTL = 60 * 1000;
function bersihkanCache() { cache = null; cacheAt = 0; flyerCache = null; }

async function bacaMentah() {
  if (cache && Date.now() - cacheAt < TTL) return cache;
  let data = {};
  try {
    const snap = await DOC().get();
    if (snap.exists) data = snap.data() || {};
  } catch (err) {
    console.error('[pmbSettings] gagal baca Firestore, pakai default:', err.message);
  }
  cache = data; cacheAt = Date.now();
  return data;
}

/** Pengaturan siap pakai (sudah digabung default). */
async function getPmbSettings() {
  const d = await bacaMentah();
  const angka = (v, def, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 && n <= max ? n : def; };
  const sppTersimpan = d.spp && typeof d.spp === 'object' ? d.spp : {};
  const prodi = PRODI.map(p => ({ ...p, spp: angka(sppTersimpan[p.kode], DEFAULTS.spp[p.kode], BATAS_RUPIAH) }));
  const flyerFileId = d.flyerFileId || null;
  const flyerVersion = Number(d.flyerVersion) || 0;
  // undefined = belum pernah diatur -> pakai default; '' = admin mengosongkan (tanpa batas)
  const tutupMentah = d.tanggalTutup === undefined ? DEFAULTS.tanggalTutup : d.tanggalTutup;
  const tanggalTutup = tanggalValid(tutupMentah) ? tutupMentah : null;
  const sudahTutup = tanggalTutup ? Date.now() > new Date(tanggalTutup + 'T23:59:59+08:00').getTime() : false;
  return {
    gelombang: String(d.gelombang || DEFAULTS.gelombang),
    tanggalTutup,
    tutupTeks: tglIndo(tanggalTutup),
    sudahTutup,
    tahunAkademik: String(d.tahunAkademik || DEFAULTS.tahunAkademik),
    biayaPendaftaran: angka(d.biayaPendaftaran, DEFAULTS.biayaPendaftaran, BATAS_RUPIAH),
    sppMinPersen: angka(d.sppMinPersen, DEFAULTS.sppMinPersen, 100),
    prodi,
    beasiswa: BEASISWA,
    flyerFileId,
    flyerVersion,
    flyerW: Number(d.flyerW) || DEFAULTS.flyerW,
    flyerH: Number(d.flyerH) || DEFAULTS.flyerH,
    // URL internal (bukan link Drive). ?v= mengganti cache browser/crawler saat flyer diganti.
    flyerUrl: flyerFileId ? `/pmb/flyer?v=${flyerVersion}` : null,
    updatedAt: d.updatedAt || null,
    updatedBy: d.updatedBy || null
  };
}

// ---------------------------------------------------------------- validasi & simpan
/** @returns {{error?:string, data?:object}} */
function validasiInput(body) {
  const gelombang = String(body.gelombang || '').trim();
  const tahun = String(body.tahunAkademik || '').trim();
  if (!gelombang || gelombang.length > 40) return { error: 'Gelombang wajib diisi (maks. 40 karakter).' };
  if (!/^\d{4}\/\d{4}$/.test(tahun)) return { error: 'Tahun akademik harus berformat 2027/2028.' };
  const [a, b] = tahun.split('/').map(Number);
  if (b !== a + 1) return { error: 'Tahun akademik harus berurutan, contoh 2027/2028.' };

  const int = (v) => { const s = String(v == null ? '' : v).replace(/\D/g, ''); return s === '' ? NaN : parseInt(s, 10); };
  const biaya = int(body.biayaPendaftaran);
  if (!Number.isFinite(biaya) || biaya > BATAS_RUPIAH) return { error: 'Biaya pendaftaran tidak valid.' };
  const persen = int(body.sppMinPersen);
  if (!Number.isFinite(persen) || persen > 100) return { error: 'Minimal SPP harus 0-100%.' };

  const tutup = String(body.tanggalTutup == null ? '' : body.tanggalTutup).trim();
  if (tutup && !tanggalValid(tutup)) return { error: 'Tanggal penutupan tidak valid.' };

  const spp = {};
  for (const p of PRODI) {
    const n = int(body['spp_' + p.kode]);
    if (!Number.isFinite(n) || n < 1 || n > BATAS_RUPIAH) return { error: `SPP ${p.nama} tidak valid.` };
    spp[p.kode] = n;
  }
  return { data: { gelombang, tahunAkademik: tahun, tanggalTutup: tutup, biayaPendaftaran: biaya, sppMinPersen: persen, spp } };
}

async function simpanPengaturan(data, oleh) {
  await DOC().set({ ...data, updatedAt: new Date().toISOString(), updatedBy: oleh || 'Admin' }, { merge: true });
  bersihkanCache();
}

// ---------------------------------------------------------------- flyer di Google Drive
async function folderFlyer(drive) {
  const q = await drive.files.list({
    q: `'${DATA_WEB_FOLDER_ID}' in parents and name='${NAMA_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id)'
  });
  if (q.data.files.length) return q.data.files[0].id;
  const f = await drive.files.create({
    resource: { name: NAMA_FOLDER, mimeType: 'application/vnd.google-apps.folder', parents: [DATA_WEB_FOLDER_ID] },
    fields: 'id'
  });
  return f.data.id;
}

/**
 * Kompres lalu unggah flyer ke Drive (PRIVAT - tanpa permissions.create).
 * Melempar error bila berkas bukan gambar yang valid.
 * @returns {{fileId:string, w:number, h:number}}
 */
async function simpanFlyer(buffer) {
  const img = sharp(buffer, { failOn: 'error' }).rotate().resize({ width: 1400, height: 2000, fit: 'inside', withoutEnlargement: true });
  const { data, info } = await img.jpeg({ quality: 86, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  const drive = getDrive();
  const parent = await folderFlyer(drive);
  const res = await drive.files.create({
    resource: { name: `flyer-pmb-${Date.now()}.jpg`, parents: [parent] },
    media: { mimeType: 'image/jpeg', body: Readable.from(data) },
    fields: 'id'
  });
  return { fileId: res.data.id, w: info.width, h: info.height };
}

/** Catat flyer baru di Firestore, lalu hapus flyer lama di Drive (best effort). */
async function pasangFlyer({ fileId, w, h }, oleh) {
  const lama = (await bacaMentah()).flyerFileId;
  await DOC().set({
    flyerFileId: fileId, flyerW: w, flyerH: h, flyerVersion: Date.now(),
    updatedAt: new Date().toISOString(), updatedBy: oleh || 'Admin'
  }, { merge: true });
  bersihkanCache();
  if (lama && lama !== fileId) hapusDariDrive(lama);
}

async function copotFlyer(oleh) {
  const lama = (await bacaMentah()).flyerFileId;
  await DOC().set({
    flyerFileId: null, flyerVersion: Date.now(),
    updatedAt: new Date().toISOString(), updatedBy: oleh || 'Admin'
  }, { merge: true });
  bersihkanCache();
  if (lama) hapusDariDrive(lama);
}

async function hapusDariDrive(fileId) {
  try { await getDrive().files.delete({ fileId }); }
  catch (err) { console.error('[pmbSettings] gagal hapus flyer di Drive:', err.message); }
}

// Berkas flyer kecil (<1 MB) disimpan di memori agar Drive tidak dipanggil tiap kunjungan.
let flyerCache = null; // { fileId, buffer }
async function ambilFlyer(fileId) {
  if (flyerCache && flyerCache.fileId === fileId) return flyerCache.buffer;
  const resp = await getDrive().files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
  const buffer = Buffer.from(resp.data);
  flyerCache = { fileId, buffer };
  return buffer;
}

module.exports = {
  PRODI, DEFAULTS, BEASISWA, cariBeasiswa, rupiah,
  getPmbSettings, validasiInput, simpanPengaturan,
  simpanFlyer, pasangFlyer, copotFlyer, ambilFlyer, bersihkanCache
};
