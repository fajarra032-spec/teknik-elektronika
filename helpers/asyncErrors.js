/**
 * helpers/asyncErrors.js
 * Express 4 TIDAK menangkap error/promise-reject dari route async. Akibatnya
 * request menggantung sampai timeout (502/504) dan, di Node >= 15, proses bisa
 * mati. Modul ini membuat semua error dari handler async diteruskan ke
 * error handler Express (next(err)). Tanpa dependensi tambahan.
 * Wajib di-require SEKALI di app.js sebelum route dipakai.
 */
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
