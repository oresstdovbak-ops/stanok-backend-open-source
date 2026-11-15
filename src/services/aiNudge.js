const prisma = require("../lib/prisma");
const { sendChatMessage } = require("./chatMessaging");
const { getStructuredCompletion } = require("./aiProvider");
const { createNotification } = require("../lib/notifications");

// Автоматизація → "М'які нагадування завислим лідам" (Business.aiNudgeEnabled, вимкнено за
// замовчуванням у Налаштуваннях). Раз на кілька годин перевіряє чати клієнтів, які застрягли
// на стадії "В переписці"/"Зарезервовано" без руху — і сам, у стилі власника, пише коротке
// ненав'язливе нагадування. Обмежено: макс. 3 спроби на чат, не частіше раз на 4 дні,
// не чіпає партнерські чати (category="partner") і чати, де власник щойно сам писав вручну
// (STALE_AFTER_MS нижче — інакше нагадування наздоганяло б живу розмову).
const NUDGE_TAGS = ["В переписці", "Зарезервовано"];
const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000; // 3 дні без жодного руху в чаті
const COOLDOWN_MS = 4 * 24 * 60 * 60 * 1000; // не частіше раз на 4 дні
const MAX_ATTEMPTS = 3;

const NUDGE_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string", description: "Коротке (1-3 речення) ненав'язливе нагадування клієнту тією ж мовою, що й переписка" },
    skip: { type: "boolean", description: "true, якщо писати зараз не варто (напр. клієнт уже явно відмовився)" },
  },
  required: ["message", "skip"],
  additionalProperties: false,
};

// "Голос" власника — стиль few-shot з його реальних останніх повідомлень клієнтам, щоб
// нагадування звучало як він сам, а не як типовий бот-шаблон.
async function buildVoiceSample(businessId) {
  const outMessages = await prisma.message.findMany({
    where: { direction: "out", chat: { businessId, category: "client" } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { text: true },
  });
  return outMessages.map((m) => m.text).filter(Boolean).slice(0, 12).join("\n---\n");
}

async function nudgeSweepForBusiness(business) {
  const staleThreshold = new Date(Date.now() - STALE_AFTER_MS);
  const candidates = await prisma.chat.findMany({
    where: {
      businessId: business.id,
      category: "client",
      archived: false,
      blocked: false,
      aiAutoReplyPaused: false,
      tag: { in: NUDGE_TAGS },
      nudgeAttempts: { lt: MAX_ATTEMPTS },
      lastMessageAt: { lte: staleThreshold },
      OR: [{ lastNudgeAt: null }, { lastNudgeAt: { lte: new Date(Date.now() - COOLDOWN_MS) } }],
    },
    take: 20, // за один прохід — обережний ліміт, не заливати весь список одразу
  });
  if (candidates.length === 0) return { sent: 0 };

  const voiceSample = await buildVoiceSample(business.id);
  let sent = 0;

  for (const chat of candidates) {
    try {
      const recentMessages = await prisma.message.findMany({
        where: { chatId: chat.id },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { direction: true, text: true },
      });
      const transcript = recentMessages
        .reverse()
        .map((m) => `${m.direction === "in" ? "клієнт" : "власник"}: ${(m.text || "").slice(0, 300)}`)
        .join("\n");

      const ai = await getStructuredCompletion({
        provider: business.aiProvider,
        businessId: business.id,
        system:
          "Ти пишеш ОДНЕ коротке ненав'язливе нагадування клієнту від імені власника невеликого дропшип-магазину " +
          "навушників/AirPods, який раніше цікавився товаром, але переписка застигла ('ще подумаю' чи бронь на пізніше). " +
          "Пиши в стилі власника — ось приклади його РЕАЛЬНИХ повідомлень клієнтам (наслідуй тон, довжину, мову):\n\n" +
          (voiceSample || "(прикладів ще немає — пиши нейтрально, тепло, коротко)") +
          "\n\nПравила: 1-3 речення, без тиску й спам-відчуття, тією ж мовою, що й переписка нижче. " +
          "Якщо з переписки видно, що клієнт уже явно відмовився чи просив не писати — постав skip=true.",
        userContent: transcript,
        schema: NUDGE_SCHEMA,
        schemaName: "nudge_message",
        maxTokens: 300,
      });

      if (ai.skip || !ai.message?.trim()) {
        await prisma.chat.update({ where: { id: chat.id }, data: { nudgeAttempts: { increment: 1 }, lastNudgeAt: new Date() } });
        continue;
      }

      await sendChatMessage(business.id, chat.id, ai.message.trim());
      await prisma.chat.update({ where: { id: chat.id }, data: { nudgeAttempts: { increment: 1 }, lastNudgeAt: new Date() } });
      await createNotification(business.id, {
        type: "ai_nudge_sent",
        title: `ШІ нагадав клієнту «${chat.name}»`,
        body: ai.message.trim(),
        meta: { chatId: chat.id },
      });
      sent += 1;
    } catch (err) {
      console.warn(`[aiNudge] чат ${chat.id} (бізнес ${business.id}) пропущено: ${err.message}`);
    }
  }
  return { sent };
}

async function runNudgeSweep() {
  const businesses = await prisma.business.findMany({
    where: { aiNudgeEnabled: true },
    select: { id: true, aiProvider: true },
  });
  let totalSent = 0;
  for (const business of businesses) {
    try {
      const { sent } = await nudgeSweepForBusiness(business);
      totalSent += sent;
    } catch (err) {
      console.error(`[aiNudge] sweep failed for business ${business.id}:`, err.message);
    }
  }
  return { businessesChecked: businesses.length, totalSent };
}

module.exports = { runNudgeSweep };
