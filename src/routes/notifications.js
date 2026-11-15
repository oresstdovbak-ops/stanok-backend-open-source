const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../lib/auth");

const router = asyncRouter();
router.use(requireAuth);

// GET /api/notifications — останні 50, найновіші перші. Доступно будь-якому активному
// члену команди (не гейтиться дозволом) — сповіщення стосуються всього бізнесу, як і сам
// дзвіночок у сайдбарі.
router.get("/", async (req, res) => {
  const notifications = await prisma.notification.findMany({
    where: { businessId: req.businessId },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  res.json(notifications);
});

// PATCH /api/notifications/:id — { read: true }
router.patch("/:id", async (req, res) => {
  const existing = await prisma.notification.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Сповіщення не знайдено" });
  const notification = await prisma.notification.update({
    where: { id: req.params.id },
    data: { read: req.body.read !== undefined ? Boolean(req.body.read) : true },
  });
  res.json(notification);
});

// POST /api/notifications/read-all — позначити всі непрочитані прочитаними одразу (дзвіночок → "Прочитати всі")
router.post("/read-all", async (req, res) => {
  await prisma.notification.updateMany({
    where: { businessId: req.businessId, read: false },
    data: { read: true },
  });
  res.status(204).end();
});

// DELETE /api/notifications/:id — прибрати одне сповіщення зі списку в дзвіночку (кнопка
// "Видалити" на самій картці). Суто UI-прибирання, на сам факт події (замовлення/виплату
// тощо) не впливає — там уже все відбулось, це лише запис-нагадування.
router.delete("/:id", async (req, res) => {
  const existing = await prisma.notification.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Сповіщення не знайдено" });
  await prisma.notification.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

module.exports = router;
