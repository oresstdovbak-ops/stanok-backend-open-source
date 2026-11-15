// "Детальна статистика" — окрема вкладка в сайдбарі (не частина "Огляду"): топ товарів,
// помісячне порівняння обороту/прибутку, ліди по платформах vs скільки з них купило.
// Вимкнено за замовчуванням (Business.detailedStatsEnabled) — рахується лише коли власник
// реально відкрив вкладку (routes/stats.js), не на кожен логін.
const prisma = require("../lib/prisma");
const { ORDER_PRODUCT_SELECT, computePeriodFinancials, computeOrdersFinancials } = require("./orderStats");
const { buildLeadsReportData, PLATFORMS } = require("./leadsReport");

// "1w"/"1m" — власник попросив дрібніші періоди на додачу до "Звіту" (routes/reports.js
// PERIOD_MONTHS, той не має тижня/місяця взагалі). "1w" рахується в днях (7 — не ціле число
// місяців), решта — в місяцях назад від сьогодні. all — без обмеження знизу.
const PERIOD_DEFS = { "1w": { days: 7 }, "1m": { months: 1 }, "3m": { months: 3 }, "6m": { months: 6 }, "12m": { months: 12 }, all: {} };
// Той самий період у днях, у форматі, який очікує buildLeadsReportData (0 = вся історія).
const PERIOD_DAYS = { "1w": 7, "1m": 30, "3m": 90, "6m": 180, "12m": 365, all: 0 };
const VALID_PERIODS = Object.keys(PERIOD_DEFS);

function sinceDateForPeriod(period) {
  const def = PERIOD_DEFS[period];
  if (!def) return null;
  if (def.days) return new Date(Date.now() - def.days * 24 * 60 * 60 * 1000);
  if (def.months) return new Date(new Date().setMonth(new Date().getMonth() - def.months));
  return null; // "all"
}

function monthKeyOf(d) {
  const dt = new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
}

// ── 1) Тренд: оборот/прибуток/к-сть замовлень по бакетах часу ────────────────────────────
// resolvedAt (не createdAt) — узгоджено з /api/orders/stats, під чиїми KPI-картками ця
// вкладка логічно продовжує розповідь; той самий формат, що monthlyRows у reportExport.js,
// але той рахує по createdAt — свідомо НЕ уніфікуємо тут, це вже наявна розбіжність між
// /orders/stats і /reports/export, виправлення якої — поза межами цієї фічі.
//
// Гранулярність бакета залежить від періоду: "1w"/"1m" — по днях (місячне бакетування на
// тижні звело б увесь тиждень в ОДНУ точку графіка — власник саме на це й натрапив: дві
// крапки в одному місяці замість лінії); "3m"/"6m"/"12m"/"all" — по місяцях, як і було.
function isDailyGranularity(period) {
  return period === "1w" || period === "1m";
}

async function buildMonthlyTrend(businessId, { period }) {
  const since = sinceDateForPeriod(period);
  const daily = isDailyGranularity(period);
  const [orders, transactions, supplyItems, business] = await Promise.all([
    prisma.order.findMany({
      where: { businessId, resolvedAt: since ? { gte: since } : { not: null } },
      include: { product: { select: ORDER_PRODUCT_SELECT } },
    }),
    prisma.transaction.findMany({
      where: { businessId, ...(since ? { occurredAt: { gte: since } } : {}) },
    }),
    prisma.supplyItem.findMany({
      where: { businessId, qtyPerShipment: { gt: 0 } },
      select: { id: true, cost: true, qtyPerShipment: true, productId: true },
    }),
    prisma.business.findUnique({
      where: { id: businessId },
      select: { fopEnabled: true, fopGroup: true, fopFixedTaxMonthly: true, fopEsvMonthly: true, fopTaxRate: true },
    }),
  ]);

  // sortKey — завжди ISO (щоб .sort() давав хронологічний порядок), label — те, що бачить
  // власник на осі графіка ("12.8" для дня, "2026-08" для місяця — так само, як раніше).
  const keyAndLabel = (d) => {
    const dt = new Date(d);
    if (daily) {
      const sortKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
      return { sortKey, label: `${dt.getDate()}.${dt.getMonth() + 1}` };
    }
    const sortKey = monthKeyOf(dt);
    return { sortKey, label: sortKey };
  };

  // Бакетимо в JS — один набір запитів на весь період, а не по запиту на бакет.
  const buckets = new Map(); // sortKey -> { orders: [], transactions: [], label }
  const bucket = (d) => {
    const { sortKey, label } = keyAndLabel(d);
    if (!buckets.has(sortKey)) buckets.set(sortKey, { orders: [], transactions: [], label });
    return buckets.get(sortKey);
  };
  for (const o of orders) bucket(o.resolvedAt).orders.push(o);
  for (const t of transactions) bucket(t.occurredAt).transactions.push(t);

  return Array.from(buckets.keys())
    .sort()
    .map((sortKey) => {
      const b = buckets.get(sortKey);
      // period тут — не сам обраний period query-параметра, а спосіб порахувати fopTax як
      // ЧАСТКУ місячної суми для КОЖНОГО бакета (computePeriodFinancials дивиться лише на цей
      // рядок, а не на дату): "day" — 1/днів_у_місяці, "month" — повна сума. Без цього daily-
      // гранулярність показала б ПОВНИЙ місячний ЄСВ/податок на КОЖЕН день — грубо завищено.
      const stats = computePeriodFinancials({
        orders: b.orders,
        transactions: b.transactions,
        supplyItems,
        business,
        period: daily ? "day" : "month",
      });
      return {
        label: b.label,
        revenue: stats.revenue,
        netProfit: stats.netProfit,
        totalExpenses: stats.totalExpenses,
        ordersCount: stats.ordersCount,
        refusalRate: stats.refusalRate,
      };
    });
}

// ── 2) Топ товарів: найчастіше замовляють / найприбутковіший ─────────────────────────────
async function buildTopProducts(businessId, { period }) {
  const since = sinceDateForPeriod(period);
  const orders = await prisma.order.findMany({
    where: {
      businessId,
      status: { not: "refused" },
      resolvedAt: since ? { gte: since } : { not: null },
    },
    select: {
      id: true,
      productId: true,
      qty: true,
      amount: true,
      extraItems: true,
      product: { select: { id: true, name: true, cost: true, price: true, stock: true } },
    },
  });

  // Товари для extraItems[].productId, яких немає серед основних productId цієї вибірки —
  // раніше (orders.js cogs-розрахунок у /orders/stats) собівартість "+"-товарів взагалі не
  // рахувалась; тут рахуємо явно, бо інакше прибуток товарів, які часто йдуть "+", був би
  // заниженим для замовлень, де вони головні. price — потрібен для пропорційного розподілу
  // виручки замовлення нижче (mostProfitable). stock (2026-09-06, для AdsAI — власник хоче,
  // щоб реклама не рекомендувала товар, якого майже не лишилось на складі) — ЖИВИЙ залишок
  // на момент запиту, не на момент замовлення, той самий принцип, що MarketplaceListing бере
  // ЖИВИЙ Product.stock (коментар нижче в цьому файлі про stockProductId).
  const productInfo = new Map(); // productId -> { name, cost, price, stock }
  for (const o of orders) {
    if (o.productId && o.product) {
      productInfo.set(o.productId, {
        name: o.product.name, cost: o.product.cost || 0, price: o.product.price || 0,
        stock: o.product.stock ?? null,
      });
    }
  }
  const missingIds = new Set();
  for (const o of orders) {
    for (const item of o.extraItems || []) {
      if (item.productId && !productInfo.has(item.productId)) missingIds.add(item.productId);
    }
  }
  if (missingIds.size > 0) {
    const fetched = await prisma.product.findMany({
      where: { id: { in: Array.from(missingIds) }, businessId },
      select: { id: true, name: true, cost: true, price: true, stock: true },
    });
    for (const p of fetched) {
      productInfo.set(p.id, { name: p.name, cost: p.cost || 0, price: p.price || 0, stock: p.stock ?? null });
    }
  }

  // "Найчастіше замовляють" — рахуємо і головний productId (у кількості qty замовлення), і
  // кожен extraItems[].productId, сумуючи в ОДНУ лічильну мапу за productId (товар, що часто
  // йде і основним, і "+" — рідкість, але загальна кількість має рахуватись разом).
  const orderedCount = new Map(); // productId -> { productId, name, timesOrdered, stock }
  const bumpOrdered = (id, fallbackName, qty) => {
    if (!id) return;
    const info = productInfo.get(id);
    const name = info?.name || fallbackName || "?";
    const cur = orderedCount.get(id) || { productId: id, name, timesOrdered: 0, stock: info?.stock ?? null };
    cur.timesOrdered += qty;
    orderedCount.set(id, cur);
  };
  for (const o of orders) {
    bumpOrdered(o.productId, o.product?.name, Math.max(1, Number(o.qty) || 1));
    for (const item of o.extraItems || []) {
      bumpOrdered(item.productId, item.name, Math.max(1, Number(item.qty) || 1));
    }
  }

  // "Найприбутковіший" — власник свідомо обрав просту оцінку замість зміни моделі замовлень
  // (яка зараз зберігає одну суму на всю накладну, без ціни на кожен товар окремо): суму
  // замовлення (amount) ділимо між товарами ПРОПОРЦІЙНО до їхньої ціни в каталозі (Товари →
  // Ціна) — товар, що коштує вдвічі дорожче за сусіда в тій самій накладній, отримує вдвічі
  // більшу частку виручки. Це наближення, не факт (знижка на все замовлення тут не
  // врахується), але чесніше за "весь прибуток — головному товару" і не потребує переписувати
  // структуру Order. Собівартість, на відміну від виручки, рахуємо ТОЧНО (product.cost за
  // кожну фактичну одиницю), бо це відома величина, а не оцінка.
  const profitByProduct = new Map(); // productId -> { productId, name, ordersCount, revenue, cost }
  for (const o of orders) {
    const lines = [];
    if (o.productId) {
      const info = productInfo.get(o.productId);
      lines.push({
        productId: o.productId,
        name: info?.name || o.product?.name || "?",
        qty: Math.max(1, Number(o.qty) || 1),
        price: info?.price || 0,
        cost: info?.cost || 0,
        stock: info?.stock ?? null,
      });
    }
    for (const item of o.extraItems || []) {
      if (!item.productId) continue;
      const info = productInfo.get(item.productId);
      lines.push({
        productId: item.productId,
        name: info?.name || item.name || "?",
        qty: Math.max(1, Number(item.qty) || 1),
        price: info?.price || 0,
        cost: info?.cost || 0,
        stock: info?.stock ?? null,
      });
    }
    if (lines.length === 0) continue;

    const totalWeight = lines.reduce((s, l) => s + l.price * l.qty, 0);
    for (const line of lines) {
      // Якщо в жодного товару рядка немає ціни в каталозі (0) — ділимо порівну, щоб виручка
      // замовлення не загубилась, а не через 0/0.
      const share = totalWeight > 0 ? (line.price * line.qty) / totalWeight : 1 / lines.length;
      const cur = profitByProduct.get(line.productId) || {
        productId: line.productId,
        name: line.name,
        ordersCount: 0,
        revenue: 0,
        cost: 0,
        stock: line.stock,
      };
      cur.ordersCount += 1;
      cur.revenue += o.amount * share;
      cur.cost += line.cost * line.qty;
      profitByProduct.set(line.productId, cur);
    }
  }

  const mostOrdered = Array.from(orderedCount.values())
    .sort((a, b) => b.timesOrdered - a.timesOrdered)
    .slice(0, 10);

  const mostProfitable = Array.from(profitByProduct.values())
    .map((p) => {
      const revenue = Math.round(p.revenue);
      const profit = Math.round(p.revenue - p.cost);
      return {
        ...p,
        revenue,
        profit,
        marginPercent: revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.profit - a.profit)
    .slice(0, 10);

  return { mostOrdered, mostProfitable };
}

// ── 3) Ліди по платформах: скільки написало vs скільки купило ────────────────────────────
async function buildPlatformComparison(businessId, { period }) {
  const days = PERIOD_DAYS[period] ?? PERIOD_DAYS["6m"];
  const data = await buildLeadsReportData(businessId, { platforms: PLATFORMS, days });

  // Виручка/собівартість/прибуток по платформі — 2026-09-05, пряме прохання власника: він
  // бачив написало/купило/конверсію по платформі, але не гроші. Той самий фільтр і формула,
  // що GET /api/adsai/summary (routes/adsaiRead.js): status != "refused", resolvedAt
  // заповнений, за той самий період days — згруповано за order.chat?.source, через спільну
  // computeOrdersFinancials (services/orderStats.js), не друга паралельна правда.
  const since = days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;
  const moneyOrders = await prisma.order.findMany({
    where: {
      businessId,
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

  // buildLeadsReportData.rows охоплює лише "selected" (тут — PLATFORMS, 4 відомі платформи) —
  // "unknown" (замовлення без чату, тобто внесене вручну) рахується у wroteByPlatform/
  // boughtByPlatform, але МОВЧКИ випадає з rows (leadsReport.js). Будуємо власні рядки з
  // об'єднаного набору ключів усіх трьох джерел, щоб жодну платформу (і жодну виручку) не
  // загубити — фронт показує "unknown" як окремий рядок "Без платформи (вручну)".
  const platformKeys = new Set([
    ...Object.keys(data.wroteByPlatform),
    ...Object.keys(data.boughtByPlatform),
    ...moneyBySource.keys(),
  ]);
  const rows = Array.from(platformKeys)
    .map((platform) => {
      const wrote = data.wroteByPlatform[platform] || 0;
      const bought = data.boughtByPlatform[platform] || 0;
      const money = computeOrdersFinancials(moneyBySource.get(platform) || [], costById);
      return {
        platform, // "instagram" | "telegram" | "prom" | "olx" | "unknown" — фронт сам мапить на підпис
        wrote,
        bought,
        conversionRate: wrote > 0 ? Math.round((bought / wrote) * 1000) / 10 : 0,
        revenue: money.revenue,
        cost: money.cost,
        profit: money.profit,
        marginPercent: money.marginPercent,
      };
    })
    .sort((a, b) => b.wrote - a.wrote);

  return { rows, totalWrote: data.totalWrote, totalBought: data.totalBought };
}

async function buildDetailedStats(businessId, { period } = {}) {
  const p = VALID_PERIODS.includes(period) ? period : "6m";
  const [monthly, topProducts, platforms] = await Promise.all([
    buildMonthlyTrend(businessId, { period: p }),
    buildTopProducts(businessId, { period: p }),
    buildPlatformComparison(businessId, { period: p }),
  ]);
  return { period: p, monthly, topProducts, platforms };
}

module.exports = {
  VALID_PERIODS,
  buildDetailedStats,
  buildMonthlyTrend,
  buildTopProducts,
  buildPlatformComparison,
};
