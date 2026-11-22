require("dotenv").config();
const express = require("express");
const cors = require("cors");
const authRouter = require("./routes/auth");
const productsRouter = require("./routes/products");
const chatsRouter = require("./routes/chats");
const ordersRouter = require("./routes/orders");
const statsRouter = require("./routes/stats");
const integrationsRouter = require("./routes/integrations");
const marketplaceRouter = require("./routes/marketplace");
const transactionsRouter = require("./routes/transactions");
const settingsRouter = require("./routes/settings");
const feedbackRouter = require("./routes/feedback");
const membersRouter = require("./routes/members");
const reportsRouter = require("./routes/reports");
const notificationsRouter = require("./routes/notifications");
const adminRouter = require("./routes/admin");
const platformAdminRouter = require("./routes/platformAdmin");
const leadBotRouter = require("./routes/leadBot");
const leadSendBotRouter = require("./routes/leadSendBot");
const supplyItemsRouter = require("./routes/supplyItems");
const securityRouter = require("./routes/security");
const notesRouter = require("./routes/notes");
const billingRouter = require("./routes/billing");
const importCrmRouter = require("./routes/importCrm");
const adsaiReadRouter = require("./routes/adsaiRead");
const telegramWebhook = require("./webhooks/telegram");
const instagramWebhook = require("./webhooks/instagram");
const websiteWebhook = require("./webhooks/website");
const monobankWebhook = require("./webhooks/monobank");
const payWebhook = require("./webhooks/pay");
const prismaClient = require("./lib/prisma");

const app = express();
// Render (і будь-який реверс-проксі перед нами) ставить один хоп між реальним клієнтом і
// нами — без цього req.ip завжди повертав би IP самого проксі для КОЖНОГО запиту, і
// rate-лімітер (lib/rateLimit.js) рахував би всіх користувачів як одного (один активний
// власник міг би випадково заблокувати логін усім іншим).
app.set("trust proxy", 1);

// Поки фронтенд ішов лише через Vite dev-проксі (той самий origin, що бекенд у dev), CORS
// не був потрібен узагалі. Продакшн-деплой на Vercel (окремий домен від Render) уже
// підпадає під браузерний CORS — без цього fetch("/api/...") з чужого origin просто падав би
// без жодного зрозумілого повідомлення. FRONTEND_URL — той самий env var, що вже
// використовується для OAuth-редіректів (routes/integrations.js); localhost:5173 лишається
// дозволеним завжди, щоб не зламати звичайну локальну розробку. BACKEND_URL/localhost:PORT —
// потрібні для сторінки /platform-admin (index.js нижче): вона звертається до /api/
// platform-admin/* на СВОЄМУ ж origin (self-fetch), і браузер шле заголовок Origin навіть для
// того самого хоста, коли запит не "простий" (PATCH з кастомним заголовком x-admin-token) —
// без цього PATCH у панелі падав з "Not allowed by CORS".
const allowedOrigins = new Set([
  process.env.FRONTEND_URL,
  process.env.BACKEND_URL,
  "http://localhost:5173",
  `http://localhost:${process.env.PORT || 4000}`,
].filter(Boolean));
app.use(cors({
  origin: (origin, callback) => {
    // chrome-extension://<id> — браузерне розширення "OLX-трекер розсилки"
    // (olx-outreach-extension/background.js), яке б'є в /api/platform-admin/olx-outreach.
    // Це не публічний вебсайт, тож дозволяємо будь-який ID розширення, а не один конкретний —
    // ID міняється, якщо колись перевстановити розширення без "Load unpacked" з тим самим шляхом.
    if (!origin || allowedOrigins.has(origin) || origin.startsWith("chrome-extension://")) {
      return callback(null, true);
    }
    callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
}));

app.use(express.json({
  limit: "5mb", // фото товарів на маркетплейсі йдуть як base64 у JSON
  // Зберігаємо сирий буфер тіла запиту — потрібен вебхуку Instagram (webhooks/instagram.js),
  // щоб порахувати HMAC і звірити з X-Hub-Signature-256 від Meta: після того, як express.json
  // розпарсить тіло в об'єкт, точний байтовий вигляд оригінального JSON втрачається (пробіли,
  // порядок ключів тощо), і підпис Meta, порахований на оригінальних байтах, більше не зійдеться.
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
// Meta шле підтвердження видалення даних (data deletion callback) як form-data
app.use(express.urlencoded({ extended: true }));

// --- Авторизація бізнесів (мультитенантність) ---
app.use("/api/auth", authRouter);

// --- API для фронтенду (дашборд) ---
app.use("/api/products", productsRouter);
app.use("/api/chats", chatsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/stats", statsRouter);
app.use("/api/integrations", integrationsRouter);
app.use("/api/marketplace", marketplaceRouter);
app.use("/api/transactions", transactionsRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/feedback", feedbackRouter);
app.use("/api/members", membersRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/admin", adminRouter);
app.use("/api/platform-admin", platformAdminRouter);
app.use("/api/lead-bot", leadBotRouter);
// Навмисно ОКРЕМИЙ верхньорівневий шлях, не "/api/lead-bot/send" — інакше запит спершу
// впав би в leadBotRouter вище (router.use(requireLeadBotToken) спрацьовує для БУДЬ-якого
// підшляху під /api/lead-bot ще до перевірки конкретних роутів) і повертав би 401 з іншим
// токеном, так і не діставшись цього роутера.
app.use("/api/lead-send-bot", leadSendBotRouter);
app.use("/api/supply-items", supplyItemsRouter);
app.use("/api/security", securityRouter);
app.use("/api/notes", notesRouter);
app.use("/api/billing", billingRouter);
app.use("/api/import", importCrmRouter);
// AdsAI (окремий продукт) — read-only, власна авторизація ключем всередині роута, НЕ
// requireAuth/JWT власника (routes/adsaiRead.js).
app.use("/api/adsai", adsaiReadRouter);

// --- Вебхуки, куди Telegram/Instagram шлють вхідні повідомлення ---
app.use("/webhooks/telegram", telegramWebhook);
app.use("/webhooks/instagram", instagramWebhook);
app.use("/webhooks/website", websiteWebhook);
app.use("/webhooks/monobank", monobankWebhook);
// Публічне посилання на оплату замовлення (не /webhooks/* — клієнт відкриває це в браузері
// сам, це не callback від стороннього сервісу) — див. коментар у webhooks/pay.js.
app.use("/pay", payWebhook);
app.use(require("./routes/stockPage"));

// Маршрути з повними шляхами всередині (/api/jarvis/..., /api/novaposhta/..., /api/orders/:id/
// create-ttn, ручні синки) — тому без префікса. Раніше ці ~450 рядків жили прямо в цьому файлі.
app.use(require("./routes/jarvis"));
app.use(require("./routes/novaposhta"));
app.use(require("./routes/manualSync"));

// commit — Render сам виставляє RENDER_GIT_COMMIT для кожного деплою (env var, не наш код) —
// дає простий спосіб перевірити curl'ом, чи прод уже підхопив останній push, а не гадати.
app.get("/health", (req, res) => res.json({ ok: true, commit: (process.env.RENDER_GIT_COMMIT || "local").slice(0, 7) }));

app.use(require("./routes/publicPages"));

// Фонові задачі за розкладом — jobs/schedule.js (реєструються при підключенні модуля).
require("./jobs/schedule");

// Єдина точка обробки помилок з усіх роутів (звичайних throw і async, які довели сюди
// через asyncRouter/next(err)). Без цього middleware Express 4 не має куди віддати
// помилку — і вона або мовчки губиться, або (для необроблених rejections) валить процес.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // RequestError (lib/requestGuards.js) — очікувана відмова з текстом для користувача
  // (некоректне число в полі, дія вже виконується), а не збій сервера: віддаємо як є.
  if (err.expose && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.message });
  }
  console.error("Unhandled route error:", err);
  // /platform-admin — внутрішній інструмент за токеном, не публічний customer-facing роут,
  // тож безпечно повернути реальний текст помилки замість загальної фрази. Тимчасово (2026-08-14)
  // саме для діагностики розширення OLX-трекера — сюди долітають й помилки з CORS-мідлвари/
  // express.json(), які route-level try/catch у platformAdmin.js не ловить (вони кидаються
  // ДО того, як запит взагалі дістається роуту).
  if (req.path.startsWith("/api/platform-admin")) {
    return res.status(500).json({ error: err.message, code: err.code || null });
  }
  res.status(500).json({ error: "Внутрішня помилка сервера. Спробуйте ще раз за хвилину." });
});

// Останній рубіж: якщо помилка все ж проскочить повз middleware вище (наприклад, з коду
// поза HTTP-запитом), логуємо її, а не даємо Node вбити весь процес через один непійманий reject.
process.on("unhandledRejection", (err) => {
  console.error("Unhandled promise rejection:", err);
});

// AI-підказки під чатами (Chat.aiNote) — сесійна річ: показують результат останньої
// перевірки, поки CRM відкрита. Раніше вони лежали в БД без обмеження й "висіли" в списку
// чатів тижнями після закриття застосунку, навіть коли вже неактуальні. Кожен старт бекенда
// (= новий запуск desktop-застосунку, той самий процес, що спавниться в electron/main.cjs)
// прибирає всі старі підказки — власник побачить лише те, що перевірить заново цього разу.
// УВАГА: це покриває лише desktop (Electron перезапускає весь бекенд-процес разом із
// застосунком). На проді (Render) бекенд — довгоживучий процес, який власник НЕ перезапускає,
// відкриваючи/закриваючи PWA чи сайт на телефоні — для цього є ОКРЕМИЙ, per-businessId
// ендпоінт POST /api/chats/clear-stale-ai-notes (routes/chats.js), який фронтенд викликає сам
// при старті сесії. Цей блок лишається як додатковий "чистий старт" для всіх бізнесів одразу
// (напр. локальна розробка), не єдине джерело правди більше.
prismaClient.chat
  .updateMany({ where: { aiNote: { not: null } }, data: { aiNote: null, aiMismatch: false } })
  .then(({ count }) => {
    if (count) console.log(`[startup] очищено ${count} застарілих AI-підказок`);
  })
  .catch((err) => console.error("[startup] не вдалось очистити aiNote:", err.message));

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Wardrobe backend запущено на http://localhost:${PORT}`);
});
