const axios = require("axios");
const prisma = require("../lib/prisma");
// Ледачий require — див. коментар у webhooks/instagram.js (цикл require'ів через
// aiAutopilot -> jarvis -> chatMessaging -> olx/promChat -> aiAutopilot).
function runAutopilotForIncomingMessage(...args) {
  return require("./aiAutopilot").runAutopilotForIncomingMessage(...args);
}
function maybeSendAutoGreetMessage(...args) {
  return require("./chatMessaging").maybeSendAutoGreetMessage(...args);
}
const { forwardIncomingMessageToOwnerTelegram } = require("../lib/telegramRelay");
const { classifyPromError } = require("./prom");
const { autoMergeByPhone } = require("../lib/chatMerge");

const PROM_API_URL = "https://my.prom.ua/api/v1";
// "promua" (my.prom.ua) чи "biglua" (bigl.ua) — обидва майданчики на одному API, project
// каже, чат якого саме з них читати/писати. Наша інтеграція заводиться лише під my.prom.ua
// (routes/integrations.js "Prom-магазин", apiKey саме звідти) — bigl.ua тут не підключаємо.
const PROJECT = "promua";

function authHeaders(apiKey) {
  return { Authorization: `Bearer ${apiKey}` };
}

// Чат-API Prom (на відміну від /orders/list вище в services/prom.js) не має власного
// вебхука — єдиний спосіб дізнатись про нове повідомлення, як і в OLX (services/olx.js) —
// опитування. /chat/messages_history віддає ПЛОСКИЙ потік повідомлень з УСІХ кімнат одразу
// (на відміну від /chat/rooms, де довелось би по черзі опитувати кожну кімнату) — саме тому
// тягнемо звідси, а не з rooms.
async function fetchNewPromMessages(integration, dateFrom) {
  const apiKey = integration.credentials?.apiKey;
  const messages = [];
  let offset = 0;
  const limit = 100;
  // До 5 сторінок (500 повідомлень) за один прохід — вистачає, щоб "розгребти" навіть
  // перший синк після підключення; якщо лишиться більше, довантажиться наступним циклом
  // cron (index.js), просто трохи пізніше.
  for (let page = 0; page < 5; page++) {
    const { data } = await axios.get(`${PROM_API_URL}/chat/messages_history`, {
      headers: authHeaders(apiKey),
      params: { date_from: dateFrom, sort: "asc", limit, offset, project: PROJECT },
      timeout: 20000,
    });
    if (data?.status === "error") {
      // Кидаємо (а не просто break) — щоб причина дійшла до importPromChatForIntegration і
      // класифікувалась через classifyPromError так само, як HTTP-помилки нижче, а не губилась
      // мовчки на півдорозі пагінації.
      throw new Error(data.message || "Prom API повернув помилку");
    }
    const batch = data?.data?.messages || [];
    messages.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
  }
  return messages;
}

// room_ident у форматі "{user_id}_{company_id}_buyer" (Chat/schemas/Room.yaml,
// public-api.docs.prom.ua) — той самий ідентифікатор і дозволяє АДРЕСУВАТИ відповідь
// (POST /chat/send_message приймає room_ident напряму), і однозначно визначає покупця.
// Для "default"-акаунту лишаємо голим (нуль змін для одномагазинних бізнесів), для будь-якого
// ДОДАТКОВОГО акаунту префіксуємо accountKey — той самий прийом, що scopedExternalId у
// webhooks/telegram.js: інакше той самий room_ident з двох різних Prom-магазинів одного
// бізнесу мовчки злився б в один Chat-рядок.
function scopedRoomIdent(accountKey, roomIdent) {
  return accountKey === "default" ? roomIdent : `${accountKey}:${roomIdent}`;
}

async function importPromChatForIntegration(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) return { importedMessages: 0 };
  const businessId = integration.businessId;

  // Курсор синку — зберігаємо ПРЯМО в credentials (без нового поля в схемі), як і решта
  // best-effort стану інтеграцій. За відсутності — стартуємо з 30 днів назад (той самий
  // горизонт, що й importOrdersFromProm вище в services/prom.js), щоб new-акаунт одразу
  // побачив недавню історію, а не лише те, що прийде з цього моменту.
  const dateFrom =
    integration.credentials?.lastChatSyncAt ||
    new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);

  let messages;
  try {
    messages = await fetchNewPromMessages(integration, dateFrom);
  } catch (err) {
    const message = classifyPromError(err);
    console.error(`[prom chat] business ${businessId}:`, message);
    return { importedMessages: 0, error: message };
  }
  if (messages.length === 0) return { importedMessages: 0 };

  let importedMessages = 0;
  let maxDateSent = null;
  const chatsWithNewInbound = new Set();
  const toMarkRead = [];

  for (const m of messages) {
    // "context"/"notification"/"system" без тексту — службові події Prom (типу "покупець
    // переглянув товар"), не показуємо їх як повідомлення в чаті; "attachment" без body —
    // підписуємо назвою файлу, щоб у стрічці не було порожнього рядка.
    const text = m.body || (m.type === "attachment" ? `📎 ${m.attachments?.[0]?.attachment_name || "Вкладення"}` : null);
    // Повідомлення СТАРШЕ за момент підключення інтеграції — пропускаємо повністю (не лише
    // сам текст, а й будь-яку реакцію на нього): без цього дефолтний 30-денний горизонт
    // (dateFrom вище) на першому синку заводив старе листування як щойно вхідне — з
    // автовітанням, пересилкою в Telegram власника й ходом ШІ-автопілота включно, наче
    // реальний клієнт щойно написав, хоча насправді переписці могли бути тижні. Той самий
    // фікс, що й importOrdersFromProm у services/prom.js (звідти й формулювання причини).
    if (text && new Date(m.date_sent) < integration.connectedAt) {
      if (!maxDateSent || m.date_sent > maxDateSent) maxDateSent = m.date_sent;
      continue;
    }
    if (text) {
      const chatExternalId = scopedRoomIdent(integration.accountKey, m.room_ident);
      const chat = await prisma.chat.upsert({
        where: { businessId_source_externalId: { businessId, source: "prom", externalId: chatExternalId } },
        update: {
          lastMessage: text,
          lastMessageAt: new Date(m.date_sent),
          ...(m.is_sender ? {} : { archived: false }),
          ...(m.user_phone ? { phone: m.user_phone } : {}),
        },
        create: {
          businessId,
          source: "prom",
          externalId: chatExternalId,
          name: m.user_name || `Prom покупець #${m.user_ident}`,
          phone: m.user_phone || null,
          tag: "Нове",
          lastMessage: text,
          lastMessageAt: new Date(m.date_sent),
          // Прив'язка до КОНКРЕТНОГО Prom-магазину (мультиакаунт) — без цього sendChatMessage
          // (chatMessaging.js) не знав би, з якого саме магазину відповідати покупцю.
          integrationId: integration.id,
        },
      });
      // Той самий пропущений виклик, що й у importOrdersFromProm (services/prom.js): без
      // нього чат, заведений повідомленням покупця в чаті Prom, і чат, заведений ЙОГО Ж
      // замовленням (окремий externalId — room_ident проти client_id), лишались двома
      // окремими картками того самого клієнта, хоч в обох уже був однаковий телефон.
      if (m.user_phone) await autoMergeByPhone(businessId, chat.id, m.user_phone);

      try {
        await prisma.message.create({
          data: {
            chatId: chat.id,
            direction: m.is_sender ? "out" : "in",
            text,
            externalMessageId: String(m.id),
            createdAt: new Date(m.date_sent),
          },
        });
        importedMessages += 1;
        if (!m.is_sender) {
          chatsWithNewInbound.add(chat.id);
          toMarkRead.push(m.id);
          // Автовітання (Налаштування → "Дані для ШІ") — лише коли це рівно ПЕРШЕ вхідне
          // повідомлення в чаті (inboundCount===1 одразу після створення цього рядка). Prom
          // віддає повідомлення НЕ гарантовано в хронологічному порядку (звідси maxDateSent
          // нижче рахується явно, а не береться з останнього елемента) — у рідкісному випадку,
          // коли перший СИНК одразу приносить кілька вхідних одним пакетом, привітання може
          // піти не на найранішому з них, а на першому за порядком обробки; прийнятний edge
          // case, той самий клас, що й пакетний імпорт в OLX (services/olx.js).
          const inboundCount = await prisma.message.count({ where: { chatId: chat.id, direction: "in" } });
          if (inboundCount === 1) {
            await maybeSendAutoGreetMessage(businessId, chat.id, "prom", 1);
          }
          // Одразу на КОЖНЕ нове вхідне повідомлення (не пакетом) — щоб Reply в Telegram на
          // конкретне з них однозначно резолвився назад у це саме повідомлення.
          forwardIncomingMessageToOwnerTelegram(businessId, chat, { text, occurredAt: new Date(m.date_sent) }).catch((err) =>
            console.error(`[telegramRelay] Prom chat ${chat.id}:`, err.message)
          );
        } else {
          // Власник (чи менеджер) відповів сам у кабінеті Prom, не через CRM — так само, як
          // "direction === out" в webhooks/telegram.js, вважаємо непрочитане до цього моменту
          // прочитаним і призупиняємо автопілот, щоб ШІ не писав наперекір людині.
          await prisma.message.updateMany({
            where: { chatId: chat.id, direction: "in", read: false },
            data: { read: true },
          });
          await prisma.chat.update({ where: { id: chat.id }, data: { aiAutoReplyPaused: true } });
        }
      } catch (err) {
        if (err.code !== "P2002") throw err; // вже імпортовано раніше
      }
    }

    if (!maxDateSent || m.date_sent > maxDateSent) maxDateSent = m.date_sent;
  }

  for (const chatId of chatsWithNewInbound) {
    runAutopilotForIncomingMessage(businessId, chatId).catch((err) =>
      console.error(`[aiAutopilot] Prom chat ${chatId}:`, err.message)
    );
  }

  // Best-effort — лише щоб лічильник непрочитаних у самому кабінеті Prom не збивав власника
  // з пантелику, якщо він туди все ж таки зазирне; не блокує імпорт, якщо Prom не відповів.
  await Promise.all(
    toMarkRead.map((message_id) =>
      axios
        .post(`${PROM_API_URL}/chat/mark_message_read`, { message_id }, { headers: authHeaders(apiKey), timeout: 20000 })
        .catch(() => {})
    )
  );

  if (maxDateSent) {
    await prisma.integration.update({
      where: { id: integration.id },
      data: { credentials: { ...integration.credentials, lastChatSyncAt: maxDateSent } },
    });
  }

  return { importedMessages };
}

// Опитує Prom-чат для всіх бізнесів з підключеним Prom (виклик з cron, index.js) або
// вручну для одного businessId (кнопка "Синхронізувати" в UI, як і syncPromOrders).
async function importPromChatMessages(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "prom", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "Prom не підключено" };

  let importedMessages = 0;
  const errors = [];
  for (const integration of integrations) {
    const result = await importPromChatForIntegration(integration);
    importedMessages += result.importedMessages;
    if (result.error) errors.push(result.error);
  }
  return { importedMessages, ...(errors.length ? { errors: [...new Set(errors)] } : {}) };
}

// Відповідь покупцю з CRM — викликається з chatMessaging.js. chat.externalId тут —
// room_ident (можливо з префіксом accountKey, scopedRoomIdent вище), room_ident має вищий
// пріоритет за user_id в POST /chat/send_message, тож саме його й передаємо напряму.
async function sendPromChatMessage(integration, roomIdent, text) {
  const apiKey = integration.credentials?.apiKey;
  const realRoomIdent = roomIdent.includes(":") ? roomIdent.split(":").slice(1).join(":") : roomIdent;
  const { data } = await axios.post(
    `${PROM_API_URL}/chat/send_message`,
    { room_ident: realRoomIdent, body: text, project: PROJECT },
    { headers: authHeaders(apiKey), timeout: 20000 }
  );
  if (data?.status === "error") throw new Error(data.message || "Prom відхилив повідомлення");
}

module.exports = { importPromChatMessages, sendPromChatMessage };
