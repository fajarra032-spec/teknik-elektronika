// routes/ukmElektris.js - halaman UKM Elektris + kelola Proker & Karya
// Pengelola: admin prodi, atau mahasiswa dengan users.adminUkm === true
const express = require('express');
const router = express.Router();
const multer = require('multer');
const sharp = require('sharp');
const { Readable } = require('stream');
const { db } = require('../config/firebaseAdmin');
const { verifyToken, isAdmin } = require('../middleware/auth');
const { invalidateUserProfile } = require('../helpers/cache');

const FOLDER = '17Z02_5zOImG1GYfi_5gvWL97-p6dW5t0'; // folder Drive "Data WEB"
const KOLEKSI = { proker: 'ukmProker', karya: 'ukmKarya' };
const STATUS = ['Rencana', 'Berjalan', 'Selesai'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, f, cb) => cb(null, /^image\/(jpe?g|png|webp)$/.test(f.mimetype))
}).single('foto');

const bolehKelola = (u) => !!u && (u.role === 'admin' || (u.role === 'mahasiswa' && u.adminUkm === true));
const pengelola = [verifyToken, (req, res, next) =>
  bolehKelola(req.user) ? next() : res.status(403).send('Akses ditolak. Hanya pengurus UKM Elektris.')];
const teks = (v, max) => String(v || '').trim().slice(0, max);

async function ambil(jenis) {
  const snap = await db.collection(KOLEKSI[jenis]).orderBy('createdAt', 'desc').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function simpanFoto(file) {
  const drive = require('../config/googleDrive');
  const jpg = await sharp(file.buffer).rotate().resize({ width: 1000, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  const r = await drive.files.create({
    resource: { name: `karya_ukm_${Date.now()}.jpg`, parents: [FOLDER] },
    media: { mimeType: 'image/jpeg', body: Readable.from(jpg) }, fields: 'id'
  });
  await drive.permissions.create({ fileId: r.data.id, requestBody: { role: 'reader', type: 'anyone' } });
  return { fotoUrl: `https://drive.google.com/thumbnail?id=${r.data.id}&sz=w1000`, fotoFileId: r.data.id };
}

router.get('/ukm-elektris', async (req, res) => {
  let proker = [], karya = [];
  try { [proker, karya] = await Promise.all([ambil('proker'), ambil('karya')]); }
  catch (e) { console.error('UKM Elektris:', e.message); }
  res.render('landing/ukm-elektris', { title: 'UKM Elektris', user: req.user || null, proker, karya, bolehKelola: bolehKelola(req.user) });
});

router.get('/ukm-elektris/kelola', pengelola, async (req, res) => {
  const [proker, karya] = await Promise.all([ambil('proker'), ambil('karya')]);
  let pengurus = [];
  if (req.user.role === 'admin') {
    const s = await db.collection('users').where('adminUkm', '==', true).get();
    pengurus = s.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  res.render('landing/ukm-kelola', { title: 'Kelola UKM Elektris', user: req.user, proker, karya, pengurus, STATUS, pesan: teks(req.query.pesan, 150) });
});

const balik = (res, pesan) => res.redirect('/ukm-elektris/kelola?pesan=' + encodeURIComponent(pesan));

// Tambah (tanpa :id) atau ubah (dengan :id)
router.post(['/ukm-elektris/kelola/proker', '/ukm-elektris/kelola/proker/:id'], pengelola, async (req, res) => {
  try {
    const b = req.body;
    const data = { judul: teks(b.judul, 120), deskripsi: teks(b.deskripsi, 1000), waktu: teks(b.waktu, 60),
      status: STATUS.includes(b.status) ? b.status : 'Rencana', updatedBy: req.user.nama || '', updatedAt: new Date().toISOString() };
    if (!data.judul) return balik(res, 'Judul wajib diisi');
    const col = db.collection(KOLEKSI.proker);
    if (req.params.id) await col.doc(req.params.id).update(data);
    else await col.add({ ...data, createdAt: data.updatedAt });
    balik(res, 'Proker tersimpan');
  } catch (e) { console.error(e); balik(res, 'Gagal menyimpan proker'); }
});

router.post('/ukm-elektris/kelola/karya', pengelola, (req, res) => upload(req, res, async (err) => {
  try {
    if (err) return balik(res, 'Foto maksimal 5 MB');
    const b = req.body;
    const tautan = teks(b.tautan, 300);
    const data = { judul: teks(b.judul, 120), deskripsi: teks(b.deskripsi, 1000), pembuat: teks(b.pembuat, 150),
      tautan: /^https?:\/\//i.test(tautan) ? tautan : '', createdBy: req.user.nama || '', createdAt: new Date().toISOString() };
    if (!data.judul) return balik(res, 'Judul wajib diisi');
    if (req.file) Object.assign(data, await simpanFoto(req.file));
    await db.collection(KOLEKSI.karya).add(data);
    balik(res, 'Karya ditambahkan');
  } catch (e) { console.error(e); balik(res, 'Gagal menyimpan karya'); }
}));

router.post('/ukm-elektris/kelola/:jenis/:id/hapus', pengelola, async (req, res, next) => {
  // Express 5 tidak mendukung :jenis(proker|karya), jadi nilainya dicek di sini
  if (!Object.prototype.hasOwnProperty.call(KOLEKSI, req.params.jenis)) return next();
  try {
    const ref = db.collection(KOLEKSI[req.params.jenis]).doc(req.params.id);
    const fileId = ((await ref.get()).data() || {}).fotoFileId;
    await ref.delete();
    if (fileId) await require('../config/googleDrive').files.delete({ fileId }).catch(() => {});
    balik(res, 'Data dihapus');
  } catch (e) { console.error(e); balik(res, 'Gagal menghapus'); }
});

// Hanya admin prodi: beri / cabut akses pengurus berdasarkan NIM
router.post('/ukm-elektris/kelola/pengurus', verifyToken, isAdmin, async (req, res) => {
  try {
    const s = await db.collection('users').where('nim', '==', teks(req.body.nim, 30)).limit(1).get();
    if (s.empty || s.docs[0].data().role !== 'mahasiswa') return balik(res, 'NIM mahasiswa tidak ditemukan');
    const aktif = req.body.aksi !== 'cabut';
    await s.docs[0].ref.update({ adminUkm: aktif });
    invalidateUserProfile(s.docs[0].id);
    balik(res, aktif ? 'Akses pengurus diberikan' : 'Akses pengurus dicabut');
  } catch (e) { console.error(e); balik(res, 'Gagal mengubah akses'); }
});

module.exports = router;
