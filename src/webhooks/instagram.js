const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const prisma = require("../lib/prisma");
const { autoMergeByUsername } = require("../lib/chatMerge");
// Ледачий require — services/aiAutopilot.js -> ./jarvis -> ./chatMessaging -> ./olx ->
// ../services/aiAutopilot (знову) утворює цикл require'ів; на верхньому рівні це залежить
// від порядку require у src/index.js. Розв'язуємо в момент виклику, а не завантаження модуля.
function runAutopilotForIncomingMessage(...args) {
  return require("../services/aiAutopilot").runAutopilotForIncomingMessage(...args);
}
const { forwardIncomingMessageToOwnerTelegram } = require("../lib/telegramRelay");
const { maybeSendAutoGreetMessage } = require("../services/chatMessaging");

const router = express.Router();

const DEFAULT_BUSINESS_ID = "business_stanok_default";
const IG_APP_SECRET = process.env.INSTAGRAM_APP_SECRET;

// Усі бізнеси підписані на один спільний Meta App, тож цей URL — публічний і передбачуваний
// (/webhooks/instagram, без businessId). Без перевірки підпису будь-хто міг би підкинути
// фальшиве повідомлення в чат довільного бізнесу (resolveIntegration навіть підказує, яким
// igUserId для цього скористатись). Meta підписує кожне тіло запиту HMAC-SHA256 на секреті
// застосунку і шле в X-Hub-Signature-256 — той самий IG_APP_SECRET, що й у integrations.js.
function isValidMetaSignature(req) {
  if (!IG_APP_SECRET) return true; // застосунок ще не налаштовано — не блокуємо роботу того, що вже є
  const signature = req.headers["x-hub-signature-256"];
  if (!signature || !req.rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", IG_APP_SECRET).update(req.rawBody).digest("hex");
  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (sigBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

// Meta один раз надсилає GET-запит на цей URL, коли ти вписуєш його у
// Meta for Developers -> Webhooks. Треба відповісти challenge, інакше підключення не пройде.
router.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.INSTAGRAM_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Усі бізнеси на платформі підписані на ОДИН спільний Meta App (webhook реєструється
// один раз на рівні застосунку). Щоб зрозуміти, якому саме бізнесу належить це
// повідомлення, шукаємо Integration, чий igUserId (або webhookRecipientId — див. нижче)
// збігається з recipient'ом (entry.id). Якщо не знайшли — падаємо в дефолтний бізнес.
// Повертаємо всю Integration (не лише businessId), бо pageAccessToken звідти ж потрібен
// для запиту юзернейму відправника (автозлиття дублікатів чатів).
//
// Живий баг знайдено 2026-09-07/08 через UnmatchedWebhookAccount (тимчасову діагностику,
// див. коментар у schema.prisma): entry.id у РЕАЛЬНОМУ вебхуку від Meta — це ЗОВСІМ ІНШИЙ
// числовий ID, ніж igUserId, який зберігається при OAuth-підключенні (напр. живий приклад:
// entry.id="17841437529598184" проти збереженого igUserId="28636728989244081" для того
// самого акаунту wardrobe_airpods — підтверджено власником, що повідомлення реально прийшло
// саме на цей акаунт). Це два РІЗНІ простори ID у Meta (щось на кшталт: igUserId — той,
// що OAuth повертає як "власний ID" акаунту; entry.id у вебхуку — Instagram Business
// Account ID, формат "17841...") — не одне й те саме, хоч і виглядають як "ID акаунту".
// Тому ЖОДНЕ вхідне повідомлення за весь час (1090/1090 історичних) не могло збігтися по
// igUserId — chat.integrationId завжди лишався null, юзернейми резолвились лише запасним
// шляхом (backfillUsernames, перебирає всі токени навмання).
//
// Фікс: додатковий (опціональний) credentials.webhookRecipientId — заповнюється вручну по
// одному разу для кожного акаунту, щойно від нього прийде перше реальне повідомлення після
// цього фіксу (сам код так і лишає можливість дізнатись правильне значення лише живим
// повідомленням — Meta не документує стабільний спосіб дістати цей ID заздалегідь). Поки
// для акаунту не заповнено webhookRecipientId — резолв не спрацює, і повідомлення підуть у
// дефолтний бізнес (як і раніше) або, якщо recipientId взагалі новий, потраплять у
// UnmatchedWebhookAccount — звідти й береться значення для заповнення.
async function resolveIntegration(recipientId, rawEntry) {
  if (!recipientId) return { businessId: DEFAULT_BUSINESS_ID, integration: null };
  const integration = await prisma.integration.findFirst({
    where: {
      type: "instagram",
      OR: [
        { credentials: { path: ["igUserId"], equals: String(recipientId) } },
        { credentials: { path: ["webhookRecipientId"], equals: String(recipientId) } },
      ],
    },
  });
  if (!integration) {
    prisma.unmatchedWebhookAccount
      .create({ data: { source: "instagram", recipientId: String(recipientId), rawPayload: rawEntry ?? undefined } })
      .catch((err) => console.error("[instagram] UnmatchedWebhookAccount log failed:", err.message));
  }
  return { businessId: integration?.businessId || DEFAULT_BUSINESS_ID, integration };
}

// Тягне юзернейм відправника з Instagram Graph API. Юзернейм — детермінований, стабільний
// ідентифікатор акаунта (на відміну від IGSID, який Meta інколи видає одному й тому ж
// акаунту по-різному) — саме на нього спираємось для автозлиття дублікатів чатів.
async function fetchIgUsername(pageAccessToken, senderId) {
  if (!pageAccessToken) return null;
  try {
    const { data } = await axios.get(`https://graph.instagram.com/v21.0/${senderId}`, {
      params: { fields: "username", access_token: pageAccessToken },
      timeout: 15000,
    });
    return data?.username || null;
  } catch (err) {
    console.error("[instagram] fetchIgUsername error:", err.response?.data || err.message);
    return null;
  }
}

// Повідомлення, яке бізнес сам надіслав клієнту напряму з Instagram (не через CRM) — Meta
// шле це як echo-подію тієї ж вебхук-підписки, і sender.id у ній — це САМ бізнес-акаунт,
// а recipient.id — справжній клієнт. Раніше без розрізнення is_echo такі події трактувались
// як нове вхідне повідомлення від "клієнта" з sender.id, через що виник фантомний чат, що
// зібрав у собі відповіді бізнесу відразу багатьом різним клієнтам під одним фейковим ID
// (sender.id echo-подій — не обов'язково той самий igUserId, що ми зберегли при OAuth,
// тому звичайне порівняння ID тут не рятує — рятує лише прапорець is_echo).
async function handleOutgoingEcho(businessId, recipientId, text, mid) {
  if (!recipientId || !text) return;
  const externalId = String(recipientId);

  const chat = await prisma.chat.findFirst({ where: { businessId, source: "instagram", externalId } });
  if (!chat) return; // ще немає чату з цим клієнтом у нас — нема куди прикріпити цю echo-подію

  try {
    await prisma.message.create({
      data: { chatId: chat.id, direction: "out", text, externalMessageId: mid || null },
    });
    // Власник відповів сам з Instagram (не через CRM) — усе, що чекало відповіді до цього
    // моменту, вважаємо прочитаним, навіть якщо в CRM цей чат ще не відкривали.
    await prisma.message.updateMany({
      where: { chatId: chat.id, direction: "in", read: false },
      data: { read: true },
    });
  } catch (err) {
    if (err.code !== "P2002") throw err;
  }
  await prisma.chat.update({ where: { id: chat.id }, data: { lastMessage: text, lastMessageAt: new Date() } });
}

// Зберігає/оновлює чат і додає вхідне повідомлення. mid — ідентифікатор повідомлення
// від Meta: рятує від дублів, коли одна подія приходить і через messaging[], і через
// changes[] (трапляється навіть на "Instagram API with Instagram Login"), або коли
// Meta повторює вебхук-доставку.
// referral — яке оголошення привело цю розмову (2026-08-27, для AdsAI — CLAUDE.md/ai-ads-saas,
// "Атрибуція з Instagram Direct через CRM"). Пишеться ЛИШЕ в `create` upsert'а нижче, ніколи
// в `update` — FIRST-TOUCH: перше повідомлення заводить чат і, якщо є referral, назавжди фіксує,
// яке оголошення реально привело людину. Наступні повідомлення того самого клієнта НЕ
// перезаписують це поле, навіть якщо в них теж прийде referral іншого оголошення.
async function handleIncomingMessage(businessId, integration, senderId, text, mid, referral) {
  if (!senderId || !text) return;
  const externalId = String(senderId);

  const chat = await prisma.chat.upsert({
    where: { businessId_source_externalId: { businessId, source: "instagram", externalId } },
    // archived: false — клієнт написав знову, тож прибраний чат повертається у список
    update: { lastMessage: text, lastMessageAt: new Date(), archived: false },
    create: {
      businessId,
      source: "instagram",
      externalId,
      name: externalId, // ім'я оновиться нижче, щойно підтягнемо юзернейм з Graph API
      tag: "Нове",
      lastMessage: text,
      lastMessageAt: new Date(),
      // Прив'язка до КОНКРЕТНОГО Instagram-акаунту (мультиакаунт) — resolveIntegration вище
      // вже підказала, якому саме integration належить recipientId цього вебхука. Без цього
      // sendChatMessage (chatMessaging.js) не знав би, з якого саме з N акаунтів відповідати.
      integrationId: integration?.id || null,
      referralAdId: referral?.ad_id ?? null,
      referralRef: referral?.ref ?? null,
    },
  });

  let isNewMessage = true;
  try {
    await prisma.message.create({
      data: { chatId: chat.id, direction: "in", text, externalMessageId: mid || null },
    });
  } catch (err) {
    // P2002 — унікальний конфлікт (chatId, externalMessageId): це саме повідомлення вже збережено.
    if (err.code !== "P2002") throw err;
    isNewMessage = false;
  }

  // Юзернейм тягнемо лише поки не знаємо його для цього чату (щоб не смітити запитами
  // до Graph API на кожне повідомлення) — і одразу перевіряємо, чи є вже чат з таким самим
  // юзернеймом під іншим IGSID: якщо так, автоматично зливаємо їх.
  let resolvedUsername = null;
  if (!chat.igUsername) {
    const username = await fetchIgUsername(integration?.credentials?.pageAccessToken, externalId);
    if (username) {
      await prisma.chat.update({ where: { id: chat.id }, data: { igUsername: username, name: username } });
      await autoMergeByUsername(businessId, chat.id, username);
      resolvedUsername = username;
    }
  }

  // Автопілот (Чати → перемикач біля "Перевірити всі") — лише для СПРАВДІ нового вхідного
  // повідомлення, інакше повторна доставка вебхука від Meta спричиняла б повторну відповідь.
  if (isNewMessage) {
    // Автовітання (Налаштування → "Дані для ШІ") — рахуємо, скількість вхідних повідомлень
    // зараз у чаті: якщо це перше, надсилаємо статичний текст ДО автопілота (await), щоб той
    // бачив вітання вже в історії й не дублював його своїми словами.
    const inboundCount = await prisma.message.count({ where: { chatId: chat.id, direction: "in" } });
    await maybeSendAutoGreetMessage(businessId, chat.id, "instagram", inboundCount);
    runAutopilotForIncomingMessage(businessId, chat.id).catch((err) =>
      console.error(`[aiAutopilot] Instagram chat ${chat.id}:`, err.message)
    );
    // Ім'я для сповіщення — щойно резолвнутий юзернейм, якщо тільки-но підтягнули (chat вище
    // ще не оновлений локально), інакше те, що вже було в чаті.
    forwardIncomingMessageToOwnerTelegram(businessId, { ...chat, name: resolvedUsername || chat.name }, { text, occurredAt: new Date() }).catch(
      (err) => console.error(`[telegramRelay] Instagram chat ${chat.id}:`, err.message)
    );
  }
}

// Сюди Meta шле кожне нове Direct-повідомлення бізнес-акаунту.
// "Instagram API with Instagram Login" передає повідомлення через entry[].changes[]
// (field: "messages"), а не через entry[].messaging[], як старий Messenger Platform —
// підтримуємо обидва формати про всяк випадок.
router.post("/", async (req, res) => {
  try {
    if (!isValidMetaSignature(req)) {
      console.warn("[instagram webhook] Невірний X-Hub-Signature-256 — запит відхилено");
      return res.sendStatus(401);
    }
    const entries = req.body.entry || [];
    // Логуємо сирий payload — якщо колись знову трапиться "один клієнт під різними ID",
    // матимемо реальні дані для діагностики (яке поле саме відрізняється), а не здогадки.
    console.log("[instagram webhook] raw payload:", JSON.stringify(req.body));

    for (const entry of entries) {
      const { businessId, integration } = await resolveIntegration(entry.id, entry);

      for (const event of entry.messaging || []) {
        if (event.message?.is_echo) {
          await handleOutgoingEcho(businessId, event.recipient?.id, event.message?.text, event.message?.mid);
        } else {
          // referral: типовий випадок (клік по рекламі → одразу повідомлення) лежить
          // УСЕРЕДИНІ message.referral (звірено з офіційною документацією Meta,
          // developers.facebook.com/docs/messenger-platform/reference/webhook-events/messages/,
          // 2026-08-27); event.referral — запасний варіант для messaging_referrals
          // (реферал БЕЗ жодного повідомлення, на нього треба окремо підписатись).
          const referral = event.message?.referral ?? event.referral;
          await handleIncomingMessage(businessId, integration, event.sender?.id, event.message?.text, event.message?.mid, referral);
        }
      }
      for (const change of entry.changes || []) {
        if (change.field !== "messages") continue;
        const value = change.value || {};
        if (value.message?.is_echo) {
          await handleOutgoingEcho(businessId, value.recipient?.id, value.message?.text, value.message?.mid);
        } else {
          const referral = value.message?.referral ?? value.referral;
          await handleIncomingMessage(businessId, integration, value.sender?.id, value.message?.text, value.message?.mid, referral);
        }
      }
    }

    res.sendStatus(200);
  } catch (err) {
    console.error("Instagram webhook error:", err);
    res.sendStatus(200);
  }
});

// Юзернейм для чату резолвиться автоматично при НОВОМУ вхідному повідомленні (див. вище) —
// але чат, який уже існував і мовчить, ніяк не отримає це повідомлення. Ця функція
// добиває решту: проходить по всіх Instagram-інтеграціях і підтягує юзернейм для чатів,
// які його ще не мають, без очікування нового повідомлення від клієнта.
async function backfillUsernames() {
  const integrations = await prisma.integration.findMany({ where: { type: "instagram", connected: true } });
  let resolved = 0;
  let removed = 0;

  for (const integration of integrations) {
    const token = integration.credentials?.pageAccessToken;
    const myUsername = integration.credentials?.username || null;
    if (!token) continue;

    const chats = await prisma.chat.findMany({
      where: { businessId: integration.businessId, source: "instagram", igUsername: null },
    });

    for (const chat of chats) {
      const username = await fetchIgUsername(token, chat.externalId);
      if (!username) continue;

      // Юзернейм резолвиться у наш ВЛАСНИЙ акаунт — це фантомний чат (echo-подія, якій
      // чомусь не проставили is_echo, або стара, ще до фіксу), а не реальний клієнт.
      // Прибираємо його — там нема жодної справжньої розмови для збереження.
      if (myUsername && username === myUsername) {
        await prisma.chat.delete({ where: { id: chat.id } });
        removed += 1;
        continue;
      }

      await prisma.chat.update({ where: { id: chat.id }, data: { igUsername: username, name: username } });
      await autoMergeByUsername(integration.businessId, chat.id, username);
      resolved += 1;
    }
  }

  return { resolved, removed };
}

// Meta повертає код 4 (і/або is_transient: true) на app-level rate limit — це нормально
// траплялось живим запитом при повній синхронізації великого акаунта, і НЕ означає токен
// невалідний чи щось зламалось: просто забагато запитів за короткий час, спробувати варто
// пізніше. Розрізняємо це від реальних помилок (протухлий токен, невалідний запит тощо).
function isRateLimitError(err) {
  const fbError = err.response?.data?.error;
  return fbError?.code === 4 || fbError?.is_transient === true;
}

// Дістає з помилки Graph API щось, що реально можна показати власнику, замість загального
// "Внутрішня помилка сервера" — error_user_msg Meta сама призначає для показу кінцевому
// користувачу (коли є), інакше її ж технічний message з кодом. Знайдено живим випадком
// 2026-08-26: 403 на /conversations для ОДНОГО з двох підключених акаунтів (найімовірніше —
// той самий клас причини, що й looksLikeTesterGate в integrations.js: акаунт ще не в списку
// тестувальників, поки застосунок не пройшов App Review, — але Graph API на ЦЕЙ ендпоінт
// віддає іншу форму помилки за формою, ніж на OAuth, тож окремий здогад тут не такий надійний
// — просто показуємо те, що каже сама Meta, а не гадаємо код).
function metaErrorMessage(err) {
  const fbError = err.response?.data?.error;
  if (fbError) return fbError.error_user_msg || fbError.message || `Instagram API помилка (код ${fbError.code ?? "?"})`;
  return err.message || "Невідома помилка";
}

// Проходить усі сторінки Graph API (paging.next), а не лише першу — інакше довгі чати чи
// великі списки конверсацій мовчки обрізались би першими N записами. На rate limit — не падає,
// а зупиняється й повертає те, що встигла зібрати (viклик вище дізнається про це через
// hitRateLimit.value і не продовжує бити по вже вичерпаному ліміту).
async function fetchAllPages(url, params, hardCap, hitRateLimit) {
  let results = [];
  let nextUrl = url;
  let nextParams = params;
  while (nextUrl && results.length < hardCap) {
    try {
      const { data } = await axios.get(nextUrl, { params: nextParams, timeout: 20000 });
      results = results.concat(data?.data || []);
      nextUrl = data?.paging?.next || null;
      nextParams = undefined; // paging.next вже повна URL з усіма параметрами (включно з access_token)
    } catch (err) {
      if (isRateLimitError(err) && hitRateLimit) {
        hitRateLimit.value = true;
        break;
      }
      throw err;
    }
  }
  return results;
}

// Витягує ПОВНУ історію переписок напряму з Instagram (Conversations API), а не лише те,
// що прилетіло вебхуком. Потрібно, бо вебхук ловить тільки нові події: усе листування до
// підключення CRM (і відповіді бізнесу, надіслані з телефона до фіксу is_echo), включно з
// давніми чатами повторних клієнтів, інакше відсутнє. Ідемпотентно: externalMessageId +
// unique-констрейнт не дають дублів, тож можна ганяти скільки завгодно разів.
//
// hardCap-и нижче — не штучне обмеження "скільки читати", а лише запобіжник від
// нескінченного циклу пагінації; для звичайного бізнесу зупиняться задовго до ліміту.
// Мультиакаунт: раніше бралась лише ПЕРША підключена Instagram-інтеграція (findFirst) —
// якщо власник підключив другий акаунт, його переписка ніколи б не імпортувалась цим
// шляхом (лише через живий вебхук). Тепер проходимо ВСІ підключені акаунти бізнесу й
// підсумовуємо результат — той самий підхід, що вже давно в syncPromOrders (services/prom.js).
async function syncConversations(businessId, opts = {}) {
  const integrations = await prisma.integration.findMany({
    where: { businessId, type: "instagram", connected: true },
  });
  if (integrations.length === 0) return { skipped: true, reason: "instagram не підключено" };

  let touchedChats = 0;
  let importedMessages = 0;
  let rateLimited = false;
  // Один непрацюючий акаунт (протухлий токен, бракує дозволу — Meta віддає різні за формою
  // помилки на, по суті, ту саму причину) не повинен зривати синхронізацію РЕШТИ підключених
  // акаунтів цього бізнесу. Раніше некаптована помилка з fetchAllPages (кидає далі все, що не
  // rate-limit) пролітала аж до звичайного 500 на весь запит — і робочі акаунти теж лишались
  // несинхронізовані, а власник бачив лише "Внутрішня помилка сервера" без жодної підказки,
  // який саме акаунт і чому. Живий випадок 2026-08-26: 2 підключені акаунти, /conversations
  // для одного з них віддала 403.
  const failures = [];
  for (const integration of integrations) {
    let result;
    try {
      result = await syncConversationsForAccount(businessId, integration, opts);
    } catch (err) {
      failures.push({
        label: integration.label || integration.credentials?.username || integration.accountKey || integration.id,
        reason: metaErrorMessage(err),
      });
      continue;
    }
    if (result.skipped) continue;
    touchedChats += result.touchedChats;
    importedMessages += result.importedMessages;
    rateLimited = rateLimited || result.rateLimited;
  }
  return { touchedChats, importedMessages, rateLimited, failures };
}

async function syncConversationsForAccount(businessId, integration, { maxConversations = 2000, messagesPerChat = 5000 } = {}) {
  const token = integration?.credentials?.pageAccessToken;
  const igUserId = integration?.credentials?.igUserId;
  const myUsername = integration?.credentials?.username;
  if (!token || !igUserId || !myUsername) return { skipped: true, reason: "instagram не підключено" };

  // Спільний прапорець на весь виклик: якщо десь усередині влучили в rate limit Instagram —
  // припиняємо СТУКАТИ далі (наступні запити все одно впадуть у той самий ліміт), але
  // повертаємо все, що встигли реально імпортувати, а не кидаємо помилку в порожнечу.
  const hitRateLimit = { value: false };

  const conversations = await fetchAllPages(
    `https://graph.instagram.com/v21.0/${igUserId}/conversations`,
    { platform: "instagram", fields: "id,participants", access_token: token, limit: 50 },
    maxConversations,
    hitRateLimit
  );

  let importedMessages = 0;
  let touchedChats = 0;

  for (const conv of conversations) {
    if (hitRateLimit.value) break;

    // Розрізняємо себе і клієнта ЗА ЮЗЕРНЕЙМОМ, а не за id: Instagram віддає бізнес-акаунт
    // у списку учасників під іншим числовим id, ніж той, що зберігся при OAuth, тому
    // порівняння id тут мовчки не спрацьовує і весь імпорт злипається в один фейковий чат.
    const other = (conv.participants?.data || []).find((p) => p.username !== myUsername);
    if (!other) continue;

    let msgData;
    try {
      ({ data: msgData } = await axios.get(`https://graph.instagram.com/v21.0/${conv.id}`, {
        params: {
          fields: `messages.limit(100){id,message,from,created_time}`,
          access_token: token,
        },
        timeout: 20000,
      }));
    } catch (err) {
      if (isRateLimitError(err)) {
        hitRateLimit.value = true;
        break;
      }
      throw err;
    }
    let messages = (msgData?.messages?.data || []).filter((m) => m.message);
    // Довгий чат — messages.limit(100) віддає лише першу сторінку, решту доганяємо пагінацією
    // тим самим fetchAllPages (paging.next тут працює так само, як і для списку конверсацій).
    if (msgData?.messages?.paging?.next) {
      const rest = await fetchAllPages(msgData.messages.paging.next, undefined, messagesPerChat, hitRateLimit);
      messages = messages.concat(rest.filter((m) => m.message));
    }
    if (messages.length === 0) continue;

    // Instagram віддає найновіші першими — розвертаємо, щоб історія лягала хронологічно.
    messages.reverse();
    const last = messages[messages.length - 1];

    const chat = await prisma.chat.upsert({
      where: { businessId_source_externalId: { businessId, source: "instagram", externalId: String(other.id) } },
      update: { igUsername: other.username, name: other.username },
      create: {
        businessId,
        source: "instagram",
        externalId: String(other.id),
        name: other.username,
        igUsername: other.username,
        tag: "Нове",
        lastMessage: last.message,
        lastMessageAt: new Date(last.created_time),
        integrationId: integration.id,
      },
    });
    touchedChats += 1;

    for (const m of messages) {
      try {
        await prisma.message.create({
          data: {
            chatId: chat.id,
            direction: m.from?.username === myUsername ? "out" : "in",
            text: m.message,
            externalMessageId: m.id,
            read: true, // імпорт історії — це не нові повідомлення, не підсвічуємо як непрочитані
            createdAt: new Date(m.created_time),
          },
        });
        importedMessages += 1;
      } catch (err) {
        if (err.code !== "P2002") throw err; // вже імпортовано раніше — це нормально
      }
    }

    const newest = await prisma.message.findFirst({ where: { chatId: chat.id }, orderBy: { createdAt: "desc" } });
    if (newest) {
      await prisma.chat.update({
        where: { id: chat.id },
        data: { lastMessage: newest.text, lastMessageAt: newest.createdAt },
      });
    }
  }

  return { touchedChats, importedMessages, rateLimited: hitRateLimit.value };
}

module.exports = router;
module.exports.backfillUsernames = backfillUsernames;
module.exports.syncConversations = syncConversations;
