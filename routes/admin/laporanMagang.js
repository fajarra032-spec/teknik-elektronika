// routes/admin/laporanMagang.js
const express = require('express');
const router = express.Router();
const { verifyToken, isAdmin } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');
const magangNotif = require('../../helpers/magangNotifHelper');
const { getNamaPerusahaanMagang, formatJudulLaporan } = require('../../helpers/laporanJudulHelper');

router.use(verifyToken);
router.use(isAdmin);

// Fungsi bantu untuk mendapatkan data mahasiswa dari ID
async function getMahasiswaById(userId) {
  try {
    const userDoc = await db.collection('users').doc(userId).get();
    if (userDoc.exists) {
      return { id: userDoc.id, ...userDoc.data() };
    }
    return { id: userId, nama: 'Unknown', nim: '-' };
  } catch (error) {
    console.error('Error getMahasiswaById:', error);
    return { id: userId, nama: 'Error', nim: '-' };
  }
}

// ============================================================================
// REKAP LAPORAN PER MAHASISWA (halaman grup)
// ============================================================================
router.get('/rekap', async (req, res) => {
  try {
    const snapshot = await db.collection('laporanMagang').get();
    const laporanList = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    // Kelompokkan berdasarkan userId
    const grouped = {};
    for (const laporan of laporanList) {
      if (!grouped[laporan.userId]) {
        grouped[laporan.userId] = [];
      }
      grouped[laporan.userId].push(laporan);
    }

    // Ambil data mahasiswa untuk setiap userId
    // ✅ OPTIMISASI KUOTA: sebelumnya diambil satu per satu di dalam loop
    // (N query utk N mahasiswa berbeda) - sekarang sekaligus lewat db.getAll().
    const userIdsUnik = Object.keys(grouped);
    const mahasiswaMap = {};
    if (userIdsUnik.length > 0) {
      const userDocs = await db.getAll(...userIdsUnik.map(uid => db.collection('users').doc(uid)));
      userDocs.forEach((doc, i) => {
        mahasiswaMap[userIdsUnik[i]] = doc.exists ? { id: doc.id, ...doc.data() } : { id: userIdsUnik[i], nama: 'Unknown', nim: '-' };
      });
    }
    const groupedList = userIdsUnik.map(userId => ({
      mahasiswa: mahasiswaMap[userId],
      laporan: grouped[userId]
    }));

    // Urutkan berdasarkan nama mahasiswa
    groupedList.sort((a, b) => a.mahasiswa.nama.localeCompare(b.mahasiswa.nama));

    res.render('admin/laporan_list', { // sesuaikan dengan nama file view yang benar
      title: 'Rekap Laporan Magang',
      groupedList
    });
  } catch (error) {
    console.error('Error ambil rekap laporan:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat rekap laporan' });
  }
});

// ============================================================================
// DETAIL LAPORAN PER MAHASISWA
// ============================================================================
router.get('/mahasiswa/:id', async (req, res) => {
  try {
    const userId = req.params.id;
    // ambil data mahasiswa
    const mahasiswaDoc = await db.collection('users').doc(userId).get();
    if (!mahasiswaDoc.exists) {
      return res.status(404).render('error', { title: 'Error', message: 'Mahasiswa tidak ditemukan' });
    }
    const mahasiswa = { id: userId, ...mahasiswaDoc.data() };

    // ambil semua laporan milik mahasiswa ini
    const snapshot = await db.collection('laporanMagang')
      .where('userId', '==', userId)
      .orderBy('laporanKe', 'asc')
      .get();
    const laporanList = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    res.render('admin/laporan_detail', {
      title: `Laporan Magang - ${mahasiswa.nama}`,
      mahasiswa,
      laporanList,
      success: req.query.success
    });
  } catch (error) {
    console.error('Error detail laporan:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat detail laporan' });
  }
});

// ============================================================================
// ACC / REVISI / KEMBALIKAN KE MENUNGGU (admin) - setara jalur Dosen PA
// ============================================================================
// Admin dapat meng-ACC laporan mewakili Dosen PA (mis. dosen berhalangan atau
// laporan sudah diperiksa di luar sistem). Efeknya SAMA dengan ACC dosen
// (routes/dosen/laporanReview.js): laporan otomatis tampil di ELK Library,
// dihitung sebagai "laporan di-ACC" untuk syarat penilaian Dosen PA dan syarat
// pengajuan seminar, dan mahasiswa mendapat notifikasi + catatan.
//   status: 'approved' (ACC) | 'revisi' (kembalikan, 'rejected' lama dipetakan
//           ke sini) | 'submitted' (kembalikan ke Menunggu, tanpa notifikasi)
router.post('/:id/status', async (req, res) => {
  try {
    let { status } = req.body;
    const catatan = String(req.body.catatan || '').trim().slice(0, 1000);
    if (status === 'rejected') status = 'revisi'; // kompatibel dengan nilai lama di form
    if (!['approved', 'revisi', 'submitted'].includes(status)) return res.status(400).send('Status tidak valid');

    const docRef = db.collection('laporanMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Laporan tidak ditemukan');
    const d = doc.data();
    const userId = d.userId;
    const now = new Date().toISOString();
    const namaAdmin = req.user.nama || 'Admin';

    const updateData = { status, catatanAdmin: catatan, updatedAt: now };

    if (status === 'approved') {
      // Catatan admin sampai ke mahasiswa lewat catatanPembimbing (field yang dibaca halaman mahasiswa).
      if (catatan) updateData.catatanPembimbing = catatan;
      const perusahaan = await getNamaPerusahaanMagang(userId, d.laporanKe);
      const judulPublik = d.judulPublik || d.judul || formatJudulLaporan(d.laporanKe, perusahaan);
      const abstrakInput = String(req.body.abstrak || '').trim().slice(0, 3000);
      updateData.approvedAt = now;
      updateData.approvedBy = req.user.id;
      updateData.approvedByRole = 'admin';
      updateData.judul = d.judul || judulPublik;
      updateData.judulPublik = judulPublik;
      updateData.abstrak = abstrakInput || d.abstrak ||
        `Laporan magang ${d.nama || ''}${d.nim ? ' (NIM ' + d.nim + ')' : ''}${perusahaan ? ' di ' + perusahaan : ''}, Program Studi Teknik Elektronika Politeknik Dewantara.`;
      updateData.pembimbing = d.pembimbing || d.pembimbingNama || '';
      updateData.tahun = d.tahun || new Date().getFullYear();
      updateData.publishedToLibrary = true;
    } else {
      // revisi / menunggu: tarik dari ELK Library
      if (status === 'revisi' && catatan) updateData.catatanPembimbing = catatan;
      updateData.approvedAt = null;
      updateData.approvedByRole = null;
      updateData.publishedToLibrary = false;
    }

    await docRef.update(updateData);
    if (['approved', 'revisi'].includes(status)) {
      magangNotif.laporanDireview(db, { mahasiswaId: userId, laporanKe: d.laporanKe, status, catatan, oleh: namaAdmin });
    }
    res.redirect(`/admin/laporan-magang/mahasiswa/${userId}?success=${status === 'approved' ? 'approved' : 'updated'}`);
  } catch (error) {
    console.error('Error update status:', error);
    res.status(500).send('Gagal update status');
  }
});

// ============================================================================
// HAPUS LAPORAN (sudah ada, pastikan pathnya konsisten)
// ============================================================================
router.post('/:id/delete', async (req, res) => {
  try {
    const docRef = db.collection('laporanMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Laporan tidak ditemukan');
    const userId = doc.data().userId;
    const data = doc.data();

    // Hapus file di Drive jika ada
    if (data.fileId) {
      try {
        await drive.files.delete({ fileId: data.fileId });
      } catch (err) {
        console.error('Gagal hapus file Drive:', err);
      }
    }

    await docRef.delete();
    res.redirect(`/admin/laporan-magang/mahasiswa/${userId}?success=deleted`);
  } catch (error) {
    console.error('Error hapus laporan:', error);
    res.status(500).send('Gagal hapus laporan');
  }
});
// ============================================================================
// TAMBAH KOMENTAR PADA LAPORAN
// ============================================================================
router.post('/:id/comment', async (req, res) => {
  try {
    const { isi } = req.body;
    if (!isi || isi.trim() === '') {
      return res.status(400).send('Komentar tidak boleh kosong');
    }

    const docRef = db.collection('laporanMagang').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).send('Laporan tidak ditemukan');

    const laporan = doc.data();
    const komentarBaru = {
      id: Date.now().toString() + Math.random().toString(36).substring(2, 6),
      penulis: req.user.nama || 'Admin',
      isi,
      tanggal: new Date().toISOString()
    };

    // Tambahkan ke array komentar (gunakan array-union)
    const komentarLama = laporan.komentar || [];
    await docRef.update({
      komentar: [...komentarLama, komentarBaru]
    });

    magangNotif.laporanDikomentari(db, { mahasiswaId: laporan.userId, laporanKe: laporan.laporanKe, penulis: komentarBaru.penulis, isi });
    res.redirect(`/admin/laporan-magang/mahasiswa/${laporan.userId}?success=comment`);
  } catch (error) {
    console.error('Error tambah komentar:', error);
    res.status(500).send('Gagal menambah komentar');
  }
});
// ============================================================================
// PROSES PERSETUJUAN
// ============================================================================
router.post('/:id/approve', async (req, res) => {
  try {
    const { judulPublik, abstrak, pembimbing, tahun } = req.body;
    if (!judulPublik || !abstrak) {
      return res.status(400).send('Judul publik dan abstrak wajib diisi');
    }
    await db.collection('laporanMagang').doc(req.params.id).update({
      judulPublik,
      abstrak,
      pembimbing: pembimbing || '',
      tahun: parseInt(tahun) || new Date().getFullYear(),
      status: 'approved',
      approvedAt: new Date().toISOString(),
      approvedBy: req.user.id,
      approvedByRole: 'admin',
      publishedToLibrary: true
    });
    db.collection('laporanMagang').doc(req.params.id).get().then((d) => {
      if (d.exists) magangNotif.laporanDireview(db, { mahasiswaId: d.data().userId, laporanKe: d.data().laporanKe, status: 'approved', oleh: req.user.nama || 'Admin' });
    }).catch(() => {});
    res.redirect('/admin/laporan-magang?success=approved');
  } catch (error) {
    console.error('Error approve laporan:', error);
    res.status(500).send('Gagal menyetujui laporan');
  }
});

module.exports = router;