const express = require('express');
const router = express.Router();
const { verifyToken, isAdmin } = require('../../middleware/auth');
const { db } = require('../../config/firebaseAdmin');

router.use(verifyToken);
router.use(isAdmin);

router.get('/', async (req, res) => {
  try {
    const snapshot = await db.collection('inspeksi_listrik').orderBy('createdAt', 'desc').get();
    const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.render('admin/inspeksi/index', { title: 'Rekap Inspeksi Listrik', data });
  } catch (err) {
    console.error(err);
    res.status(500).send('Gagal memuat data');
  }
});

// ============ EXPORT SEMUA DATA (CSV) ============
// Akses: GET /admin/inspeksi/export/csv
// Mengambil SELURUH dokumen di koleksi 'inspeksi_listrik' dan mengubahnya
// menjadi satu file CSV yang bisa dibuka di Excel/SPSS/Python/R untuk penelitian.
router.get('/export/csv', async (req, res) => {
  try {
    const snapshot = await db.collection('inspeksi_listrik').orderBy('createdAt', 'desc').get();
    const rows = snapshot.docs.map(doc => flatten({ id: doc.id, ...doc.data() }));

    if (rows.length === 0) {
      return res.status(404).send('Belum ada data inspeksi listrik untuk diekspor');
    }

    // Kumpulkan semua kemungkinan kolom dari seluruh dokumen (field tidak selalu seragam)
    const columns = Array.from(
      rows.reduce((set, row) => {
        Object.keys(row).forEach(k => set.add(k));
        return set;
      }, new Set())
    );

    const csv = toCsv(rows, columns);

    const filename = `inspeksi_listrik_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // BOM supaya karakter non-ASCII tampil benar saat dibuka di Excel
    res.send('\uFEFF' + csv);
  } catch (err) {
    console.error(err);
    res.status(500).send('Gagal mengekspor data');
  }
});

// ============ EXPORT SEMUA DATA (JSON mentah) ============
// Berguna jika butuh struktur data asli (termasuk field nested/array) tanpa diratakan.
router.get('/export/json', async (req, res) => {
  try {
    const snapshot = await db.collection('inspeksi_listrik').orderBy('createdAt', 'desc').get();
    const data = snapshot.docs.map(doc => ({ id: doc.id, ...serializeDates(doc.data()) }));

    const filename = `inspeksi_listrik_${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(err);
    res.status(500).send('Gagal mengekspor data');
  }
});

router.get('/:id', async (req, res) => {
  try {
    const doc = await db.collection('inspeksi_listrik').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).send('Data tidak ditemukan');
    const data = { id: doc.id, ...doc.data() };
    res.render('admin/inspeksi/detail', { title: 'Detail Inspeksi', data });
  } catch (err) {
    console.error(err);
    res.status(500).send('Gagal memuat detail');
  }
});

router.get('/cetak/:id', async (req, res) => {
  try {
    const doc = await db.collection('inspeksi_listrik').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).send('Data tidak ditemukan');
    const data = { id: doc.id, ...doc.data() };
    res.render('admin/inspeksi/cetak', { title: 'Cetak Laporan Inspeksi', data });
  } catch (err) {
    console.error(err);
    res.status(500).send('Gagal memuat data untuk cetak');
  }
});

module.exports = router;

// ---------------- Helper functions ----------------

// Ubah Firestore Timestamp / Date menjadi string ISO agar aman di CSV/JSON
function serializeValue(value) {
  if (value === null || value === undefined) return '';
  // Firestore Timestamp punya method toDate()
  if (typeof value.toDate === 'function') {
    return value.toDate().toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function serializeDates(obj) {
  if (Array.isArray(obj)) return obj.map(serializeDates);
  if (obj && typeof obj === 'object' && typeof obj.toDate !== 'function') {
    const out = {};
    for (const key of Object.keys(obj)) {
      out[key] = serializeDates(obj[key]);
    }
    return out;
  }
  return serializeValue(obj);
}

// Ratakan objek bersarang (nested object/array) menjadi kolom "parent.child"
// supaya setiap dokumen Firestore bisa jadi satu baris CSV yang rapi.
function flatten(obj, prefix = '') {
  const result = {};
  for (const key of Object.keys(obj)) {
    const value = serializeValue(obj[key]);
    const newKey = prefix ? `${prefix}.${key}` : key;

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flatten(value, newKey));
    } else if (Array.isArray(value)) {
      // Array disederhanakan jadi satu string dipisah " | "
      result[newKey] = value
        .map(v => (typeof v === 'object' ? JSON.stringify(serializeDates(v)) : v))
        .join(' | ');
    } else {
      result[newKey] = value;
    }
  }
  return result;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(rows, columns) {
  const header = columns.map(csvEscape).join(',');
  const lines = rows.map(row => columns.map(col => csvEscape(row[col])).join(','));
  return [header, ...lines].join('\r\n');
}
