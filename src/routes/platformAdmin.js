const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");

const router = asyncRouter();

// Окрема авторизація — НЕ через requireAuth/бізнес-логін. Це свідомо: власник платформи
// хоче бачити лічильник юзерів і фідбек БЕЗ входу в жоден акаунт CRM (ні свій, ні чужий).
// Секрет ADMIN_PANEL_TOKEN (env, окремий від ADMIN_EMAIL у routes/admin.js) звіряється
// через заголовок x-admin-token. GET /platform-admin (index.js) — статична сторінка, що
// сама питає токен і шле його в кожному запиті сюди (зберігає в localStorage браузера).
function requirePlatformAdminToken(req, res, next) {
  const configured = process.env.ADMIN_PANEL_TOKEN;
  if (!configured) {
    return res.status(503).json({ error: "ADMIN_PANEL_TOKEN не налаштовано на сервері" });
  }
  const provided = req.headers["x-admin-token"];
  if (!provided || provided !== configured) {
    return res.status(401).json({ error: "Невірний токен адмін-панелі" });
  }
  next();
}
router.use(requirePlatformAdminToken);

// "Активний" = заходив у CRM (будь-хто з бізнесу — власник чи менеджер) за останні N днів.
// lastLoginAt пишеться в lib/auth.js requireAuth, throttled раз/годину.
const ACTIVE_WINDOW_DAYS = 3;

// GET /api/platform-admin/stats — лічильник рахує лише isTest=false, щоб ні
// власні тестові реєстрації розробника, ні бізнес-гості (зайшли-поклацали-пішли, ще навіть не
// реєструвались) не роздували "скільки реально зареєструвалось клієнтів" (власник 2026-09-16:
// гості змішувались з реальними в цих двох картках так само, як раніше змішувались в таблиці).
router.get("/stats", async (req, res) => {
  const activeSince = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const realWhere = { isTest: false };
  const [totalUsers, activeUsers, testUsersCount, newFeedbackCount] = await Promise.all([
    prisma.business.count({ where: realWhere }),
    prisma.business.count({ where: { ...realWhere, lastLoginAt: { gte: activeSince } } }),
    prisma.business.count({ where: { isTest: true, isGuest: false } }),
    prisma.feedback.count({ where: { status: "new" } }),
  ]);
  res.json({ totalUsers, activeUsers, activeWindowDays: ACTIVE_WINDOW_DAYS, testUsersCount, newFeedbackCount });
});

// GET /api/platform-admin/businesses — повний список для контексту (хто зареєстрований,
// коли, коли востаннє заходив, чи позначений тестовим). Фронт сам фільтрує isTest за
// перемикачем "Приховати тестові" — усі дані повертаються завжди, нічого не ховаємо на бекенді.
// phone/telegramUsername — реєстрація приймає email АБО телефон АБО Telegram-юзернейм
// (lib/contact.js), тож email може бути порожнім для акаунтів, зареєстрованих іншим
// контактом — без цих двох полів такі акаунти в таблиці виглядали б як рядок без жодного
// способу зв'язатись (2026-09-02).
router.get("/businesses", async (req, res) => {
  const businesses = await prisma.business.findMany({
    select: {
      id: true, name: true, email: true, phone: true, telegramUsername: true, createdAt: true, lastLoginAt: true,
      isTest: true,
      _count: { select: { products: true, orders: true, chats: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  res.json(businesses);
});

// PATCH /api/platform-admin/businesses/:id/test — { isTest: true|false }. Ручна позначка,
// власник платформи вирішує сам за кожним акаунтом (див. коментар при полі в schema.prisma).
router.patch("/businesses/:id/test", async (req, res) => {
  const business = await prisma.business.update({
    where: { id: req.params.id },
    data: { isTest: Boolean(req.body.isTest) },
    select: { id: true, isTest: true },
  });
  res.json(business);
});

// GET /api/platform-admin/feedback?status=new — фідбек (баг/ідея) з УСІХ бізнесів
// (routes/feedback.js віддає лише "свій", тут — все, з даними бізнесу-автора).
router.get("/feedback", async (req, res) => {
  const { status } = req.query;
  const feedback = await prisma.feedback.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
    take: 300,
    include: { business: { select: { name: true, email: true } } },
  });
  res.json(feedback);
});

// PATCH /api/platform-admin/feedback/:id — { status: "new"|"seen"|"done" }
router.patch("/feedback/:id", async (req, res) => {
  const { status } = req.body;
  if (!["new", "seen", "done"].includes(status)) {
    return res.status(400).json({ error: "status має бути new|seen|done" });
  }
  const entry = await prisma.feedback.update({ where: { id: req.params.id }, data: { status } });
  res.json(entry);
});

// --- OLX outreach tracking (браузерне розширення на сторінках olx.ua) -----------------
// Той самий x-admin-token, що й уся ця панель — розширення власник налаштовує собою,
// нічого спільного з бізнес-акаунтами CRM. sellerId — унікальний ID з URL профілю
// продавця (/uk/list/user/<sellerId>/), НЕ нік (ніки повторюються).

module.exports = router;
