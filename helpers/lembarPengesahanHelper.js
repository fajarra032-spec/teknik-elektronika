/**
 * helpers/lembarPengesahanHelper.js
 *
 * LEMBAR PENGESAHAN LAPORAN MAGANG - otomatis, bertanda tangan QR.
 *
 * Lembar baru bisa diterbitkan bila DUA syarat terpenuhi:
 *   1. Dosen Pembimbing (Dosen PA) sudah meng-ACC laporan
 *      (laporanMagang.status === 'approved', di-ACC oleh dosen, bukan admin).
 *   2. Nilai akhir magang periode itu sudah DIKUNCI oleh Kaprodi/admin
 *      (magangPeriod.status === 'completed' dan magangPeriod.nilai.angka terisi;
 *      keduanya diisi oleh kunciNilaiMagangKeGrades()).
 *
 * Tanda tangan = QR code (satu untuk Pembimbing, satu untuk Kaprodi). Setiap QR
 * mengarah ke /validasi?kode=... Halaman validasi mengecek ULANG syarat di atas
 * saat dipindai, jadi bila laporan ditarik (revisi) QR otomatis tidak berlaku.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { db } = require('../config/firebaseAdmin');
const { getPeriodePerNomor } = require('./laporanPdkHelper');
const { getPembimbingMahasiswa } = require('./pembimbingHelper');
const { KAPRODI, KOTA, PRODI } = require('./penyelesaianStudiHelper');

const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const SITUS = () => String(process.env.SITE_URL || 'https://elektronika.polidewa.ac.id').replace(/\/+$/, '');

/** Syarat 1: ACC oleh Dosen Pembimbing (bukan admin). Dokumen lama tanpa role dianggap dosen. */
function sudahAccPembimbing(laporan) {
  if (!laporan || laporan.status !== 'approved' || !laporan.approvedBy) return false;
  return String(laporan.approvedByRole || '').toLowerCase() !== 'admin';
}

/** Syarat 2: nilai akhir sudah dikunci Kaprodi/admin. */
function nilaiSudahDikunci(period) {
  if (!period || period.status !== 'completed' || !period.nilai) return false;
  const n = period.nilai.angka;
  return n !== null && n !== undefined && n !== '' && Number.isFinite(Number(n));
}

/** @returns {{boleh:boolean, kurang:string[]}} */
function cekSyarat(laporan, period) {
  const kurang = [];
  if (!laporan) kurang.push('Laporan belum diunggah');
  else if (!sudahAccPembimbing(laporan)) kurang.push('Laporan belum di-ACC Dosen Pembimbing');
  if (!nilaiSudahDikunci(period)) kurang.push('Nilai akhir magang belum dikunci Kaprodi');
  return { boleh: kurang.length === 0, kurang };
}

function tanggalPanjang(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  // Zona WITA (UTC+8), sama dengan wilayah Palopo
  const w = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${w.getUTCDate()} ${BULAN[w.getUTCMonth()]} ${w.getUTCFullYear()}`;
}

let kopCache;
function kopDataUri() {
  if (kopCache !== undefined) return kopCache;
  const dir = path.join(__dirname, '../templates/penyelesaian-studi');
  for (const [nama, mime] of [['kop-surat-permohonan.png', 'image/png'], ['kop-berita-acara.png', 'image/png'], ['kop-formulir.jpeg', 'image/jpeg']]) {
    const f = path.join(dir, nama);
    if (fs.existsSync(f)) return (kopCache = `data:${mime};base64,${fs.readFileSync(f).toString('base64')}`);
  }
  return (kopCache = '');
}

function kodeBaru() {
  return 'LP-' + crypto.randomBytes(5).toString('hex').toUpperCase();
}

/** Kode verifikasi dibuat sekali, lalu disimpan di dokumen laporan. */
async function pastikanKode(docRef, laporan) {
  if (laporan.kodePembimbing && laporan.kodeKaprodi) {
    return { kodePembimbing: laporan.kodePembimbing, kodeKaprodi: laporan.kodeKaprodi };
  }
  const kode = {
    kodePembimbing: laporan.kodePembimbing || kodeBaru(),
    kodeKaprodi: laporan.kodeKaprodi || kodeBaru()
  };
  await docRef.update({ ...kode, kodeDibuatAt: new Date().toISOString() });
  return kode;
}

function buatQr(kode) {
  return QRCode.toDataURL(`${SITUS()}/validasi?kode=${encodeURIComponent(kode)}`, {
    errorCorrectionLevel: 'M', margin: 1, width: 240
  });
}

/**
 * Siapkan seluruh data lembar pengesahan.
 * @returns {Promise<{boleh:boolean, kurang:string[], data?:Object}>}
 */
async function siapkanLembar(userId, ke) {
  const docRef = db.collection('laporanMagang').doc(`${userId}_${ke}`);
  const [doc, periodePerNomor] = await Promise.all([docRef.get(), getPeriodePerNomor(userId)]);
  const laporan = doc.exists ? doc.data() : null;
  const period = periodePerNomor[ke] || null;

  const syarat = cekSyarat(laporan, period);
  if (!syarat.boleh) return syarat;

  const [pembimbing, kode] = await Promise.all([
    getPembimbingMahasiswa(userId),
    pastikanKode(docRef, laporan)
  ]);
  const [qrPembimbing, qrKaprodi] = await Promise.all([buatQr(kode.kodePembimbing), buatQr(kode.kodeKaprodi)]);

  const perusahaan = period && period.perusahaan && period.perusahaan.nama ? String(period.perusahaan.nama).trim() : '';
  const tglNilai = period.nilai.dinilaiPada || period.completedAt || '';
  const tglAcc = laporan.approvedAt || '';
  const tglSah = [tglAcc, tglNilai].filter(Boolean).sort().pop() || new Date().toISOString();

  return {
    boleh: true,
    kurang: [],
    data: {
      ke,
      judul: laporan.judulPublik || laporan.judul || `Laporan Magang ${ke}`,
      nama: laporan.nama || '',
      nim: laporan.nim || '',
      prodi: PRODI,
      perusahaan,
      kota: KOTA,
      tanggal: tanggalPanjang(tglSah),
      tanggalAcc: tanggalPanjang(tglAcc),
      kop: kopDataUri(),
      pembimbing: {
        nama: laporan.pembimbing || (pembimbing && pembimbing.nama) || laporan.pembimbingNama || '-',
        nuptk: (pembimbing && pembimbing.nuptk) || '-',
        kode: kode.kodePembimbing,
        qr: qrPembimbing
      },
      kaprodi: { nama: KAPRODI.nama, nuptk: KAPRODI.nuptk, kode: kode.kodeKaprodi, qr: qrKaprodi },
      urlValidasi: `${SITUS()}/validasi`
    }
  };
}

/**
 * Untuk halaman /validasi: cari lembar lewat kode, lalu cek ulang syaratnya.
 * @returns {Promise<Object|null>} objek siap tampil, atau null bila kode tidak dikenal
 */
async function cariLembarByKode(kode) {
  let peran = 'Dosen Pembimbing';
  let snap = await db.collection('laporanMagang').where('kodePembimbing', '==', kode).limit(1).get();
  if (snap.empty) {
    peran = 'Ketua Program Studi';
    snap = await db.collection('laporanMagang').where('kodeKaprodi', '==', kode).limit(1).get();
  }
  if (snap.empty) return null;

  const d = snap.docs[0].data();
  const period = (await getPeriodePerNomor(d.userId))[d.laporanKe] || null;
  const { boleh } = cekSyarat(d, period);
  return {
    jenis: 'Lembar Pengesahan Laporan Magang',
    nama: d.nama || '-',
    jenisSurat: `Laporan Magang ${d.laporanKe} (tanda tangan ${peran})`,
    tanggal: d.approvedAt || d.updatedAt,
    status: boleh ? 'Sah' : 'Tidak berlaku (laporan ditarik untuk revisi atau nilai belum dikunci)'
  };
}

module.exports = { cekSyarat, sudahAccPembimbing, nilaiSudahDikunci, siapkanLembar, cariLembarByKode };
