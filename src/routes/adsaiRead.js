// Read-only API для окремого продукту AdsAI (ai-ads-saas, Fable 5) — дає його порадниковому
// чату (src/ai/chat.js на тому боці, tool-calling) live-доступ до CRM: виручка/собівартість/
// маржа й конверсія по джерелах чатів. НЕ owner-JWT (requireAuth/requireOwner з lib/auth.js) —
// AdsAI не логіниться як власник, він ідентифікує бізнес через ключ, згенерований при
// підключенні типу інтеграції "adsai" (routes/integrations.js), той самий ключ, яким CRM сама
// шле конверсії в AdsAI (lib/adsaiClient.js). Один ключ — обидва напрямки, як і задумано.
//
// Свідомо ніякого доступу на ЗАПИС тут немає й не буде — цей роут тільки читає.
const crypto = require("crypto");
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { buildLeadsReportData, PLATFORMS, hasConfirmedOrder, hasShippingDetails } = require("../services/leadsReport");
const { buildTopProducts, VALID_PERIODS } = require("../services/detailedStats");
const { computeOrdersFinancials } = require("../services/orderStats");

const router = asyncRouter();

// Лінійний пошук за збігом credentials.apiKey — той самий підхід, що вже є для типу "website"
// (webhooks/website.js findWebsiteIntegration): очікувана кількість підключень типу "adsai"
// на всю платформу мала, JSON-поле в Prisma не має зручного індексованого точкового пошуку.
async function findAdsaiIntegration(apiKey) {
  const rows = await prisma.integration.findMany({ where: { type: "adsai", connected: true } });
  return rows.find((r) => r.credentials?.apiKey === apiKey) || null;
}

async function requireAdsaiKey(req, res, next) {
  const key = req.get("X-AdsAI-Key") || "";
  if (!key) return res.status(401).json({ error: "Потрібен заголовок X-AdsAI-Key" });
  const integration = await findAdsaiIntegration(key);
  if (!integration) return res.status(401).json({ error: "Недійсний ключ AdsAI" });
  req.businessId = integration.businessId;
  next();
}

router.use(requireAdsaiKey);

// GET /api/adsai/summary?days=30 — виручка/собівартість/маржа за період. days=0 — вся
// історія (та сама конвенція, що buildLeadsReportData). Рахуємо за resolvedAt (момент, коли
// CRM сама визнає гроші реальними — services/novaposhta.js), той самий підхід, що "Огляд" на
// дашборді — AdsAI бачить ТЕ САМЕ число виручки, що й власник, а не другу паралельну правду.
router.get("/summary", async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) || 0 : 30;
  const since = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;

  const orders = await prisma.order.findMany({
    where: {
      businessId: req.businessId,
      status: { not: "refused" },
      resolvedAt: { not: null, ...(since ? { gte: since } : {}) },
    },
    select: { id: true, amount: true, qty: true, extraItems: true, productId: true },
  });

  const productIds = [
    ...new Set(orders.flatMap((o) => [o.productId, ...((o.extraItems || []).map((i) => i.productId))]).filter(Boolean)),
  ];
  const products = productIds.length
    ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, cost: true } })
    : [];
  const costById = new Map(products.map((p) => [p.id, p.cost]));

  const { ordersCount, revenue, cost, profit, marginPercent } = computeOrdersFinancials(orders, costById);

  res.json({ days, ordersCount, revenue, cost, profit, marginPercent });
});

// GET /api/adsai/conversion-by-source?days=30&platforms=instagram,telegram — хто написав vs
// хто купив по джерелах чату. Тонка обгортка над services/leadsReport.buildLeadsReportData
// (та сама формула, що вже живить "Автозвіт по лідах" — жодного дублювання логіки).
//
// 2026-09-05, пряме прохання власника: AdsAI брав ЗАГАЛЬНУ виручку з /summary (усі джерела
// разом) і мовчки вважав, що це все результат Meta-реклами (яка веде лише на Instagram) —
// тепер виручка/собівартість/прибуток рахуються ОКРЕМО по кожному джерелу, тим самим
// фільтром і формулою, що /summary (status != "refused", resolvedAt заповнений, за той
// самий період days), через спільну computeOrdersFinancials (services/orderStats.js) — не
// друга паралельна правда. wrote/bought/conversionPercent/totalWrote/totalBought — БЕЗ змін,
// нові поля лише додаються поруч, щоб AdsAI-бік, написаний під стару форму відповіді, не
// зламався.
router.get("/conversion-by-source", async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) || 0 : 30;
  const platforms = req.query.platforms
    ? String(req.query.platforms).split(",").map((s) => s.trim()).filter((p) => PLATFORMS.includes(p))
    : undefined;

  const data = await buildLeadsReportData(req.businessId, { platforms, days });

  const since = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;
  const moneyOrders = await prisma.order.findMany({
    where: {
      businessId: req.businessId,
      status: { not: "refused" },
      resolvedAt: { not: null, ...(since ? { gte: since } : {}) },
    },
    select: {
      id: true, amount: true, qty: true, extraItems: true, productId: true,
      chat: { select: { source: true } },
    },
  });
  const productIds = [
    ...new Set(moneyOrders.flatMap((o) => [o.productId, ...((o.extraItems || []).map((i) => i.productId))]).filter(Boolean)),
  ];
  const products = productIds.length
    ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, cost: true } })
    : [];
  const costById = new Map(products.map((p) => [p.id, p.cost]));

  const moneyBySource = new Map();
  for (const o of moneyOrders) {
    const source = o.chat?.source || "unknown";
    if (!moneyBySource.has(source)) moneyBySource.set(source, []);
    moneyBySource.get(source).push(o);
  }

  // Union ключів написало/купило/гроші — джерело може мати гроші за resolvedAt-період, навіть
  // якщо в цей же період (за createdAt) ніхто не "написав"/"купив" (леди рахуються іншим
  // фільтром за датою) — інакше така виручка мовчки губилась би (той самий підхід, що вже
  // рятує "unknown" у detailedStats.js buildPlatformComparison).
  const sourceKeys = new Set([...Object.keys(data.wroteByPlatform), ...Object.keys(data.boughtByPlatform), ...moneyBySource.keys()]);
  const bySource = Array.from(sourceKeys).map((source) => {
    const wrote = data.wroteByPlatform[source] || 0;
    const bought = data.boughtByPlatform[source] || 0;
    const money = computeOrdersFinancials(moneyBySource.get(source) || [], costById);
    return {
      source,
      wrote,
      bought,
      conversionPercent: wrote > 0 ? Math.round((bought / wrote) * 1000) / 10 : 0,
      ordersCount: money.ordersCount,
      revenue: money.revenue,
      cost: money.cost,
      profit: money.profit,
      marginPercent: money.marginPercent,
    };
  });

  const totalMoney = computeOrdersFinancials(moneyOrders, costById);

  res.json({
    days,
    totalWrote: data.totalWrote,
    totalBought: data.totalBought,
    totalRevenue: totalMoney.revenue,
    totalCost: totalMoney.cost,
    totalProfit: totalMoney.profit,
    bySource,
  });
});

// GET /api/adsai/product-margins?period=1m — найприбутковіші/найчастіше замовлювані товари.
// Тонка обгортка над services/detailedStats.buildTopProducts (та сама логіка, що вкладка
// "Детальна статистика"): mostProfitable вже містить revenue/cost/profit/marginPercent.
router.get("/product-margins", async (req, res) => {
  const period = VALID_PERIODS.includes(req.query.period) ? req.query.period : "1m";
  const { mostOrdered, mostProfitable } = await buildTopProducts(req.businessId, { period });
  res.json({ period, mostOrdered, mostProfitable });
});

// GET /api/adsai/direct-attribution?days=30 — по кожному Meta ad_id, який РЕАЛЬНО привів
// розмову в Instagram Direct (Chat.referralAdId, db 20260827120000_add_chat_referral_ad_id):
// скільки розмов і скільки з них купило. 2026-08-27, рішення власника: AdsAI не бачить
// реальних клієнтів у Direct через власний застосунок Meta (Standard Access) — CRM бачить,
// бо її застосунок уже пройшов той шлях. "Купило" — ТЕ САМЕ визначення (замовлення або дані
// для відправки), що вже рахує /conversion-by-source вище, не друга паралельна правда.
//
// ЧЕСНО: referralAdId заповнюється ЛИШЕ вебхуком у реальному часі (Meta не віддає referral
// заднім числом через Conversations API) — тому чат, заведений ІМПОРТОМ історії
// (syncConversations), завжди referralAdId=null і потрапляє у withoutAd, навіть якщо
// насправді прийшов з реклами. Це не помилка запиту, а межа самого джерела даних.
router.get("/direct-attribution", async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) || 0 : 30;
  const since = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : undefined;

  const chats = await prisma.chat.findMany({
    where: {
      businessId: req.businessId,
      source: "instagram",
      ...(since ? { createdAt: { gte: since } } : {}),
    },
    select: {
      referralAdId: true,
      referralRef: true,
      savedRecipient: true,
      messages: { orderBy: { createdAt: "asc" }, take: 20, select: { direction: true, text: true } },
      orders: { select: { status: true } },
    },
  });

  const byAd = new Map(); // adId -> { adId, ref, chats, bought }
  let withoutAd = { chats: 0, bought: 0 };

  for (const chat of chats) {
    const bought = hasConfirmedOrder(chat.orders || []) || hasShippingDetails(chat);
    if (!chat.referralAdId) {
      withoutAd.chats += 1;
      if (bought) withoutAd.bought += 1;
      continue;
    }
    if (!byAd.has(chat.referralAdId)) {
      byAd.set(chat.referralAdId, { adId: chat.referralAdId, ref: chat.referralRef || null, chats: 0, bought: 0 });
    }
    const entry = byAd.get(chat.referralAdId);
    entry.chats += 1;
    if (bought) entry.bought += 1;
  }

  const byAdArray = [...byAd.values()].map((e) => ({
    ...e,
    conversionPercent: e.chats > 0 ? Math.round((e.bought / e.chats) * 1000) / 10 : 0,
  }));

  res.json({ days, byAd: byAdArray, withoutAd });
});

// GET /api/adsai/orders?days=90 — ГЛИБША версія direct-attribution вище: не лише "скільки
// купило", а ПОВНА картина по кожній розмові, приведеній рекламою — нік замовника, товар,
// сума, собівартість, чистий прибуток, і статус ВКЛЮЧНО З ВІДМОВАМИ (не тільки "купив/ні").
// 2026-09-02, пряме прохання власника: AdsAI має сам аналізувати прибуток/збиток по
// оголошенню, а не лише клікам і показам.
//
// Той самий фільтр і те саме визначення "купив" (hasConfirmedOrder/hasShippingDetails), що
// вже рахує /direct-attribution і /conversion-by-source вище — не друга паралельна правда.
//
// chatId у відповіді — це Chat.externalId, який для Instagram ЗАВЖДИ дорівнює sender.id з
// вебхука Meta (webhooks/instagram.js handleIncomingMessage: `externalId = String(senderId)`) —
// тобто той самий IGSID, який AdsAI сам отримує як `psid` у СВОЄМУ вебхуку
// (vercel-webhook/api/webhook.js → direct_webhook_events.psid). Це навмисно: AdsAI надсилає
// Purchase-подію в Meta CAPI (src/meta/capi.js) саме за цим ідентифікатором, і жодного
// додаткового зіставлення "чий це клієнт" не потрібно — обидві системи вже бачать той самий
// IGSID для того самого клієнта.
//
// Гроші — ЦІЛІ ГРИВНІ (Product.cost/price, Order.amount — той самий тип Int, що й скрізь у
// цій CRM), НЕ копійки. AdsAI (правило №1 його CLAUDE.md: гроші — цілі копійки) конвертує
// сам при синхронізації — тут навмисно віддаємо "як є" в CRM, без здогадки про формат іншого
// продукту.
router.get("/orders", async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) || 0 : 90;
  const since = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : undefined;

  const chats = await prisma.chat.findMany({
    where: {
      businessId: req.businessId,
      source: "instagram",
      referralAdId: { not: null },
      ...(since ? { createdAt: { gte: since } } : {}),
    },
    select: {
      externalId: true,
      name: true,
      tag: true,
      referralAdId: true,
      referralRef: true,
      createdAt: true,
      savedRecipient: true,
      messages: { orderBy: { createdAt: "asc" }, take: 20, select: { direction: true, text: true } },
      orders: {
        select: {
          status: true, amount: true, qty: true, extraItems: true, productId: true,
          createdAt: true, resolvedAt: true,
        },
      },
    },
  });

  // Собівартість — одним запитом на всі товари, що зустрілись (той самий підхід, що /summary вище).
  const productIds = [
    ...new Set(
      chats.flatMap((c) => c.orders.flatMap((o) => [o.productId, ...((o.extraItems || []).map((i) => i.productId))])).filter(Boolean),
    ),
  ];
  const products = productIds.length
    ? await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, cost: true } })
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));

  const orders = chats.map((chat) => {
    const nonRefused = chat.orders.filter((o) => o.status !== "refused");
    const bought = hasConfirmedOrder(chat.orders) || hasShippingDetails(chat);

    let revenueUah = 0;
    let costUah = 0;
    let qty = null;
    let product = null;
    for (const o of nonRefused) {
      revenueUah += o.amount;
      const p = productById.get(o.productId);
      costUah += (p?.cost || 0) * Math.max(1, Number(o.qty) || 1);
      for (const item of o.extraItems || []) {
        const ip = productById.get(item.productId);
        costUah += (ip?.cost || 0) * Math.max(1, Number(item.qty) || 1);
      }
      if (!product) { product = p?.name || null; qty = o.qty; }
    }

    // Статус: купив → confirmed; жодного неотказного замовлення й (усі замовлення відмова,
    // або тег прямо каже "Відмова") → rejected; інакше — ще в розмові, pending.
    const allRefused = chat.orders.length > 0 && nonRefused.length === 0;
    let status = "pending";
    if (bought) status = "confirmed";
    else if (allRefused || chat.tag === "Відмова") status = "rejected";

    const resolvedAt = nonRefused
      .map((o) => o.resolvedAt)
      .filter(Boolean)
      .sort()
      .at(-1) || null;

    return {
      chatId: chat.externalId,
      buyerName: chat.name || null,
      adId: chat.referralAdId,
      adRef: chat.referralRef || null,
      status,
      product,
      qty,
      revenueUah,
      costUah,
      profitUah: revenueUah - costUah,
      createdAt: chat.createdAt,
      resolvedAt,
    };
  });

  res.json({ days, orders });
});

// GET /api/adsai/customer-hashes — реальні клієнти (замовлення ДІЙСНО доставлені, не
// "оформлено"/"в дорозі") у вигляді SHA256-хешів телефонів, для Custom Audience/Lookalike
// у Meta. 2026-09-02, пряме прохання власника ("залатай діри — аудиторії").
//
// ХЕШУЄМО ТУТ, У CRM, А НЕ В AdsAI — навмисно: сирий номер телефону клієнта НІКОЛИ не
// покидає цей сервер. AdsAI отримує вже готові SHA256-хеші й пересилає їх у Meta як є —
// той самий формат, який Meta Customer Match вимагає (developers.facebook.com/docs/
// marketing-api/audiences/guides/custom-audiences, звірено напряму 2026-09-02): цифри без
// символів/букв/провідних нулів, код країни включно, SHA256 у нижньому регістрі hex.
// Order.recipientPhone уже зберігається саме в такому нормалізованому вигляді
// (380XXXXXXXXX — lib/phone.js), захисне очищення нижче — на випадок старих записів.
function hashPhone(rawPhone) {
  const digits = String(rawPhone).replace(/\D/g, "");
  if (!digits) return null;
  // 9 цифр без коду країни — типова помилка старих записів до нормалізації;
  // решта форматів (380XXXXXXXXX, повний E.164) лишаємо як є.
  const normalized = digits.length === 9 ? `380${digits}` : digits;
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

router.get("/customer-hashes", async (req, res) => {
  // "Реальний клієнт" — замовлення дійсно ВИДАНО (delivered), не оформлено чи в дорозі:
  // найсильніший сигнал для seed-аудиторії лукалуку, той самий принцип обережності, що
  // Product.stock зменшується лише на delivered (не на "оформлено").
  const orders = await prisma.order.findMany({
    where: { businessId: req.businessId, status: "delivered", recipientPhone: { not: null } },
    select: { recipientPhone: true },
  });

  const hashes = [...new Set(orders.map((o) => hashPhone(o.recipientPhone)).filter(Boolean))];

  res.json({ count: hashes.length, hashes });
});

module.exports = router;
