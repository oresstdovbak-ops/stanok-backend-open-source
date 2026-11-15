const express = require("express");

const isAsyncFn = (fn) => fn && fn.constructor && fn.constructor.name === "AsyncFunction";

// Express 4 не ловить помилки з async-хендлерів автоматично — необроблений reject
// (наприклад, тимчасовий обрив зв'язку з Neon) вбиває весь Node-процес, а не тільки
// поточний запит. Ця обгортка ловить будь-яку помилку з async-роута і передає її в
// error-middleware через next(err), замість того щоб класти весь сервер через одну невдалу БД-операцію.
function asyncRouter() {
  const router = express.Router();
  for (const method of ["get", "post", "patch", "put", "delete"]) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) => {
      const wrapped = handlers.map((h) =>
        isAsyncFn(h) ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next) : h
      );
      return original(path, ...wrapped);
    };
  }
  return router;
}

module.exports = asyncRouter;
