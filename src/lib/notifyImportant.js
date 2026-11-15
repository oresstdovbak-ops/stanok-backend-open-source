const prisma = require("./prisma");
const axios = require("axios");
const { createNotification } = require("./notifications");

// Пише "важливе" сповіщення власнику в його ОСОБИСТИЙ Telegram (не клієнтський чат/тред) —
// той самий бот, підключений в Інтеграціях (Integration type "telegram"), chat_id береться з
// Business.ownerTelegramChatId. Власник прив'язує цей chat_id сам, надіславши боту команду
// "/сповіщення" зі свого особистого Telegram (webhooks/telegram.js) — тут лише надсилаємо.
async function sendOwnerTelegramAlert(businessId, ownerChatId, text) {
  const integration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId, type: "telegram", accountKey: "default" } },
  });
  const botToken = integration?.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;
  await axios.post(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    { chat_id: ownerChatId, text },
    { timeout: 20000 }
  );
}

// Єдина точка для "важливих" подій, які варто донести власнику одразу, а не лише лишити в
// дзвіночку (автопілот оформив ТТН, дроперу пора платити тощо): завжди пише звичайну
// Notification (дзвіночок у сайдбарі — як і раніше через createNotification), а ДОДАТКОВО —
// куди власник сам обрав у Налаштуваннях → «Дані для ШІ»: показ прямо в чаті Jarvis
// (notifyImportantViaJarvis) і/або дублювання в його особистий Telegram
// (notifyImportantViaTelegram + ownerTelegramChatId). Обидва канали best-effort і незалежні —
// збій одного не блокує ні інший, ні сам факт створення Notification.
async function notifyImportant(businessId, { type, title, body, meta }) {
  const notification = await createNotification(businessId, { type, title, body, meta });

  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) return notification;

  const text = body ? `${title}\n${body}` : title;

  if (business.notifyImportantViaJarvis) {
    // model: "system" (не "claude"/"groq") — навмисно не потрапляє в контекст жодної з
    // моделей на наступному ході (runJarvisTurn фільтрує assistant-репліки за model === поточна
    // модель), лише показується власнику в стрічці чату Jarvis.
    await prisma.jarvisMessage
      .create({ data: { businessId, role: "assistant", text, model: "system" } })
      .catch((err) => console.warn(`[notifyImportant] не вдалось записати в Jarvis (бізнес ${businessId}):`, err.message));
  }

  if (business.notifyImportantViaTelegram && business.ownerTelegramChatId) {
    await sendOwnerTelegramAlert(businessId, business.ownerTelegramChatId, text).catch((err) =>
      console.warn(`[notifyImportant] не вдалось надіслати в Telegram (бізнес ${businessId}):`, err.message)
    );
  }

  return notification;
}

module.exports = { notifyImportant, sendOwnerTelegramAlert };
