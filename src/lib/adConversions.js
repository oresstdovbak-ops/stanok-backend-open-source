// Server-side відправка подій у Meta Conversions API + TikTok Events API — градація лідів
// рекламних кампаній САМОЇ CRM (реєстрація/активація/оплата), рішення власника 2026-09-10.
// НЕ плутати з lib/adsaiClient.js — той шле продажі власника CRM його ВЛАСНИМ покупцям в
// окремий продукт AdsAI; тут — реклама самого Wardrobe CRM для залучення нових бізнесів-клієнтів.
// НЕ плутати також з webhooks/website.js pixel.js — той трекає відвідувачів САЙТУ ПАРТНЕРА
// (клієнта CRM), а не рекламу самої CRM.
//
// Best-effort, як notifyAdsaiConversion/notifyImportant: відсутні env-змінні чи недоступність
// Meta/TikTok НІКОЛИ не повинні ламати чи сповільнювати основний запит (реєстрацію, створення
// товару/замовлення, вебхук оплати) — функції нижче свідомо не кидають, самі ковтають і логують
// помилку, виклик можна не await'ити.
const axios = require("axios");
const prisma = require("./prisma");

const META_PIXEL_ID = process.env.META_PIXEL_ID;
const META_CAPI_ACCESS_TOKEN = process.env.META_CAPI_ACCESS_TOKEN;
const TIKTOK_PIXEL_ID = process.env.TIKTOK_PIXEL_ID;
const TIKTOK_ACCESS_TOKEN = process.env.TIKTOK_ACCESS_TOKEN;

// Три рівні ліда (обговорено з власником 2026-09-10) — value у грн, ~10%/50%/100% від
// повної ціни підписки (SUBSCRIPTION_PRICE_UAH у routes/billing.js, зараз 299₴). "purchase"
// value передає caller (webhooks/monobank.js) — там відома РЕАЛЬНА сума платежу, а не
// орієнтовна константа.
// softLead (2026-09-13) — гість, що не захотів реєструватись, але лишив контакт для ручного
// зв'язку (POST /api/auth/leave-contact) — сильніший сигнал, ніж просто "зайшов" (registration),
// але слабший за "реально щось додав" (activation).
// engagedVisit (2026-09-16) — найслабший, але найчастіший сигнал: гість реально погортав CRM
// (не миттєвий відскок бота), ще без жодної свідомої дії. Власник хоче Value Optimization
// кампанію в Meta — де кілька подій з різною вагою оптимізуються разом, а не одна "реєстрація"
// (якої зараз замало для навчання алгоритму), — ця подія дає об'єм даних, поки назбираються
// дорожчі. Значення свідомо набагато нижче registration, щоб алгоритм не "застряг" саме на
// ній через самий лише об'єм.
const LEAD_VALUE_UAH = { engagedVisit: 5, registration: 30, softLead: 60, activation: 150 };

// Стандартні назви подій там, де вони є (Meta й TikTok обидва підтримують CompleteRegistration,
// Lead, ViewContent і Subscribe "з коробки" — краще для якості оптимізації, ніж кастомна назва).
// "activation" (перший товар/замовлення) — кастомна подія, потребує ОДНОРАЗОВОГО налаштування
// власником: Custom Conversion в Meta Ads Manager / Custom Event в TikTok Ads Manager, інакше
// подія приходить, але кампанію на неї оптимізувати не можна.
const TIERS = {
  engagedVisit: { meta: "ViewContent", tiktok: "ViewContent" },
  registration: { meta: "CompleteRegistration", tiktok: "CompleteRegistration" },
  softLead: { meta: "Lead", tiktok: "Lead" },
  activation: { meta: "Activation", tiktok: "Activation" },
  purchase: { meta: "Subscribe", tiktok: "Subscribe" },
};

// Meta вимагає SHA-256 хеш для email/телефону (PII) у user_data — зараз сюди жодних PII не
// передаємо, лише click id/browser id/IP/UA, тому хешування не потрібне. Якщо колись додамо
// email/phone у user_data — ОБОВ'ЯЗКОВО хешувати перед відправкою (security-review).
async function sendMetaEvent({ eventName, eventId, value, currency = "UAH", fbp, fbc, clientIp, userAgent, eventSourceUrl }) {
  if (!META_PIXEL_ID || !META_CAPI_ACCESS_TOKEN) return;
  try {
    await axios.post(
      `https://graph.facebook.com/v20.0/${META_PIXEL_ID}/events`,
      {
        data: [
          {
            event_name: eventName,
            event_time: Math.floor(Date.now() / 1000),
            event_id: eventId,
            action_source: "website",
            event_source_url: eventSourceUrl,
            user_data: {
              client_ip_address: clientIp || undefined,
              client_user_agent: userAgent || undefined,
              fbp: fbp || undefined,
              fbc: fbc || undefined,
            },
            custom_data: { value, currency },
          },
        ],
        access_token: META_CAPI_ACCESS_TOKEN,
      },
      { timeout: 10000 }
    );
  } catch (err) {
    console.error(`[adConversions] Meta CAPI ${eventName} error:`, err.response?.data || err.message);
  }
}

async function sendTiktokEvent({ eventName, eventId, value, currency = "UAH", ttclid, clientIp, userAgent, eventSourceUrl }) {
  if (!TIKTOK_PIXEL_ID || !TIKTOK_ACCESS_TOKEN) return;
  try {
    await axios.post(
      "https://business-api.tiktok.com/open_api/v1.3/event/track/",
      {
        event_source: "web",
        event_source_id: TIKTOK_PIXEL_ID,
        data: [
          {
            event: eventName,
            event_id: eventId,
            event_time: Math.floor(Date.now() / 1000),
            user: { ttclid: ttclid || undefined, ip: clientIp || undefined, user_agent: userAgent || undefined },
            page: { url: eventSourceUrl },
            properties: { value, currency },
          },
        ],
      },
      { headers: { "Access-Token": TIKTOK_ACCESS_TOKEN, "Content-Type": "application/json" }, timeout: 10000 }
    );
  } catch (err) {
    console.error(`[adConversions] TikTok Events API ${eventName} error:`, err.response?.data || err.message);
  }
}

// Єдина точка входу для трьох рівнів ліда — caller (auth.js/webhooks/monobank.js/
// markActivationOnce нижче) не повинен знати про два окремі API з різним форматом, лише про
// business (з adsFbp/adsFbc/adsTtclid/adsClickIp/adsClickUserAgent) і tierKey.
// eventId — той самий id, який фронт використовує для client-side fbq/ttq track (App.jsx) —
// дедуплікація Meta/TikTok між client pixel і server-side подією тієї ж дії.
function fireLeadEvent(tierKey, business, { value, eventId, eventSourceUrl }) {
  const tier = TIERS[tierKey];
  if (!tier) {
    console.error(`[adConversions] невідомий tier ліда: ${tierKey}`);
    return;
  }
  const common = {
    eventId,
    value,
    currency: "UAH",
    fbp: business.adsFbp,
    fbc: business.adsFbc,
    ttclid: business.adsTtclid,
    clientIp: business.adsClickIp,
    userAgent: business.adsClickUserAgent,
    eventSourceUrl,
  };
  sendMetaEvent({ eventName: tier.meta, ...common });
  sendTiktokEvent({ eventName: tier.tiktok, ...common });
}

// Спільна для products.js і orders.js: перший товар АБО перше замовлення бізнесу (що трапиться
// раніше) — Activation-подія, середня цінність ліда. updateMany з guard на
// adsActivationEventSentAt: null атомарно гарантує рівно один раз навіть при двох паралельних
// запитах (наприклад, імпорт товарів одразу створює й перший товар, і когось це перегонить) —
// без окремого SELECT перед записом.
//
// fallbackIp/fallbackUserAgent — IP/User-Agent ЦЬОГО запиту (створення товару/замовлення),
// а не запиту реєстрації. Бізнес міг зареєструватись без рекламного кліку (adsClickIp/
// adsClickUserAgent в базі порожні) — тоді подія Activation летіла в Meta зовсім без даних
// про клієнта і Meta її відхиляла (OAuthException/2804050 "не додали достатньо даних
// параметрів", виявлено в логах 2026-09-11). IP+User-Agent живого запиту — слабший за fbc/fbp,
// але Meta приймає його як мінімальний сигнал для співставлення.
async function markActivationOnce(businessId, eventSourceUrl, fallbackIp, fallbackUserAgent) {
  const result = await prisma.business.updateMany({
    where: { id: businessId, adsActivationEventSentAt: null },
    data: { adsActivationEventSentAt: new Date() },
  });
  if (result.count === 0) return; // вже було відправлено раніше (товар чи замовлення)

  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) return;
  fireLeadEvent(
    "activation",
    { ...business, adsClickIp: business.adsClickIp || fallbackIp, adsClickUserAgent: business.adsClickUserAgent || fallbackUserAgent },
    {
      value: LEAD_VALUE_UAH.activation,
      eventId: require("crypto").randomUUID(),
      eventSourceUrl,
    }
  );
}

// Гість (routes/auth.js POST /leave-contact) лишив контакт для ручного зв'язку, не захотівши
// реєструватись — той самий guard-через-updateMany підхід, що й markActivationOnce, рівно
// один раз на бізнес (softLeadEventSentAt), навіть якщо колись лишить контакт двічі поспіль.
async function markSoftLeadOnce(businessId, eventSourceUrl, fallbackIp, fallbackUserAgent) {
  const result = await prisma.business.updateMany({
    where: { id: businessId, softLeadEventSentAt: null },
    data: { softLeadEventSentAt: new Date() },
  });
  if (result.count === 0) return;

  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) return;
  fireLeadEvent(
    "softLead",
    { ...business, adsClickIp: business.adsClickIp || fallbackIp, adsClickUserAgent: business.adsClickUserAgent || fallbackUserAgent },
    {
      value: LEAD_VALUE_UAH.softLead,
      eventId: require("crypto").randomUUID(),
      eventSourceUrl,
    }
  );
}

// Гість (routes/auth.js POST /engaged-visit) реально погортав CRM якийсь час — той самий
// guard-через-updateMany підхід, що й markActivationOnce/markSoftLeadOnce, рівно один раз на
// бізнес (adsEngagedVisitEventSentAt). Фронт сам вирішує, коли викликати (App.jsx — поріг за
// часом на сторінці), тут лише дедуп і відправка.
async function markEngagedVisitOnce(businessId, eventSourceUrl, fallbackIp, fallbackUserAgent) {
  const result = await prisma.business.updateMany({
    where: { id: businessId, adsEngagedVisitEventSentAt: null },
    data: { adsEngagedVisitEventSentAt: new Date() },
  });
  if (result.count === 0) return;

  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) return;
  fireLeadEvent(
    "engagedVisit",
    { ...business, adsClickIp: business.adsClickIp || fallbackIp, adsClickUserAgent: business.adsClickUserAgent || fallbackUserAgent },
    {
      value: LEAD_VALUE_UAH.engagedVisit,
      eventId: require("crypto").randomUUID(),
      eventSourceUrl,
    }
  );
}

module.exports = {
  sendMetaEvent,
  sendTiktokEvent,
  fireLeadEvent,
  markActivationOnce,
  markSoftLeadOnce,
  markEngagedVisitOnce,
  LEAD_VALUE_UAH,
};
