// Легкий rate limiter у пам'яті процесу (без Redis/зовнішніх залежностей — цей бекенд і так
// один процес на бізнес, розподілений лічильник тут не потрібен). Захищає найчутливіші
// публічні роути (логін, реєстрація, забув пароль) від брутфорсу/спаму — раніше на них не
// було жодного обмеження запитів.
const buckets = new Map(); // key ("ip:route") -> { count, resetAt }

function rateLimit({ windowMs, max, message }) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (bucket.count >= max) {
      return res.status(429).json({ error: message || "Забагато спроб. Спробуй ще раз трохи пізніше." });
    }
    bucket.count += 1;
    next();
  };
}

// Періодично прибираємо прострочені записи, щоб мапа не росла безмежно на довгоживучому процесі.
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (now > bucket.resetAt) buckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

module.exports = { rateLimit };
