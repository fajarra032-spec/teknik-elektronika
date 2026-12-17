/**
 * routes/admin/videoKonten.js
 * Kelola Video Konten yang tampil di landing page (section "Video Konten").
 * Sebelumnya 4 video hardcode di views/landing/index.ejs (mengarah ke file
 * lokal /videos/video1.mp4, dst) - sekarang admin bisa tambah/edit/hapus
 * video (URL/file path) tanpa perlu ubah kode.
 */

const express = require('express');
const router = express.Router();
const { verifyToken, isAdmin } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

// File unggahan disimpan di public/videos/unggahan (terpisah dari video lama)
const URL_DIR = '/videos/unggahan/';
const UPLOAD_DIR = path.join(__dirname, '../../public/videos/unggahan');
const MAKS_MB = 200;

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => fs.mkdir(UPLOAD_DIR, { recursive: true }, err => cb(err, UPLOAD_DIR)),
    filename: (req, file, cb) =>
      cb(null, `video_${Date.now()}_${Math.round(Math.random() * 1e6)}${path.extname(file.originalname).toLowerCase()}`)
  }),
  limits: { fileSize: MAKS_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(mp4|webm)$/i.test(file.originalname) && /^video\//.test(file.mimetype);
    cb(ok ? null : new Error('Format video harus MP4 atau WebM'), ok);
  }
});

function terimaVideo(req, res, next) {
  upload.single('fileVideo')(req, res, err => {
    if (!err) return next();
    const pesan = err.code === 'LIMIT_FILE_SIZE' ? `Ukuran video maksimal ${MAKS_MB} MB` : err.message;
    res.status(400).render('error', { title: 'Gagal Unggah', message: pesan });
  });
}

// Hanya menghapus file hasil unggahan; URL luar & video lama tidak disentuh
function hapusFile(url) {
  if (!url || !url.startsWith(URL_DIR)) return;
  fs.unlink(path.join(UPLOAD_DIR, path.basename(url)), () => {});
}

router.use(verifyToken);
router.use(isAdmin);

// ============================================================================
// DAFTAR VIDEO
// ============================================================================
router.get('/', async (req, res) => {
  try {
    const snapshot = await db.collection('videoKonten').orderBy('urutan', 'asc').get();
    const videoList = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.render('admin/video_konten', { title: 'Kelola Video Konten', videoList, success: req.query.success });
  } catch (error) {
    console.error('Error mengambil video konten:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal mengambil data video' });
  }
});

// ============================================================================
// TAMBAH VIDEO
// ============================================================================
router.get('/create', async (req, res) => {
  const countSnapshot = await db.collection('videoKonten').count().get();
  res.render('admin/video_konten_form', {
    title: 'Tambah Video',
    video: null,
    urutanBerikutnya: countSnapshot.data().count + 1
  });
});

router.post('/', terimaVideo, async (req, res) => {
  try {
    const { judul, deskripsi, urutan, aktif } = req.body;
    const videoUrl = req.file ? URL_DIR + req.file.filename : (req.body.videoUrl || '').trim();
    if (!judul || !videoUrl) {
      if (req.file) hapusFile(videoUrl);
      return res.status(400).send('Judul dan video (file atau URL) wajib diisi');
    }
    await db.collection('videoKonten').add({
      judul,
      deskripsi: deskripsi || '',
      videoUrl,
      urutan: parseInt(urutan) || 0,
      aktif: aktif === 'on',
      createdAt: new Date().toISOString()
    });
    res.redirect('/admin/video-konten?success=ditambahkan');
  } catch (error) {
    console.error('Error menambah video:', error);
    if (req.file) hapusFile(URL_DIR + req.file.filename);
    res.status(500).render('error', { title: 'Error', message: 'Gagal menambah video' });
  }
});

// ============================================================================
// EDIT VIDEO
// ============================================================================
router.get('/:id/edit', async (req, res) => {
  try {
    const doc = await db.collection('videoKonten').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).render('error', { title: 'Tidak Ditemukan', message: 'Video tidak ditemukan' });
    res.render('admin/video_konten_form', {
      title: 'Edit Video',
      video: { id: doc.id, ...doc.data() },
      urutanBerikutnya: null
    });
  } catch (error) {
    console.error('Error memuat video:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memuat video' });
  }
});

router.post('/:id/update', terimaVideo, async (req, res) => {
  try {
    const { judul, deskripsi, urutan, aktif } = req.body;
    const videoUrl = req.file ? URL_DIR + req.file.filename : (req.body.videoUrl || '').trim();
    if (!judul || !videoUrl) {
      if (req.file) hapusFile(videoUrl);
      return res.status(400).send('Judul dan video (file atau URL) wajib diisi');
    }
    const ref = db.collection('videoKonten').doc(req.params.id);
    const lama = (await ref.get()).data() || {};
    await ref.update({
      judul,
      deskripsi: deskripsi || '',
      videoUrl,
      urutan: parseInt(urutan) || 0,
      aktif: aktif === 'on',
      updatedAt: new Date().toISOString()
    });
    if (lama.videoUrl !== videoUrl) hapusFile(lama.videoUrl);
    res.redirect('/admin/video-konten?success=diperbarui');
  } catch (error) {
    console.error('Error memperbarui video:', error);
    if (req.file) hapusFile(URL_DIR + req.file.filename);
    res.status(500).render('error', { title: 'Error', message: 'Gagal memperbarui video' });
  }
});

// ============================================================================
// HAPUS VIDEO
// ============================================================================
router.post('/:id/delete', async (req, res) => {
  try {
    const ref = db.collection('videoKonten').doc(req.params.id);
    const lama = (await ref.get()).data() || {};
    await ref.delete();
    hapusFile(lama.videoUrl);
    res.redirect('/admin/video-konten?success=dihapus');
  } catch (error) {
    console.error('Error menghapus video:', error);
    res.status(500).render('error', { title: 'Error', message: 'Gagal menghapus video' });
  }
});

module.exports = router;
