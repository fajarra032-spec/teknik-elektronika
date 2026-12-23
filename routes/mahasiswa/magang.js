/**
 * routes/mahasiswa/magang.js
 * Modul ELK‑Magang: logbook, permohonan seminar, upload laporan akhir (3 laporan)
 * Terintegrasi dengan folder Data WEB (ID: 17Z02_5zOImG1GYfi_5gvWL97-p6dW5t0)
 * Dilengkapi kompresi gambar (sharp) dan penyimpanan fileId.
 *
 * REVISI:
 * - Pembimbing magang = Dosen PA mahasiswa (hanya satu; Pembimbing 1 & 2 ditiadakan)
 * - Mahasiswa tidak bisa memilih pembimbing sendiri (mengikuti Dosen PA)
 * - Logbook & laporan menyimpan Dosen PA sebagai pembimbing
 * - FITUR: PDK 1,2,3 dengan periode magang fleksibel
 * - FITUR: Arsip logbook untuk PDK yang sudah selesai
 * - FITUR: Ulasan perusahaan setelah magang selesai
 *
 * REVISI TAMBAHAN (penyesuaian cetak logbook dengan Panduan Magang Polidewa 2026):
 * - Cetak logbook kini menampilkan Prodi & Semester
 * - Entri logbook dikelompokkan per "Minggu Ke" & "Bulan Ke" sesuai format resmi (Lampiran 2)
 * - Menambahkan pengambilan data "Masukan/Saran Pendamping Lapangan" & "Masukan/Saran Dosen Pembimbing"
 *   dari koleksi baru `masukanLogbook` (diisi via web oleh dosen pembimbing / pendamping lapangan,
 *   lihat routes/pembimbing/logbookMasukan.js dan routes/public/pendampingMasukan.js)
 * - Menambahkan kode validasi unik pada cetakan logbook
 */

const express = require('express');
const router = express.Router();
const { verifyToken } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');
const { getPembimbingMahasiswa: getPembimbingDosenPa } = require('../../helpers/pembimbingHelper');
const { getKonsultasiByPeriod, mingguDisetujui, normalisasiNoWa } = require('../../helpers/konsultasiLogbookHelper');
const { getNamaPerusahaanMagang, formatJudulLaporan, buildJudulLaporan, namaFileDariJudul } = require('../../helpers/laporanJudulHelper');
const { getPeriodePerNomor } = require('../../helpers/laporanPdkHelper');
const { getBypassMagang, cekSyaratUploadLaporan } = require('../../helpers/bypassMagangHelper');
const { hariIniWITA, pilihPeriodeDefault, rentangLogbookPeriode, terapkanRentang, dalamRentang, ambilPeriodePerMahasiswa, statistikLogbookPeriode } = require('../../helpers/periodeMagangHelper');
const { logbookHariIniTerisi } = require('../../helpers/logbookNotifHelper');
const magangNotif = require('../../helpers/magangNotifHelper');
const { cekSyarat: cekSyaratPengesahan, siapkanLembar } = require('../../helpers/lembarPengesahanHelper');
const {
  calculateProgress,
  groupLogbookByMinggu,
  groupKehadiranByBulan,
  getMasukanByPeriod,
  extractTahunAjaran,
  generateKodeValidasi,
  JAM_MASUK_DEFAULT,
  buildLogbookPrintData,
  getRentangMinggu,
  getMingguBulanKe,
  todayWITA
} = require('../../helpers/logbookPrintHelper');
const drive = require('../../config/googleDrive');
const { Readable } = require('stream');
const multer = require('multer');
const sharp = require('sharp');
const { hashFoto, sudahAda, catatHash, hapusHash } = require('../../helpers/fotoDuplikatHelper');
const crypto = require('crypto'); // <-- Tambahkan ini
const { getCurrentAcademicSemester } = require('../../helpers/academicHelper');
const { tampilkanCetakLogbook } = require('../../helpers/logbookPdfHelper');
const { paginate } = require('../../helpers/pagination');
const { logbookSemesterCache } = require('../../helpers/cache');
const { admin } = require('../../config/firebaseAdmin');
const LOGBOOK_PAGE_SIZE = 10;
const {
  getMagangPeriodsByMahasiswa: getMagangPeriodsByMahasiswaModel,
  getCompletedMagangPeriods: getCompletedMagangPeriodsModel,
  getMagangPeriodById: getMagangPeriodByIdModel
} = require('../../models/magangPeriodModel');

const upload = multer({ storage: multer.memoryStorage() });

/** Caption foto (multipart: field `captions` berulang) -> array sepanjang n, maks 200 huruf. */
function normalisasiCaption(raw, n) {
  const arr = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
  return Array.from({ length: n }, (_, i) => String(arr[i] || '').trim().substring(0, 200));
}

// ============================================================================
// KONSTANTA FOLDER UTAMA (Data WEB)
// ============================================================================
const DATA_WEB_FOLDER_ID = '17Z02_5zOImG1GYfi_5gvWL97-p6dW5t0';

router.use(verifyToken);

// ============================================================================
// FUNGSI BANTU UMUM
// ============================================================================

async function getOrCreateSubFolder(parentId, name) {
  const query = await drive.files.list({
    q: `'${parentId}' in parents and name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id)',
  });
  if (query.data.files.length > 0) {
    return query.data.files[0].id;
  } else {
    const folder = await drive.files.create({
      resource: { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
      fields: 'id',
    });
    return folder.data.id;
  }
}

function getAngkatanFromNim(nim) {
  if (!nim || nim.length < 2) return new Date().getFullYear().toString();
  if (nim.length >= 4 && !isNaN(parseInt(nim.substring(0,4)))) {
    return nim.substring(0,4);
  }
  return '20' + nim.substring(0,2);
}


// ============================================================================
// FUNGSI BANTU PEMBIMBING
// ============================================================================

/**
 * Pembimbing magang = Dosen PA mahasiswa (users.dosenPaId).
 * Mengembalikan { pembimbing: {id, nama, nuptk} } atau null kalau belum punya Dosen PA.
 * (Pembimbing 1 & 2 ditiadakan.)
 */
async function getPembimbingMahasiswa(mahasiswaId) {
  const pembimbing = await getPembimbingDosenPa(mahasiswaId);
  if (!pembimbing) return null;
  return { pembimbing };
}

// ============================================================================
// FUNGSI BANTU KHUSUS LOGBOOK
// ============================================================================

async function getDokumentasiMagangFolder(nim, nama, semesterLabel) {
  const tahunAjaran = extractTahunAjaran(semesterLabel);
  const angkatan = getAngkatanFromNim(nim);
  const sanitizedNama = nama.replace(/[^a-zA-Z0-9]/g, '_');
  const folderMahasiswa = `${nim}_${sanitizedNama}`;

  const parent = await getOrCreateSubFolder(DATA_WEB_FOLDER_ID, 'Dokumentasi Magang Mahasiswa');
  const tahunFolder = await getOrCreateSubFolder(parent, tahunAjaran);
  const angkatanFolder = await getOrCreateSubFolder(tahunFolder, angkatan);
  const mahasiswaFolder = await getOrCreateSubFolder(angkatanFolder, folderMahasiswa);
  return mahasiswaFolder;
}

async function getLaporanMagangFolder(nim, nama, semesterLabel) {
  const tahunAjaran = extractTahunAjaran(semesterLabel);
  const angkatan = getAngkatanFromNim(nim);
  const sanitizedNama = nama.replace(/[^a-zA-Z0-9]/g, '_');
  const folderMahasiswa = `${nim}_${sanitizedNama}`;

  const parent = await getOrCreateSubFolder(DATA_WEB_FOLDER_ID, 'Laporan Magang');
  const tahunFolder = await getOrCreateSubFolder(parent, tahunAjaran);
  const angkatanFolder = await getOrCreateSubFolder(tahunFolder, angkatan);
  const mahasiswaFolder = await getOrCreateSubFolder(angkatanFolder, folderMahasiswa);
  return mahasiswaFolder;
}

// ============================================================================
// FUNGSI BANTU PDK (KRS)
// ============================================================================

async function getActivePdkList(userId) {
  try {
    const enrollmentSnapshot = await db.collection('enrollment')
      .where('userId', '==', userId)
      .where('status', '==', 'active')
      .get();

    // ✅ OPTIMISASI KUOTA: ambil semua dokumen mataKuliah SEKALIGUS lewat
    // db.getAll(), bukan satu per satu di dalam loop.
    const enrollments = enrollmentSnapshot.docs.map(doc => doc.data());
    const pdkList = [];
    if (enrollments.length > 0) {
      const mkDocs = await db.getAll(...enrollments.map(e => db.collection('mataKuliah').doc(e.mkId)));
      mkDocs.forEach((mkDoc, i) => {
        if (mkDoc.exists && mkDoc.data().isPDK === true) {
          pdkList.push({
            id: mkDoc.id,
            kodeMK: mkDoc.data().kode,
            namaMK: mkDoc.data().nama,
            semester: enrollments[i].semester,
            tahunAjaran: enrollments[i].tahunAjaran
          });
        }
      });
    }

    pdkList.sort((a, b) => a.kodeMK.localeCompare(b.kodeMK));
    return pdkList;

  } catch (error) {
    console.error('Error getActivePdkList:', error);
    return [];
  }
}

async function getActivePdkWithPeriod(userId) {
  try {
    const snapshot = await db.collection('magangPeriod')
      .where('mahasiswaId', '==', userId)
      .where('status', '==', 'active')
      .get();

    const activePeriods = [];
    const today = new Date().toISOString().split('T')[0];

    for (const doc of snapshot.docs) {
      const period = doc.data();
      let isInPeriod = true;
      if (period.tanggalMulai && today < period.tanggalMulai) isInPeriod = false;
      if (period.tanggalSelesai && today > period.tanggalSelesai) isInPeriod = false;

      if (isInPeriod) {
        activePeriods.push({ id: doc.id, ...period });
      }
    }

    return activePeriods;
  } catch (error) {
    console.error('Error getActivePdkWithPeriod:', error);
    return [];
  }
}

async function canSubmitLogbook(mahasiswaId, pdkId) {
  try {
    const snapshot = await db.collection('magangPeriod')
      .where('mahasiswaId', '==', mahasiswaId)
      .where('pdkId', '==', pdkId)
      .where('status', '==', 'active')
      .limit(1)
      .get();

    if (snapshot.empty) {
      return { can: false, reason: 'Periode magang belum dimulai', period: null };
    }

    const period = snapshot.docs[0].data();
    const today = new Date().toISOString().split('T')[0];

    if (period.tanggalMulai && today < period.tanggalMulai) {
      return { can: false, reason: `Periode magang dimulai pada ${period.tanggalMulai}`, period };
    }

    if (period.tanggalSelesai && today > period.tanggalSelesai) {
      return { can: false, reason: `Periode magang telah berakhir pada ${period.tanggalSelesai}`, period };
    }

    return { can: true, reason: '', period };
  } catch (error) {
    return { can: false, reason: 'Terjadi kesalahan', period: null };
  }
}

async function getMagangProgress(userId, pdkId) {
  try {
    const snapshot = await db.collection('logbookMagang')
      .where('userId', '==', userId)
      .where('pdkId', '==', pdkId)
      .get();

    const total = snapshot.size;
    const approved = snapshot.docs.filter(d => d.data().status === 'approved').length;

    return {
      total,
      approved,
      percentage: total > 0 ? Math.round((approved / total) * 100) : 0
    };
  } catch (error) {
    return { total: 0, approved: 0, percentage: 0 };
  }
}

// Wrapper tipis di atas models/magangPeriodModel.js - dipertahankan di sini
// (bukan panggil model langsung di tiap pemanggil) supaya perilaku lama
// "kembalikan [] / null saat error" tetap sama, tanpa duplikasi query.
async function getMagangPeriodsByMahasiswa(mahasiswaId) {
  try {
    return await getMagangPeriodsByMahasiswaModel(mahasiswaId);
  } catch (error) {
    return [];
  }
}

async function getCompletedMagangPeriods(mahasiswaId) {
  try {
    return await getCompletedMagangPeriodsModel(mahasiswaId);
  } catch (error) {
    return [];
  }
}

async function getMagangPeriodById(periodId) {
  try {
    return await getMagangPeriodByIdModel(periodId);
  } catch (error) {
    return null;
  }
}

// ============================================================================
// HALAMAN UTAMA MAGANG
// ============================================================================

router.get('/', async (req, res) => {
  try {
    const userId = req.user.id;
    const pembimbing = await getPembimbingMahasiswa(userId);

    const allPeriods = await getMagangPeriodsByMahasiswa(userId);

    let activePeriod = null;
    const completedPeriods = [];
    const upcomingPeriods = [];

    // Periode 'active' yang tanggalSelesai-nya sudah lewat / bukan yang sedang berjalan
    // tidak lagi jadi periode aktif: masuk arsip (logbook-nya tetap tersimpan & terbaca).
    const periodeTerpilih = pilihPeriodeDefault(allPeriods.filter(p => p.status === 'active'), hariIniWITA());

    for (const period of allPeriods) {
      if (period.status === 'active' && periodeTerpilih && period.id !== periodeTerpilih.id) {
        completedPeriods.push(period);
        continue;
      }
      if (period.status === 'active') {
        // ✅ OPTIMISASI KUOTA: cuma butuh JUMLAH-nya, bukan isi dokumennya -
        // pakai count() aggregation, bukan .get().size (yang membaca semua
        // dokumen logbook periode ini).
        let totalLogbook;
        try {
          const countSnap = await terapkanRentang(db.collection('logbookMagang')
            .where('userId', '==', userId)
            .where('pdkId', '==', period.pdkId), rentangLogbookPeriode(period, allPeriods))
            .count().get();
          totalLogbook = countSnap.data().count;
        } catch (err) {
          const logbookSnapshot = await terapkanRentang(db.collection('logbookMagang')
            .where('userId', '==', userId)
            .where('pdkId', '==', period.pdkId), rentangLogbookPeriode(period, allPeriods))
            .get();
          totalLogbook = logbookSnapshot.size;
        }

        const progress = calculateProgress(
          totalLogbook,
          period.tanggalMulai,
          period.tanggalSelesai,
          120
        );

        activePeriod = { ...period, progress };
      } else if (period.status === 'completed') {
        completedPeriods.push(period);
      } else if (period.status === 'locked') {
        upcomingPeriods.push(period);
      }
    }

    let availablePdks = [];
    if (!activePeriod) {
      availablePdks = await getActivePdkList(userId);
    }

    // Status konsultasi & persetujuan logbook per minggu (periode aktif)
    let mingguStatus = [];
    if (activePeriod && activePeriod.tanggalMulai) {
      try {
        const [snap, konsMap] = await Promise.all([
          terapkanRentang(db.collection('logbookMagang')
            .where('userId', '==', userId)
            .where('pdkId', '==', activePeriod.pdkId), rentangLogbookPeriode(activePeriod, allPeriods))
            .orderBy('tanggal', 'asc')
            .get(),
          getKonsultasiByPeriod(activePeriod.id)
        ]);
        const logs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        const grup = groupLogbookByMinggu(logs, activePeriod.tanggalMulai);
        const rentang = getRentangMinggu({ tanggalMulai: activePeriod.tanggalMulai, tanggalSelesai: activePeriod.tanggalSelesai });
        const sampai = Math.max(rentang.mingguSekarang || 1, grup.reduce((m, g) => Math.max(m, g.mingguKe), 0));
        const mulaiMs = new Date(activePeriod.tanggalMulai + 'T00:00:00Z').getTime();
        for (let n = sampai; n >= 1; n--) {
          const g = grup.find(x => x.mingguKe === n);
          const k = konsMap[n] || null;
          const entries = g ? g.entries : [];
          mingguStatus.push({
            mingguKe: n,
            awal: new Date(mulaiMs + (n - 1) * 7 * 86400000).toISOString().substring(0, 10),
            akhir: new Date(mulaiMs + ((n - 1) * 7 + 6) * 86400000).toISOString().substring(0, 10),
            jumlahEntri: entries.length,
            totalJam: g ? g.totalDurasi : 0,
            disetujui: mingguDisetujui(k, entries),
            catatan: k && k.status === 'approved' ? (k.catatan || '') : '',
            tanggalKonsultasi: k && k.status === 'approved' ? (k.tanggalKonsultasi || '') : '',
            pekanIni: n === rentang.mingguSekarang
          });
        }
      } catch (err) {
        console.error('Error status konsultasi mingguan:', err);
        mingguStatus = [];
      }
    }
    const dosenWaLink = pembimbing && pembimbing.kontak ? normalisasiNoWa(pembimbing.kontak) : '';

    res.render('mahasiswa/magang/index', {
      title: 'ELK-Magang',
      user: req.user,
      pembimbing,
      mingguStatus,
      dosenWaLink,
      activePeriod,
      completedPeriods,
      upcomingPeriods,
      availablePdks
    });
  } catch (error) {
    console.error('Error:', error);
    res.render('mahasiswa/magang/index', {
      title: 'ELK-Magang',
      user: req.user,
      pembimbing: null,
      activePeriod: null,
      completedPeriods: [],
      upcomingPeriods: [],
      availablePdks: []
    });
  }
});

// ============================================================================
// LOGBOOK
// ============================================================================

/**
 * GET /mahasiswa/magang/logbook/:id
 * API JSON - dipakai tombol Edit di views/mahasiswa/magang/logbook.ejs
 * (fungsi editLogbook()) untuk mengisi modal edit. SEBELUM INI RUTE INI
 * TIDAK ADA SAMA SEKALI - tombol Edit selalu gagal fetch (dapat halaman
 * 404, bukan JSON), makanya klik Edit tidak pernah berhasil.
 * Diletakkan SEBELUM '/logbook' (list) di kode ini tidak masalah - Express
 * mencocokkan berdasarkan jumlah/isi segmen path, '/logbook/:id' dan
 * '/logbook' beda pola, tidak akan saling menimpa.
 */
router.get('/logbook/:id', async (req, res) => {
  try {
    const doc = await db.collection('logbookMagang').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Logbook tidak ditemukan' });
    const data = doc.data();
    if (data.userId !== req.user.id) return res.status(403).json({ error: 'Akses ditolak' });

    res.json({
      id: doc.id,
      tanggal: data.tanggal || '',
      semester: data.semester || '',
      kegiatan: data.kegiatan || '',
      lokasi: data.lokasi || '',
      durasi: data.durasi || '',
      hasil: data.hasil || '',
      status: data.status || 'pending'
    });
  } catch (error) {
    console.error('Error ambil data logbook (JSON):', error);
    res.status(500).json({ error: 'Gagal memuat data logbook' });
  }
});

router.get('/logbook', async (req, res) => {
  try {
    const userId = req.user.id;
    const { periodId } = req.query;

    const pembimbing = await getPembimbingMahasiswa(userId);

    const allPeriods = await getMagangPeriodsByMahasiswa(userId);

    let selectedPeriod = null;
    let canSubmit = false;
    let submitReason = '';

    if (periodId) {
      selectedPeriod = allPeriods.find(p => p.id === periodId);
      if (selectedPeriod) {
        const submitStatus = await canSubmitLogbook(userId, selectedPeriod.pdkId);
        canSubmit = submitStatus.can;
        submitReason = submitStatus.reason;
      }
    } else if (allPeriods.length > 0) {
      selectedPeriod = pilihPeriodeDefault(allPeriods, hariIniWITA());
      if (selectedPeriod && selectedPeriod.status === 'active') {
        const submitStatus = await canSubmitLogbook(userId, selectedPeriod.pdkId);
        canSubmit = submitStatus.can;
        submitReason = submitStatus.reason;
      }
    }

    // ✅ OPTIMISASI KUOTA: cuma butuh jumlahnya lewat count() aggregation -
    // dipakai baik untuk progress maupun badge "X total" di paginasi,
    // supaya tidak perlu baca ulang semua dokumen logbook.
    let totalLogbook = 0;
    // Batas tanggal periode (hanya aktif bila PDK yang sama dimulai >1 kali) -
    // supaya logbook Magang sebelumnya tidak ikut terhitung/tampil.
    const rentangLogbook = selectedPeriod ? rentangLogbookPeriode(selectedPeriod, allPeriods) : { awal: null, akhir: null };
    if (selectedPeriod) {
      try {
        const countSnap = await terapkanRentang(db.collection('logbookMagang')
          .where('userId', '==', userId)
          .where('pdkId', '==', selectedPeriod.pdkId), rentangLogbook)
          .count().get();
        totalLogbook = countSnap.data().count;
      } catch (err) {
        const logbookSnapshotAll = await terapkanRentang(db.collection('logbookMagang')
          .where('userId', '==', userId)
          .where('pdkId', '==', selectedPeriod.pdkId), rentangLogbook)
          .get();
        totalLogbook = logbookSnapshotAll.size;
      }
    }

    // ✅ OPTIMISASI KUOTA: secara default HANYA memuat logbook PEKAN INI
    // (rentang 7 hari dari tanggal mulai periode - sama dengan lembar cetak).
    // Satu query berbatas rentang tanggal + limit, memakai indeks yang sama
    // dengan query lama (userId, pdkId, tanggal desc), jadi tidak butuh indeks baru.
    // Riwayat lengkap tetap bisa dibuka lewat ?semua=1 (10 per halaman, cursor)
    // atau ?all=1 (semua, mis. sebelum cetak) - hanya saat diminta.
    let logbook = [];
    let pageInfo = null;
    let minggu = null;
    const showAll = req.query.all === '1';
    const modeRiwayat = showAll || req.query.semua === '1' || !!req.query.after || !!req.query.trail;

    if (selectedPeriod && !modeRiwayat) {
      minggu = getRentangMinggu({
        tanggalMulai: selectedPeriod.tanggalMulai,
        tanggalSelesai: selectedPeriod.tanggalSelesai,
        mingguKe: req.query.minggu
      });

      const snap = await db.collection('logbookMagang')
        .where('userId', '==', userId)
        .where('pdkId', '==', selectedPeriod.pdkId)
        .where('tanggal', '>=', minggu.awal)
        .where('tanggal', '<=', minggu.akhir)
        .orderBy('tanggal', 'desc')
        .limit(50)
        .get();
      logbook = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } else if (selectedPeriod) {
      const baseQuery = terapkanRentang(db.collection('logbookMagang')
        .where('userId', '==', userId)
        .where('pdkId', '==', selectedPeriod.pdkId), rentangLogbook)
        .orderBy('tanggal', 'desc')
        .orderBy(admin.firestore.FieldPath.documentId(), 'desc');

      if (showAll) {
        const snap = await baseQuery.get();
        logbook = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      } else {
        const result = await paginate(baseQuery, {
          pageSize: LOGBOOK_PAGE_SIZE,
          afterParam: req.query.after || '',
          trailParam: req.query.trail || '',
          cursorFromDoc: (doc) => [doc.get('tanggal'), doc.id]
        });
        logbook = result.docs.map(doc => ({ id: doc.id, ...doc.data() }));

        const buildUrl = (params) => {
          const usp = new URLSearchParams({ periodId: selectedPeriod.id, semua: '1', ...params });
          return `/mahasiswa/magang/logbook?${usp.toString()}`;
        };
        pageInfo = {
          hasPrev: result.hasPrev,
          hasNext: result.hasNext,
          prevUrl: result.hasPrev ? buildUrl(result.prevAfter ? { after: result.prevAfter, trail: result.prevTrail } : { trail: result.prevTrail }) : null,
          nextUrl: result.hasNext ? buildUrl({ after: result.nextAfter, trail: result.nextTrail }) : null,
          allUrl: buildUrl({ all: '1' }),
          count: logbook.length,
          total: totalLogbook
        };
      }
    }

    // Ringkasan kecil untuk header pekan (dihitung dari data yang SUDAH dimuat, tanpa query tambahan)
    const totalJamMinggu = logbook.reduce((sum, it) => sum + (parseFloat(it.durasi) || 0), 0);
    const tanggalTerisi = logbook.map(it => it.tanggal);

    const progress = selectedPeriod ? calculateProgress(
      totalLogbook,
      selectedPeriod.tanggalMulai,
      selectedPeriod.tanggalSelesai,
      120
    ) : null;

    res.render('mahasiswa/magang/logbook', {
      title: 'Logbook Magang',
      user: req.user,
      pembimbing,
      pdkList: allPeriods,
      selectedPeriod,
      selectedPeriodId: selectedPeriod ? selectedPeriod.id : null,
      logbook,
      canSubmit,
      submitReason,
      progress,
      pageInfo,
      showAll,
      modeRiwayat,
      minggu,
      totalJamMinggu,
      tanggalTerisi,
      totalLogbook,
      hariIni: todayWITA(),
      pageListUrl: selectedPeriod ? `/mahasiswa/magang/logbook?periodId=${selectedPeriod.id}&semua=1` : '/mahasiswa/magang/logbook'
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat logbook' });
  }
});

// ============================================================================
// TAMBAH LOGBOOK
// ============================================================================

router.post('/logbook', upload.array('images', 5), async (req, res) => {
  try {
    const { tanggal, semester, periodId } = req.body;
    const kegiatan = (req.body.kegiatan || '').trim();
    const hasil = (req.body.hasil || '').trim();
    const lokasi = (req.body.lokasi || '').trim();
    const durasi = req.body.durasi;
    const files = req.files || [];

    if (!tanggal || !kegiatan || !semester || !periodId) {
      return res.status(400).send('Data tidak lengkap. Periode magang wajib dipilih.');
    }
    if (!hasil) {
      return res.status(400).send('Hasil pekerjaan wajib diisi.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
      return res.status(400).send('Format tanggal tidak valid.');
    }
    if (tanggal > todayWITA()) {
      return res.status(400).send('Tanggal kegiatan tidak boleh melewati hari ini.');
    }
    if (durasi !== undefined && durasi !== '' && !(parseFloat(durasi) >= 0 && parseFloat(durasi) <= 24)) {
      return res.status(400).send('Durasi harus antara 0 sampai 24 jam.');
    }

    const period = await getMagangPeriodById(periodId);
    if (!period) {
      return res.status(404).send('Periode magang tidak ditemukan');
    }
    if (period.mahasiswaId !== req.user.id) {
      return res.status(403).send('Akses ditolak');
    }
    if (period.status !== 'active') {
      return res.status(400).send('Periode magang tidak aktif');
    }
    // Tanggal kegiatan harus berada di dalam periode magang ini (tidak boleh
    // mengisi untuk tanggal milik Magang lain / di luar periode).
    if (period.tanggalMulai && tanggal < period.tanggalMulai) {
      return res.status(400).send(`Tanggal kegiatan sebelum periode magang dimulai (${period.tanggalMulai}).`);
    }
    if (period.tanggalSelesai && tanggal > period.tanggalSelesai) {
      return res.status(400).send(`Tanggal kegiatan melewati akhir periode magang (${period.tanggalSelesai}).`);
    }

    const submitStatus = await canSubmitLogbook(req.user.id, period.pdkId);
    if (!submitStatus.can) {
      return res.status(400).send(submitStatus.reason);
    }

    const pembimbing = await getPembimbingMahasiswa(req.user.id);
    if (!pembimbing) {
      return res.status(400).send('Anda belum memiliki Dosen PA (dosen pembimbing). Hubungi admin untuk penetapan Dosen PA.');
    }

    const nim = req.user.nim;
    const nama = req.user.nama;
    const folderId = await getDokumentasiMagangFolder(nim, nama, semester);

    const imageUrls = [];
    const imageFileIds = [];
    const imageHashes = [];
    const imageCaptions = [];
    const captionsMasuk = normalisasiCaption(req.body.captions, files.length);
    const hashBatch = new Set();
    let jumlahDuplikat = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];

      // Foto yang sama (di kiriman ini maupun yang pernah diunggah) dilewati
      let hash = null;
      try { hash = await hashFoto(file.buffer); } catch (e) { console.warn('Hash foto gagal:', e.message); }
      if (hash) {
        if (hashBatch.has(hash) || await sudahAda(req.user.id, hash)) { jumlahDuplikat++; continue; }
        hashBatch.add(hash);
      }

      const compressedBuffer = await sharp(file.buffer)
        .resize({ width: 800, withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();

      const fileName = `${nim}_${Date.now()}_${file.originalname.replace(/[^a-zA-Z0-9.]/g, '_')}`;
      const fileMetadata = { name: fileName, parents: [folderId] };
      const media = { mimeType: 'image/jpeg', body: Readable.from(compressedBuffer) };
      const response = await drive.files.create({ resource: fileMetadata, media, fields: 'id' });

      await drive.permissions.create({
        fileId: response.data.id,
        requestBody: { role: 'reader', type: 'anyone' }
      });

      imageUrls.push(`https://drive.google.com/uc?export=view&id=${response.data.id}`);
      imageFileIds.push(response.data.id);
      imageHashes.push(hash || '');
      imageCaptions.push(captionsMasuk[i]);
    }

    const entriRef = await db.collection('logbookMagang').add({
      userId: req.user.id,
      tanggal,
      kegiatan,
      hasil,
      lokasi,
      durasi: durasi || '',
      folderId,
      periodId: period.id,
      pdkId: period.pdkId,
      pdkKode: period.pdkKode,
      pdkNama: period.pdkNama,
      semester,
      imageUrls,
      imageFileIds,
      imageHashes,
      imageCaptions,
      status: 'pending',
      createdAt: new Date().toISOString(),
      pembimbingId: pembimbing.pembimbing.id,
      pembimbingNama: pembimbing.pembimbing.nama
    });
    await catatHash(req.user.id, entriRef.id, imageHashes.map((h, i) => h && ({ hash: h, fileId: imageFileIds[i] })).filter(Boolean));

    logbookSemesterCache.delete(req.user.id); // logbook baru -> cache daftar semester (dosen) bisa basi

    // Arahkan ke minggu tempat entri ini berada, supaya langsung terlihat
    const { mingguKe } = getMingguBulanKe(period.tanggalMulai, tanggal);
    logbookHariIniTerisi(db, req.user.id);   // banner/notifikasi "belum isi logbook" hilang
    res.redirect(`/mahasiswa/magang/logbook?periodId=${periodId}&minggu=${mingguKe}${jumlahDuplikat ? '&dup=' + jumlahDuplikat : ''}`);
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal menambah logbook: ' + error.message);
  }
});

// ============================================================================
// EDIT LOGBOOK
// ============================================================================

router.get('/logbook/:id/edit', async (req, res) => {
  try {
    const doc = await db.collection('logbookMagang').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).send('Logbook tidak ditemukan');
    if (doc.data().userId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (doc.data().status !== 'pending') {
      return res.status(400).send('Logbook sudah disetujui/ditolak, tidak dapat diedit.');
    }

    res.render('mahasiswa/magang/logbook_edit', {
      title: 'Edit Logbook',
      user: req.user,
      logbook: { id: doc.id, ...doc.data() }
    });
  } catch (error) {
    console.error(error);
    res.status(500).send('Gagal memuat data');
  }
});

router.post('/logbook/:id/edit', upload.array('images', 5), async (req, res) => {
  try {
    const { tanggal, periodId, minggu } = req.body;
    const kegiatan = (req.body.kegiatan || '').trim();
    const hasil = (req.body.hasil || '').trim();
    const lokasi = (req.body.lokasi || '').trim();
    const durasi = req.body.durasi;
    const files = req.files || [];

    if (!tanggal || !kegiatan || !/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
      return res.status(400).send('Tanggal dan kegiatan wajib diisi.');
    }
    if (!hasil) {
      return res.status(400).send('Hasil pekerjaan wajib diisi.');
    }
    if (tanggal > todayWITA()) {
      return res.status(400).send('Tanggal kegiatan tidak boleh melewati hari ini.');
    }
    if (durasi !== undefined && durasi !== '' && !(parseFloat(durasi) >= 0 && parseFloat(durasi) <= 24)) {
      return res.status(400).send('Durasi harus antara 0 sampai 24 jam.');
    }

    const docRef = db.collection('logbookMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Logbook tidak ditemukan');
    if (doc.data().userId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (doc.data().status !== 'pending') {
      return res.status(400).send('Logbook sudah disetujui/ditolak, tidak dapat diedit.');
    }
    // Bila tanggal diubah, tetap harus di dalam periode magang entri ini
    if (tanggal !== doc.data().tanggal) {
      const periodeEntri = await getMagangPeriodById(doc.data().periodId || periodId);
      if (periodeEntri && periodeEntri.mahasiswaId === req.user.id) {
        if (periodeEntri.tanggalMulai && tanggal < periodeEntri.tanggalMulai) {
          return res.status(400).send(`Tanggal kegiatan sebelum periode magang dimulai (${periodeEntri.tanggalMulai}).`);
        }
        if (periodeEntri.tanggalSelesai && tanggal > periodeEntri.tanggalSelesai) {
          return res.status(400).send(`Tanggal kegiatan melewati akhir periode magang (${periodeEntri.tanggalSelesai}).`);
        }
      }
    }

    const existingData = doc.data();
    const imageUrls = [...(existingData.imageUrls || [])];
    const imageFileIds = [...(existingData.imageFileIds || [])];
    // Caption foto lama (bisa diubah dari halaman edit) + caption foto baru
    const jumlahLama = imageUrls.length;
    const captionLama = normalisasiCaption(
      req.body.captionsLama !== undefined ? req.body.captionsLama : (existingData.imageCaptions || []),
      jumlahLama
    );
    const imageHashes = Array.from({ length: jumlahLama }, (_, i) => (existingData.imageHashes || [])[i] || '');
    const captionsMasuk = normalisasiCaption(req.body.captions, files.length);
    const imageCaptions = [...captionLama];
    const hashBatch = new Set(imageHashes.filter(Boolean));
    const hashBaru = [];
    let jumlahDuplikat = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];

      let hash = null;
      try { hash = await hashFoto(file.buffer); } catch (e) { console.warn('Hash foto gagal:', e.message); }
      if (hash) {
        if (hashBatch.has(hash) || await sudahAda(req.user.id, hash)) { jumlahDuplikat++; continue; }
        hashBatch.add(hash);
      }

      const compressedBuffer = await sharp(file.buffer)
        .resize({ width: 800, withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();

      const fileName = `${req.user.nim}_${Date.now()}_${file.originalname.replace(/[^a-zA-Z0-9.]/g, '_')}`;
      const folderIdEdit = existingData.folderId || await getDokumentasiMagangFolder(req.user.nim, req.user.nama, existingData.semester);
      const fileMetadata = { name: fileName, parents: [folderIdEdit] };
      const media = { mimeType: 'image/jpeg', body: Readable.from(compressedBuffer) };
      const response = await drive.files.create({ resource: fileMetadata, media, fields: 'id' });

      await drive.permissions.create({
        fileId: response.data.id,
        requestBody: { role: 'reader', type: 'anyone' }
      });

      imageUrls.push(`https://drive.google.com/uc?export=view&id=${response.data.id}`);
      imageFileIds.push(response.data.id);
      imageHashes.push(hash || '');
      imageCaptions.push(captionsMasuk[i]);
      if (hash) hashBaru.push({ hash, fileId: response.data.id });
    }

    await docRef.update({
      tanggal,
      kegiatan,
      hasil,
      lokasi,
      durasi: durasi || '',
      imageUrls,
      imageFileIds,
      imageHashes,
      imageCaptions,
      updatedAt: new Date().toISOString()
    });
    await catatHash(req.user.id, req.params.id, hashBaru);

    logbookHariIniTerisi(db, req.user.id);   // banner/notifikasi "belum isi logbook" hilang
    res.redirect(`/mahasiswa/magang/logbook?${periodId ? 'periodId=' + encodeURIComponent(periodId) : ''}${minggu ? '&minggu=' + encodeURIComponent(minggu) : ''}${jumlahDuplikat ? '&dup=' + jumlahDuplikat : ''}`);
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal update logbook');
  }
});

// ============================================================================
// HAPUS LOGBOOK
// ============================================================================

router.post('/logbook/:id/delete', async (req, res) => {
  try {
    const docRef = db.collection('logbookMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Logbook tidak ditemukan');
    if (doc.data().userId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (doc.data().status !== 'pending') {
      return res.status(400).send('Logbook sudah disetujui/ditolak, tidak dapat dihapus.');
    }

    const data = doc.data();
    if (data.imageFileIds && data.imageFileIds.length > 0) {
      for (const fileId of data.imageFileIds) {
        try {
          await drive.files.delete({ fileId });
        } catch (err) {
          console.error('Gagal hapus gambar:', err.message);
        }
      }
    }
    await docRef.delete();
    try { await hapusHash(req.user.id, (data.imageHashes || []).filter(Boolean)); } catch (e) { console.error('Gagal hapus sidik foto:', e.message); }
    const { periodId: pid, minggu: mg } = req.body || {};
    res.redirect(`/mahasiswa/magang/logbook?${pid ? 'periodId=' + encodeURIComponent(pid) : ''}${mg ? '&minggu=' + encodeURIComponent(mg) : ''}`);
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal hapus logbook');
  }
});

// ============================================================================
// ARSIP LOGBOOK
// ============================================================================

router.get('/arsip/:periodId', async (req, res) => {
  try {
    const { periodId } = req.params;
    const period = await getMagangPeriodById(periodId);

    if (!period) return res.status(404).send('Periode magang tidak ditemukan');
    if (period.mahasiswaId !== req.user.id) return res.status(403).send('Akses ditolak');

    const semuaPeriode = await getMagangPeriodsByMahasiswa(req.user.id);
    const logbookSnapshot = await terapkanRentang(db.collection('logbookMagang')
      .where('userId', '==', req.user.id)
      .where('pdkId', '==', period.pdkId), rentangLogbookPeriode(period, semuaPeriode))
      .orderBy('tanggal', 'asc')
      .get();

    const logbookList = logbookSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const pembimbing = await getPembimbingMahasiswa(req.user.id);

    res.render('mahasiswa/magang/arsip_detail', {
      title: `Arsip Magang - ${period.pdkNama}`,
      user: req.user,
      period,
      logbookList,
      pembimbing
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal memuat arsip');
  }
});

// ============================================================================
// CETAK LOGBOOK
// ============================================================================

router.get('/logbook-print', async (req, res) => {
  try {
    const { periodId } = req.query;
    // Mahasiswa hanya boleh mencetak logbook miliknya sendiri
    const data = await buildLogbookPrintData(req.user.id, periodId);
    if (!data) return res.status(404).send('Data mahasiswa tidak ditemukan');
    tampilkanCetakLogbook(req, res, { ...data, user: req.user }, {
      urlKembali: periodId ? `/mahasiswa/magang/logbook?periodId=${encodeURIComponent(periodId)}` : '/mahasiswa/magang/logbook'
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal mencetak logbook');
  }
});

// ============================================================================
// CETAK FORM PENILAIAN MAGANG (KOSONG) - mahasiswa membawa form Pendamping
// Lapangan ke IDUKA, atau form Dosen Pembimbing ke dosen. Selalu kosong
// (nilai tidak ditampilkan ke mahasiswa); hanya identitas miliknya sendiri.
// ============================================================================
router.get('/form-penilaian', async (req, res) => {
  try {
    const jenis = req.query.jenis === 'dosen' ? 'dosen' : 'lapangan';
    const data = await require('../../helpers/formPenilaianMagangHelper')
      .buildFormPenilaianData(req.user.id, req.query.periodId, jenis, true);
    if (!data) return res.status(404).send('Data mahasiswa tidak ditemukan');
    res.render('magang/form_penilaian_print', data);
  } catch (error) {
    console.error('Error cetak form penilaian (mahasiswa):', error);
    res.status(500).send('Gagal mencetak form penilaian');
  }
});

// ============================================================================
// ULASAN PERUSAHAAN
// ============================================================================

router.get('/ulasan', async (req, res) => {
  try {
    const completedPeriods = await getCompletedMagangPeriods(req.user.id);

    // ✅ OPTIMISASI KUOTA: sebelumnya query 'reviewPerusahaan' dijalankan
    // TERPISAH untuk setiap periode magang yang sudah selesai (N query utk N
    // periode). Sekarang cukup SATU query batch (`where('magangPeriodId','in',...)`)
    // utk semua periode sekaligus (periode magang biasanya sedikit, jadi ini
    // hampir selalu cukup 1 query saja, bukan N).
    const periodIds = completedPeriods.map(p => p.id);
    const reviewByPeriodId = new Map(); // periodId -> reviewDoc id
    if (periodIds.length > 0) {
      const chunks = [];
      for (let i = 0; i < periodIds.length; i += 10) chunks.push(periodIds.slice(i, i + 10));
      for (const chunk of chunks) {
        const snap = await db.collection('reviewPerusahaan').where('magangPeriodId', 'in', chunk).get();
        snap.docs.forEach(doc => {
          const pid = doc.data().magangPeriodId;
          if (!reviewByPeriodId.has(pid)) reviewByPeriodId.set(pid, doc.id); // simpan yang pertama ditemukan
        });
      }
    }

    const periodsWithUlasan = completedPeriods.map(period => ({
      ...period,
      hasUlasan: reviewByPeriodId.has(period.id),
      ulasanId: reviewByPeriodId.get(period.id) || null
    }));

    res.render('mahasiswa/magang/ulasan_list', {
      title: 'Ulasan Perusahaan Magang',
      user: req.user,
      periods: periodsWithUlasan
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal memuat halaman ulasan');
  }
});

router.get('/ulasan/:periodId', async (req, res) => {
  try {
    const { periodId } = req.params;
    const period = await getMagangPeriodById(periodId);

    if (!period) return res.status(404).send('Periode magang tidak ditemukan');
    if (period.mahasiswaId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (period.status !== 'completed') {
      return res.status(400).send('Magang belum selesai, belum bisa memberi ulasan');
    }

    const existingReview = await db.collection('reviewPerusahaan')
      .where('magangPeriodId', '==', periodId)
      .get();

    res.render('mahasiswa/magang/ulasan_form', {
      title: `Ulasan - ${period.perusahaan?.nama || period.pdkNama}`,
      user: req.user,
      period,
      review: existingReview.empty ? null : existingReview.docs[0].data(),
      isEdit: !existingReview.empty
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal memuat form ulasan');
  }
});

router.post('/ulasan/:periodId', async (req, res) => {
  try {
    const { periodId } = req.params;
    const { deskripsiPerusahaan, fasilitasMagang, kontakHpPerusahaan, saranUntukJunior, pengalamanKerja, rating } = req.body;

    if (!deskripsiPerusahaan || !fasilitasMagang || !rating) {
      return res.status(400).send('Deskripsi perusahaan, fasilitas, dan rating wajib diisi');
    }

    const period = await getMagangPeriodById(periodId);
    if (!period) return res.status(404).send('Periode magang tidak ditemukan');
    if (period.mahasiswaId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (period.status !== 'completed') return res.status(400).send('Magang belum selesai');

    const existingReview = await db.collection('reviewPerusahaan')
      .where('magangPeriodId', '==', periodId)
      .get();

    const now = new Date().toISOString();

    if (!existingReview.empty) {
      await existingReview.docs[0].ref.update({
        deskripsiPerusahaan,
        fasilitasMagang,
        kontakHpPerusahaan: kontakHpPerusahaan || '',
        saranUntukJunior: saranUntukJunior || '',
        pengalamanKerja: pengalamanKerja || '',
        rating: parseInt(rating),
        updatedAt: now
      });
    } else {
      await db.collection('reviewPerusahaan').add({
        magangPeriodId: periodId,
        mahasiswaId: req.user.id,
        mahasiswaNama: req.user.nama,
        mahasiswaNim: req.user.nim,
        pdkKode: period.pdkKode,
        pdkNama: period.pdkNama,
        namaPerusahaan: period.perusahaan?.nama || '',
        alamatPerusahaan: period.perusahaan?.alamat || '',
        kontakPerusahaan: period.perusahaan?.kontak || '',
        kontakHpPerusahaan: kontakHpPerusahaan || '',
        pembimbingLapangan: period.perusahaan?.pembimbingLapangan || '',
        deskripsiPerusahaan,
        fasilitasMagang,
        saranUntukJunior: saranUntukJunior || '',
        pengalamanKerja: pengalamanKerja || '',
        rating: parseInt(rating),
        status: 'pending',
        createdAt: now,
        updatedAt: now
      });
    }

    res.redirect('/mahasiswa/magang/ulasan?success=Ulasan berhasil disimpan');
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal menyimpan ulasan: ' + error.message);
  }
});

// ============================================================================
// LAPORAN MAGANG
// ============================================================================

router.get('/laporan', async (req, res) => {
  try {
    const userId = req.user.id;
    const pembimbing = await getPembimbingMahasiswa(userId);

    // ✅ OPTIMISASI KUOTA: 3 dokumen tetap (laporan 1, 2, 3) diambil
    // SEKALIGUS lewat db.getAll(), bukan 3 kali .get() terpisah berurutan.
    const docIds = [1, 2, 3].map(i => `${userId}_${i}`);
    const docs = await db.getAll(...docIds.map(id => db.collection('laporanMagang').doc(id)));
    const laporanList = docs.map((doc, idx) => ({
      ke: idx + 1,
      exists: doc.exists,
      data: doc.exists ? doc.data() : null
    }));

    // Judul otomatis: "Laporan Magang {ke} di {perusahaan Magang ke-N}" -
    // perusahaan diambil dari periode Magang N, BUKAN periode terbaru.
    const periodePerNomor = await getPeriodePerNomor(userId);
    const judulMap = {};
    [1, 2, 3].forEach(i => {
      const nama = periodePerNomor[i] && periodePerNomor[i].perusahaan && periodePerNomor[i].perusahaan.nama;
      judulMap[i] = formatJudulLaporan(i, nama ? String(nama).trim() : '');
    });

    // Gerbang upload: laporan baru hanya boleh diunggah kalau nilai magang periodenya
    // lengkap atau dibuka admin (bypass). Hanya dihitung untuk laporan yang BELUM ada
    // (unggah ulang/revisi tidak digerbangi) supaya hemat pembacaan Firestore.
    const belumAdaLaporan = laporanList.filter(l => !l.exists).map(l => l.ke);
    const syaratUpload = {};
    if (belumAdaLaporan.length) {
      const bypass = await getBypassMagang(userId);
      await Promise.all(belumAdaLaporan.map(async (ke) => {
        syaratUpload[ke] = await cekSyaratUploadLaporan(userId, ke, periodePerNomor[ke], bypass);
      }));
    }

    res.render('mahasiswa/magang/laporan', {
      title: 'Laporan Magang',
      user: req.user,
      laporanList,
      judulMap,
      periodePerNomor,
      syaratUpload,
      pembimbing,
      pengesahanSiap: Object.fromEntries([1, 2, 3].map(i => [i, cekSyaratPengesahan(laporanList[i - 1].data, periodePerNomor[i]).boleh]))
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal memuat halaman');
  }
});

router.post('/laporan/upload', upload.single('file'), async (req, res) => {
  try {
    const { laporanKe } = req.body;
    const file = req.file;

    if (!laporanKe || !file) return res.status(400).send('Laporan ke dan file wajib diisi');
    const ke = parseInt(laporanKe, 10);
    if (isNaN(ke) || ke < 1 || ke > 3) return res.status(400).send('Nomor laporan tidak valid');
    if (file.mimetype !== 'application/pdf') return res.status(400).send('Laporan magang harus dalam format PDF');

    const pembimbing = await getPembimbingMahasiswa(req.user.id);
    if (!pembimbing) {
      return res.status(400).send('Anda belum memiliki Dosen PA (dosen pembimbing). Hubungi admin untuk penetapan Dosen PA.');
    }

    const userId = req.user.id;
    const nim = req.user.nim;
    const nama = req.user.nama;

    // Laporan N hanya untuk periode Magang N (PDK urutan N) milik mahasiswa ini.
    const periodeLaporan = (await getPeriodePerNomor(userId))[ke];
    if (!periodeLaporan) {
      return res.status(400).send(`Periode Magang ${ke} belum dimulai - laporan ${ke} belum bisa diunggah. Hubungi dosen pembimbing/admin.`);
    }

    // Laporan yang sudah di-ACC tidak boleh ditimpa (status & komentar dosen ikut hilang).
    const laporanRef = db.collection('laporanMagang').doc(`${userId}_${ke}`);
    const laporanLama = await laporanRef.get();
    const dataLama = laporanLama.exists ? laporanLama.data() : null;
    if (dataLama && dataLama.status === 'approved') {
      return res.status(400).send(`Laporan ${ke} sudah di-ACC dosen dan tidak bisa diunggah ulang. Hubungi dosen pembimbing bila perlu revisi.`);
    }

    // Gerbang upload PERTAMA: nilai magang periode ini harus lengkap, atau admin membuka bypass.
    // (Unggah ulang/revisi laporan yang sudah ada tidak digerbangi.)
    if (!dataLama) {
      const bypass = await getBypassMagang(userId);
      const syarat = await cekSyaratUploadLaporan(userId, ke, periodeLaporan, bypass);
      if (!syarat.boleh) {
        return res.status(403).send(`Laporan ${ke} belum bisa diunggah. Yang masih kurang: ${syarat.kurang.join('; ')}. Hubungi admin bila perlu dibukakan akses.`);
      }
    }

    const currentSemester = getCurrentAcademicSemester().label;
    const folderId = await getLaporanMagangFolder(nim, nama, currentSemester);

    // Judul & nama file otomatis, mis. "Laporan Magang 1 di PT PLN"
    const judul = await buildJudulLaporan(userId, ke);
    const fileName = namaFileDariJudul(judul);
    const fileMetadata = { name: fileName, parents: [folderId] };
    const media = { mimeType: file.mimetype, body: Readable.from(file.buffer) };
    const response = await drive.files.create({ resource: fileMetadata, media, fields: 'id' });

    await drive.permissions.create({
      fileId: response.data.id,
      requestBody: { role: 'reader', type: 'anyone' }
    });

    const fileUrl = `https://drive.google.com/uc?export=view&id=${response.data.id}`;
    // Unggah ulang (status 'revisi'/'submitted'): riwayat komentar & catatan dosen dipertahankan.
    await laporanRef.set({
      ...(dataLama || {}),
      userId,
      nim,
      nama: req.user.nama,
      laporanKe: ke,
      pdkId: periodeLaporan.pdkId,
      pdkKode: periodeLaporan.pdkKode || null,
      periodId: periodeLaporan.id,
      judul,
      fileUrl,
      fileId: response.data.id,
      fileName,
      semester: currentSemester,
      uploadedAt: new Date().toISOString(),
      status: 'submitted',
      komentar: (dataLama && dataLama.komentar) || [],
      pembimbingId: pembimbing.pembimbing.id,
      pembimbingNama: pembimbing.pembimbing.nama
    });
    // Bersihkan file lama di Drive agar tidak menumpuk.
    if (dataLama && dataLama.fileId && dataLama.fileId !== response.data.id) {
      drive.files.delete({ fileId: dataLama.fileId }).catch(err => console.error('Gagal hapus file Drive lama:', err.message));
    }
    magangNotif.laporanDiunggah(db, { dosenId: pembimbing.pembimbing.id, mahasiswaId: userId, namaMahasiswa: nama, laporanKe: ke });

    res.redirect('/mahasiswa/magang/laporan');
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal upload laporan: ' + error.message);
  }
});

router.post('/laporan/hapus/:laporanKe', async (req, res) => {
  try {
    const laporanKe = parseInt(req.params.laporanKe);
    if (isNaN(laporanKe) || laporanKe < 1 || laporanKe > 3) {
      return res.status(400).send('Nomor laporan tidak valid');
    }

    const userId = req.user.id;
    const docId = `${userId}_${laporanKe}`;
    const laporanRef = db.collection('laporanMagang').doc(docId);
    const doc = await laporanRef.get();
    if (!doc.exists) return res.status(404).send('Laporan tidak ditemukan');
    const data = doc.data();

    if (data.status !== 'submitted') {
      return res.status(400).send('Hanya laporan dengan status submitted yang dapat dihapus');
    }

    if (data.fileId) {
      try {
        await drive.files.delete({ fileId: data.fileId });
      } catch (err) {
        console.error('Gagal hapus file Drive:', err);
      }
    }

    await laporanRef.delete();
    res.redirect('/mahasiswa/magang/laporan');
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal hapus laporan');
  }
});

// ============================================================================
// PERMOHONAN SEMINAR
// ============================================================================

router.get('/seminar', async (req, res) => {
  try {
    const snapshot = await db.collection('permohonanMagang')
      .where('userId', '==', req.user.id)
      .orderBy('createdAt', 'desc')
      .get();
    const permohonan = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const pembimbing = await getPembimbingMahasiswa(req.user.id);

    res.render('mahasiswa/magang/seminar_list', {
      title: 'Permohonan Seminar Magang',
      user: req.user,
      permohonan,
      pembimbing
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat permohonan' });
  }
});

router.get('/seminar/baru', (req, res) => {
  // Pengajuan seminar sekarang lewat menu "Penyelesaian Studi" (formulir ->
  // admin menetapkan hari -> berkas ujian), jadi form lama dialihkan ke sana.
  res.redirect('/mahasiswa/penyelesaian-studi');
});

router.post('/seminar', async (req, res) => {
  try {
    const { judul, tanggal, waktu, tempat, penguji } = req.body;
    if (!judul || !tanggal || !waktu || !tempat) {
      return res.status(400).send('Judul, tanggal, waktu, dan tempat wajib diisi');
    }

    const pembimbing = await getPembimbingMahasiswa(req.user.id);
    // Pembimbing seminar SELALU Dosen PA mahasiswa (tidak diisi manual dari form)
    const namaPembimbing = pembimbing?.pembimbing?.nama || '';

    await db.collection('permohonanMagang').add({
      userId: req.user.id,
      nim: req.user.nim,
      nama: req.user.nama,
      judul,
      tanggal: new Date(tanggal).toISOString(),
      waktu,
      tempat,
      pembimbing: namaPembimbing,
      penguji: penguji || '',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: [{ status: 'pending', timestamp: new Date().toISOString(), catatan: 'Pengajuan seminar diterima' }]
    });
    magangNotif.seminarDiajukan(db, { dosenId: pembimbing && pembimbing.pembimbing && pembimbing.pembimbing.id, namaMahasiswa: req.user.nama, tanggal });

    res.redirect('/mahasiswa/magang/seminar');
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal menyimpan pengajuan');
  }
});

router.get('/seminar/:id', async (req, res) => {
  try {
    const doc = await db.collection('permohonanMagang').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).send('Data tidak ditemukan');
    const seminar = { id: doc.id, ...doc.data() };
    if (seminar.userId !== req.user.id) return res.status(403).send('Akses ditolak');

    const pembimbing = await getPembimbingMahasiswa(req.user.id);
    res.render('mahasiswa/magang/seminar_detail', {
      title: 'Detail Seminar',
      user: req.user,
      seminar,
      pembimbing
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal memuat detail');
  }
});

router.post('/seminar/:id/batal', async (req, res) => {
  try {
    const docRef = db.collection('permohonanMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Data tidak ditemukan');
    const data = doc.data();
    if (data.userId !== req.user.id) return res.status(403).send('Akses ditolak');
    if (data.status !== 'pending') {
      return res.status(400).send('Hanya pengajuan pending yang dapat dibatalkan');
    }

    await docRef.update({
      status: 'dibatalkan',
      updatedAt: new Date().toISOString(),
      history: [...(data.history || []), { status: 'dibatalkan', timestamp: new Date().toISOString(), catatan: 'Dibatalkan mahasiswa' }]
    });
    res.redirect('/mahasiswa/magang/seminar');
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Gagal membatalkan');
  }
});

// ============================================================================
// LEMBAR PENGESAHAN OTOMATIS (tanda tangan QR)
// Terbit bila laporan sudah di-ACC Dosen Pembimbing DAN nilai akhir magang
// sudah dikunci Kaprodi. Lihat helpers/lembarPengesahanHelper.js.
// ============================================================================
router.get('/laporan/:ke/pengesahan', async (req, res) => {
  try {
    const ke = parseInt(req.params.ke, 10);
    if (![1, 2, 3].includes(ke)) return res.status(404).render('error', { title: 'Tidak ditemukan', message: 'Laporan tidak ditemukan.' });
    const hasil = await siapkanLembar(req.user.id, ke);
    if (!hasil.boleh) {
      return res.status(403).render('error', { title: 'Lembar Pengesahan Belum Tersedia', message: hasil.kurang.join('. ') + '.' });
    }
    res.render('mahasiswa/magang/lembar_pengesahan', { d: hasil.data });
  } catch (error) {
    console.error('Error lembar pengesahan:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal membuat lembar pengesahan: ' + error.message });
  }
});

module.exports = router;