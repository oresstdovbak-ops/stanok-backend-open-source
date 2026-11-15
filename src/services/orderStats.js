// Чисті хелпери фінансової статистики за період — витягнуто з routes/orders.js GET /stats,
// щоб та сама формула (revenue/cogs/netProfit/refusalRate/...) перевикористовувалась і
// помісячним трендом у "Детальній статистиці" (services/detailedStats.js), а не дублювалась
// і не "розходилась" із цифрами в KPI-картках "Огляду".

// Product тепер має photo/photoMimeType (Bytes?) — "include: { product: true }" за
// замовчуванням тягне ВСІ скалярні поля пов'язаного товару, тож без явного select кожна
// відповідь із замовленнями віддавала б у JSON сирі байти фото для КОЖНОГО рядка. Той самий
// select, що й раніше жив у routes/orders.js — тепер єдине джерело, орders.js та
// detailedStats.js імпортують звідси, а не дублюють список полів.
const ORDER_PRODUCT_SELECT = { id: true, name: true, cost: true, dropPrice: true, sourceListingId: true };

// Державні суми ФОП на 2026 рік (грн/міс) — застосовуються за замовчуванням, якщо власник
// не вписав свою суму вручну в Налаштуваннях. Міняються раз-двічі на рік разом з мінімалкою —
// коли зміняться, треба оновити тільки тут.
const FOP_GROUP2_DEFAULT_TAX = 1729; // максимальний єдиний податок 2 групи (20% мінімалки)
const FOP_ESV_DEFAULT = 1902; // мінімальний ЄСВ (22% мінімалки) — обов'язковий для 2 і 3 групи

// Початок періоду для фільтра "day" | "week" | "month"
function periodStart(period) {
  const now = new Date();
  if (period === "day") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (period === "week") {
    const d = new Date(now);
    const day = (d.getDay() + 6) % 7; // понеділок = 0
    d.setDate(d.getDate() - day);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  // month за замовчуванням
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

// Межі ПОПЕРЕДНЬОГО періоду тієї ж довжини, що й period — для дельти "оборот проти
// попереднього періоду" в Огляді.
function previousPeriodRange(period) {
  const now = new Date();
  if (period === "day") {
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const start = new Date(end);
    start.setDate(start.getDate() - 1);
    return { start, end };
  }
  if (period === "week") {
    const end = periodStart("week");
    const start = new Date(end);
    start.setDate(start.getDate() - 7);
    return { start, end };
  }
  const end = new Date(now.getFullYear(), now.getMonth(), 1);
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return { start, end };
}

// Чиста функція: рахує фінансові показники з УЖЕ завантажених рядків (жодних запитів до БД
// тут немає — виклик fetch-у лишається на викликача, щоб той сам вирішував, чи це один період
// (GET /stats), чи бакет одного місяця з помісячного тренду).
//
// prevRevenueTotal — опційно. Якщо не передано (undefined), revenueChangePercent завжди null —
// саме так і має поводитись помісячний тренд: дельта проти попереднього періоду там не
// потрібна (сам тренд і є "порівняння з попередніми місяцями"), і рахувати prevOrders/
// prevTransactions для кожного бакета було б зайвим подвоєнням запитів.
function computePeriodFinancials({ orders, transactions, supplyItems, business, period, prevRevenueTotal }) {
  const sold = orders.filter((o) => o.status !== "refused");
  const refused = orders.filter((o) => o.status === "refused");

  // Матеріали, що кладуться в КОЖНУ посилку (qtyPerShipment > 0): універсальні
  // (productId === null) + прив'язані саме до товару замовлення.
  const supplyCost = sold.reduce((sum, o) => {
    const productIds = [
      o.productId,
      ...((o.extraItems || []).map((i) => i.productId).filter(Boolean)),
    ];
    for (const s of supplyItems) {
      const universal = s.productId === null;
      const linked = s.productId && productIds.includes(s.productId);
      if (universal || linked) {
        sum += (s.cost || 0) * s.qtyPerShipment;
      }
    }
    return sum;
  }, 0);

  const revenue = sold.reduce((s, o) => s + o.amount, 0);
  const cogs = sold.reduce((s, o) => s + (o.product?.cost || 0), 0);
  // Доставку зазвичай оплачує клієнт — вона стає нашою витратою тільки коли
  // клієнт відмовився і посилка повертається назад за наш рахунок.
  const deliveryCost = refused.reduce((s, o) => s + o.deliveryFee, 0);
  const payoutCost = sold.reduce((s, o) => s + (o.payoutAmount || 0), 0);
  const saleTxns = transactions.filter((t) => t.saleGroupId);
  const manualSalesIncome = saleTxns.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const manualSalesExpenses = saleTxns.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
  const manualSalesCount = new Set(saleTxns.map((t) => t.saleGroupId)).size;
  const manualExpenses = transactions.filter((t) => t.type === "expense" && !t.saleGroupId).reduce((s, t) => s + t.amount, 0);
  const manualIncome = transactions.filter((t) => t.type === "income" && !t.saleGroupId).reduce((s, t) => s + t.amount, 0);

  // Податок ФОП — необов'язковий. ЄСВ + єдиний податок групи 2 — фіксовані щомісячні суми
  // (period-незалежні по суті самого числа, лише shareOfMonth масштабує їх для day/week);
  // група 3 — % від доходу, природно масштабується вже пораховним revenue.
  let fopTax = 0;
  if (business?.fopEnabled) {
    const now = new Date();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const shareOfMonth = period === "month" ? 1 : period === "week" ? 7 / daysInMonth : 1 / daysInMonth;

    const esvMonthly = business.fopEsvMonthly ?? FOP_ESV_DEFAULT;
    const unifiedTaxMonthly = business.fopGroup === "2" ? business.fopFixedTaxMonthly ?? FOP_GROUP2_DEFAULT_TAX : 0;
    fopTax += Math.round((esvMonthly + unifiedTaxMonthly) * shareOfMonth);

    if (business.fopGroup === "3") {
      fopTax += Math.round(revenue * ((business.fopTaxRate ?? 5) / 100));
    }
  }

  const revenueWithSales = revenue + manualSalesIncome;
  const totalExpenses = deliveryCost + payoutCost + manualExpenses + fopTax + supplyCost + manualSalesExpenses;
  const netProfit = revenueWithSales - cogs - totalExpenses + manualIncome;
  const totalOrdersCount = orders.length + manualSalesCount;
  const refusalRate = totalOrdersCount ? (refused.length / totalOrdersCount) * 100 : 0;

  // revenueChangePercent: null, коли prevRevenueTotal не передано або попередній період
  // порожній (нема з чим порівнювати) — фронт тоді ховає дельту замість ділення на нуль.
  const revenueChangePercent =
    prevRevenueTotal != null && prevRevenueTotal > 0
      ? Math.round(((revenueWithSales - prevRevenueTotal) / prevRevenueTotal) * 1000) / 10
      : null;

  return {
    period,
    revenue: revenueWithSales,
    revenueChangePercent,
    cogs,
    supplyCost,
    deliveryCost,
    payoutCost,
    manualExpenses,
    manualIncome,
    manualSalesIncome,
    manualSalesCount,
    fopTax,
    totalExpenses,
    netProfit,
    refusalRate: Number(refusalRate.toFixed(1)),
    ordersCount: totalOrdersCount,
    refusedCount: refused.length,
  };
}

// Проста версія виручки/собівартості/прибутку для довільного набору вже завантажених
// замовлень — БЕЗ доставки/виплат/ФОП-податку/матеріалів, на відміну від
// computePeriodFinancials вище. Це ТА САМА формула, що раніше сиділа інлайном у
// routes/adsaiRead.js GET /summary (виручка = сума Order.amount, собівартість —
// Product.cost * qty головного товару + extraItems) — винесена сюди, щоб і /summary, і
// /conversion-by-source (по кожному джерелу окремо), і "Детальна статистика" на фронті
// рахували одним і тим самим кодом, а не трьома паралельними правдами.
//
// Чиста функція, як і computePeriodFinancials: жодних запитів до БД тут немає. costById —
// Map<productId, cost>, наперед завантажена викликачем (той самий підхід, що вже був
// інлайном у /summary).
function computeOrdersFinancials(orders, costById) {
  let revenue = 0;
  let cost = 0;
  for (const o of orders) {
    revenue += o.amount;
    cost += (costById.get(o.productId) || 0) * Math.max(1, Number(o.qty) || 1);
    for (const item of o.extraItems || []) {
      cost += (costById.get(item.productId) || 0) * Math.max(1, Number(item.qty) || 1);
    }
  }
  const profit = revenue - cost;
  return {
    ordersCount: orders.length,
    revenue,
    cost,
    profit,
    marginPercent: revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0,
  };
}

module.exports = {
  ORDER_PRODUCT_SELECT,
  FOP_GROUP2_DEFAULT_TAX,
  FOP_ESV_DEFAULT,
  periodStart,
  previousPeriodRange,
  computePeriodFinancials,
  computeOrdersFinancials,
};
