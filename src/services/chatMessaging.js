const axios = require("axios");
const prisma = require("../lib/prisma");
const { sendOlxMessage } = require("./olx");
const { sendPromChatMessage } = require("./promChat");

const SOURCE_LABEL = { instagram: "Instagram", telegram: "Telegram", olx: "OLX", prom: "Prom" };

// Написати клієнту напряму з CRM: Telegram через Bot API sendMessage, Instagram через
// офіційний Messaging API (тільки якщо клієнт вже сам писав першим — так влаштований
// сам Instagram, а не наше обмеження). Спільна логіка для роута POST /:id/messages і
// для Jarvis (щоб той міг написати клієнту за прямою командою власника).
async function sendChatMessage(businessId, chatId, text) {
  const chat = await prisma.chat.findFirst({ where: { id: chatId, businessId } });
  if (!chat) throw new Error("Чат не знайдено");

  // Мультиакаунт (olx/instagram/telegram/prom): чат прив'язаний до КОНКРЕТНОГО акаунту
  // (chat.integrationId, проставляється при заведенні чату у webhooks/olx.js/instagram.js/
  // telegram.js/services/prom.js), інакше відповідь могла б піти не з того акаунту, з якого
  // клієнт насправді писав. Fallback (integrationId ще null — чат заведений ДО цієї фічі, чи
  // джерело взагалі не мультиакаунтне): перший підключений акаунт цього джерела — для
  // одноакаунтних бізнесів це й є єдиний рядок (accountKey "default", як і завжди раніше).
  const integration = chat.integrationId
    ? await prisma.integration.findFirst({ where: { id: chat.integrationId, businessId } })
    : await prisma.integration.findFirst({ where: { businessId, type: chat.source, connected: true } });
  if (!integration?.connected) {
    throw new Error(`${SOURCE_LABEL[chat.source] || chat.source} не підключено`);
  }

  try {
    if (chat.source === "olx") {
      // chat.externalId тут — thread_id (services/olx.js importOlxThreads), не сам покупець.
      await sendOlxMessage(integration, chat.externalId, text);
    } else if (chat.source === "telegram") {
      const botToken = integration.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
      if (!botToken) {
        throw new Error("Немає токена Telegram-бота — підключи бота ще раз у «Інтеграції»");
      }
      const businessConnectionId = chat.viaBusiness ? integration.credentials?.businessConnectionId : null;
      // Для НЕ-default акаунтів chat.externalId — "accountKey:chatId" (webhooks/telegram.js
      // scopedExternalId, розводить одного й того ж реального клієнта між різними ботами) —
      // Telegram API ж очікує голий числовий chat_id, без цього префіксу.
      const realChatId = chat.externalId.includes(":") ? chat.externalId.split(":").slice(1).join(":") : chat.externalId;
      await axios.post(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
          chat_id: realChatId,
          text,
          ...(businessConnectionId ? { business_connection_id: businessConnectionId } : {}),
        },
        { timeout: 20000 }
      );
    } else if (chat.source === "prom") {
      // chat.externalId тут — room_ident ("{user_id}_{company_id}_buyer",
      // services/promChat.js importPromChatForIntegration), не сам покупець.
      await sendPromChatMessage(integration, chat.externalId, text);
    } else {
      const { pageAccessToken, igUserId } = integration.credentials || {};
      const url = `https://graph.instagram.com/v21.0/${igUserId}/messages`;
      const headers = { Authorization: `Bearer ${pageAccessToken}` };
      const body = { recipient: { id: chat.externalId }, message: { text } };

      try {
        await axios.post(url, body, { headers, timeout: 20000 });
      } catch (err) {
        if (err.response?.data?.error?.error_subcode !== 2534022) throw err;
        await axios.post(url, { ...body, messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" }, { headers, timeout: 20000 });
      }
    }
  } catch (err) {
    const apiError = err.response?.data?.error;
    let detail = apiError?.message || err.response?.data?.description || err.message;
    if (apiError?.error_subcode === 2534022) {
      detail = "Instagram не дає писати першим більш ніж через 7 днів після останнього повідомлення клієнта. Дочекайся, поки клієнт напише, або напиши йому з телефона.";
    }
    console.error("Send chat message error:", err.response?.data || err.message);
    throw new Error(detail);
  }

  const message = await prisma.message.create({ data: { chatId: chat.id, direction: "out", text } });
  await prisma.chat.update({ where: { id: chat.id }, data: { lastMessage: text, lastMessageAt: new Date() } });
  await prisma.message.updateMany({ where: { chatId: chat.id, direction: "in", read: false }, data: { read: true } });

  return message;
}

// Опційне автоповідомлення клієнту або дроперу (Business.autoShipMessage*/autoShipDropMessage*,
// вкладка "Налаштування") — яка саме пара toggle+шаблон використовується, залежить від
// Chat.category на замовленні ("partner" = дропер, інакше — звичайний клієнт); обидва можуть
// бути увімкнені незалежно одне від одного. Викликається не одразу при створенні ТТН, а пізніше —
// з syncForIntegration, щойно Нова Пошта підтверджує, що посилку реально здано перевізнику
// (статус "new" -> "transit"), бо на момент самого створення накладної товар ще фізично нікуди
// не відправлено. Best-effort і мовчазний: якщо вимкнено, нема chatId, чи саме надсилання впало
// (напр. Instagram-вікно 7 днів вичерпано) — не блокує й не ламає синхронізацію, лише логує
// причину на сервері.
async function sendAutoShipMessage(businessId, chatId, ttn) {
  if (!chatId) return;
  const [business, chat] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId } }),
    prisma.chat.findUnique({ where: { id: chatId }, select: { category: true } }),
  ]);
  const isDrop = chat?.category === "partner";
  const enabled = isDrop ? business?.autoShipDropMessageEnabled : business?.autoShipMessageEnabled;
  if (!enabled) return;

  const template = isDrop ? business.autoShipDropMessageTemplate : business.autoShipMessageTemplate;
  const text = (template || "").replaceAll("{{ttn}}", ttn);
  if (!text.trim()) return;

  try {
    await sendChatMessage(businessId, chatId, text);
  } catch (err) {
    console.warn(`[autoShipMessage] Не вдалось надіслати ${isDrop ? "дроперу" : "клієнту"} (chat ${chatId}): ${err.message}`);
  }
}

// Автоматичне ПЕРШЕ повідомлення новому клієнту (Business.autoGreet*, Налаштування → "Дані
// для ШІ") — статичний текст, БЕЗ участі ШІ, окремо від AI-автопілота (aiAutopilotSources) і
// від autoShipMessage (те — про ТТН). Викликається webhooks/instagram.js, webhooks/telegram.js,
// services/olx.js, services/promChat.js одразу після заведення чату — лише коли inboundCount
// (скільки вхідних повідомлень зараз у чаті, разом із щойно отриманим) дорівнює 1, тобто це
// справді ПЕРШЕ повідомлення клієнта в цьому чаті, а не одне з наступних. Best-effort і
// мовчазний, як і sendAutoShipMessage — не блокує обробку вебхука, лише логує причину.
async function maybeSendAutoGreetMessage(businessId, chatId, source, inboundCount) {
  if (inboundCount !== 1) return; // не перше повідомлення в чаті — тут вітати вже пізно
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business?.autoGreetEnabled) return;

  const perPlatform = business.autoGreetPerPlatform;
  const active = business.autoGreetPlatforms?.[source];
  if (!active) return; // ця платформа не позначена як активна (спільний чи власний режим — байдуже)

  const text = (perPlatform ? business.autoGreetTemplates?.[source] : business.autoGreetTemplate) || "";
  if (!text.trim()) return;

  try {
    await sendChatMessage(businessId, chatId, text);
  } catch (err) {
    console.warn(`[autoGreetMessage] Не вдалось привітати нового клієнта (chat ${chatId}, ${source}): ${err.message}`);
  }
}

module.exports = { sendChatMessage, sendAutoShipMessage, maybeSendAutoGreetMessage };
