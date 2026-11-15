const axios = require("axios");
const prisma = require("../lib/prisma");
// Ледачий require (не на верхньому рівні) — services/aiAutopilot.js -> ./jarvis ->
// ./chatMessaging -> ./olx утворюють цикл require'ів; на верхньому рівні тут це давало
// б undefined замість функції (olx.js опиняється в середині циклу, коли aiAutopilot.js ще
// не встиг виставити свої exports). До моменту РЕАЛЬНОГО виклику (нове повідомлення) весь
// граph require'ів уже давно довантажений, тож так — безпечно й просто.
function runAutopilotForIncomingMessage(...args) {
  return require("./aiAutopilot").runAutopilotForIncomingMessage(...args);
}
// Той самий цикл require'ів — chatMessaging.js сам вимагає ./olx на верхньому рівні
// (sendOlxMessage), тож зворотний require тут теж має бути лінивим.
function maybeSendAutoGreetMessage(...args) {
  return require("./chatMessaging").maybeSendAutoGreetMessage(...args);
}
const { forwardIncomingMessageToOwnerTelegram } = require("../lib/telegramRelay");

const OLX_API_URL = "https://www.olx.ua/api/partner";
const OLX_TOKEN_URL = "https://www.olx.ua/api/open/oauth/token";
const OLX_SCOPE = "read write v2";

const OLX_CLIENT_ID = process.env.OLX_CLIENT_ID;
const OLX_CLIENT_SECRET = process.env.OLX_CLIENT_SECRET;

// Кожен запит до /api/partner/* обов'язково вимагає заголовок Version — без нього OLX
// повертає 400 "Missing required 'Version' header!" (перевірено в офіційній документації
// developer.olx.ua, розділ Troubleshooting).
function olxHeaders(accessToken) {
  return { Authorization: `Bearer ${accessToken}`, Version: "2.0" };
}

// access_token живе лише кілька годин (expires_in у відповіді OAuth), тому перед КОЖНИМ
// зверненням до API перевіряємо термін дії й за потреби тихо оновлюємо через refresh_token —
// той самий підхід, що googleSheets.js використовує для Google OAuth. refresh_token сам
// теж змінюється при кожному оновленні (видається новий) — обов'язково перезаписуємо
// в базі обидва токени, інакше наступне оновлення впаде з "Invalid refresh token".
async function getValidAccessToken(integration) {
  const { accessToken, refreshToken, expiresAt } = integration.credentials || {};
  if (!refreshToken) throw new Error("OLX не підключено");

  // 60с запас, щоб не встигнути прострочитись саме під час самого запиту
  if (accessToken && expiresAt && Date.now() < expiresAt - 60000) return accessToken;

  const { data } = await axios.post(
    OLX_TOKEN_URL,
    { grant_type: "refresh_token", client_id: OLX_CLIENT_ID, client_secret: OLX_CLIENT_SECRET, refresh_token: refreshToken },
    { timeout: 20000 }
  );

  const credentials = {
    ...integration.credentials,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  await prisma.integration.update({ where: { id: integration.id }, data: { credentials } });
  return data.access_token;
}

// Ідентифікує САМЕ ЯКИЙ OLX-акаунт щойно авторизувався — потрібно одразу після обміну
// code на токен (routes/integrations.js /olx/callback), щоб: 1) не переплутати з іншим уже
// підключеним акаунтом того самого бізнесу (мультиакаунт — до 30 акаунтів в одному CRM) і
// 2) показати власнику людську назву акаунту в списку "Інтеграції" й у дужках біля чату.
// GET /users/me — офіційний ресурс Partner API (developer.olx.ua/swagger/v2/partner_api.yaml),
// повертає id/name/email/is_business. name буває порожнім у деяких акаунтів — тоді підставляємо
// email, а як останній резерв (обидва порожні) — просто "OLX акаунт #<id>", щоб список
// ніколи не лишався зовсім без підпису.
async function fetchOlxAccountIdentity(accessToken) {
  const { data } = await axios.get(`${OLX_API_URL}/users/me`, {
    headers: olxHeaders(accessToken),
    timeout: 20000,
  });
  const user = data?.data || data || {};
  const externalId = String(user.id);
  const label = user.name?.trim() || user.email?.trim() || `OLX акаунт #${externalId}`;
  return { externalId, label };
}

// Реальне ім'я покупця — OLX не віддає його прямо в треді (лише interlocutor_id), окремий
// виклик GET /users/{id} (developer.olx.ua/swagger/v2/partner_api.yaml, той самий ресурс, що
// fetchOlxAccountIdentity вище використовує для "users/me"). Best-effort: якщо покупець
// видалив акаунт чи ендпоінт тимчасово не відповів — просто лишаємось на числовому фолбеку,
// не валимо весь синк тредів через це.
async function fetchOlxBuyerName(accessToken, userId) {
  try {
    const { data } = await axios.get(`${OLX_API_URL}/users/${userId}`, { headers: olxHeaders(accessToken), timeout: 15000 });
    return data?.data?.name?.trim() || null;
  } catch {
    return null;
  }
}

// Назва й ціна оголошення, якого стосується тред — для контексту в пересланому Telegram-
// сповіщенні (lib/telegramRelay.js): без цього власник бачив лише текст питання, не знаючи,
// про який товар мова. 404 — оголошення видалене чи знято з продажу (живий випадок: старий
// тред, товар давно проданий і прибраний) — це не помилка синку, просто немає що показати.
async function fetchOlxAdvert(accessToken, advertId) {
  try {
    const { data } = await axios.get(`${OLX_API_URL}/adverts/${advertId}`, { headers: olxHeaders(accessToken), timeout: 15000 });
    const advert = data?.data;
    if (!advert) return null;
    return { title: advert.title, price: advert.price?.value, currency: advert.price?.currency };
  } catch {
    return null;
  }
}

// Тягне нові повідомлення з усіх тредів (діалог з одним покупцем щодо одного оголошення)
// і заводить/оновлює Chat+Message — той самий Chat/Message, що й для Instagram/Telegram/
// Viber/Prom, лише source: "olx". interlocutor_id (OLX не віддає ім'я покупця напряму в
// треді) стає і externalId чату, і резервною назвою, поки власник не впізнає клієнта сам.
async function importOlxThreads(integration) {
  const accessToken = await getValidAccessToken(integration);
  const businessId = integration.businessId;

  const { data } = await axios.get(`${OLX_API_URL}/threads`, {
    headers: olxHeaders(accessToken),
    params: { limit: 50 },
    timeout: 20000,
  });
  const threads = data?.data || data || [];

  let importedMessages = 0;
  for (const thread of threads) {
    // unread_count рахує лише НЕПРОЧИТАНІ ВХІДНІ (від покупця) — коли власник сам відповідає
    // прямо з застосунку OLX (не через CRM), unread_count одразу стає 0, і стара перевірка
    // "if (!thread.unread_count) continue" мовчки пропускала тред НАЗАВЖДИ, поки покупець не
    // напише знову — CRM показувала застаріле "останнє повідомлення" клієнта, наче йому й
    // досі не відповіли, хоча відповідь уже пішла. Фікс: додатково звіряємо total_count
    // (загальна к-сть повідомлень у треді, віддає сам OLX) з тим, скільки вже є в нашій базі —
    // якщо в OLX більше, значить з'явилось щось нове (вхідне чи власна відповідь із застосунку),
    // тягнемо тред навіть при unread_count===0.
    const existingChat = await prisma.chat.findUnique({
      where: { businessId_source_externalId: { businessId, source: "olx", externalId: String(thread.id) } },
      select: { id: true },
    });
    const knownCount = existingChat ? await prisma.message.count({ where: { chatId: existingChat.id } }) : 0;
    if (!thread.unread_count && (thread.total_count || 0) <= knownCount) continue;

    const { data: messagesData } = await axios.get(`${OLX_API_URL}/threads/${thread.id}/messages`, {
      headers: olxHeaders(accessToken),
      timeout: 20000,
    });
    const messages = messagesData?.data || messagesData || [];
    if (messages.length === 0) continue;

    // Тред НІКОЛИ раніше не бачений нашою системою (existingChat === null) — не показуємо
    // його повне минуле листування як "щойно вхідне". Той самий фікс, що й Prom
    // (services/prom.js importOrdersFromProm, services/promChat.js) — без нього перший
    // синк після підключення міг завести реального покупця, який писав місяцями раніше, з
    // автовітанням і ходом ШІ-автопілота, наче він написав щойно. Для ВЖЕ відомого треду
    // (existingChat) фільтр не потрібен — дедуп по externalMessageId (catch P2002 нижче) і
    // так пропускає вже імпортоване, лишаючи тільки реально нові повідомлення.
    const relevantMessages = existingChat
      ? messages
      : messages.filter((m) => new Date(m.created_at) >= integration.connectedAt);
    if (relevantMessages.length === 0) continue;

    const last = relevantMessages[relevantMessages.length - 1];
    const chatName = `OLX покупець #${thread.interlocutor_id}`;
    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "olx", externalId: String(thread.id) } },
      update: { lastMessage: last.text, lastMessageAt: new Date(last.created_at), archived: false },
      create: {
        businessId,
        source: "olx",
        externalId: String(thread.id),
        name: chatName,
        tag: "Нове",
        lastMessage: last.text,
        lastMessageAt: new Date(last.created_at),
        // Прив'язка до КОНКРЕТНОГО OLX-акаунту (мультиакаунт) — без цього sendChatMessage
        // (chatMessaging.js) не знав би, з якого саме з N акаунтів відповідати покупцю, а
        // фронт не міг би показати "(назва акаунту)" біля чату.
        integrationId: integration.id,
      },
    });

    // Резолвимо реальне ім'я покупця РАЗ (не на кожному синку) — лише поки чат ще на
    // числовому фолбеку; коли впізнали, пишемо назавжди в Chat.name (як і Instagram
    // резолвить username, webhooks/instagram.js fetchIgUsername).
    let resolvedBuyerName = null;
    if (/^OLX покупець #\d+$/.test(chat.name)) {
      const name = await fetchOlxBuyerName(accessToken, thread.interlocutor_id);
      if (name) {
        await prisma.chat.update({ where: { id: chat.id }, data: { name } });
        resolvedBuyerName = name;
      }
    }
    const forwardChat = resolvedBuyerName ? { ...chat, name: resolvedBuyerName } : chat;

    // Оголошення тредy — лінивий фетч (лише якщо реально знадобиться для пересилки нижче),
    // раз на весь тред, а не на кожне повідомлення.
    let advertInfo;
    let advertFetched = false;
    const getAdvertInfo = async () => {
      if (!advertFetched) {
        advertFetched = true;
        advertInfo = thread.advert_id ? await fetchOlxAdvert(accessToken, thread.advert_id) : null;
      }
      return advertInfo;
    };

    let hasNewInbound = false;
    for (const m of relevantMessages) {
      try {
        await prisma.message.create({
          data: {
            chatId: chat.id,
            direction: m.type === "sent" ? "out" : "in",
            text: m.text,
            externalMessageId: String(m.id),
            createdAt: new Date(m.created_at),
          },
        });
        importedMessages += 1;
        if (m.type !== "sent") {
          hasNewInbound = true;
          // Одразу на КОЖНЕ нове вхідне повідомлення (не пакетом по треду) — щоб Reply в
          // Telegram на конкретне з них однозначно резолвився назад у це саме повідомлення.
          const advert = await getAdvertInfo();
          forwardIncomingMessageToOwnerTelegram(businessId, forwardChat, {
            text: m.text,
            occurredAt: new Date(m.created_at),
            advertTitle: advert?.title,
            advertPrice: advert?.price,
            advertCurrency: advert?.currency,
          }).catch((err) => console.error(`[telegramRelay] OLX chat ${chat.id}:`, err.message));
        }
      } catch (err) {
        if (err.code !== "P2002") throw err; // вже імпортовано раніше
      }
    }

    // Якщо ОСТАННЄ повідомлення в треді — вихідне (власник уже відповів, байдуже звідки:
    // з CRM чи прямо з застосунку OLX), знімаємо позначку "непрочитане" з усіх попередніх
    // вхідних цього чату. Без цього чат назавжди лишався б з жовтим "непрочитано" в CRM,
    // доки власник не відкриє його саме там (routes/chats.js GET /:id/messages — єдине
    // місце, що досі знімало read) — а якщо відповідає через застосунок і ніколи не
    // відкриває чат у CRM, позначка не знялась би НІКОЛИ, хоча відповідь уже пішла.
    if (last.type === "sent") {
      await prisma.message.updateMany({
        where: { chatId: chat.id, direction: "in", read: false },
        data: { read: true },
      });
    }

    await axios.post(
      `${OLX_API_URL}/threads/${thread.id}/commands`,
      { command: "mark-as-read" },
      { headers: olxHeaders(accessToken), timeout: 20000 }
    ).catch(() => {}); // best-effort — не блокує імпорт, якщо OLX тимчасово не відповів

    // Автовітання (Налаштування → "Дані для ШІ") — лише коли чату щойно НЕ існувало
    // (existingChat===null, заведений вище цим самим синком) і в підсумку в ньому рівно
    // ОДНЕ вхідне повідомлення: так само, як і для Instagram/Telegram, це справді перший
    // контакт клієнта, а не пакетний імпорт довшої історії чи повторний синк. Перед
    // автопілотом (await), щоб той бачив вітання вже в історії.
    if (hasNewInbound && !existingChat) {
      const inboundCount = await prisma.message.count({ where: { chatId: chat.id, direction: "in" } });
      if (inboundCount === 1) {
        await maybeSendAutoGreetMessage(businessId, chat.id, "olx", 1);
      }
    }

    // Автопілот — раз на весь пакет нових повідомлень цього треду (не на кожне окремо),
    // інакше кілька повідомлень підряд від клієнта спричинили б стільки ж окремих ходів ШІ.
    if (hasNewInbound) {
      runAutopilotForIncomingMessage(businessId, chat.id).catch((err) =>
        console.error(`[aiAutopilot] OLX chat ${chat.id}:`, err.message)
      );
    }
  }

  return { importedMessages };
}

async function importOlxMessages(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "olx", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "OLX не підключено" };

  let importedMessages = 0;
  for (const integration of integrations) {
    try {
      const result = await importOlxThreads(integration);
      importedMessages += result.importedMessages;
    } catch (err) {
      console.error(`[olx sync] business ${integration.businessId}:`, err.response?.data || err.message);
    }
  }
  return { importedMessages };
}

// Відповідь клієнту з CRM — викликається з chatMessaging.js. chat.externalId тут завжди
// thread_id (див. importOlxThreads вище), а не сам покупець.
async function sendOlxMessage(integration, threadId, text) {
  const accessToken = await getValidAccessToken(integration);
  await axios.post(
    `${OLX_API_URL}/threads/${threadId}/messages`,
    { text },
    { headers: olxHeaders(accessToken), timeout: 20000 }
  );
}

module.exports = { OLX_SCOPE, getValidAccessToken, fetchOlxAccountIdentity, importOlxMessages, sendOlxMessage };
