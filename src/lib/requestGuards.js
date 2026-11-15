// Запобіжники для запитів, які не можна виконати двічі (створення ЕН на Новій Пошті,
// фіскальний чек, ручний продаж) і спільна перевірка чисел/дат із тіла запиту.
//
// Замок і памʼять ідемпотентності живуть у памʼяті процесу: бекенд — ОДИН Node-процес
// (Render, один інстанс). Якщо інстансів колись стане кілька, ці два механізми треба
// перенести в БД — умовним updateMany-"замком", як у lib/productStockDeduction.js.

// Помилка, текст якої можна показати користувачу як є (error-middleware в index.js віддає
// її зі своїм статусом, а не загальним 500).
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true;
  }
}

const locks = new Set();

// Одночасно виконується лише один fn на ключ; другий паралельний виклик отримує 409, а не
// проходить ту саму перевірку "ще не зроблено" і не робить дію вдруге. Саме так два запити
// "Створити ТТН" на одне замовлення (подвійний клік, Jarvis + кнопка) обидва бачили
// order.ttn === null і створювали ДВІ реальні накладні на Новій Пошті.
async function withLock(key, fn, busyMessage = "Ця дія вже виконується — зачекай кілька секунд") {
  if (locks.has(key)) throw new RequestError(409, busyMessage);
  locks.add(key);
  try {
    return await fn();
  } finally {
    locks.delete(key);
  }
}

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const remembered = new Map(); // key -> { promise, expiresAt }

// Повторний запит із тим самим ключем (clientRequestId з фронтенду) отримує результат
// першого, а не виконує дію ще раз. Потрібно для випадку "запит завис → фронт показав
// помилку → власник натиснув ще раз", коли перший запит на сервері насправді пройшов.
// Запамʼятовується лише успішний результат (keep) — після помилки валідації той самий ключ
// можна чесно повторити з виправленими даними. Без ключа — просто виконує fn.
function once(key, fn, keep = () => true) {
  if (!key) return fn();
  const now = Date.now();
  for (const [k, entry] of remembered) {
    if (entry.expiresAt <= now) remembered.delete(k);
  }
  const hit = remembered.get(key);
  if (hit) return hit.promise;
  const promise = Promise.resolve().then(fn);
  const entry = { promise, expiresAt: now + IDEMPOTENCY_TTL_MS };
  remembered.set(key, entry);
  const forget = () => {
    if (remembered.get(key) === entry) remembered.delete(key);
  };
  promise.then((result) => {
    if (!keep(result)) forget();
  }, forget);
  return promise;
}

// Ключ ідемпотентності запиту: завжди в межах бізнесу й конкретної дії, щоб однакові
// clientRequestId різних бізнесів/ендпоінтів не перетинались.
function idempotencyKey(req, action) {
  const id = req.body?.clientRequestId;
  if (typeof id !== "string" || id.length < 8 || id.length > 100) return null;
  return `${req.businessId}:${action}:${id}`;
}

// Ціле невідʼємне число з тіла запиту (грн, штуки — усі такі поля в схемі Int). Кидає 400 з
// назвою поля замість того, щоб Number("abc") → NaN долітав до Prisma і ставав безликим 500.
function nonNegativeInt(value, label) {
  const n = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(n) || n < 0) throw new RequestError(400, `${label}: потрібне число, 0 або більше`);
  return Math.round(n);
}

// Дата з тіла запиту; порожнє значення → fallback. Невалідний рядок — 400, а не Invalid Date у БД.
function optionalDate(value, label, fallback = new Date()) {
  if (value === undefined || value === null || value === "") return fallback;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new RequestError(400, `${label}: некоректна дата`);
  return d;
}

module.exports = { RequestError, withLock, once, idempotencyKey, nonNegativeInt, optionalDate };
