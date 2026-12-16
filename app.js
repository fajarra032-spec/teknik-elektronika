/**
 * app.js - Entry point aplikasi Teknik Elektronika
 * Dengan inisialisasi Firebase async, Sitemap, SEO, dan Webhook
 * 
 * Catatan: createdAt/updatedAt di koleksi 'berita' disimpan sebagai string ISO,
 * bukan Firestore Timestamp, sehingga parsing langsung menggunakan new Date(string).
 */
require('dotenv').config();
require('./helpers/asyncErrors'); // error di route async diteruskan ke error handler (bukan menggantung)

// Jaring pengaman tingkat proses: satu promise gagal tidak boleh mematikan
// seluruh server (yang membuat semua halaman 5xx saat Googlebot datang).
process.on('unhandledRejection', (e) => console.error('❌ unhandledRejection:', e && e.stack || e));
process.on('uncaughtException', (e) => console.error('❌ uncaughtException:', e && e.stack || e));
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const { setFirebaseInstances, getFirebaseInstances } = require('./config/firebaseAdmin');

const app = express();

// Cek kesehatan ringan (tanpa Firestore/sesi) - untuk monitor uptime (mis. UptimeRobot)
// agar kapan server mati/lambat tercatat, dan bisa dicocokkan dengan laporan 5xx Search Console.
app.get('/healthz', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ok: true, uptime: Math.round(process.uptime()), waktu: new Date().toISOString() });
});

// ============================================================================
// MIDDLEWARE GLOBAL
// ============================================================================
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================================
// SESSION CONFIGURATION
// ============================================================================
// Di belakang reverse proxy (Nginx/Cloudflare/hosting) cookie 'secure' butuh trust proxy agar tetap terkirim
app.set('trust proxy', 1);
app.use(cookieParser());
app.use(session({
  secret: process.env.SESSION_SECRET || 'rahasia-super-secret',
  resave: false,
  saveUninitialized: true,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 24 * 14
  }
}));

app.use((req, res, next) => {
  res.locals.session = req.session;
  next();
});

// ============================================================================
// SEO: canonical URL otomatis + blokir indexing halaman privat
// ============================================================================
// Halaman privat (admin/mahasiswa/dosen/auth) tidak boleh diindex Google,
// walaupun crawler tetap bisa "menyasar" ke sana (mis. lewat link internal).
// Header X-Robots-Tag ini jadi lapisan kedua selain Disallow di robots.txt,
// karena Disallow hanya mencegah crawling, bukan menjamin de-index bila
// URL-nya sudah kadung ditemukan Google dari sumber lain.
const SEO_BASE_URL = 'https://elektronika.polidewa.ac.id';
app.use((req, res, next) => {
  const isHalamanPrivat = /^\/(admin|mahasiswa|dosen|auth|webhook)(\/|$)/.test(req.path);
  if (isHalamanPrivat) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.locals.robotsMeta = 'noindex, nofollow';
  } else {
    res.locals.robotsMeta = 'index, follow';
  }
  // URL kanonik tanpa query string (?search=, ?page=, dsb) supaya Google
  // tidak menganggap /berita?page=2 sebagai halaman duplikat dari /berita
  res.locals.canonicalUrl = SEO_BASE_URL + req.path;
  next();
});

// ============================================================================
// VIEW ENGINE
// ============================================================================
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ============================================================================
// SEO, SITEMAP & WEBHOOK (Tanpa Firebase)
// ============================================================================

/**
 * robots.txt - Memberi tahu crawler mana yang diizinkan
 */
app.get('/robots.txt', (req, res) => {
  const robots = `# robots.txt - elektronika.polidewa.ac.id
User-agent: *
Allow: /

# Aset untuk render halaman: Google perlu CSS/JS/gambar agar menilai halaman
# (termasuk tampilan HP) dengan benar. Flyer PMB dipakai untuk pratinjau & Google Images.
Allow: /css/
Allow: /js/
Allow: /images/
Allow: /pmb/flyer

# Area privat / fungsional - tidak bernilai untuk pencarian, hemat crawl budget
Disallow: /admin
Disallow: /mahasiswa
Disallow: /dosen
Disallow: /auth
Disallow: /webhook
Disallow: /notifikasi
Disallow: /pesan
Disallow: /pratinjau
Disallow: /cekmahasiswa
Disallow: /cekdosen
Disallow: /pengajuan
Disallow: /pmb/submit
Disallow: /wp-includes/
Disallow: /wp-admin/

# Variasi URL (pencarian & halaman ke-n) = duplikat; canonical sudah menunjuk halaman utama
Disallow: /*?*search=
Disallow: /*?*page=

Sitemap: https://elektronika.polidewa.ac.id/sitemap.xml
`;
  res.type('text/plain');
  res.send(robots);
});

/**
 * Webhook - Auto deploy dari GitHub dengan security
 */
app.post('/webhook', (req, res) => {
  const crypto = require('crypto');
  const signature = req.headers['x-hub-signature-256'];
  
  // Verifikasi webhook signature (jika WEBHOOK_SECRET di-set)
  if (process.env.WEBHOOK_SECRET) {
    const payload = JSON.stringify(req.body);
    const expectedSignature = 'sha256=' + 
      crypto.createHmac('sha256', process.env.WEBHOOK_SECRET)
        .update(payload)
        .digest('hex');
    
    if (!signature || !crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    )) {
      console.warn('⚠️ Webhook signature tidak valid');
      return res.status(401).send('Unauthorized');
    }
  }
  
  const exec = require('child_process').exec;
  console.log('🔔 Webhook diterima! Memulai deploy...');
  
  exec('/mnt/storage/projects/deploy-teknik-elektronika-webhook.sh', {
    cwd: '/mnt/storage/projects/teknik-elektronika',
    env: {
      ...process.env,
      PM2_HOME: '/mnt/storage/.pm2',
      PATH: '/mnt/storage/npm-global/bin:' + (process.env.PATH || '')
    },
    timeout: 600000,
    maxBuffer: 10 * 1024 * 1024
  }, 
    (error, stdout, stderr) => {
      if (error) {
        console.error('❌ Deploy error:', error);
        return res.status(500).send('Deploy failed');
      }
      console.log('✅ Deploy berhasil!');
      console.log(stdout);
      res.send('OK');
    }
  );
});

/**
 * Sitemap Generator - Statis + Dinamis dari Firebase dengan caching (24 jam)
 *
 * Hemat kuota Firestore:
 *  - cache 24 jam (konten berita/ELK jarang berubah tiap jam)
 *  - hanya satu proses pembuatan pada satu waktu (request bersamaan menunggu
 *    hasil yang sama, bukan masing-masing membaca ribuan dokumen)
 *  - hasil yang TIDAK lengkap (ada query gagal) tidak disimpan penuh: dipakai
 *    cache lama yang lengkap bila ada, dan baru dicoba lagi 5 menit kemudian
 */
let sitemapCache = null;
let sitemapCacheTime = 0;
let sitemapBuilding = null;
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 jam
const RETRY_SITEMAP_GAGAL = 5 * 60 * 1000;  // 5 menit

// Jaring pengaman terakhir: pastikan XML selalu well-formed, apa pun isi datanya.
// - membuang karakter kontrol yang dilarang XML 1.0
// - mengubah '&' mentah menjadi '&amp;' TANPA meng-escape ulang entitas yang sudah benar (&amp; &lt; &#39; dst.)
function bersihkanXml(xml) {
  return String(xml)
    .replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
}

async function buildSitemapXml() {
  const baseUrl = 'https://elektronika.polidewa.ac.id';
  const today = new Date().toISOString().split('T')[0];
  let lengkap = true; // jadi false kalau ada query yang gagal

  // URL Statis
  const staticUrls = [
    { url: '/', changefreq: 'daily', priority: 1.0 },
    { url: '/pmb', changefreq: 'daily', priority: 0.9 },
    { url: '/panduan', changefreq: 'monthly', priority: 0.7 },
    { url: '/ic3', changefreq: 'weekly', priority: 0.7 },
    { url: '/elk-library', changefreq: 'weekly', priority: 0.7 },
    { url: '/berita', changefreq: 'daily', priority: 0.8 },
    { url: '/lulusan', changefreq: 'weekly', priority: 0.6 },
    { url: '/aktivitas', changefreq: 'weekly', priority: 0.6 },
    { url: '/yudisium', changefreq: 'monthly', priority: 0.5 },
    { url: '/kerjasama', changefreq: 'monthly', priority: 0.6 },
    { url: '/peralatan-lab', changefreq: 'weekly', priority: 0.6 },
    { url: '/validasi', changefreq: 'monthly', priority: 0.3 },
    // Catatan: halaman /auth/login dan /auth/register sengaja TIDAK
    // dimasukkan ke sitemap. Halaman login tidak punya nilai konten untuk
    // pencarian dan sebaiknya tidak diindeks Google.
  ];

  // Escape karakter khusus XML (mis. & pada URL gambar Drive)
  const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Segmen path URL: decode dulu lalu encode -> hasil sama untuk slug mentah maupun yang sudah ter-encode (tidak ganda)
  const seg = (v) => { let t = String(v == null ? '' : v); try { t = decodeURIComponent(t); } catch (_) { /* biarkan apa adanya */ } return encodeURIComponent(t); };

  // Info /pmb dinamis: lastmod = terakhir admin mengubah pengaturan, + flyer untuk Google Images
  let pmbInfo = null;
  try { pmbInfo = await require('./helpers/pmbSettingsHelper').getPmbSettings(); } catch (_) { /* sitemap tetap jalan tanpa info PMB */ }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n';

  // URL Statis (tanpa <lastmod>: mengisi "hari ini" terus-menerus membuat
  // Google menganggap tanggal itu tidak dapat dipercaya)
  staticUrls.forEach(item => {
    xml += '  <url>\n';
    xml += `    <loc>${esc(baseUrl + item.url)}</loc>\n`;
    if (item.url === '/pmb' && pmbInfo) {
      const lm = pmbInfo.updatedAt ? new Date(pmbInfo.updatedAt) : null;
      if (lm && !isNaN(lm.getTime())) xml += `    <lastmod>${lm.toISOString().split('T')[0]}</lastmod>\n`;
    }
    xml += `    <changefreq>${item.changefreq}</changefreq>\n`;
    xml += `    <priority>${item.priority}</priority>\n`;
    if (item.url === '/pmb' && pmbInfo && pmbInfo.flyerUrl) {
      xml += '    <image:image>\n';
      xml += `      <image:loc>${esc(baseUrl + pmbInfo.flyerUrl)}</image:loc>\n`;
      xml += `      <image:title>${esc('Flyer PMB Politeknik Dewantara ' + pmbInfo.gelombang + ' ' + pmbInfo.tahunAkademik)}</image:title>\n`;
      xml += '    </image:image>\n';
    }
    xml += '  </url>\n';
  });

  const toDate = (raw) => {
    if (!raw) return null;
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d.toISOString().split('T')[0];
  };

  const db = getFirebaseInstances().db;
  if (!db) {
    console.warn('⚠️ Firestore tidak tersedia, sitemap hanya berisi URL statis.');
    lengkap = false;
  } else {
    // ============================================
    // URL DINAMIS DARI FIREBASE (Berita)
    // ============================================
    // ============================================
    // URL DINAMIS DARI FIREBASE (ELK Library)
    // Hanya karya yang sudah "approved" yang layak
    // muncul di sitemap & diindeks Google - termasuk
    // laporan magang mahasiswa.
    // ============================================
    const elkCollections = [
      { name: 'laporanMagang', changefreq: 'monthly', priority: 0.6 },
      { name: 'penelitian', changefreq: 'monthly', priority: 0.5 },
      { name: 'pengabdian', changefreq: 'monthly', priority: 0.5 },
      { name: 'buku', changefreq: 'monthly', priority: 0.5 },
    ];

    // Semua query dijalankan paralel (jumlah read tetap, tapi lebih cepat)
    const [beritaHasil, ...elkHasil] = await Promise.all([
      db.collection('berita').orderBy('createdAt', 'desc').limit(1000).get()
        .then(snap => ({ snap }))
        .catch(err => { console.error('❌ Gagal ambil berita untuk sitemap:', err.message); return { err }; }),
      ...elkCollections.map(col =>
        db.collection(col.name).where('status', '==', 'approved').limit(1000).get()
          .then(snap => ({ snap, col }))
          .catch(err => { console.error(`❌ Gagal ambil koleksi '${col.name}' untuk sitemap:`, err.message); return { err, col }; })
      )
    ]);

    if (beritaHasil.err) {
      lengkap = false;
    } else {
      beritaHasil.snap.forEach(doc => {
        const data = doc.data();
        const slug = data.slug || doc.id;
        // createdAt/updatedAt adalah string ISO, bukan Firestore Timestamp
        const lastmod = toDate(data.updatedAt) || toDate(data.createdAt) || today;
        xml += '  <url>\n';
        xml += `    <loc>${esc(baseUrl + '/berita/' + seg(slug))}</loc>\n`;
        xml += `    <lastmod>${lastmod}</lastmod>\n`;
        xml += '    <changefreq>weekly</changefreq>\n';
        xml += '    <priority>0.8</priority>\n';
        if (typeof data.gambar === 'string' && /^https:\/\//.test(data.gambar)) {
          xml += `    <image:image><image:loc>${esc(data.gambar)}</image:loc></image:image>\n`;
        }
        xml += '  </url>\n';
      });
    }

    for (const hasil of elkHasil) {
      if (hasil.err) { lengkap = false; continue; }
      hasil.snap.forEach(doc => {
        const data = doc.data();
        const lastmod = toDate(data.approvedAt) || toDate(data.updatedAt) || toDate(data.createdAt) || today;
        xml += '  <url>\n';
        xml += `    <loc>${esc(baseUrl + '/elk-library/' + seg(doc.id))}</loc>\n`;
        xml += `    <lastmod>${lastmod}</lastmod>\n`;
        xml += `    <changefreq>${hasil.col.changefreq}</changefreq>\n`;
        xml += `    <priority>${hasil.col.priority}</priority>\n`;
        xml += '  </url>\n';
      });
    }
  }

  xml += '</urlset>';
  return { xml: bersihkanXml(xml), lengkap };
}

app.get('/sitemap.xml', async (req, res) => {
  res.header('Content-Type', 'application/xml; charset=utf-8');

  // Cache masih berlaku -> kirim langsung (0 read)
  if (sitemapCache && (Date.now() - sitemapCacheTime) < CACHE_DURATION) {
    return res.send(sitemapCache);
  }

  try {
    if (!sitemapBuilding) {
      sitemapBuilding = buildSitemapXml().finally(() => { sitemapBuilding = null; });
    }
    const { xml, lengkap } = await sitemapBuilding;

    if (lengkap) {
      sitemapCache = xml;
      sitemapCacheTime = Date.now();
      return res.send(xml);
    }

    // Hasil tidak lengkap: jangan timpa cache lama yang lengkap. Coba lagi
    // dalam 5 menit (bukan setiap request) supaya kegagalan Firestore tidak
    // memicu pembacaan ulang terus-menerus.
    if (sitemapCache) {
      sitemapCacheTime = Date.now() - CACHE_DURATION + RETRY_SITEMAP_GAGAL;
      return res.send(sitemapCache);
    }
    sitemapCache = xml;
    sitemapCacheTime = Date.now() - CACHE_DURATION + RETRY_SITEMAP_GAGAL;
    return res.send(xml);
  } catch (error) {
    console.error('❌ Gagal membuat sitemap:', error.message);
    if (sitemapCache) return res.send(sitemapCache);
    // Fallback statis: tetap 200 + URL penting, supaya Google tidak mencatat sitemap error
    const b = 'https://elektronika.polidewa.ac.id';
    const urls = ['/', '/pmb', '/berita', '/aktivitas', '/panduan'];
    return res.send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map(u => `  <url><loc>${b}${u}</loc></url>`).join('\n') + '\n</urlset>');
  }
});

// ============================================================================
// INISIALISASI FIREBASE (ASYNC) DAN START SERVER
// ============================================================================
async function startServer() {
  try {
    // Validasi environment variables
    const requiredEnv = ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'];
    const missingEnv = requiredEnv.filter(key => !process.env[key]);
    if (missingEnv.length > 0) {
      throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
    }

    // Import dinamis firebase-admin (ESM)
    const firebaseAdmin = await import('firebase-admin');
    const admin = firebaseAdmin.default;

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        }),
      });
    }

    const db = admin.firestore();
    const auth = admin.auth();

    // Simpan instance ke firebaseAdmin.js (sinkron)
    setFirebaseInstances({ admin, db, auth });
    
    // ============================================================================
    // ROUTES (semua require setelah Firebase siap)
    // ============================================================================
    const { verifyToken, attachUserIfLoggedIn } = require('./middleware/auth');

    // Middleware global (opsional, tidak redirect): supaya req.user tersedia
    // di semua halaman publik (landing, dokumen/layanan, cek data, panduan,
    // berita) - dipakai navbar (partials/header-landing.ejs) untuk
    // menampilkan "Dashboard/Logout" alih-alih "Login" kalau user sudah
    // login. Dipasang di sini (sebelum semua route) supaya berlaku untuk
    // seluruh route publik sekaligus tanpa perlu ditambahkan satu-satu.
    app.use(attachUserIfLoggedIn);

    // ============================================================================
    // BADGE NOTIFIKASI & PESAN DI NAVBAR
    // ============================================================================
    // Menyiapkan res.locals.navNotifikasi & res.locals.navPesan (jumlah belum
    // dibaca + beberapa item terbaru) supaya partials/header.ejs bisa
    // menampilkan lonceng notifikasi & ikon pesan TANPA request AJAX
    // terpisah - datanya sudah ikut ter-render bersama halaman. Hanya jalan
    // kalau user sedang login (req.user sudah diisi attachUserIfLoggedIn di
    // atas); hasil query di-cache singkat (lihat helpers/notificationHelper.js
    // & helpers/messengerHelper.js) supaya tidak membaca Firestore ulang di
    // setiap halaman yang dibuka.
    const { getNavbarSummary: getNavbarNotifSummary } = require('./helpers/notificationHelper');
    const { getNavbarSummary: getNavbarPesanSummary } = require('./helpers/messengerHelper');
    const { cekPengingatDosen } = require('./helpers/dosenReminderHelper');
    const logbookNotif = require('./helpers/logbookNotifHelper');
    const konsultasiReminder = require('./helpers/konsultasiReminderHelper');
    app.use(async (req, res, next) => {
      if (req.user && req.user.id) {
        try {
          // Pengingat otomatis khusus dosen (jadwal mengajar hari ini +
          // tugas belum dinilai) - aman dipanggil tiap request, sudah
          // di-cache 4 jam per dosen di dalam helper-nya sendiri.
          if (req.user.role === 'dosen') {
            await cekPengingatDosen(db, req.user);
          }

          res.locals.popupUser = req.user;   // dipakai pop up login (views/partials/popup_login.ejs)
          // Notifikasi logbook magang: mahasiswa (belum isi hari ini) & dosen PA (menunggu persetujuan)
          try {
            if (req.user.role === 'mahasiswa') {
              await logbookNotif.cekPengingatMahasiswa(db, req.user);
              res.locals.navMhsLogbook = await logbookNotif.cekLogbookHariIni(db, req.user.id);
              // Pengingat konsultasi mingguan: logbook satu minggu sudah lengkap, belum disetujui Dosen PA
              await konsultasiReminder.cekPengingatKonsultasi(db, req.user);
              res.locals.navMhsKonsultasi = await konsultasiReminder.cekKonsultasiMingguan(db, req.user);
            } else if (req.user.role === 'dosen' && req.user.dosenId) {
              res.locals.navDosenMagang = await logbookNotif.getRingkasanPendingDosen(db, req.user.dosenId);
              // Pop up login: pengingat wajib kumpul RPS semester berjalan (hanya dihitung saat login)
              if (req.session && req.session.popupNotif === true) {
                const rps = await require('./helpers/rpsReminderHelper').getStatusRpsDosen(db, req.user.dosenId);
                if (rps.belum.length > 0) res.locals.navDosenRps = rps;
              }
            }
          } catch (e) {
            console.error('Gagal memuat notifikasi logbook:', e.message);
          }

          const [navNotifikasi, navPesan] = await Promise.all([
            getNavbarNotifSummary(db, req.user.id),
            getNavbarPesanSummary(db, req.user.id)
          ]);
          res.locals.navNotifikasi = navNotifikasi;
          res.locals.navPesan = navPesan;
          // Badge pekerjaan admin yang menunggu tindakan (kunjungan industri,
          // peminjaman alat lab, seminar magang) untuk menu "Layanan" di navbar.
          if (req.user.role === 'admin') {
            res.locals.navAdminPending = await require('./helpers/adminBadgeHelper').getAdminPending(db);
          }
        } catch (error) {
          console.error('Gagal memuat badge navbar (notifikasi/pesan):', error);
          res.locals.navNotifikasi = { unreadCount: 0, items: [] };
          res.locals.navPesan = { unreadCount: 0, items: [] };
        }
      }
      next();
    });

    // Invalidasi cache halaman publik: setiap aksi tulis (POST/PUT/PATCH/DELETE)
    // yang berhasil dari panel admin membersihkan cache beranda, daftar berita,
    // aktivitas, lulusan, dosen, dan jumlah enrollment - supaya perubahan admin
    // langsung terlihat, sementara kunjungan biasa (GET) tetap 0 read.
    {
      const { publicPageCache, enrollmentCountCache, dosenCache } = require('./helpers/cache');
      app.use('/admin', (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
          res.on('finish', () => {
            if (res.statusCode < 500) {
              publicPageCache.clear();
              enrollmentCountCache.clear();
              dosenCache.clear(); // nama/foto dosen yang diubah admin langsung terbaca
            }
          });
        }
        next();
      });
    }

    // ROUTES NOTIFIKASI & PESAN (semua role - mahasiswa/dosen/admin)
    app.use('/notifikasi', require('./routes/notifikasi'));
    app.use('/pratinjau', require('./routes/pratinjau'));   // pratinjau dokumen/PDF bersama (lihat dulu, baru unduh/cetak)
    app.use('/pesan', require('./routes/pesan'));

    // ROUTES PUBLIK
    const landingRoutes = require('./routes/landing');
    app.use('/', landingRoutes);

    // ROUTES DOKUMEN (baru)
    app.use('/dokumen', require('./routes/dokumen'));
    app.use('/sop', require('./routes/sop'));   // SOP prodi (publik/internal) + unduh .docx

    // ROUTES PORAL IC3 DIGITAL LITERACY
    const ic3Router = require('./routes/ic3');
    app.use('/ic3', ic3Router);

    const authRoutes = require('./routes/auth');
    app.use('/auth', authRoutes);

    app.get('/api/current-user', verifyToken, (req, res) => {
      res.json({ nama: req.user.nama || '', nim: req.user.nim || '' });
    });

    // SPMP
    const adminSpmpRouter = require('./routes/admin/spmp');
    const dosenSpmpRouter = require('./routes/dosen/spmp');
    app.use('/admin/spmp', adminSpmpRouter);
    app.use('/dosen/spmp', dosenSpmpRouter);

    // Akreditasi Program Studi (LAM Teknik)
    const adminAkreditasiRouter = require('./routes/admin/akreditasi');
    const dosenAkreditasiRouter = require('./routes/dosen/akreditasiRoute');
    app.use('/admin/akreditasi', adminAkreditasiRouter);
    app.use('/dosen/akreditasi', dosenAkreditasiRouter);

    // Tabel data pendukung LKPS (Tabel 1-7)
    const adminAkreditasiTabelRouter = require('./routes/admin/akreditasiTabel');
    const dosenAkreditasiTabelRouter = require('./routes/dosen/akreditasiTabelRoute');
    app.use('/admin/akreditasi/tabel', adminAkreditasiTabelRouter);
    app.use('/dosen/akreditasi/tabel', dosenAkreditasiTabelRouter);

    // Dokumen Kurikulum 2024 (data hardcoded) untuk workspace akreditasi
    app.use('/admin/akreditasi/kurikulum', require('./routes/admin/akreditasiKurikulum'));
    app.use('/dosen/akreditasi/kurikulum', require('./routes/dosen/akreditasiKurikulumRoute'));

    // Tim Persiapan Akreditasi (SK 5666/ELK/POLIDEWA/XI/2026)
    app.use('/admin/akreditasi/tim', require('./routes/admin/akreditasiTim'));
    app.use('/dosen/akreditasi/tim', require('./routes/dosen/akreditasiTimRoute'));

    // Master Dokumen Prodi (buku induk administrasi untuk akreditasi)
    const adminAkreditasiMasterRouter = require('./routes/admin/akreditasiMaster');
    const dosenAkreditasiMasterRouter = require('./routes/dosen/akreditasiMasterRoute');
    app.use('/admin/akreditasi/master', adminAkreditasiMasterRouter);
    app.use('/dosen/akreditasi/master', dosenAkreditasiMasterRouter);

    // Perusahaan magang
    const adminPerusahaanRouter = require('./routes/admin/perusahaan');
    const dosenPerusahaanRouter = require('./routes/dosen/perusahaan');
    app.use('/admin/perusahaan', adminPerusahaanRouter);
    app.use('/dosen/perusahaan', dosenPerusahaanRouter);

    // EDOM
    const mahasiswaEdomRouter = require('./routes/mahasiswa/edom');
    const dosenEdomRouter = require('./routes/dosen/edom');
    const adminEdomRouter = require('./routes/admin/edom');
    app.use('/mahasiswa/edom', mahasiswaEdomRouter);
    app.use('/dosen/edom', dosenEdomRouter);
    app.use('/admin/edom', adminEdomRouter);

    // Kurikulum
    app.get('/dosen/kurikulum/detail/:id', (req, res) => {
      res.render('dosen/kurikulum/detail', { id: req.params.id });
    });
    // CATATAN: /dosen/kurikulum/my-rps ditangani routes/dosen/kurikulum.js (membawa mkList, status RPS, dll.).
    // Jangan buat rute yang merender my_rps tanpa data di sini.

    // Berita (catatan: rute publik /berita/:id sudah ditangani di routes/landing.js)
    const adminBeritaRoutes = require('./routes/admin/berita');
    app.use('/admin/berita', adminBeritaRoutes);

    // Mahasiswa
    const mahasiswaRoutes = require('./routes/mahasiswa/index');
    app.use('/mahasiswa', mahasiswaRoutes);
    const inspeksiRouter = require('./routes/mahasiswa/inspeksi');
    app.use('/mahasiswa/inspeksi', inspeksiRouter);
    const servisanRoutes = require('./routes/mahasiswa/servisan');
    app.use('/mahasiswa/servisan', servisanRoutes);

    // Admin inspeksi & servisan
    const adminInspeksiRouter = require('./routes/admin/inspeksi');
    app.use('/admin/inspeksi', adminInspeksiRouter);
    const adminServisanRoutes = require('./routes/admin/servisan');
    app.use('/admin/servisan', adminServisanRoutes);

    // Dosen
    const dosenSuratRouter = require('./routes/dosen/surat');
    app.use('/dosen/surat', dosenSuratRouter);
    const penelitianRouter = require('./routes/dosen/penelitian');
    const pengabdianRouter = require('./routes/dosen/pengabdian');
    const bukuRouter = require('./routes/dosen/buku');
    app.use('/dosen/penelitian', penelitianRouter);
    app.use('/dosen/pengabdian', pengabdianRouter);
    app.use('/dosen/buku', bukuRouter);
    const dosenSkRouter = require('./routes/dosen/sk');
    app.use('/dosen/sk', dosenSkRouter);
    const dosenRoutes = require('./routes/dosen/index');
    app.use('/dosen', dosenRoutes);
    const adminSkRouter = require('./routes/admin/sk');
    app.use('/admin/sk', adminSkRouter);
    const dosenArtikelRouter = require('./routes/dosen/artikel');
    app.use('/dosen/artikel', dosenArtikelRouter);
    const dosenKalenderRouter = require('./routes/dosen/kalender');
    app.use('/dosen/kalender', dosenKalenderRouter);

    // Admin
    app.use('/admin/sop', require('./routes/admin/sop'));   // Buku Induk SOP (admin)
    const adminRoutes = require('./routes/admin/index');
    app.use('/admin', adminRoutes);
    const adminLaporanMagangRouter = require('./routes/admin/elkLibrary');
    app.use('/admin/laporan-magang', adminLaporanMagangRouter);
    const adminElkLibraryRouter = require('./routes/admin/elkLibrary');
    app.use('/admin/elk-library', adminElkLibraryRouter);

    // Umum
    const elkLibraryRouter = require('./routes/elkLibrary');
    app.use('/elk-library', elkLibraryRouter);
    const mahasiswaKalenderRouter = require('./routes/mahasiswa/kalender');
    app.use('/mahasiswa/kalender', mahasiswaKalenderRouter);

    app.get('/panduan', (req, res) => {
      res.render('landing/panduan', { title: 'Panduan Penggunaan' });
    });

    // Dashboard redirect
    app.get('/dashboard', verifyToken, (req, res) => {
      if (req.user.role === 'admin') res.redirect('/admin/dashboard');
      else if (req.user.role === 'dosen') res.redirect('/dosen/dashboard');
      else res.redirect('/mahasiswa/dashboard');
    });

    // Health Check Endpoint
    app.get('/health', (req, res) => {
      const health = {
        status: 'OK',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        firebase: {
          initialized: true
        }
      };
      res.json(health);
    });

    // ============================================================================
    // HANDLE 404 & ERROR HANDLER
    // ============================================================================
    app.use((req, res) => {
      res.status(404).render('404', {
        title: 'Halaman Tidak Ditemukan',
        user: req.user || null
      });
    });

    app.use((err, req, res, next) => {
      console.error('❌ Error:', err && err.stack || err);
      if (res.headersSent) return next(err);
      // Jangan bocorkan pesan internal ke pengunjung; 503 + Retry-After memberi
      // tahu Googlebot bahwa ini sementara (tidak cepat mengeluarkan halaman dari indeks).
      const kode = Number(err && (err.status || err.statusCode));
      const klien = kode >= 400 && kode < 500; // kesalahan permintaan (upload kebesaran, JSON rusak, dsb.)
      if (klien) {
        res.status(kode);
      } else {
        res.status(503).set('Retry-After', '300');
      }
      const pesan = klien
        ? 'Permintaan tidak dapat diproses. Periksa kembali data yang Anda kirim.'
        : 'Terjadi gangguan sementara. Silakan coba lagi beberapa saat lagi.';
      try {
        res.render('error', {
          title: klien ? 'Permintaan Tidak Valid' : 'Sementara Tidak Tersedia',
          message: pesan,
          user: req.user || null
        });
      } catch (_) {
        res.send(pesan);
      }
    });

    // ============================================================================
    // START SERVER
    // ============================================================================
    const PORT = process.env.PORT || 3000;
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Server running on port ${PORT}`);
      // Penjadwal pengingat kuliah (aman dipanggil berulang; aktif/tidaknya mengikuti pengaturan WhatsApp)
      try { require('./helpers/kuliahReminderHelper').mulai(getFirebaseInstances().db); }
      catch (e) { console.error('[Kuliah] Gagal memulai penjadwal:', e.message); }
    });

    // Graceful shutdown
    process.on('SIGTERM', () => {
      console.log('🛑 SIGTERM received, shutting down gracefully...');
      server.close(() => {
        console.log('✅ Process terminated');
        process.exit(0);
      });
    });

    process.on('SIGINT', () => {
      console.log('🛑 SIGINT received, shutting down gracefully...');
      server.close(() => {
        console.log('✅ Process terminated');
        process.exit(0);
      });
    });

  } catch (error) {
    console.error('❌ Gagal inisialisasi Firebase:', error);
    process.exit(1);
  }
}

startServer();