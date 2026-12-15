/**
 * helpers/asyncErrors.js
 * Express 4 TIDAK menangkap error/promise-reject dari route async (request menggantung,
 * dan di Node >= 15 proses bisa mati). Modul ini menambalnya agar error diteruskan
 * ke error handler (next(err)).
 * Express 5 sudah melakukannya secara bawaan -> modul ini tidak melakukan apa-apa.
 * Aman dimuat di versi mana pun: bila apa pun gagal, hanya dilewati (tidak pernah crash).
 */
let major = 0;
try { major = parseInt(require('express/package.json').version, 10); } catch (_) { /* abaikan */ }

if (major === 4) {
  try {
    const Layer = require('express/lib/router/layer');
    if (!Layer.prototype.__asyncPatched) {
      Layer.prototype.handle_request = function handle(req, res, next) {
        const fn = this.handle;
        if (fn.length > 3) return next(); // bukan handler biasa (error handler)
        try {
          const ret = fn(req, res, next);
          if (ret && typeof ret.catch === 'function') ret.catch(next);
        } catch (err) {
          next(err);
        }
      };
      Layer.prototype.__asyncPatched = true;
    }
  } catch (e) {
    console.error('[asyncErrors] dilewati:', e.message);
  }
}
