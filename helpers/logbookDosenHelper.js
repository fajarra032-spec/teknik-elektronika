// helpers/logbookDosenHelper.js
// ============================================================================
// DATA CETAK "LOGBOOK DOSEN PEMBIMBING MAGANG" (satu lembar = satu bulan).
// Tidak ada input data baru. Isi kolom tanggal diambil dari:
//   1. `konsultasiLogbook` : persetujuan logbook mingguan (status 'approved')
//   2. `konsultasiPa`      : Lembar Konsultasi PA kategori 'Magang'
// Hanya catatan milik dosen yang mencetak. Hak akses dicek oleh rute.
// ============================================================================

const crypto = require('crypto');
const QRCode = require('qrcode');
const { db } = require('../config/firebaseAdmin');
const { getMahasiswaBimbinganPa } = require('./pembimbingHelper');
const { getKonsultasiByPeriod } = require('./konsultasiLogbookHelper');
const { getKonsultasiMahasiswa } = require('./konsultasiPaHelper');
const { ambilPeriodePerMahasiswa, hariIniWITA } = require('./periodeMagangHelper');
const { getSemesterForDate } = require('./academicHelper');

const MIN_BARIS = 8; // sama dengan jumlah baris pada format resmi
const KOLEKSI_VALIDASI = 'logbookDosenValidasi';
const SITUS = () => String(process.env.SITE_URL || 'https://elektronika.polidewa.ac.id').replace(/\/+$/, '');

const tgl = (t) => String(t || '').substring(0, 10);

function formatPanjang(t) {
  if (!t) return '';
  return new Date(t + 'T00:00:00Z').toLocaleDateString('id-ID',
    { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/**
 * @param {Object} dosen - req.dosen
 * @param {string} [bulan] - 'YYYY-MM' (default: bulan berjalan, WITA)
 * @param {boolean} [kosong] - true = format kosong untuk diisi manual
 */
async function buildLogbookDosenData(dosen, bulan, kosong) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(bulan || ''))) bulan = hariIniWITA().substring(0, 7);
  const [tahun, bln] = bulan.split('-').map(Number);
  const awalBulan = `${bulan}-01`;
  const akhirBulan = `${bulan}-${String(new Date(Date.UTC(tahun, bln, 0)).getUTCDate()).padStart(2, '0')}`;

  const dosenDoc = await db.collection('dosen').doc(dosen.id).get();
  const namaDosen = (dosenDoc.exists && dosenDoc.data().nama) || dosen.nama || '';

  const semester = getSemesterForDate(new Date(tahun, bln - 1, 15));
  const data = {
    title: `Logbook Dosen Pembimbing Magang - ${namaDosen} - ${bulan}`,
    namaDosen,
    labelBulan: new Date(Date.UTC(tahun, bln - 1, 1)).toLocaleDateString('id-ID',
      { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    semesterTahun: `${semester.semester} ${semester.tahunAwal}/${semester.tahunAkhir}`,
    periodeMulai: '',
    periodeSelesai: '',
    baris: [],
    minBaris: MIN_BARIS
  };
  if (kosong) return data;

  // Lembar terisi: jumlah baris = jumlah mahasiswa (minimal 1). Format kosong tetap 8 baris.
  data.minBaris = 1;

  const mahasiswaList = await getMahasiswaBimbinganPa(dosen.id);
  const periodePerMhs = await ambilPeriodePerMahasiswa(db, mahasiswaList.map((m) => m.id));
  const daftarMulai = [];
  const daftarSelesai = [];

  const hasil = await Promise.all(mahasiswaList.map(async (mhs) => {
    const periode = (periodePerMhs.get(mhs.id) || []).filter((p) => p.status !== 'cancelled');
    if (periode.length === 0) return null; // tidak pernah magang

    const berjalan = periode.filter((p) => p.tanggalMulai && tgl(p.tanggalMulai) <= akhirBulan &&
      (!p.tanggalSelesai || tgl(p.tanggalSelesai) >= awalBulan));

    const [mingguan, konsultasiPa] = await Promise.all([
      Promise.all(periode.map(async (p) => ({ p, map: await getKonsultasiByPeriod(p.id) }))),
      getKonsultasiMahasiswa(mhs.id)
    ]);

    const catatan = [];
    const periodeTerkait = new Set(berjalan);
    mingguan.forEach(({ p, map }) => {
      Object.values(map).forEach((k) => {
        const t = tgl(k.tanggalKonsultasi);
        if (k.status !== 'approved' || k.dosenId !== dosen.id || t < awalBulan || t > akhirBulan) return;
        periodeTerkait.add(p);
        catatan.push({ tanggal: t, teks: k.catatan || `Konsultasi logbook minggu ke-${k.mingguKe}` });
      });
    });
    konsultasiPa.forEach((k) => {
      const t = tgl(k.tanggal);
      if (k.kategori !== 'Magang' || k.dosenId !== dosen.id || t < awalBulan || t > akhirBulan) return;
      catatan.push({ tanggal: t, teks: k.topik || k.uraian || 'Konsultasi magang' });
    });

    if (berjalan.length === 0 && catatan.length === 0) return null;

    periodeTerkait.forEach((p) => {
      if (p.tanggalMulai) daftarMulai.push(tgl(p.tanggalMulai));
      if (p.tanggalSelesai) daftarSelesai.push(tgl(p.tanggalSelesai));
    });

    catatan.sort((a, b) => a.tanggal.localeCompare(b.tanggal));
    const isi = (dari, sampai) => catatan
      .filter((c) => { const h = Number(c.tanggal.substring(8, 10)); return h >= dari && h <= sampai; })
      .map((c) => ({ tanggal: `${c.tanggal.substring(8, 10)}/${c.tanggal.substring(5, 7)}`, teks: c.teks }));

    return {
      nama: mhs.nama || '',
      tempat: Array.from(new Set(Array.from(periodeTerkait)
        .map((p) => p.perusahaan && p.perusahaan.nama).filter(Boolean))).join(', '),
      paruh1: isi(1, 15),
      paruh2: isi(16, 31)
    };
  }));

  data.baris = hasil.filter(Boolean).sort((a, b) => a.nama.localeCompare(b.nama));
  data.periodeMulai = formatPanjang(daftarMulai.sort()[0]);
  data.periodeSelesai = formatPanjang(daftarSelesai.sort().pop());
  return data;
}

/**
 * Terbitkan kode validasi + QR untuk satu cetakan. Kode dihitung dari ISI lembar:
 * isi sama -> kode sama (tidak menumpuk dokumen), isi berubah -> kode baru.
 */
async function terbitkanValidasi(dosenId, data) {
  const isi = JSON.stringify([dosenId, data.namaDosen, data.labelBulan, data.periodeMulai, data.periodeSelesai, data.baris]);
  const kode = 'LD-' + crypto.createHash('sha256').update(isi + (process.env.SECRET_KEY || 'polidewa'))
    .digest('hex').substring(0, 10).toUpperCase();

  const ref = db.collection(KOLEKSI_VALIDASI).doc(kode);
  if (!(await ref.get()).exists) {
    await ref.set({
      dosenId,
      dosenNama: data.namaDosen,
      labelBulan: data.labelBulan,
      jumlahMahasiswa: data.baris.length,
      jumlahCatatan: data.baris.reduce((n, b) => n + b.paruh1.length + b.paruh2.length, 0),
      createdAt: new Date().toISOString()
    });
  }
  const url = `${SITUS()}/validasi?kode=${kode}`;
  const qr = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 240 });
  return { kode, qr, urlValidasi: `${SITUS()}/validasi` };
}

/** Untuk halaman /validasi. */
async function cariLogbookDosenByKode(kode) {
  const doc = await db.collection(KOLEKSI_VALIDASI).doc(kode).get();
  if (!doc.exists) return null;
  const d = doc.data();
  return {
    jenis: 'Logbook Dosen Pembimbing Magang',
    nama: d.dosenNama || '-',
    jenisSurat: `${d.labelBulan}: ${d.jumlahMahasiswa} mahasiswa, ${d.jumlahCatatan} catatan konsultasi`,
    tanggal: d.createdAt,
    status: 'Diterbitkan oleh sistem'
  };
}

/**
 * Lembar SEMUA dosen pembimbing untuk satu bulan (pengelola magang).
 * Dosen tanpa mahasiswa magang / konsultasi pada bulan itu dilewati.
 */
async function buildLogbookSemuaDosen(bulan) {
  const periodeSnap = await db.collection('magangPeriod').get();
  const ids = Array.from(new Set(periodeSnap.docs
    .map((d) => d.data()).filter((p) => p.status !== 'cancelled' && p.mahasiswaId)
    .map((p) => p.mahasiswaId)));
  if (ids.length === 0) return [];
  const users = await db.getAll(...ids.map((id) => db.collection('users').doc(id)));
  const dosenIds = Array.from(new Set(users
    .map((u) => (u.exists ? u.data().dosenPaId : null)).filter(Boolean)));

  const lembar = [];
  // Berurutan agar tidak membanjiri Firestore
  for (const id of dosenIds) {
    const data = await buildLogbookDosenData({ id }, bulan);
    if (data.baris.length) lembar.push({ dosenId: id, ...data });
  }
  return lembar.sort((a, b) => a.namaDosen.localeCompare(b.namaDosen, 'id'));
}

module.exports = { buildLogbookSemuaDosen, buildLogbookDosenData, terbitkanValidasi, cariLogbookDosenByKode };
