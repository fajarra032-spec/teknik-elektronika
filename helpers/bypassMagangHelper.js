// helpers/bypassMagangHelper.js
// ============================================================================
// BYPASS ADMIN UNTUK ALUR MAGANG
//
// Admin bisa "membuka paksa" dua gerbang untuk SATU mahasiswa:
//   1. Pengajuan jadwal seminar (Penyelesaian Studi) - biasanya baru terbuka
//      kalau Magang 1-3 sudah selesai (nilai dikunci) dan 3 laporan di-ACC.
//   2. Upload Laporan Magang ke-1/2/3 - biasanya baru terbuka kalau nilai
//      magang periode itu sudah lengkap (Dosen Pembimbing + Pendamping
//      Lapangan) atau sudah dikunci ke KHS.
//
// Penyimpanan: koleksi `bypassMagang`, SATU dokumen per mahasiswa
// (id dokumen = id mahasiswa), jadi membacanya cukup 1 read tanpa index:
//   {
//     mahasiswaId, updatedAt,
//     seminar: { aktif, oleh, olehNama, at, alasan, dicabutOleh?, dicabutAt? },
//     laporan: { '1': {...sama...}, '2': {...}, '3': {...} }
//   }
//
// Matikan gerbang upload laporan sepenuhnya: env LAPORAN_GATE=off
// (gerbang seminar punya saklar sendiri: SEMINAR_GATE=off).
// ============================================================================

const { db } = require('../config/firebaseAdmin');
const { getNilaiMagang, hitungNilaiAkhirMagang } = require('./nilaiMagangHelper');

const KOLEKSI = 'bypassMagang';

function gateLaporanAktif() {
  return String(process.env.LAPORAN_GATE || '').toLowerCase() !== 'off';
}

function hanyaAktif(entri) {
  return entri && entri.aktif ? entri : null;
}

/**
 * Baca status bypass satu mahasiswa. Selalu mengembalikan struktur lengkap:
 *   { seminar: {...}|null, laporan: { 1: {...}|null, 2: ..., 3: ... } }
 * (entri yang sudah dicabut dianggap null).
 */
async function getBypassMagang(mahasiswaId) {
  const doc = await db.collection(KOLEKSI).doc(String(mahasiswaId)).get();
  const d = doc.exists ? doc.data() : {};
  const lap = d.laporan || {};
  return {
    seminar: hanyaAktif(d.seminar),
    laporan: {
      1: hanyaAktif(lap['1']),
      2: hanyaAktif(lap['2']),
      3: hanyaAktif(lap['3'])
    }
  };
}

function bangunEntri(aktif, admin, alasan) {
  const now = new Date().toISOString();
  const nama = (admin && (admin.nama || admin.email)) || 'Admin';
  if (aktif) {
    return {
      aktif: true,
      oleh: (admin && admin.id) || null,
      olehNama: nama,
      at: now,
      alasan: String(alasan || '').trim().slice(0, 300),
      dicabutOleh: null,
      dicabutAt: null
    };
  }
  return {
    aktif: false,
    dicabutOleh: (admin && admin.id) || null,
    dicabutOlehNama: nama,
    dicabutAt: now
  };
}

/** Aktifkan/cabut bypass pengajuan seminar untuk satu mahasiswa. */
async function setBypassSeminar(mahasiswaId, aktif, admin, alasan) {
  await db.collection(KOLEKSI).doc(String(mahasiswaId)).set({
    mahasiswaId: String(mahasiswaId),
    updatedAt: new Date().toISOString(),
    seminar: bangunEntri(aktif, admin, alasan)
  }, { merge: true });
}

/** Aktifkan/cabut bypass upload Laporan Magang ke-`ke` (1-3). */
async function setBypassLaporan(mahasiswaId, ke, aktif, admin, alasan) {
  const n = parseInt(ke, 10);
  if (![1, 2, 3].includes(n)) throw new Error('Nomor laporan tidak valid');
  await db.collection(KOLEKSI).doc(String(mahasiswaId)).set({
    mahasiswaId: String(mahasiswaId),
    updatedAt: new Date().toISOString(),
    laporan: { [String(n)]: bangunEntri(aktif, admin, alasan) }
  }, { merge: true });
}

/**
 * Apakah mahasiswa boleh MENGUNGGAH (pertama kali) Laporan Magang ke-`ke`?
 *
 * Boleh kalau salah satu:
 *   - bypass admin untuk laporan itu aktif, atau
 *   - periode Magang `ke` sudah 'completed' (nilai sudah dikunci ke KHS;
 *     ini juga menutup data lama yang nilainya tidak tercatat di nilaiMagang), atau
 *   - nilai magang periode itu LENGKAP: Penilaian Dosen Pembimbing (form baru
 *     atau format lama) DAN Penilaian Pendamping Lapangan sudah terisi.
 *
 * Periode yang belum dimulai selalu menolak (tidak ada pdkId/periodId untuk
 * disimpan di laporan), bypass pun tidak bisa mengakalinya.
 *
 * @param {string} mahasiswaId
 * @param {number} ke 1|2|3
 * @param {Object|null} periode - periode Magang `ke` (getPeriodePerNomor)
 * @param {Object} bypass - hasil getBypassMagang
 * @returns {Promise<{boleh: boolean, lewatBypass: boolean, kurang: string[], bypass?: Object}>}
 */
async function cekSyaratUploadLaporan(mahasiswaId, ke, periode, bypass) {
  if (!gateLaporanAktif()) return { boleh: true, lewatBypass: false, kurang: [] };

  if (!periode) {
    return { boleh: false, lewatBypass: false, kurang: [`Periode Magang ${ke} belum dimulai`] };
  }

  const byp = bypass && bypass.laporan && bypass.laporan[ke];
  if (byp) return { boleh: true, lewatBypass: true, kurang: [], bypass: byp };

  if (periode.status === 'completed') return { boleh: true, lewatBypass: false, kurang: [] };

  const nilai = await getNilaiMagang(mahasiswaId, periode.pdkId);
  const hasil = hitungNilaiAkhirMagang(nilai);
  if (hasil.nilaiAkhir !== null) return { boleh: true, lewatBypass: false, kurang: [] };

  return { boleh: false, lewatBypass: false, kurang: hasil.belumLengkap };
}

module.exports = {
  getBypassMagang,
  setBypassSeminar,
  setBypassLaporan,
  cekSyaratUploadLaporan,
  gateLaporanAktif
};
