const express = require("express");
const axios = require("axios");
const prisma = require("../lib/prisma");
const { autoMergeByPhone } = require("../lib/chatMerge");
// Ледачий require — див. коментар у webhooks/instagram.js (цикл require'ів через
// aiAutopilot -> jarvis -> chatMessaging -> olx -> aiAutopilot).
function runAutopilotForIncomingMessage(...args) {
  return require("../services/aiAutopilot").runAutopilotForIncomingMessage(...args);
}
const { forwardIncomingMessageToOwnerTelegram } = require("../lib/telegramRelay");
// Ледачий require — sendChatMessage (chatMessaging.js) тягне services/olx.js і
// services/promChat.js, а ті — знову aiAutopilot -> jarvis -> chatMessaging: той самий цикл
// require'ів, що й runAutopilotForIncomingMessage вище.
function sendChatMessageLazy(...args) {
  return require("../services/chatMessaging").sendChatMessage(...args);
}
function maybeSendAutoGreetMessageLazy(...args) {
  return require("../services/chatMessaging").maybeSendAutoGreetMessage(...args);
}

const router = express.Router();

const DEFAULT_BUSINESS_ID = "business_stanok_default";

// Telegram надсилає сюди кожне нове повідомлення (після setWebhook, див. README).
// Документація формату Update: https://core.telegram.org/bots/api#update
//
// Кожен АКАУНТ (не бізнес — мультиакаунт, кілька ботів на один бізнес) має власний
// webhook URL: /webhooks/telegram/<businessId>/<accountKey> — реєструється автоматично
// при підключенні бота (routes/integrations.js). Старі URL без accountKey лишаються
// робочими для зворотної сумісності (боти, підключені ДО мультиакаунта): резолвляться
// в accountKey "default" — рядок продовжує лежати під тим самим ключем, що й раніше,
// нуль змін для вже підключених одноботових бізнесів.
//
// Підтримуються два джерела повідомлень:
//  - message           — клієнт написав напряму боту (@MyPlateXCRM_bot)
//  - business_message  — клієнт написав на особистий/бізнес-акаунт Telegram Premium,
//                         підключений через Telegram Business -> Chatbots (BotFather -> Business Mode).
//                         Тоді Telegram дублює туди й повідомлення, які власник акаунта
//                         пише сам — їх треба відрізняти напрямком (direction).
// Перевіряє, що запит справді від Telegram, а не від будь-кого, хто вгадав/дізнався URL
// (той сам по собі — просто /webhooks/telegram/<businessId>/<accountKey>, більше нічого
// не приховує). Telegram підписує secret_token, заданий при setWebhook
// (routes/integrations.js), і шле його в цьому заголовку на кожен запит. Якщо в інтеграції
// ще немає webhookSecret (старе підключення, до цього фіксу) — пропускаємо без перевірки
// заради зворотної сумісності, а не ламаємо вже робочий бот; нове/повторне підключення
// секрет заведе. Повертає саму інтеграцію (не лише true/false) — решта handleUpdate
// працює з КОНКРЕТНИМ акаунтом, а не заново шукає його по businessId+"default".
async function loadTelegramIntegration(req, businessId, accountKey) {
  const integration = await prisma.integration.findUnique({
    where: { businessId_type_accountKey: { businessId, type: "telegram", accountKey } },
  });
  const expected = integration?.credentials?.webhookSecret;
  const valid = !expected || req.headers["x-telegram-bot-api-secret-token"] === expected;
  return { integration, valid };
}

// externalId чату в БД (Chat.@@unique businessId+source+externalId) — для "default"-акаунту
// лишається голим Telegram chat_id, як і завжди раніше (нуль змін для одноботових бізнесів,
// уся історія чатів шукається так само). Для будь-якого ДОДАТКОВОГО акаунту (інший бот)
// префіксуємо ключем акаунту: у приватних чатах Telegram chat_id ЧИСЛЕННО дорівнює
// user_id співрозмовника — той самий реальний клієнт, що написав ДВОМ різним ботам одного
// бізнесу, без цього префікса дав би ОДИН Chat-рядок із двох різних ботів одразу, і
// sendChatMessage (chatMessaging.js) міг би спробувати відповісти не з того бота.
function scopedExternalId(accountKey, chatId) {
  return accountKey === "default" ? chatId : `${accountKey}:${chatId}`;
}

async function handleUpdate(req, res, businessId, accountKey) {
  try {
    const { integration, valid } = await loadTelegramIntegration(req, businessId, accountKey);
    if (!valid) {
      console.warn(`[telegram webhook] Невірний secret_token для бізнесу ${businessId} (акаунт ${accountKey}) — запит відхилено`);
      return res.sendStatus(401);
    }
    // Приходить один раз при підключенні/відключенні бізнес-акаунта до бота.
    // Зберігаємо ownerUserId, щоб пізніше відрізняти вхідні повідомлення клієнта
    // від повідомлень, які власник акаунта надіслав сам через звичайний Telegram.
    if (req.body.business_connection) {
      const bc = req.body.business_connection;
      // ВАЖЛИВО: дописуємо до наявних credentials, а не перезаписуємо їх — інакше
      // botToken, збережений при підключенні бота, затирається, і надсилати стає нічим
      // (Telegram починає відповідати 404 Not Found на sendMessage без токена).
      const credentials = {
        ...(integration?.credentials || {}),
        businessConnectionId: bc.id,
        ownerUserId: bc.user.id,
      };
      await prisma.integration.upsert({
        where: { businessId_type_accountKey: { businessId, type: "telegram", accountKey } },
        update: { connected: bc.is_enabled, credentials },
        create: { businessId, type: "telegram", accountKey, connected: bc.is_enabled, credentials },
      });
      return res.sendStatus(200);
    }

    const message = req.body.message || req.body.business_message;
    if (!message || !message.text) {
      // Ігноруємо не-текстові оновлення (наприклад, edited_message, стікери) в MVP
      return res.sendStatus(200);
    }

    const rawChatId = String(message.chat.id);

    // Reply в особистому Telegram власника на переслане сповіщення про клієнтське
    // повідомлення (lib/telegramRelay.js forwardIncomingMessageToOwnerTelegram) — це НЕ
    // звичайний клієнтський чат, а відповідь, яку треба переслати НАЗАД клієнту через
    // sendChatMessage, на потрібну платформу й акаунт (TelegramChatRelay резолвить, який
    // саме chatId відповідає цьому конкретному пересланому повідомленню). Перевіряємо ДО
    // решти логіки — business_message клієнтів сюди не потрапляє, бо business_message завжди
    // йде НЕ в особистий чат власника, а в його бізнес-акаунт Telegram Premium.
    if (!req.body.business_message && message.reply_to_message) {
      const business = await prisma.business.findUnique({ where: { id: businessId } });
      if (business?.ownerTelegramChatId && rawChatId === business.ownerTelegramChatId) {
        const relay = await prisma.telegramChatRelay.findUnique({
          where: {
            businessId_telegramMessageId: {
              businessId,
              telegramMessageId: String(message.reply_to_message.message_id),
            },
          },
        });
        if (relay) {
          try {
            await sendChatMessageLazy(businessId, relay.chatId, message.text);
          } catch (err) {
            const botToken = integration?.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
            if (botToken) {
              await axios
                .post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                  chat_id: rawChatId,
                  text: `⚠️ Не вдалось надіслати: ${err.message}`,
                  reply_to_message_id: message.message_id,
                })
                .catch(() => {});
            }
          }
          return res.sendStatus(200);
        }
      }
    }

    // Прив'язка Telegram до акаунту платформи (реєстрація/логін через Telegram чи "Прив'язати
    // Telegram" з Налаштувань, routes/auth.js) — власник тиснув посилання
    // t.me/<бот>?start=<linkCode>, Telegram шле сюди "/start <linkCode>". Обробляємо це ТУТ,
    // ще до звичайної логіки клієнтського чату нижче — це повідомлення не належить жодному
    // клієнту цього бізнесу, воно про АВТЕНТИФІКАЦІЮ, і може прилетіти на webhook БУДЬ-ЯКОГО
    // бізнесу, чий бот зараз слугує платформним (лише TELEGRAM_BOT_TOKEN, див.
    // lib/platformAuthBot.js) — тому шукаємо Business за linkCode глобально, не за businessId
    // з URL. Код одноразовий: гаситься (null) одразу після підтвердження.
    const startMatch = message.text.trim().match(/^\/start\s+([a-f0-9]{32})$/i);
    if (startMatch) {
      const linkCode = startMatch[1];
      const pendingBusiness = await prisma.business.findUnique({ where: { telegramLinkCode: linkCode } });
      const botToken = integration?.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
      // Термін дії (routes/auth.js TELEGRAM_LINK_TTL_MS, 30 хв) — без цієї перевірки код, якщо
      // колись просочився б (лог, скріншот, історія браузера), лишався б робочим НАЗАВЖДИ.
      const expired = pendingBusiness?.telegramLinkCodeExpiresAt && pendingBusiness.telegramLinkCodeExpiresAt < new Date();
      if (pendingBusiness && !expired && botToken) {
        await prisma.business.update({
          where: { id: pendingBusiness.id },
          data: { telegramChatId: String(message.chat.id), telegramLinkCode: null, telegramLinkCodeExpiresAt: null },
        });
        await axios
          .post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: message.chat.id,
            text: "Готово! Telegram підтверджено — тепер сюди прийде код відновлення пароля, якщо він знадобиться. Повертайся в CRM.",
          })
          .catch(() => {});
      } else if (pendingBusiness && expired && botToken) {
        await axios
          .post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: message.chat.id,
            text: "Це посилання вже прострочене (діє 30 хв). Повернись у CRM і запроси нове.",
          })
          .catch(() => {});
      }
      return res.sendStatus(200);
    }

    let direction = "in";
    if (req.body.business_message) {
      const ownerUserId = integration?.credentials?.ownerUserId;
      if (ownerUserId && message.from?.id === ownerUserId) {
        direction = "out"; // повідомлення, яке власник бізнес-акаунта написав сам
      }
    }

    const chatId = scopedExternalId(accountKey, rawChatId);
    const name =
      message.chat.username
        ? `@${message.chat.username}`
        : [message.chat.first_name, message.chat.last_name].filter(Boolean).join(" ") || rawChatId;
    const phone = message.contact?.phone_number || null;
    const text = message.text;
    const viaBusiness = Boolean(req.body.business_message);

    // Самообслуговування: власник пише боту команду "/сповіщення" зі свого ОСОБИСТОГО
    // Telegram (не через Business Mode — там це вже клієнт, а не власник) — прив'язуємо цей
    // chat_id для "важливих" сповіщень (lib/notifyImportant.js), а не заводимо звичайний
    // клієнтський чат із цим текстом усередині. Канал ще треба увімкнути окремо в
    // Налаштуваннях (notifyImportantViaTelegram) — сама прив'язка лише зберігає chat_id.
    // notifyImportant.js і далі шле через accountKey "default" (первинного/головного бота) —
    // самообслуговування має сенс лише для нього, не для кожного додаткового акаунту окремо.
    if (!viaBusiness && text.trim().toLowerCase().startsWith("/сповіщення")) {
      await prisma.business.update({ where: { id: businessId }, data: { ownerTelegramChatId: rawChatId } });
      const botToken = integration?.credentials?.botToken || process.env.TELEGRAM_BOT_TOKEN;
      if (botToken) {
        await axios
          .post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: rawChatId,
            text: "Готово — цей чат тепер прив'язано для важливих сповіщень з CRM. Увімкни канал «Telegram» у Налаштуваннях → «Дані для ШІ», якщо ще не зробив цього.",
          })
          .catch(() => {});
      }
      return res.sendStatus(200);
    }

    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "telegram", externalId: chatId } },
      update: {
        lastMessage: text,
        lastMessageAt: new Date(),
        // клієнт написав знову — прибраний чат повертається у список
        ...(direction === "in" ? { archived: false } : {}),
        ...(phone ? { phone } : {}),
        viaBusiness,
      },
      create: {
        businessId,
        source: "telegram",
        externalId: chatId,
        name,
        phone,
        tag: "Нове",
        lastMessage: text,
        lastMessageAt: new Date(),
        viaBusiness,
        // Прив'язка до КОНКРЕТНОГО бота (мультиакаунт) — без цього sendChatMessage
        // (chatMessaging.js) не знав би, з якого саме бота відповідати клієнту.
        integrationId: integration?.id || null,
      },
    });

    let isNewMessage = true;
    try {
      await prisma.message.create({
        data: {
          chatId: chat.id,
          direction,
          text,
          externalMessageId: message.message_id != null ? String(message.message_id) : null,
        },
      });
      // Власник відповів сам зі свого Telegram (не через CRM) — значить, він уже прочитав
      // усе, що чекало відповіді до цього моменту, навіть якщо в CRM це ще не відкривали.
      // Це так само РУЧНЕ втручання людини — призупиняємо автопілот для цього чату, щоб
      // ШІ не писав наперекір/одночасно з власником.
      if (direction === "out") {
        await prisma.message.updateMany({
          where: { chatId: chat.id, direction: "in", read: false },
          data: { read: true },
        });
        await prisma.chat.update({ where: { id: chat.id }, data: { aiAutoReplyPaused: true } });
      }
    } catch (err) {
      // P2002 — це повідомлення (той самий message_id у цьому чаті) вже збережено раніше.
      if (err.code !== "P2002") throw err;
      isNewMessage = false;
    }

    if (isNewMessage && direction === "in") {
      // Автовітання (Налаштування → "Дані для ШІ") — перед автопілотом (await), щоб той
      // побачив вітання вже в історії й не дублював його своїми словами.
      const inboundCount = await prisma.message.count({ where: { chatId: chat.id, direction: "in" } });
      await maybeSendAutoGreetMessageLazy(businessId, chat.id, "telegram", inboundCount);
      runAutopilotForIncomingMessage(businessId, chat.id).catch((err) =>
        console.error(`[aiAutopilot] Telegram chat ${chat.id}:`, err.message)
      );
      // message.date — unix-секунди (Telegram Bot API), а не мс.
      forwardIncomingMessageToOwnerTelegram(businessId, chat, { text, occurredAt: new Date(message.date * 1000) }).catch((err) =>
        console.error(`[telegramRelay] Telegram chat ${chat.id}:`, err.message)
      );
    }

    if (phone) {
      await autoMergeByPhone(businessId, chat.id, phone);
    }

    res.sendStatus(200);
  } catch (err) {
    console.error("Telegram webhook error:", err);
    // Telegram повторює доставку, якщо не отримає 200 — тому відповідаємо 200 навіть при помилці логування,
    // щоб не зациклити ретраї через один битий апдейт.
    res.sendStatus(200);
  }
}

router.post("/", (req, res) => handleUpdate(req, res, DEFAULT_BUSINESS_ID, "default"));
// Новий формат (мультиакаунт): /:businessId/:accountKey — МАЄ бути зареєстрований ПЕРЕД
// /:businessId нижче, інакше Express прийняв би accountKey за businessId старого формату.
router.post("/:businessId/:accountKey", (req, res) => handleUpdate(req, res, req.params.businessId, req.params.accountKey));
// Старий формат (до мультиакаунта) — боти, підключені раніше й ще не перепідключені,
// і далі шлють сюди; резолвиться в accountKey "default", як і завжди.
router.post("/:businessId", (req, res) => handleUpdate(req, res, req.params.businessId, "default"));

module.exports = router;
