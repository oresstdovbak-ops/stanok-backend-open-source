const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");

const router = asyncRouter();

// Ще один окремий, вузький периметр — третій токен поруч з OLX_LEAD_BOT_TOKEN (routes/leadBot.js,
// тільки ЗАПИС чернеток у чергу) і ADMIN_PANEL_TOKEN (routes/platformAdmin.js, повний доступ
// людини в браузері). Цей — для локального робота, який РЕАЛЬНО надсилає повідомлення на OLX
// від імені власника (sendApproved.js в ../olx-lead-bot, окрема тека поза git-репо). Свідомо
// не дає доступу ні до бізнесів/фідбеку, ні до самої зміни approve/reject (це лишається за
// людиною в /platform-admin) — тільки читає вже СХВАЛЕНІ ліди й позначає конкретний як
// відправлений. Якщо цей токен колись витече — з ним можна тільки дізнатись, кому власник і
// так уже вирішив написати, і позначити це "надіслано" (не створити нового спаму).
function requireSendBotToken(req, res, next) {
  const configured = process.env.OLX_SEND_BOT_TOKEN;
  if (!configured) {
    return res.status(503).json({ error: "OLX_SEND_BOT_TOKEN не налаштовано на сервері" });
  }
  const provided = req.headers["x-sendbot-token"];
  if (!provided || provided !== configured) {
    return res.status(401).json({ error: "Невірний токен send-бота" });
  }
  next();
}
router.use(requireSendBotToken);

// GET /api/lead-send-bot/approved — черга лідів, які власник уже натиснув "Схвалити" в
// /platform-admin. Найстаріші схвалені — першими (FIFO), щоб не залежувались у черзі.
router.get("/approved", async (req, res) => {
  const leads = await prisma.olxLead.findMany({
    where: { status: "approved" },
    orderBy: { updatedAt: "asc" },
    take: 50,
    select: { id: true, sellerId: true, sellerUrl: true, draftMessage: true },
  });
  res.json(leads);
});

// PATCH /api/lead-send-bot/:id/sent — позначити конкретний лід відправленим. Навмисно
// приймає лише approved -> sent (не будь-який статус), щоб бот не міг випадково "закрити"
// лід, який людина ще не схвалила або вже відхилила.
router.patch("/:id/sent", async (req, res) => {
  const lead = await prisma.olxLead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ error: "Лід не знайдено" });
  if (lead.status !== "approved") {
    return res.status(409).json({ error: `Лід має статус "${lead.status}", очікувався "approved"` });
  }
  const updated = await prisma.olxLead.update({ where: { id: req.params.id }, data: { status: "sent" } });
  res.json(updated);
});

module.exports = router;
