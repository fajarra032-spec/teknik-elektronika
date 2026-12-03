/**
 * helpers/riwayatMahasiswaHelper.js
 * ============================================================================
 * STATUS WISUDA + RIWAYAT PERUBAHAN DATA MAHASISWA
 *
 * - Status wisuda: 'Belum Wisuda' | 'Sudah Wisuda' (+ tanggalWisuda). Data lama yang
 *   belum punya field ini dianggap 'Belum Wisuda' (tidak perlu migrasi).
 * - Riwayat: setiap perubahan data dicatat di subkoleksi users/{id}/riwayat
 *   (waktu ISO, nama admin, aksi, daftar field dari -> ke). Subkoleksi dipilih supaya
 *   query cukup orderBy('waktu') tanpa composite index.
 * - Pencatatan bersifat best-effort: kegagalan menulis riwayat TIDAK boleh
 *   menggagalkan perubahan data yang sebenarnya.
 * - Waktu tampil dalam WITA (Asia/Makassar), konsisten dengan modul lain.
 * ============================================================================
 */

const STATUS_WISUDA = ['Belum Wisuda', 'Sudah Wisuda'];
const TZ = 'Asia/Makassar';

// Field yang dipantau perubahannya (foto ditangani terpisah karena isinya URL)
const LABEL = {
  nim: 'NIM',
  nama: 'Nama',
  email: 'Email',
  noHp: 'No. HP',
  semester: 'Semester',
  statusMagang: 'Status Magang',
  statusMahasiswa: 'Status Mahasiswa',
  statusWisuda: 'Status Wisuda',
  tanggalWisuda: 'Tanggal Wisuda',
  kelas: 'Kelas',
  konsentrasi: 'Konsentrasi',
  agama: 'Agama',
  dosenPaNama: 'Dosen PA',
  tanggalYudisium: 'Tanggal Yudisium'
};

/** 'Sudah Wisuda' hanya bila tersimpan persis begitu; selain itu 'Belum Wisuda'. */
function wisudaEfektif(m) {
  return m && m.statusWisuda === 'Sudah Wisuda' ? 'Sudah Wisuda' : 'Belum Wisuda';
}

/** Terima 'sudah', 'sudah wisuda', 'ya', 'belum', ... (untuk impor CSV). null bila tak dikenali. */
function parseStatusWisuda(teks) {
  const t = String(teks || '').trim().toLowerCase();
  if (!t) return null;
  if (['sudah wisuda', 'sudah', 'wisuda', 'ya', 'y', '1', 'true'].includes(t)) return 'Sudah Wisuda';
  if (['belum wisuda', 'belum', 'tidak', 'tdk', 'n', '0', 'false'].includes(t)) return 'Belum Wisuda';
  return null;
}

/** Terima YYYY-MM-DD atau DD/MM/YYYY (atau DD-MM-YYYY); hasil YYYY-MM-DD, atau null bila tidak valid. */
function tanggalValid(teks) {
  const t = String(teks || '').trim();
  let y, m, d, mt;
  if ((mt = t.match(/^(\d{4})-(\d{2})-(\d{2})$/))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
  else if ((mt = t.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/))) { d = +mt[1]; m = +mt[2]; y = +mt[3]; }
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const normal = (v) => (v === undefined || v === null || v === '' ? null : String(v));

/**
 * Bandingkan data lama dengan data baru. Hanya field yang ADA di `baru` yang dibandingkan,
 * dan hanya yang benar-benar berbeda yang dikembalikan.
 * @returns {Array<{field:string,label:string,dari:string|null,ke:string|null}>}
 */
function bandingkan(lama, baru) {
  const hasil = [];
  for (const field of Object.keys(LABEL)) {
    if (!Object.prototype.hasOwnProperty.call(baru || {}, field)) continue;
    const dari = normal((lama || {})[field]);
    const ke = normal(baru[field]);
    if (dari !== ke) hasil.push({ field, label: LABEL[field], dari, ke });
  }
  return hasil;
}

/** Bentuk dokumen riwayat (dipakai juga untuk penulisan batch). */
function dokumen({ aksi, oleh, perubahan, catatan, waktu }) {
  return {
    waktu: waktu || new Date().toISOString(),
    oleh: oleh || 'Admin',
    aksi: aksi || 'ubah',
    perubahan: Array.isArray(perubahan) ? perubahan : [],
    catatan: catatan || null
  };
}

/** Catat satu entri riwayat. Tidak dicatat bila tidak ada perubahan dan tanpa catatan. */
async function catat(db, mahasiswaId, { aksi, oleh, perubahan, catatan }) {
  const ada = (Array.isArray(perubahan) && perubahan.length > 0) || !!catatan;
  if (!ada) return;
  try {
    await db.collection('users').doc(mahasiswaId).collection('riwayat').add(dokumen({ aksi, oleh, perubahan, catatan }));
  } catch (err) {
    console.error('[riwayatMahasiswa] gagal mencatat riwayat:', err.message);
  }
}

/** Riwayat terbaru lebih dulu. */
async function ambil(db, mahasiswaId, batas = 50) {
  try {
    const snap = await db.collection('users').doc(mahasiswaId).collection('riwayat').orderBy('waktu', 'desc').limit(batas).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.error('[riwayatMahasiswa] gagal membaca riwayat:', err.message);
    return [];
  }
}

/** Hapus seluruh riwayat satu mahasiswa (dipanggil saat mahasiswa dihapus, agar tidak ada data yatim). */
async function hapusSemua(db, mahasiswaId) {
  try {
    const ref = db.collection('users').doc(mahasiswaId).collection('riwayat');
    for (;;) {
      const snap = await ref.limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      if (snap.size < 400) break;
    }
  } catch (err) {
    console.error('[riwayatMahasiswa] gagal menghapus riwayat:', err.message);
  }
}

/** '03 Des 2026, 14.05 WITA' */
function formatWaktu(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const tgl = d.toLocaleDateString('id-ID', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' });
  const jam = d.toLocaleTimeString('id-ID', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  return `${tgl}, ${jam} WITA`;
}

/** '03 Des 2026' dari YYYY-MM-DD (tanggal murni, tanpa zona waktu). */
function formatTanggal(ymd) {
  const t = tanggalValid(ymd);
  if (!t) return '';
  const [y, m, d] = t.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('id-ID', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' });
}

module.exports = {
  STATUS_WISUDA, LABEL,
  wisudaEfektif, parseStatusWisuda, tanggalValid,
  bandingkan, dokumen, catat, ambil, hapusSemua,
  formatWaktu, formatTanggal
};
