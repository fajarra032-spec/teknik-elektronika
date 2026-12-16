
require('dotenv').config();

const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const session = require('express-session');

const app = express();
const rootDir = path.resolve(__dirname, '..');

// Middleware dasar
app.set('trust proxy', 1);
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(cookieParser());

app.use(session({
    secret: process.env.SESSION_SECRET || 'rahasia-super-secret',
    resave: false,
    saveUninitialized: true,
    cookie: {
        secure: false,
        maxAge: 1000 * 60 * 60 * 24
    }
}));

app.use((req, res, next) => {
    res.locals.session = req.session;
    next();
});

// Konfigurasi EJS
app.set('view engine', 'ejs');
app.set('views', path.join(rootDir, 'views'));

app.use(express.static(path.join(rootDir, 'public')));

try {
    console.log('Memuat router admin inspeksi...');

    // Memuat router yang benar dari aplikasi utama
    const router = require(
        path.join(rootDir, 'routes', 'admin', 'inspeksi.js')
    );

    if (typeof router !== 'function') {
        throw new Error('Router inspeksi bukan fungsi Express Router');
    }

    app.use('/admin/inspeksi', router);

    app.listen(3099, '127.0.0.1', () => {
        console.log('');
        console.log('SERVER INSPEKSI AKTIF');
        console.log('URL: http://127.0.0.1:3099/admin/inspeksi');
        console.log('Tekan CTRL+C untuk menghentikan.');
    });

} catch (error) {
    console.error('GAGAL MEMUAT ROUTER:', error);
    process.exit(1);
}
