const express = require('express');
const Module = require('module');
const path = require('path');

const app = express();
const routerFile = path.join(__dirname, 'inspeksi.js');

const originalLoad = Module._load;

Module._load = function(request, parent, isMain) {
    if (parent && parent.filename === routerFile) {
        if (request === '../../middleware/auth') {
            request = '../middleware/auth';
        }

        if (request === '../../config/firebaseAdmin') {
            request = '../config/firebaseAdmin';
        }
    }

    return originalLoad.call(this, request, parent, isMain);
};

try {
    console.log('Memuat router inspeksi...');
    const router = require(routerFile);

    app.use('/admin/inspeksi', router);

    app.listen(3099, '127.0.0.1', () => {
        console.log('');
        console.log('SERVER INSPEKSI AKTIF');
        console.log('URL: http://127.0.0.1:3099/admin/inspeksi');
        console.log('Tekan CTRL+C untuk menghentikan.');
    });
} catch (error) {
    console.error('GAGAL MEMUAT INSPEKSI:', error);
    process.exit(1);
}
