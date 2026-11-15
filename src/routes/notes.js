const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../lib/auth");
const { validateRemindVia } = require("../lib/reminderVia");

const router = asyncRouter();
router.use(requireAuth);

// Нотатки — безпечний спосіб для Jarvis "запам'ятати щось" за проханням власника (список
// постачальників, домовленості, будь-що довільне), замість того щоб він реально редагував і
// передеплоював код застосунку (це окрема, набагато ризикованіша дія, свідомо НЕ автоматизована).
// Доступно й напряму з UI (вкладка Jarvis), не лише через тули.

// GET /api/notes
router.get("/", async (req, res) => {
  const notes = await prisma.note.findMany({
    where: { businessId: req.businessId },
    orderBy: { updatedAt: "desc" },
  });
  res.json(notes);
});

// POST /api/notes — { title?, text, remindAt?, remindVia? } (remindAt: ISO-рядок у майбутньому;
// remindVia: "crm" (типово) | "telegram" — має сенс лише коли remindAt теж заданий)
router.post("/", async (req, res) => {
  const { title, text, remindAt, remindVia } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: "Потрібне поле text" });
  let remindAtDate = null;
  if (remindAt) {
    remindAtDate = new Date(remindAt);
    if (Number.isNaN(remindAtDate.getTime())) return res.status(400).json({ error: "remindAt має бути валідною датою" });
    if (remindAtDate.getTime() <= Date.now()) return res.status(400).json({ error: "Час нагадування має бути в майбутньому" });
  }
  if (remindAtDate && remindVia) {
    const remindViaError = await validateRemindVia(req.businessId, remindVia);
    if (remindViaError) return res.status(400).json({ error: remindViaError });
  }
  const note = await prisma.note.create({
    data: {
      businessId: req.businessId,
      title: title?.trim() || null,
      text: text.trim(),
      remindAt: remindAtDate,
      ...(remindAtDate && remindVia ? { remindVia } : {}),
    },
  });
  res.status(201).json(note);
});

// PATCH /api/notes/:id — { title?, text?, remindAt?, remindVia? }
// remindAt: ISO-рядок у майбутньому — поставити/змінити нагадування; null — прибрати його.
// Зміна remindAt завжди скидає remindedAt назад у null, інакше перенесення нагадування на
// вже "відпрацьований" запис (remindedAt колись стояв) мовчки не спрацювало б удруге —
// checkDueReminders (services/reminders.js) відбирає лише remindedAt: null.
router.patch("/:id", async (req, res) => {
  const existing = await prisma.note.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Нотатку не знайдено" });
  const { title, text, remindAt, remindVia } = req.body;
  const data = {};
  if (title !== undefined) data.title = title?.trim() || null;
  if (text !== undefined) data.text = text.trim();
  if (remindAt !== undefined) {
    if (remindAt === null) {
      data.remindAt = null;
      data.remindedAt = null;
    } else {
      const d = new Date(remindAt);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: "remindAt має бути валідною датою" });
      if (d.getTime() <= Date.now()) return res.status(400).json({ error: "Час нагадування має бути в майбутньому" });
      data.remindAt = d;
      data.remindedAt = null;
    }
  }
  if (remindVia !== undefined) {
    const remindViaError = await validateRemindVia(req.businessId, remindVia);
    if (remindViaError) return res.status(400).json({ error: remindViaError });
    data.remindVia = remindVia;
  }
  const note = await prisma.note.update({ where: { id: req.params.id }, data });
  res.json(note);
});

// DELETE /api/notes/:id
router.delete("/:id", async (req, res) => {
  const existing = await prisma.note.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Нотатку не знайдено" });
  await prisma.note.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

module.exports = router;
