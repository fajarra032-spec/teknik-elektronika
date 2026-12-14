/**
 * routes/admin/berita.js
 * Kelola Berita Prodi - CRUD lengkap dengan upload gambar ke Google Drive
 * Fitur: input tanggal manual
 */

const express = require('express');
const router = express.Router();
const { verifyToken, isAdmin } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');
const drive = require('../../config/googleDrive');
const { Readable } = require('stream');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });

// Upload khusus gambar yang disisipkan di dalam isi berita (maks 5 MB, hanya gambar)
const uploadIsi = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) return cb(null, true);
    cb(new Error('Format gambar harus JPG, PNG, WEBP, atau GIF'));
  }
});

router.use(verifyToken);
router.use(isAdmin);

// ============================================================================
// FUNGSI BANTU
// ============================================================================

async function getBeritaGambarFolderId() {
  const folderName = 'Gambar_Berita';
  const query = await drive.files.list({
    q: `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id)',
  });
  if (query.data.files.length > 0) {
    return query.data.files[0].id;
  } else {
    const folder = await drive.files.create({
      resource: { name: folderName, mimeType: 'application/vnd.google-apps.folder' },
      fields: 'id',
    });
    return folder.data.id;
  }
}


// Upload gambar ke Drive, bagikan publik, dan kembalikan URL yang bisa dipakai di <img>.
// (webViewLink hanya halaman penampil Drive, jadi tidak dipakai.)
async function uploadGambarBerita(file) {
  const folderId = await getBeritaGambarFolderId();
  const fileName = `${Date.now()}_${file.originalname.replace(/\s+/g, '_')}`;
  const response = await drive.files.create({
    resource: { name: fileName, parents: [folderId] },
    media: { mimeType: file.mimetype, body: Readable.from(file.buffer) },
    fields: 'id',
  });
  const fileId = response.data.id;
  await drive.permissions.create({ fileId, requestBody: { role: 'reader', type: 'anyone' } });
  return { fileId, url: `https://drive.google.com/thumbnail?id=${fileId}&sz=w1600` };
}

// Ambil daftar fileId gambar isi dari input form (JSON array di hidden input)
function parseIdGambarIsi(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && /^[\w-]+$/.test(x)) : [];
  } catch (e) { return []; }
}

// Hapus dari Drive gambar isi yang sudah tidak dipakai lagi di teks berita
async function bersihkanGambarIsi(kandidatIds, isi) {
  const dipakai = [];
  for (const id of kandidatIds) {
    if ((isi || '').includes(id)) { dipakai.push(id); continue; }
    try { await drive.files.delete({ fileId: id }); } catch (err) { console.error('Gagal hapus gambar isi:', err.message); }
  }
  return dipakai;
}

// ============================================================================
// UPLOAD GAMBAR UNTUK ISI BERITA (dipanggil AJAX dari form, mengembalikan JSON)
// ============================================================================

router.post('/upload-gambar', (req, res) => {
  uploadIsi.single('gambarIsi')(req, res, async (err) => {
    if (err) {
      const pesan = err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran gambar maksimal 5 MB' : err.message;
      return res.status(400).json({ error: pesan });
    }
    if (!req.file) return res.status(400).json({ error: 'File gambar tidak ditemukan' });
    try {
      const up = await uploadGambarBerita(req.file);
      res.json({ fileId: up.fileId, url: up.url, nama: req.file.originalname });
    } catch (e) {
      console.error('Error upload gambar isi:', e);
      res.status(500).json({ error: 'Gagal upload gambar ke Drive' });
    }
  });
});

// ============================================================================
// DAFTAR BERITA
// ============================================================================

router.get('/', async (req, res) => {
  try {
    const snapshot = await db.collection('berita').orderBy('tanggal', 'desc').get();
    const berita = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.render('admin/berita', { title: 'Kelola Berita', berita, success: req.query.success });
  } catch (error) {
    console.error('Error mengambil berita:', error);
    res.status(500).render('error', { message: 'Gagal mengambil data berita' });
  }
});

// ============================================================================
// TAMBAH BERITA
// ============================================================================

router.get('/create', (req, res) => {
  res.render('admin/berita_form', { 
    title: 'Tambah Berita', 
    berita: null, 
    action: 'tambah',
    user: req.user  // <-- kirim user agar tidak error di view
  });
});

router.post('/', upload.single('gambar'), async (req, res) => {
  try {
    const { judul, isi, penulis, sumber, tanggal, gambarUrl } = req.body;
    const file = req.file;

    if (!judul || !isi) {
      return res.status(400).send('Judul dan isi berita wajib diisi');
    }

    // Proses tanggal
    let tanggalFinal;
    if (tanggal && tanggal.trim() !== '') {
      tanggalFinal = new Date(tanggal).toISOString();
    } else {
      tanggalFinal = new Date().toISOString();
    }

    let gambar = null;
    let gambarFileId = null;

    // Prioritas: jika ada file upload, simpan ke Drive
    if (file) {
      const up = await uploadGambarBerita(file);
      gambar = up.url;
      gambarFileId = up.fileId;
    } 
    // Jika tidak ada file tapi ada gambarUrl dari input manual (misal ImgBB)
    else if (gambarUrl && gambarUrl.trim() !== '') {
      gambar = gambarUrl;
    }

    const gambarIsiFileIds = await bersihkanGambarIsi(parseIdGambarIsi(req.body.gambarIsiIds), isi);

    await db.collection('berita').add({
      judul,
      isi,
      gambarIsiFileIds,
      penulis: penulis || req.user.nama || 'Admin',
      sumber: sumber || '',
      gambar,
      gambarFileId,
      tanggal: tanggalFinal,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    res.redirect('/admin/berita?success=ditambahkan');
  } catch (error) {
    console.error('Error tambah berita:', error);
    res.status(500).send('Gagal menambah berita: ' + error.message);
  }
});

// ============================================================================
// EDIT BERITA
// ============================================================================

router.get('/:id/edit', async (req, res) => {
  try {
    const doc = await db.collection('berita').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).send('Berita tidak ditemukan');
    const berita = { id: doc.id, ...doc.data() };
    res.render('admin/berita_form', { 
      title: 'Edit Berita', 
      berita, 
      action: 'edit',
      user: req.user  // <-- kirim user
    });
  } catch (error) {
    console.error('Error ambil berita:', error);
    res.status(500).render('error', { message: 'Gagal mengambil data berita' });
  }
});

router.post('/:id/update', upload.single('gambar'), async (req, res) => {
  try {
    const { judul, isi, penulis, sumber, tanggal, gambarUrl } = req.body;
    const file = req.file;
    const docRef = db.collection('berita').doc(req.params.id);
    const doc = await docRef.get();

    if (!doc.exists) return res.status(404).send('Berita tidak ditemukan');
    const oldData = doc.data();

    const updateData = {
      judul,
      isi,
      penulis: penulis || oldData.penulis,
      sumber: sumber || '',
      updatedAt: new Date().toISOString()
    };

    // Update tanggal jika diisi
    if (tanggal && tanggal.trim() !== '') {
      updateData.tanggal = new Date(tanggal).toISOString();
    }

    // Proses gambar: prioritas file upload, lalu URL manual
    if (file) {
      // Hapus gambar lama jika ada
      if (oldData.gambarFileId) {
        try { await drive.files.delete({ fileId: oldData.gambarFileId }); } catch (err) { console.error('Gagal hapus gambar lama:', err); }
      }
      const up = await uploadGambarBerita(file);
      updateData.gambar = up.url;
      updateData.gambarFileId = up.fileId;
    } 
    else if (gambarUrl && gambarUrl.trim() !== '') {
      // Jika tidak ada file upload, gunakan URL manual
      updateData.gambar = gambarUrl;
      // Hapus gambarFileId jika ada karena sekarang pakai URL eksternal
      updateData.gambarFileId = null;
    }

    // Gambar di dalam isi: hapus dari Drive yang sudah dibuang dari teks
    const kandidat = [...new Set([...(oldData.gambarIsiFileIds || []), ...parseIdGambarIsi(req.body.gambarIsiIds)])];
    updateData.gambarIsiFileIds = await bersihkanGambarIsi(kandidat, isi);

    await docRef.update(updateData);
    res.redirect('/admin/berita?success=diupdate');
  } catch (error) {
    console.error('Error update berita:', error);
    res.status(500).send('Gagal update berita: ' + error.message);
  }
});

// ============================================================================
// HAPUS BERITA
// ============================================================================

router.post('/:id/delete', async (req, res) => {
  try {
    const docRef = db.collection('berita').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).send('Berita tidak ditemukan');
    }
    const data = doc.data();

    if (data.gambarFileId) {
      try {
        await drive.files.delete({ fileId: data.gambarFileId });
      } catch (err) {
        console.error('Gagal hapus gambar berita:', err);
      }
    }

    for (const id of (data.gambarIsiFileIds || [])) {
      try { await drive.files.delete({ fileId: id }); } catch (err) { console.error('Gagal hapus gambar isi:', err.message); }
    }

    await docRef.delete();
    res.redirect('/admin/berita?success=dihapus');
  } catch (error) {
    console.error('Error hapus berita:', error);
    res.status(500).send('Gagal hapus berita');
  }
});

module.exports = router;