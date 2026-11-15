const crypto = require("crypto");
const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { autoMergeByPhone } = require("../lib/chatMerge");
const { cancelOrderShipment } = require("../services/novaposhta");
const { normalizePhone } = require("../lib/phone");
const { logActivity } = require("../lib/activityLog");
const { ORDER_PRODUCT_SELECT, periodStart, previousPeriodRange, computePeriodFinancials } = require("../services/orderStats");
const { createSaleReceipt, fetchReceiptHtml } = require("../services/checkbox");
const { buildPayCheckout, checkStatus: checkLiqpayStatus } = require("../lib/liqpay");
const { createInvoice: createMonoInvoice, checkInvoiceStatus } = require("../services/monobank");
const { notifyAdsaiConversion } = require("../lib/adsaiClient");
const { markActivationOnce } = require("../lib/adConversions");
const { reserveStockForOrder, restoreStockForOrder, restoreStockOnDelete } = require("../lib/productStockDeduction");
const { withLock, nonNegativeInt, RequestError } = require("../lib/requestGuards");
const { labelUrlForMany, fetchLabelPdf, sendPdf } = require("../lib/npLabels");

const router = asyncRouter();
router.use(requireAuth);

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:4000";

// POST /api/orders — оформити замовлення (найчастіше — коли тегуєш чат як "Оформлено")
// { productId, chatId?, city?, amount, deliveryFee?, ttn?, payoutAmount?, phone? }
// payoutAmount — скільки треба виплатити дроперу/партнеру за це замовлення (тільки для partner-чатів)
// phone — з'являється тільки на етапі оформлення (Instagram-переписка сама по собі його не дає);
// як тільки телефон відомий, автоматично зливаємо чат з будь-яким іншим чатом цього ж бізнесу
// з тим самим номером (той самий клієнт під іншим ID) — див. lib/chatMerge.js.
router.post("/", requirePermission("chats"), async (req, res) => {
  const { productId, chatId, city, amount, deliveryFee, ttn, payoutAmount, qty, extraItems } = req.body;
  // Нормалізуємо перед merge-by-phone — інакше той самий клієнт з "0501234567" і "380501234567"
  // не зіллється в один чат просто через різний формат того самого номера.
  const phone = normalizePhone(req.body.phone);
  if (!productId || amount == null) {
    return res.status(400).json({ error: "Потрібні поля: productId, amount" });
  }
  // Усі суми/кількості в Order — Int. Раніше Number("abc") → NaN (або дробове qty) долітало
  // до Prisma й ставало безликим 500 "Внутрішня помилка", а від'ємна сума проходила мовчки.
  const amountInt = nonNegativeInt(amount, "Сума замовлення");
  const deliveryFeeInt = deliveryFee ? nonNegativeInt(deliveryFee, "Вартість доставки") : 0;
  const payoutAmountInt = payoutAmount ? nonNegativeInt(payoutAmount, "Виплата дроперу") : null;
  const qtyInt = Math.max(1, Math.round(Number(qty) || 1));

  const product = await prisma.product.findFirst({ where: { id: productId, businessId: req.businessId } });
  if (!product) return res.status(404).json({ error: "Товар не знайдено" });

  if (chatId) {
    const chat = await prisma.chat.findFirst({ where: { id: chatId, businessId: req.businessId } });
    if (!chat) return res.status(404).json({ error: "Чат не знайдено" });
  }

  // Кілька РІЗНИХ товарів в одній накладній (форма "Створити ТТН" → "+") — снапшотимо name тут
  // же, а не покладаємось на JOIN при читанні (див. коментар при полі extraItems у schema.prisma).
  let extraItemsData;
  if (Array.isArray(extraItems) && extraItems.length > 0) {
    const ids = extraItems.map((i) => i.productId).filter(Boolean);
    const extraProducts = await prisma.product.findMany({ where: { id: { in: ids }, businessId: req.businessId } });
    const byId = new Map(extraProducts.map((p) => [p.id, p]));
    extraItemsData = extraItems
      .filter((i) => byId.has(i.productId))
      .map((i) => ({ productId: i.productId, name: byId.get(i.productId).name, qty: Math.max(1, Math.round(Number(i.qty) || 1)) }));
  }

  const order = await prisma.order.create({
    data: {
      businessId: req.businessId,
      productId,
      qty: qtyInt,
      ...(extraItemsData?.length ? { extraItems: extraItemsData } : {}),
      chatId: chatId || null,
      city: city || null,
      amount: amountInt,
      deliveryFee: deliveryFeeInt,
      ttn: ttn || null,
      payoutAmount: payoutAmountInt,
    },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });

  // Склад: списуємо одразу при створенні замовлення, не чекаючи "видано" (див. коментар
  // на початку lib/productStockDeduction.js).
  await reserveStockForOrder(order);

  // Партнерські (дроп) чати — переписка з ПОСТАЧАЛЬНИКОМ/дропером, а не з кінцевим клієнтом,
  // якому їде посилка: телефон у тілі запиту тут — це телефон ОТРИМУВАЧА конкретного
  // замовлення (з форми ТТН), не самого дропера, і той самий дроп-чат використовується для
  // БАГАТЬОХ різних замовлень різним кінцевим клієнтам. Записувати цей телефон у chat.phone
  // означало б щоразу підміняти "телефон чату" телефоном випадкового останнього замовлення —
  // і саме це підставлялось назад у форму при наступному відкритті "Створити ТТН" для чату
  // (openQuickTtnForChat, App.jsx, chat?.phone фолбек). Для клієнтських чатів (Instagram/
  // Telegram/Prom) поведінка не змінюється — там один чат = один реальний клієнт.
  if (chatId && phone && order.chat?.category !== "partner") {
    await prisma.chat.update({ where: { id: chatId }, data: { phone } });
    await autoMergeByPhone(req.businessId, chatId, phone);
  }

  await logActivity(req, "order.create", { orderId: order.id, product: product.name, amount: order.amount, ttn: order.ttn });
  // Activation-подія рекламних пікселів (lib/adConversions.js) — перше замовлення АБО перший
  // товар (products.js) бізнесу, що раніше, 50% ваги ліда. Best-effort, не блокує відповідь.
  markActivationOnce(req.businessId, FRONTEND_URL, req.ip, req.headers["user-agent"]).catch((err) => console.error("markActivationOnce error:", err.message));
  res.status(201).json(order);
});

// PATCH /api/orders/:id/payout — позначити виплату дроперу як здійснену (або повернути в очікування)
router.patch("/:id/payout", requirePermission("novaposhta"), async (req, res) => {
  const { payoutStatus } = req.body;
  if (!["pending", "paid"].includes(payoutStatus)) {
    return res.status(400).json({ error: "payoutStatus має бути pending або paid" });
  }
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });

  const order = await prisma.order.update({
    where: { id: req.params.id },
    data: { payoutStatus },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  await logActivity(req, "order.payout_changed", { orderId: order.id, payoutStatus });
  res.json(order);
});

// PATCH /api/orders/:id/delivery-fee — вказати, скільки фактично коштувала доставка
// туди-назад при відмові (це єдиний випадок, коли доставка — наша витрата, а не клієнта)
router.patch("/:id/delivery-fee", requirePermission("novaposhta"), async (req, res) => {
  if (req.body.deliveryFee == null) {
    return res.status(400).json({ error: "Потрібне поле deliveryFee (невід'ємне число)" });
  }
  const deliveryFee = nonNegativeInt(req.body.deliveryFee, "Вартість доставки");
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });

  const order = await prisma.order.update({
    where: { id: req.params.id },
    data: { deliveryFee },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  await logActivity(req, "order.delivery_fee_set", { orderId: order.id, deliveryFee: order.deliveryFee });
  res.json(order);
});

// DELETE /api/orders/:id — СПРАВЖНЄ видалення, окрема дія від архівування (див. PATCH .../archive
// нижче). Завжди намагається скасувати ЕН і на самій Новій Пошті (cancelOrderShipment,
// best-effort — якщо ЕН уже здано перевізнику/видано, НП відхилить скасування, це нормально й
// не блокує видалення тут), потім видаляє замовлення з нашої БД повністю.
//
// ВАЖЛИВО: власник свідомо обрав цю поведінку для БУДЬ-ЯКОГО статусу, включно з
// transit/delivered/refused — тобто видалення вже відправленого/виданого замовлення реально
// прибирає його з обороту/прибутку в "Огляді" (GET /orders/stats не бачить видалених рядків
// узагалі, на відміну від архівованих). Якщо треба прибрати з видимого списку, але лишити
// в оборот — це PATCH /:id/archive, не це.
router.delete("/:id", requirePermission("novaposhta"), async (req, res) => {
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });
  await cancelOrderShipment(req.businessId, existing);
  await restoreStockOnDelete(existing);
  await prisma.order.delete({ where: { id: existing.id } });
  await logActivity(req, "order.delete", { orderId: existing.id, amount: existing.amount, ttn: existing.ttn });
  res.status(204).end();
});

// POST /api/orders/:id/confirm-return — власник вручну підтверджує, що відмовну посилку
// фактично отримав назад: повертає товар на склад. Автоматично це робить синхронізація НП
// (novaposhta.js), коли ТТН зворотної доставки отримує статус "отримано"; ця кнопка — для
// випадків, коли НП не віддала зв'язок з ТТН повернення. Лише для замовлень з новим правилом
// складу (stockOnCreate) і статусом "відмова" — у старих замовлень товар при відмові не списувався.
router.post("/:id/confirm-return", requirePermission("novaposhta"), async (req, res) => {
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });
  if (existing.status !== "refused") {
    return res.status(400).json({ error: "Повернення можна підтвердити лише для замовлення зі статусом «відмова»" });
  }
  if (!existing.stockOnCreate) {
    return res.status(400).json({ error: "Для цього замовлення товар зі складу не списувався, повертати нічого" });
  }
  const restored = await restoreStockForOrder(existing);
  if (!restored) return res.status(409).json({ error: "Товар за цим замовленням уже повернено на склад" });
  await logActivity(req, "order.return_confirmed", { orderId: existing.id, ttn: existing.ttn });
  res.json({ ok: true });
});

// PATCH /api/orders/:id/archive — прибрати зі списку в архів (оборот/прибуток лишаються
// враховані в "Огляді" — GET /orders/stats НЕ фільтрує archived). НП-сторону не чіпаємо: в НП
// немає публічного API для "архівування" накладної (лише save/update/delete), тож це суто
// локальна дія в CRM.
router.patch("/:id/archive", requirePermission("novaposhta"), async (req, res) => {
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });
  const order = await prisma.order.update({
    where: { id: existing.id },
    data: { archived: true },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  await logActivity(req, "order.archive", { orderId: order.id, ttn: order.ttn, amount: order.amount });
  res.json(order);
});

// PATCH /api/orders/:id/restore — повернути архівоване замовлення назад у видимий список
// (напр. власник помилково прибрав отриману посилку в архів).
router.patch("/:id/restore", requirePermission("novaposhta"), async (req, res) => {
  const existing = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Замовлення не знайдено" });
  const order = await prisma.order.update({
    where: { id: req.params.id },
    data: { archived: false },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  await logActivity(req, "order.restore", { orderId: order.id, ttn: order.ttn, amount: order.amount });
  res.json(order);
});

// GET /api/orders?period=day|week|month&archived=true — без period взагалі не фільтрує по
// даті створення. Вкладка "Нова Пошта" саме так і викликає — власник попросив: активному
// замовленню (ще не отриманому/не повернутому) байдуже, першого воно числа чи тридцятого,
// воно має лишатись видимим, доки не заресолвиться, а НЕ зникати при переході на новий
// календарний місяць (був справжній баг: 1 серпня миттєво ховало все липневе, включно з
// активними ТТН, бо GET раніше жорстко фільтрував за period=month). period лишається для
// інших викликів (тижневий графік "Огляду", перегляд архіву за місяць) — там дата створення
// саме те, що треба.
router.get("/", async (req, res) => {
  const { period } = req.query;
  const archived = req.query.archived === "true";
  const orders = await prisma.order.findMany({
    where: {
      businessId: req.businessId,
      archived,
      ...(period ? { createdAt: { gte: periodStart(period) } } : {}),
    },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
    orderBy: { createdAt: "desc" },
  });
  res.json(orders);
});

// GET /api/orders/print-labels-all?period=all|day|week|month — одне посилання, що друкує ВСІ
// реальні ЕН (створені напряму через API, є npDocRef) одним PDF — замість окремої кнопки
// друку на кожному рядку. period=all (за замовчуванням — саме це і є "Друкувати всі" кнопка
// зверху) не обрізає за датою взагалі; day/week/month лишаються для точковіших випадків.
async function allLabelsUrl(req) {
  const period = req.query.period || "all";
  const orders = await prisma.order.findMany({
    where: {
      businessId: req.businessId,
      archived: false,
      npDocRef: { not: null },
      ...(period === "all" ? {} : { createdAt: { gte: periodStart(period) } }),
    },
    select: { npDocRef: true },
  });
  if (orders.length === 0) throw new RequestError(400, "Немає накладних, створених через CRM, за цей період");

  const integration = await prisma.integration.findFirst({ where: { businessId: req.businessId, type: "novaposhta", connected: true } });
  const apiKey = integration?.credentials?.apiKey;
  if (!apiKey) throw new RequestError(400, "Нова Пошта не підключена");

  return { url: labelUrlForMany(orders.map((o) => o.npDocRef), apiKey), count: orders.length };
}

// Сам PDF — бекенд завантажує його з Нової Пошти й віддає файл, щоб посилання з API-ключем
// кабінету не потрапляло в браузер (lib/npLabels.js).
router.get("/print-labels-all.pdf", requirePermission("novaposhta"), async (req, res) => {
  const { url } = await allLabelsUrl(req);
  sendPdf(res, await fetchLabelPdf(url), "nova-poshta-labels.pdf");
});

// Старий варіант (посилання з ключем) — лишається лише для ВЛАСНИКА: це його власний ключ, і
// фронтенд використовує це як запасний шлях, якщо PDF через бекенд не віддався. Менеджеру
// ключ власника не показуємо.
router.get("/print-labels-all", requirePermission("novaposhta"), async (req, res) => {
  if (req.memberId) return res.status(403).json({ error: "Онови сторінку CRM — друк накладних тепер відкривається файлом" });
  res.json(await allLabelsUrl(req));
});

// GET /api/stats?period=day|week|month
// Це серце "Огляду": оборот, собівартість, загальні витрати, чистий прибуток, % відмов.
// Рахується з реальних Order+Product плюс ручні записи (Transaction) — власнику бізнесу
// нічого рахувати вручну, крім того, що справді не автоматизується (пакування, реклама тощо).
router.get("/stats", async (req, res) => {
  const period = req.query.period || "month";
  const start = periodStart(period);
  const prevRange = previousPeriodRange(period);
  const [orders, transactions, supplyItems, business, prevOrders, prevTransactions] = await Promise.all([
    // resolvedAt (коли статус ВПЕРШЕ став delivered/refused), а НЕ createdAt — власник
    // свідомо попросив: відправлене 30-го, отримане/повернене 2-го наступного місяця має йти
    // в оборот НОВОГО місяця. Замовлення, що ще не заресолвились (new/transit), не мають
    // resolvedAt узагалі, тож у жодному періоді поки не рахуються — з'являться самі, щойно
    // Нова Пошта підтвердить отримання/повернення.
    prisma.order.findMany({ where: { businessId: req.businessId, resolvedAt: { gte: start } }, include: { product: { select: ORDER_PRODUCT_SELECT } } }),
    prisma.transaction.findMany({ where: { businessId: req.businessId, occurredAt: { gte: start } } }),
    prisma.supplyItem.findMany({
      where: { businessId: req.businessId, qtyPerShipment: { gt: 0 } },
      select: { id: true, cost: true, qtyPerShipment: true, productId: true },
    }),
    prisma.business.findUnique({
      where: { id: req.businessId },
      select: { fopEnabled: true, fopGroup: true, fopFixedTaxMonthly: true, fopEsvMonthly: true, fopTaxRate: true },
    }),
    // Попередній період тієї ж довжини — лише для дельти обороту нижче, тому вибираємо
    // мінімум полів (не product/include), нам потрібна лише сума amount.
    prisma.order.findMany({
      where: { businessId: req.businessId, resolvedAt: { gte: prevRange.start, lt: prevRange.end }, status: { not: "refused" } },
      select: { amount: true },
    }),
    prisma.transaction.findMany({
      where: { businessId: req.businessId, occurredAt: { gte: prevRange.start, lt: prevRange.end }, saleGroupId: { not: null }, type: "income" },
      select: { amount: true },
    }),
  ]);

  // revenueChangePercent: null, коли попередній період узагалі порожній (нема з чим
  // порівнювати — свіжий акаунт чи перший робочий період) — фронт тоді ховає дельту
  // замість ділення на нуль/показу оманливих "+Infinity%" чи "+0%".
  const previousRevenue =
    prevOrders.reduce((s, o) => s + o.amount, 0) + prevTransactions.reduce((s, t) => s + t.amount, 0);

  const stats = computePeriodFinancials({ orders, transactions, supplyItems, business, period, prevRevenueTotal: previousRevenue });
  res.json(stats);
});

// POST /api/orders/:id/checkbox-receipt — фіскалізувати замовлення через Checkbox (ПРРО).
// { paymentType?: "CASH"|"CARD", deliveryEmail?, deliveryPhone? } — paymentType за замовчуванням
// "CARD" (найчастіший випадок: передоплата чи безготівковий розрахунок при видачі).
// Фіскальний чек — документ перед податковою, тож двічі на одне замовлення його створювати
// не можна: замок на замовлення + відмова, якщо чек уже є (раніше повторний запит мовчки
// пробивав другий чек і перезаписував посилання на перший).
router.post("/:id/checkbox-receipt", requirePermission("finance"), (req, res, next) => {
  withLock(`checkbox-receipt:${req.params.id}`, () => createCheckboxReceipt(req, res), "Чек для цього замовлення вже створюється — зачекай кілька секунд").catch(next);
});

async function createCheckboxReceipt(req, res) {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
    include: { product: { select: { name: true } } },
  });
  if (!order) return res.status(404).json({ error: "Замовлення не знайдено" });
  if (order.checkboxReceipt?.id) return res.status(409).json({ error: "Чек для цього замовлення вже створено" });

  const integration = await prisma.integration.findFirst({ where: { businessId: req.businessId, type: "checkbox", connected: true } });
  const { licenseKey, pinCode } = integration?.credentials || {};
  if (!licenseKey || !pinCode) {
    return res.status(400).json({ error: "Checkbox не підключено — додай ліцензійний ключ і pin-код у Налаштуваннях → Інтеграції" });
  }

  const { paymentType, deliveryEmail, deliveryPhone } = req.body || {};
  let receipt;
  try {
    receipt = await createSaleReceipt({
      licenseKey,
      pinCode,
      order,
      productName: order.product?.name || "Товар",
      paymentType,
      deliveryEmail,
      deliveryPhone,
    });
  } catch (err) {
    const detail = err.response?.data?.message || err.response?.data?.detail || err.message;
    return res.status(400).json({ error: `Checkbox відхилив запит: ${detail || "перевір ліцензійний ключ і pin-код у Налаштуваннях"}` });
  }

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { checkboxReceipt: { id: receipt.id, status: receipt.status, createdAt: new Date().toISOString() } },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  await logActivity(req, "order.checkbox_receipt", { orderId: order.id, receiptId: receipt.id });
  res.json(updated);
}

// GET /api/orders/:id/checkbox-receipt/html — сам чек для перегляду/друку власником (не
// клієнтом — Checkbox не видає публічний лінк без авторизації каси, тож пересилка клієнту —
// вручну: скріншот/друк цієї сторінки).
router.get("/:id/checkbox-receipt/html", requirePermission("finance"), async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!order?.checkboxReceipt?.id) return res.status(404).json({ error: "Чек ще не створено" });

  const integration = await prisma.integration.findFirst({ where: { businessId: req.businessId, type: "checkbox", connected: true } });
  const { licenseKey, pinCode } = integration?.credentials || {};
  if (!licenseKey || !pinCode) return res.status(400).json({ error: "Checkbox не підключено" });

  try {
    const html = await fetchReceiptHtml(licenseKey, pinCode, order.checkboxReceipt.id);
    res.type("html").send(html);
  } catch (err) {
    res.status(502).json({ error: "Не вдалось завантажити чек із Checkbox — спробуй ще раз" });
  }
});

// POST /api/orders/:id/payment-link  { provider: "liqpay" | "monobank" } — виставляє рахунок
// клієнту на оплату замовлення. Повертає ЗАВЖДИ наше власне посилання (webhooks/pay.js), не
// пряме на провайдера — LiqPay взагалі не видає прямого шаред-лінка (лише POST-форма), а для
// Monobank так UX однаковий незалежно від того, який провайдер обрано.
router.post("/:id/payment-link", requirePermission("finance"), async (req, res) => {
  const { provider } = req.body || {};
  if (!["liqpay", "monobank"].includes(provider)) {
    return res.status(400).json({ error: "provider має бути liqpay або monobank" });
  }
  const order = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!order) return res.status(404).json({ error: "Замовлення не знайдено" });

  const integration = await prisma.integration.findFirst({ where: { businessId: req.businessId, type: provider, connected: true } });
  if (!integration?.credentials) {
    return res.status(400).json({ error: `${provider === "liqpay" ? "LiqPay" : "Monobank"} не підключено в Налаштуваннях → Інтеграції` });
  }

  const description = `Замовлення #${order.id.slice(-6)}`;

  if (provider === "liqpay") {
    const { publicKey, privateKey } = integration.credentials;
    if (!publicKey || !privateKey) return res.status(400).json({ error: "У LiqPay відсутній публічний або приватний ключ" });
    // Лише для перевірки, що ключі валідні і дані складаються без помилок — сам checkout
    // будується наживо клієнтом при переході (webhooks/pay.js), не тут.
    const orderId = `order_${order.id}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    buildPayCheckout({ publicKey, privateKey, amount: order.amount, description, orderId, resultUrl: `${FRONTEND_URL}/?payment=success` });

    const updated = await prisma.order.update({
      where: { id: order.id },
      data: { onlinePayment: { provider: "liqpay", externalId: orderId, status: "pending", createdAt: new Date().toISOString() } },
      include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
    });
    return res.json({ ...updated, payUrl: `${BACKEND_URL}/pay/${order.id}` });
  }

  // monobank
  const { token } = integration.credentials;
  if (!token) return res.status(400).json({ error: "У Monobank відсутній токен" });
  let invoice;
  try {
    invoice = await createMonoInvoice(token, {
      amountUah: order.amount,
      orderId: order.id,
      description,
      redirectUrl: `${FRONTEND_URL}/?payment=success`,
    });
  } catch (err) {
    const detail = err.response?.data?.errText || err.message;
    return res.status(400).json({ error: `Monobank відхилив запит: ${detail}` });
  }
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: {
      onlinePayment: { provider: "monobank", externalId: invoice.invoiceId, payUrl: invoice.pageUrl, status: "pending", createdAt: new Date().toISOString() },
    },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });
  res.json({ ...updated, payUrl: `${BACKEND_URL}/pay/${order.id}` });
});

// POST /api/orders/:id/payment-status — живий запит статусу оплати (не покладаємось на
// вебхук — для LiqPay тут приватний ключ БІЗНЕСУ, заводити йому окремий публічний server_url
// на кожен випадок зайве; для Monobank так само простіше й надійніше, ніж перевірка підпису
// вебхука своїм ECDSA-публічним ключем).
router.post("/:id/payment-status", requirePermission("finance"), async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!order?.onlinePayment?.provider) return res.status(400).json({ error: "Для цього замовлення ще не виставлено рахунок" });

  const provider = order.onlinePayment.provider;
  const integration = await prisma.integration.findFirst({ where: { businessId: req.businessId, type: provider, connected: true } });
  if (!integration?.credentials) return res.status(400).json({ error: "Інтеграцію відключено" });

  let status;
  try {
    if (provider === "liqpay") {
      const { publicKey, privateKey } = integration.credentials;
      const result = await checkLiqpayStatus({ publicKey, privateKey, orderId: order.onlinePayment.externalId });
      status = result.status;
    } else {
      const result = await checkInvoiceStatus(integration.credentials.token, order.onlinePayment.externalId);
      status = result.status;
    }
  } catch (err) {
    return res.status(502).json({ error: "Не вдалось перевірити статус оплати — спробуй ще раз" });
  }

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { onlinePayment: { ...order.onlinePayment, status, checkedAt: new Date().toISOString() } },
    include: { product: { select: ORDER_PRODUCT_SELECT }, chat: true },
  });

  // AdsAI (окремий продукт, lib/adsaiClient.js) — щойно підтверджена онлайн-оплата теж
  // "гроші реально визнані", той самий сигнал, що НП-резолюція в services/novaposhta.js.
  if (status === "success") {
    notifyAdsaiConversion(req.businessId, {
      orderId: updated.id,
      amount: updated.amount,
      productId: updated.productId,
      qty: updated.qty,
      extraItems: updated.extraItems,
      chatId: updated.chatId,
    }).catch((err) => console.warn(`[orders] notifyAdsaiConversion не вдалось:`, err.message));
  }

  res.json(updated);
});

module.exports = router;
