// routes/admin/pmb.js
// Pendaftar PMB (Penerimaan Mahasiswa Baru) - diverifikasi admin.
// Data masuk dari formulir publik /pmb (routes/landing.js) ke koleksi pmb_pendaftaran.
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { verifyToken, isAdmin } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');
const XLSX = require('xlsx');
const { invalidateAdminPending } = require('../../helpers/adminBadgeHelper');
const multer = require('multer');
const pmbSettings = require('../../helpers/pmbSettingsHelper');

router.use(verifyToken);
router.use(isAdmin);

const KOLEKSI = 'pmb_pendaftaran';
const STATUS_VALID = ['pending', 'verified', 'rejected'];
const PER_HALAMAN = 20;

// Perubahan data membuang cache badge admin (jumlah pendaftar pending)
router.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', invalidateAdminPending);
  next();
});

const digit = (s) => String(s || '').replace(/\D/g, '');

// ============================================================================
// DAFTAR PENDAFTAR
// ============================================================================
router.get('/', async (req, res) => {
  try {
    // Ambil semua lalu saring di memori: tab status menampilkan jumlah, dan
    // tidak butuh composite index (where + orderBy) di Firestore.
    const snapshot = await db.collection(KOLEKSI).orderBy('createdAt', 'desc').get();
    const semua = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    const tujuhHari = new Date(Date.now() - 7 * 864e5).toISOString();
    const hitung = {
      semua: semua.length,
      pending: semua.filter(p => (p.status || 'pending') === 'pending').length,
      verified: semua.filter(p => p.status === 'verified').length,
      rejected: semua.filter(p => p.status === 'rejected').length,
      baru7: semua.filter(p => (p.createdAt || '') >= tujuhHari).length
    };

    const status = String(req.query.status || '');
    // Tanpa ?status= : fokus ke yang perlu diverifikasi bila ada, selain itu semua
    const filterStatus = STATUS_VALID.includes(status) ? status : (status === 'semua' ? 'semua' : (hitung.pending > 0 ? 'pending' : 'semua'));
    let pendaftar = filterStatus === 'semua' ? semua : semua.filter(p => (p.status || 'pending') === filterStatus);

    const search = String(req.query.search || '').trim().slice(0, 80);
    if (search) {
      const q = search.toLowerCase(); const qd = digit(search);
      pendaftar = pendaftar.filter(p =>
        String(p.nama || '').toLowerCase().includes(q) ||
        String(p.nis || '').toLowerCase().includes(q) ||
        String(p.asal_sekolah || '').toLowerCase().includes(q) ||
        String(p.jurusan || '').toLowerCase().includes(q) ||
        (qd.length >= 3 && digit(p.wa).includes(qd)));
    }

    const total = pendaftar.length;
    const totalPages = Math.max(1, Math.ceil(total / PER_HALAMAN));
    const currentPage = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), totalPages);
    pendaftar = pendaftar.slice((currentPage - 1) * PER_HALAMAN, currentPage * PER_HALAMAN);

    res.render('admin/pmb', {
      title: 'Pendaftar PMB', user: req.user,
      pendaftar, filterStatus, search, totalPages, currentPage, total, hitung
    });
  } catch (error) {
    console.error('Error daftar PMB:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat data pendaftar PMB' });
  }
});

// ============================================================================
// DETAIL (JSON untuk modal)
// ============================================================================
router.get('/detail/:id', async (req, res) => {
  try {
    const doc = await db.collection(KOLEKSI).doc(req.params.id).get();
    if (!doc.exists) return res.json({ success: false });
    res.json({ success: true, data: { id: doc.id, ...doc.data() } });
  } catch (error) {
    console.error('Error detail PMB:', error);
    res.status(500).json({ success: false });
  }
});

// ============================================================================
// UBAH STATUS
// ============================================================================
router.post('/status/:id', async (req, res) => {
  try {
    const status = req.body && req.body.status;
    if (!STATUS_VALID.includes(status)) return res.status(400).json({ success: false, message: 'Status tidak valid' });
    const ref = db.collection(KOLEKSI).doc(req.params.id);
    if (!(await ref.get()).exists) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
    await ref.update({
      status,
      diprosesOleh: req.user.nama || req.user.email || 'Admin',
      updatedAt: new Date().toISOString()
    });
    res.json({ success: true });
  } catch (error) {
    console.error('Error ubah status PMB:', error);
    res.status(500).json({ success: false });
  }
});

// ============================================================================
// HAPUS (juga menghapus file bukti pembayaran dari server)
// ============================================================================
router.delete('/hapus/:id', async (req, res) => {
  try {
    const ref = db.collection(KOLEKSI).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
    const bukti = snap.data().bukti_pembayaran;
    await ref.delete();
    // Hanya berkas di /uploads/pmb/ (path dibentuk ulang dari nama berkas saja)
    if (typeof bukti === 'string' && bukti.startsWith('/uploads/pmb/')) {
      const berkas = path.join(__dirname, '../../public/uploads/pmb', path.basename(bukti));
      fs.unlink(berkas, () => {});
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Error hapus PMB:', error);
    res.status(500).json({ success: false });
  }
});

// ============================================================================
// EXPORT EXCEL
// ============================================================================
router.get('/export', async (req, res) => {
  try {
    const snapshot = await db.collection(KOLEKSI).orderBy('createdAt', 'desc').get();
    const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const label = { pending: 'Pending', verified: 'Terverifikasi', rejected: 'Ditolak' };
    const wsData = [['Nama', 'Jenis Kelamin', 'NIS', 'Asal Sekolah', 'Jurusan', 'WA', 'Jalur', 'Jenis Beasiswa', 'Status', 'Tanggal Daftar']];
    data.forEach(p => {
      wsData.push([
        p.nama, p.jenis_kelamin || '', p.nis || '', p.asal_sekolah || '', p.jurusan,
        p.wa || '', p.jalur, p.jenis_beasiswa || '', label[p.status] || p.status,
        p.createdAt ? new Date(p.createdAt).toLocaleString('id-ID') : ''
      ]);
    });
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [{ wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 28 }, { wch: 18 }, { wch: 16 }, { wch: 14 }, { wch: 18 }, { wch: 14 }, { wch: 20 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pendaftar PMB');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename=pendaftar_pmb.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (error) {
    console.error('Error export PMB:', error);
    res.status(500).send('Gagal mengekspor data');
  }
});

// ============================================================================
// PENGATURAN PMB: periode, biaya, SPP per prodi, dan flyer
// Teks/angka -> Firestore (pengaturan/pmb). Flyer -> Google Drive (privat),
// ditayangkan ke publik lewat /pmb/flyer.
// ============================================================================
const uploadFlyer = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    /^image\/(jpeg|png|webp)$/.test(file.mimetype) ? cb(null, true) : cb(new Error('Flyer harus berupa gambar JPG, PNG, atau WEBP.'))
}).single('flyer');

const terimaFlyer = (req, res, next) => uploadFlyer(req, res, (err) => {
  if (!err) return next();
  req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran flyer maksimal 5 MB.' : err.message;
  next();
});

async function tampilPengaturan(req, res, { err = '', ok = '', form = null, status = 200 } = {}) {
  const cfg = await pmbSettings.getPmbSettings();
  res.status(status).render('admin/pmb_pengaturan', { title: 'Pengaturan PMB', user: req.user, cfg, err, ok, form });
}

router.get('/pengaturan', async (req, res) => {
  try {
    const ok = req.query.ok === '1' ? 'Pengaturan PMB berhasil disimpan.' : '';
    const err = String(req.query.err || '').slice(0, 300);
    await tampilPengaturan(req, res, { ok, err });
  } catch (error) {
    console.error('Error buka pengaturan PMB:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat pengaturan PMB' });
  }
});

router.post('/pengaturan', terimaFlyer, async (req, res) => {
  const oleh = req.user.nama || req.user.email || 'Admin';
  try {
    if (req.uploadError) return await tampilPengaturan(req, res, { err: req.uploadError, form: req.body, status: 400 });

    const v = pmbSettings.validasiInput(req.body || {});
    if (v.error) return await tampilPengaturan(req, res, { err: v.error, form: req.body, status: 400 });

    // Siapkan flyer dulu (validasi gambar) supaya tidak menyimpan setengah-setengah bila berkasnya rusak
    let flyerBaru = null;
    if (req.file) {
      try { flyerBaru = await pmbSettings.simpanFlyer(req.file.buffer); }
      catch (e) {
        console.error('Gagal simpan flyer PMB:', e);
        const pesan = /Input buffer|unsupported image|corrupt/i.test(e.message) ? 'Berkas bukan gambar yang valid.' : 'Flyer gagal diunggah ke Google Drive. Coba lagi.';
        return await tampilPengaturan(req, res, { err: pesan, form: req.body, status: 400 });
      }
    }

    await pmbSettings.simpanPengaturan(v.data, oleh);
    if (flyerBaru) await pmbSettings.pasangFlyer(flyerBaru, oleh);
    else if (req.body.hapusFlyer === '1') await pmbSettings.copotFlyer(oleh);

    res.redirect('/admin/pmb/pengaturan?ok=1');
  } catch (error) {
    console.error('Error simpan pengaturan PMB:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal menyimpan pengaturan PMB' });
  }
});

module.exports = router;
