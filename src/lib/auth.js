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
      select: { lastLoginAt: true },
    });
    if (!business) return res.status(401).json({ error: "Бізнес не знайдено — акаунт видалено" });

    // Позначка "активний" для platform-admin панелі (routes/platformAdmin.js). Throttled до
    // раз/годину — інакше кожен запит CRM (їх сотні на сесію) писав би в Business при кожному
    // виклику. Fire-and-forget (без await) — це best-effort метрика, не має сповільнювати
    // чи ламати реальний запит, якщо запис несподівано не вдасться.
    if (!business.lastLoginAt || Date.now() - business.lastLoginAt.getTime() > 60 * 60 * 1000) {
      prisma.business
        .update({ where: { id: req.businessId }, data: { lastLoginAt: new Date() } })
        .catch((err) => console.error("[lastLoginAt]", err.message));
    }
  } catch (err) {
    return next(err);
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
};
