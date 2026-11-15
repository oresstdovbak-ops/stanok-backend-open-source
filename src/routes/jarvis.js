// Вбудований асистент Jarvis: історія розмови й надсилання повідомлення.
// Шляхи в маршрутах повні (/api/...), тому роутер підключається в index.js без префікса.
const express = require("express");
const { runJarvisTurn } = require("../services/jarvis");
const prismaClient = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");

const router = express.Router();

// УВАГА: дозвіл "jarvis" дає менеджеру значно ширший доступ, ніж здається — Jarvis може
// виконувати дії в чатах/товарах/фінансах/ринку/Новій Пошті через свої інструменти
// (executeTool у services/jarvis.js), і ці інструменти НЕ звіряються з іншими прапорцями
// дозволів менеджера окремо. Тобто "jarvis" ≈ "довіряю цій людині майже все". Це свідомий
// компроміс: розписувати дозвіл під кожен з ~28 інструментів Jarvis — окрема велика
// робота, яку не встигли зробити зараз. Попереджаємо про це і в описі прапорця в UI.
// GET /api/jarvis/messages — історія розмови з вбудованим асистентом (вкладка "Jarvis")
router.get("/api/jarvis/messages", requireAuth, requirePermission("jarvis"), async (req, res, next) => {
  try {
    const messages = await prismaClient.jarvisMessage.findMany({
      where: { businessId: req.businessId },
      orderBy: { createdAt: "asc" },
    });
    res.json(messages);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/jarvis/messages — очистити всю історію розмови з асистентом (кнопка
// "Очистити чат" і автоматично при виході з CRM)
router.delete("/api/jarvis/messages", requireAuth, requirePermission("jarvis"), async (req, res, next) => {
  try {
    await prismaClient.jarvisMessage.deleteMany({ where: { businessId: req.businessId } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// POST /api/jarvis/message — { text, model?, effort?, image? } написати Jarvis
// (model: "claude") чи DUM-E (model: "groq") щось зробити чи запитати.
// effort: "low"|"medium"|"high". image: { mediaType, data } (base64, без "data:" префіксу).
router.post("/api/jarvis/message", requireAuth, requirePermission("jarvis"), async (req, res, next) => {
  try {
    const { text, model, effort, image } = req.body;
    if (!text) return res.status(400).json({ error: "Потрібне поле text" });
    const validEffort = ["low", "medium", "high"].includes(effort) ? effort : undefined;
    const result = await runJarvisTurn(req.businessId, text, model === "groq" ? "groq" : "claude", validEffort, image);
    res.json(result);
  } catch (err) {
    // Rate-limit (429) від Groq/Mistral/Anthropic — ОКРЕМО від інших помилок провайдера нижче.
    // Раніше сирий текст провайдера ("Rate limit reached for model... Upgrade to Dev Tier
    // today at https://console.groq.com/settings/billing") летів прямо у власника в чат —
    // лякає, нічого не пояснює і рекламує ЧУЖИЙ платний тариф, хоча в нас є безкоштовний Mistral
    // fallback саме на цей випадок (runGroqTurn у services/jarvis.js). Той факт, що ця гілка
    // взагалі спрацювала, означає, що резерв не врятував — або обидва провайдери одночасно
    // впираються в спільний (платформенний, не per-бізнес) ліміт, або MISTRAL_API_KEY не
    // виставлено в Render (окреме середовище від локального .env — це вже раз було причиною
    // збою, див. CLAUDE.md/пам'ять). У логах лишаємо повний технічний текст для діагностики,
    // а власнику — людське пояснення й реальний Retry-After, якщо провайдер його дав.
    const rateLimitStatus = err.response?.status === 429 ? 429 : err.status === 429 ? 429 : null;
    if (rateLimitStatus) {
      console.error("Jarvis/DUM-E rate limit:", err.response?.data || err.error || err.message);
      const retryAfterSec = Number(err.response?.headers?.["retry-after"]);
      const waitHint = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? ` Спробуй ще раз за ${Math.ceil(retryAfterSec)} с.`
        : " Спробуй ще раз за хвилину.";
      return res.status(429).json({ error: `DUM-E зараз тимчасово перевантажений (безкоштовний ліміт AI-провайдера).${waitHint}` });
    }
    // Інші помилки від Anthropic/Groq (немає балансу, невірний ключ тощо) показуємо як є, а не
    // ховаємо за загальним 500 — це реальна, очікувана причина, а не збій коду.
    const anthropicMsg = err.status && err.error?.error?.message;
    const groqMsg = err.response?.data?.error?.message;
    if (anthropicMsg || groqMsg) {
      return res.status(502).json({ error: anthropicMsg || groqMsg });
    }
    if (err.message?.includes("DUM-E не вміє")) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

module.exports = router;
