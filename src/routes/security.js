const asyncRouter = require("../lib/asyncRouter");
const bcrypt = require("bcryptjs");
const { authenticator } = require("otplib");
const qrcode = require("qrcode");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner } = require("../lib/auth");
const { logActivity } = require("../lib/activityLog");

const router = asyncRouter();
router.use(requireAuth);

// GET /api/security/activity-log?limit=100 — тільки коли Business.activityLogEnabled
// увімкнено (за замовчуванням вимкнено). Лише власник — журнал охоплює й дії менеджерів,
// їм самим його бачити не варто (та й вимикання/вмикання все одно лише власнику доступне).
router.get("/activity-log", requireOwner, async (req, res) => {
  const business = await prisma.business.findUnique({
    where: { id: req.businessId },
    select: { activityLogEnabled: true },
  });
  if (!business?.activityLogEnabled) return res.json({ enabled: false, logs: [] });

  const logs = await prisma.activityLog.findMany({
    where: { businessId: req.businessId },
    orderBy: { createdAt: "desc" },
    take: Math.min(Number(req.query.limit) || 100, 300),
  });
  res.json({ enabled: true, logs });
});

// PATCH /api/security/activity-log-enabled — { enabled: true|false }
router.patch("/activity-log-enabled", requireOwner, async (req, res) => {
  const enabled = Boolean(req.body.enabled);
  await prisma.business.update({ where: { id: req.businessId }, data: { activityLogEnabled: enabled } });
  res.json({ activityLogEnabled: enabled });
});

// POST /api/security/2fa/setup — генерує секрет+QR, ще НЕ вмикає 2FA (лише після /confirm
// з реально відсканованим кодом — щоб власник не заблокував собі вхід невдалим сканом).
router.post("/2fa/setup", requireOwner, async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.businessId } });
  if (business.twoFaEnabled) return res.status(400).json({ error: "2FA вже увімкнено" });

  const secret = authenticator.generateSecret();
  await prisma.business.update({ where: { id: req.businessId }, data: { twoFaTempSecret: secret } });
  // email тепер необов'язковий (реєстрація приймає й телефон/Telegram) — без фолбека
  // authenticator.keyuri(null, ...) підписав би обліковий запис в застосунку-автентифікаторі
  // буквально рядком "null", а не назвою бізнесу.
  const otpauth = authenticator.keyuri(business.email || business.phone || business.name, "Wardrobe CRM", secret);
  const qrDataUrl = await qrcode.toDataURL(otpauth);
  res.json({ secret, qrDataUrl });
});

// POST /api/security/2fa/confirm — { code } — перший реальний код із застосунку-
// автентифікатора остаточно вмикає 2FA.
router.post("/2fa/confirm", requireOwner, async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.businessId } });
  if (!business.twoFaTempSecret) return res.status(400).json({ error: "Спочатку виклич /2fa/setup" });

  const ok = authenticator.check(String(req.body.code || "").trim(), business.twoFaTempSecret);
  if (!ok) return res.status(400).json({ error: "Невірний код — спробуй ще раз" });

  await prisma.business.update({
    where: { id: req.businessId },
    data: { twoFaEnabled: true, twoFaSecret: business.twoFaTempSecret, twoFaTempSecret: null },
  });
  await logActivity(req, "security.2fa_enabled");
  res.json({ enabled: true });
});

// POST /api/security/2fa/disable — { password } — знову питає пароль, щоб вимкнути 2FA не
// можна було просто маючи відкриту сесію (напр. хтось інший на тому ж пристрої/сесії).
router.post("/2fa/disable", requireOwner, async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.businessId } });
  const valid = await bcrypt.compare(req.body.password || "", business.passwordHash);
  if (!valid) return res.status(400).json({ error: "Невірний пароль" });

  await prisma.business.update({
    where: { id: req.businessId },
    data: { twoFaEnabled: false, twoFaSecret: null, twoFaTempSecret: null },
  });
  await logActivity(req, "security.2fa_disabled");
  res.json({ enabled: false });
});

module.exports = router;
