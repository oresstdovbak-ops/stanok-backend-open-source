const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");

const router = asyncRouter();

// Навмисно ОКРЕМИЙ, вужчий периметр від routes/platformAdmin.js — сюди ходить лише
// автоматична фонова задача пошуку OLX-лідів (щоденна scheduled cloud-задача, див.
// crm-app CLAUDE.md / пам'ять "loop-пошук клієнтів"). OLX_LEAD_BOT_TOKEN — окремий
// секрет від ADMIN_PANEL_TOKEN: цей бот може ТІЛЬКИ додавати чернетки лідів у чергу
// (POST /olx-leads), нічого не читає й не видаляє — щоб токен, який лежить у промпті
// зовнішньої хмарної задачі, мав мінімально можливі права, якщо колись витече.
function requireLeadBotToken(req, res, next) {
  const configured = process.env.OLX_LEAD_BOT_TOKEN;
  if (!configured) {
    return res.status(503).json({ error: "OLX_LEAD_BOT_TOKEN не налаштовано на сервері" });
  }
  const provided = req.headers["x-leadbot-token"];
  if (!provided || provided !== configured) {
    return res.status(401).json({ error: "Невірний токен lead-бота" });
  }
  next();
}
router.use(requireLeadBotToken);

// POST /api/lead-bot/olx-leads — { sellerId, sellerUrl, nickname?, adTitle?, category?, draftMessage }
// Той самий дедуп, що й у platformAdmin.js: пропустити, якщо вже писали (OlxOutreachContact),
// upsert (не чіпаючи status), якщо вже в черзі. Власник переглядає/схвалює результат у
// /platform-admin — цей роут навмисно НЕ повертає список черги (read лишається за
// ADMIN_PANEL_TOKEN-периметром), боту досить знати skipped/ok для власного логування.
router.post("/olx-leads", async (req, res) => {
  const { sellerId, sellerUrl, nickname, adTitle, category, draftMessage } = req.body;
  if (!sellerId || !sellerUrl || !draftMessage) {
    return res.status(400).json({ error: "sellerId, sellerUrl і draftMessage обов'язкові" });
  }
  const alreadyContacted = await prisma.olxOutreachContact.findUnique({ where: { sellerId } });
  if (alreadyContacted) {
    return res.json({ skipped: true, reason: "already_contacted" });
  }
  const existing = await prisma.olxLead.findUnique({ where: { sellerId } });
  if (existing) {
    const lead = await prisma.olxLead.update({
      where: { sellerId },
      data: { sellerUrl, nickname: nickname || null, adTitle: adTitle || null, category: category || null, draftMessage },
    });
    return res.json({ skipped: false, updated: true, id: lead.id });
  }
  const lead = await prisma.olxLead.create({
    data: { sellerId, sellerUrl, nickname: nickname || null, adTitle: adTitle || null, category: category || null, draftMessage },
  });
  res.json({ skipped: false, updated: false, id: lead.id });
});

module.exports = router;
