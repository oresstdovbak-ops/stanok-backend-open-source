const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth, requireOwner } = require("../lib/auth");

const router = asyncRouter();
router.use(requireAuth, requireOwner);

// Немає повноцінного суперюзера в системі (кожен Business — рівноправний окремий тенант),
// тож "хто може ставити перевірену позначку на Ринку" звіряємо просто за поштою власника
// платформи з ADMIN_EMAIL (через кому, якщо треба кілька) — найпростіший безпечний спосіб
// на старті, поки перевірених бізнесів мало і робиться це вручну.
async function requirePlatformAdmin(req, res, next) {
  const adminEmails = (process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (adminEmails.length === 0) return res.status(403).json({ error: "Адмін-функції не налаштовано на сервері (ADMIN_EMAIL)" });
  const business = await prisma.business.findUnique({ where: { id: req.businessId }, select: { email: true } });
  // email тепер необов'язковий (реєстрація приймає й телефон/Telegram) — без цієї перевірки
  // business.email.toLowerCase() падав би з TypeError для будь-якого власника без пошти.
  if (!business?.email || !adminEmails.includes(business.email.toLowerCase())) {
    return res.status(403).json({ error: "Немає доступу" });
  }
  next();
}

// GET /api/admin/businesses?search=... — для позначення "перевірений" на Ринку
router.get("/businesses", requirePlatformAdmin, async (req, res) => {
  const { search } = req.query;
  const businesses = await prisma.business.findMany({
    where: search
      ? { OR: [{ name: { contains: search, mode: "insensitive" } }, { email: { contains: search, mode: "insensitive" } }] }
      : undefined,
    select: { id: true, name: true, email: true, verified: true, verifiedAt: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: 200,
  });
  res.json(businesses);
});

// PATCH /api/admin/businesses/:id/verify — { verified: true|false }
router.patch("/businesses/:id/verify", requirePlatformAdmin, async (req, res) => {
  const verified = Boolean(req.body.verified);
  const business = await prisma.business.update({
    where: { id: req.params.id },
    data: { verified, verifiedAt: verified ? new Date() : null },
    select: { id: true, name: true, verified: true, verifiedAt: true },
  });
  res.json(business);
});

module.exports = router;
