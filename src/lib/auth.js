const jwt = require("jsonwebtoken");
const prisma = require("./prisma");

const JWT_SECRET = process.env.JWT_SECRET;

function signToken(business) {
  return jwt.sign({ businessId: business.id }, JWT_SECRET, { expiresIn: "30d" });
}

// Токен менеджера — той самий businessId (щоб усі роути з req.businessId працювали як є),
// плюс memberId, за яким requirePermission звіряє дозволи. Власник (signToken вище) memberId
// не має взагалі — це і є ознака повного доступу.
function signMemberToken(member) {
  return jwt.sign({ businessId: member.businessId, memberId: member.id }, JWT_SECRET, { expiresIn: "30d" });
}

// Короткоживучий токен для посилання скидання пароля (1 година, окремий тип
// claim'у, щоб його не можна було переплутати зі звичайним токеном сесії).
function signResetToken(business) {
  return jwt.sign({ businessId: business.id, type: "reset" }, JWT_SECRET, { expiresIn: "1h" });
}

function verifyResetToken(token) {
  const payload = jwt.verify(token, JWT_SECRET);
  if (payload.type !== "reset") throw new Error("Невірний тип токена");
  return payload;
}

// Грейс-період ПІСЛЯ дедлайну (кінець тріалу), перш ніж реально блокувати запити — той самий
// день, коли тріал закінчився, лишається доступним (власник побачить попередження "останній
// день", а не одразу зламаний застосунок). 2026-09-05: раніше цей гейт порівнював ТОЧНИЙ
// момент (trialEndsAt < now) — блокував рівно тієї секунди, коли тріал минав, тоді як
// routes/billing.js GET /status.blocked (те саме поле, що вирішує, чи фронт покаже paywall-
// екран) рахував по ДНЯХ (Math.ceil) і лишався false ще майже добу. Наслідок: до доби реальних
// 402 на кожен запит БЕЗ жодного paywall-екрана — власник бачив просто зламаний CRM. Тепер
// обидва місця рахують той самий грейс-період через ОДНУ функцію нижче — не друга паралельна
// правда.
const TRIAL_GRACE_MS = 24 * 60 * 60 * 1000;
function isPastDeadlineWithGrace(deadlineAt) {
  if (!deadlineAt) return false;
  return deadlineAt.getTime() + TRIAL_GRACE_MS <= Date.now();
}

// Перевіряє JWT з заголовка Authorization: Bearer <token> і кладе businessId (+ memberId,
// якщо це менеджер, а не власник) у req. Потім звіряє підписку (Business.trialEndsAt/
// subscriptionActive) — єдине місце гейту, бо requireAuth уже стоїть перед кожним захищеним
// роутом (router.use(requireAuth) чи по-роутно), тож нового мідлвара в кожен файл додавати
// не треба. /api/billing/* завжди виключено — інакше неможливо було б навіть побачити
// статус і оплатити. trialEndsAt=null (усі бізнеси, зареєстровані ДО цієї фічі) НІКОЛИ не
// блокується сама собою — це свідоме рішення власника платформи, а не автоматичне заднім
// числом (routes/auth.js виставляє trialEndsAt лише НОВИМ реєстраціям).
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Потрібна авторизація (немає токена)" });

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: "Недійсний або прострочений токен" });
  }
  req.businessId = payload.businessId;
  req.memberId = payload.memberId || null;

  try {
    const business = await prisma.business.findUnique({
      where: { id: req.businessId },
      select: { trialEndsAt: true, subscriptionActive: true, lastLoginAt: true },
    });
    // Бізнес видалено (адмін вручну, чи нічний cron покинутих гостей — index.js), а токен у
    // localStorage лишається "валідним" за підписом JWT ще до 30 днів. Без цієї перевірки
    // застосунок тихо йшов далі з businessId-привидом — кожен наступний запит повертав би
    // null/порожньо чи падав по-різному в кожному роуті окремо, замість ОДНОГО чіткого сигналу.
    // 401 тут — той самий код, який api() у фронтенді вже й так трактує як "сесія закінчилась":
    // чистить localStorage і перезавантажує сторінку, після чого App.jsx сам заводить НОВИЙ
    // гостьовий бізнес — людина просто продовжує з чистого аркуша, а не бачить биту сторінку.
    // Виявлено 2026-09-13: власник масово прибирав покинуті тестові гостьові акаунти й міг
    // випадково зачепити чийсь реальний, ще не "закріплений" токен.
    if (!business) return res.status(401).json({ error: "Бізнес не знайдено — акаунт видалено" });

    if (!req.originalUrl.startsWith("/api/billing")) {
      if (!business.subscriptionActive && isPastDeadlineWithGrace(business.trialEndsAt)) {
        return res.status(402).json({
          error: "Безкоштовний період закінчився — підключи підписку в розділі «Підписка», щоб продовжити користуватись CRM.",
          code: "SUBSCRIPTION_REQUIRED",
        });
      }
      // Позначка "активний" для platform-admin панелі (routes/platformAdmin.js). Throttled до
      // раз/годину — інакше кожен запит CRM (їх сотні на сесію) писав би в Business при кожному
      // виклику. Fire-and-forget (без await) — це best-effort метрика, не має сповільнювати
      // чи ламати реальний запит, якщо запис несподівано не вдасться.
      if (!business.lastLoginAt || Date.now() - business.lastLoginAt.getTime() > 60 * 60 * 1000) {
        prisma.business
          .update({ where: { id: req.businessId }, data: { lastLoginAt: new Date() } })
          .catch((err) => console.error("[lastLoginAt]", err.message));
      }
    }
  } catch (err) {
    // Технічний збій перевірки (напр. тимчасова недоступність БД) не повинен ламати весь
    // застосунок — краще пропустити гейт цього разу, ніж покласти доступ. Це виключно про
    // ПОМИЛКУ запиту, не про "бізнеса нема" — той випадок оброблено вище, до цього catch.
    console.error("[subscription-gate]", err.message);
  }

  next();
}

// Лише власник бізнесу (не менеджер) — для Налаштувань, Інтеграцій, керування командою.
// Навмисно жорстко, без жодного прапорця дозволу: інакше менеджер міг би підвищити собі
// права чи запросити ще когось.
function requireOwner(req, res, next) {
  if (req.memberId) return res.status(403).json({ error: "Лише власник бізнесу може це робити" });
  next();
}

const PERMISSION_FIELDS = {
  chats: "canChats",
  products: "canProducts",
  novaposhta: "canNovaPoshta",
  market: "canMarket",
  finance: "canFinance",
  jarvis: "canJarvis",
};

// Власник (немає memberId у токені) завжди має повний доступ. Менеджер — лише якщо
// відповідний прапорець дозволу увімкнено власником, і лише поки акаунт "active"
// (пройшов запрошення) — pending ще не має пароля, тож і так не міг би залогінитись.
function requirePermission(section) {
  const field = PERMISSION_FIELDS[section];
  return async (req, res, next) => {
    if (!req.memberId) return next();
    const member = await prisma.member.findFirst({ where: { id: req.memberId, businessId: req.businessId } });
    if (!member || member.status !== "active") {
      return res.status(401).json({ error: "Недійсний або деактивований акаунт" });
    }
    if (!member[field]) {
      return res.status(403).json({ error: "Немає дозволу на цю дію — зверніться до власника бізнесу" });
    }
    next();
  };
}

module.exports = {
  signToken,
  signMemberToken,
  signResetToken,
  verifyResetToken,
  requireAuth,
  requireOwner,
  requirePermission,
  // Експортовано для routes/billing.js GET /status — той самий грейс-період має рахувати й
  // поле `blocked`, яке вирішує, чи фронт покаже paywall-екран (не друга паралельна правда).
  isPastDeadlineWithGrace,
  // Експортовано для routes/platformAdmin.js "Скоротити тріал" — той гейт свідомо ХОЧЕ
  // заблокувати підозрілий акаунт НЕГАЙНО (не через добу грейс-періоду), тож ставить
  // trialEndsAt у минуле рівно на цю константу — TRIAL_GRACE_MS вже "вичерпаний" на момент
  // запису.
  TRIAL_GRACE_MS,
};
