const asyncRouter = require("../lib/asyncRouter");
const XLSX = require("xlsx");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { getStructuredCompletion } = require("../services/aiProvider");
const { once, idempotencyKey, optionalDate } = require("../lib/requestGuards");

const router = asyncRouter();
router.use(requireAuth);
router.use(requirePermission("finance"));

const VALID_TYPES = ["expense", "income"];

// Ті самі держ. суми ФОП на 2026 рік, що й у routes/orders.js (GET /stats) — дублюємо
// навмисно, за тим самим підходом, що вже є в проєкті для periodStart (власний коментар
// у orders.js: "periodStart теж дублюється між orders.js/transactions.js").
const FOP_GROUP2_DEFAULT_TAX = 1729;
const FOP_ESV_DEFAULT = 1902;

// Початок періоду для фільтра "day" | "week" | "month" (як у orders.js)
function periodStart(period) {
  const now = new Date();
  if (period === "day") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (period === "week") {
    const d = new Date(now);
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

// GET /api/transactions?period=day|week|month — ручні витрати/доходи за період
router.get("/", async (req, res) => {
  const period = req.query.period || "month";
  const transactions = await prisma.transaction.findMany({
    where: { businessId: req.businessId, occurredAt: { gte: periodStart(period) } },
    orderBy: { occurredAt: "desc" },
    include: { chat: { select: { id: true, name: true } } },
  });
  // chatName — знімок імені дропера для списку у Фінансах (без окремого запиту на фронті);
  // chat сам лишається null, якщо запис не прив'язаний (не всі продажі — "drop").
  res.json(transactions.map(({ chat, ...t }) => ({ ...t, chatName: chat?.name || null })));
});

// POST /api/transactions — ручний запис витрати/доходу, не пов'язаний із замовленням
// (вкладка "Фінанси" → "Додати запис"): { type: "expense"|"income", amount, description, occurredAt? }
router.post("/", async (req, res) => {
  const { type, amount, description, occurredAt } = req.body;
  if (!VALID_TYPES.includes(type)) {
    return res.status(400).json({ error: 'type має бути "expense" або "income"' });
  }
  if (!description) {
    return res.status(400).json({ error: "Потрібне поле description" });
  }
  const amountNum = Math.round(Number(amount));
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return res.status(400).json({ error: "Потрібне поле amount (додатне число)" });
  }
  const at = optionalDate(occurredAt, "Дата запису");
  // clientRequestId (lib/requestGuards.js once) — повтор того самого запиту після "зависло"
  // повертає вже створений запис, а не додає другий такий самий.
  const transaction = await once(idempotencyKey(req, "transaction"), () =>
    prisma.transaction.create({
      data: { businessId: req.businessId, type, amount: amountNum, description, occurredAt: at },
    })
  );
  res.status(201).json(transaction);
});

// POST /api/transactions/sale — ручний продаж: дохід + витрати (собівартість товару,
// розхідники/матеріали, податок) одним записом. Пакування/чохол тощо задаються через
// materials (розхідники), окремого поля "пакування" немає. Тіло:
//   { productId, qty, saleAmount, materials: [{ id, qty }],
//     saleType: "regular"|"drop"|"wholesale", dropSoldPrice?, chatId?, taxEnabled?, occurredAt? }
// saleAmount — завжди підсумкова сума, яку власник фактично отримав (те, з чого рахується
// дохід). Для "drop" фронт підставляє product.dropPrice (дроп-ціна з "Товарів") як
// стартове значення, для "wholesale" — qty × ціна за штуку (з wholesaleTiers товару або
// вписана вручну) — сам розрахунок робить фронт, тут просто приймається підсумок.
// chatId — необов'язково, лише для "drop": прив'язка до партнерського чату (дропера),
// щоб пізніше рахувати статистику "хто скільки продав / найприбутковіший".
// Податок (taxEnabled=true) рахується АВТОМАТИЧНО за ставкою з налаштувань ФОП
// (fopTaxRate, за замовчуванням 5%) від суми продажу — власник не вводить суму руками.
// Створює пару транзакцій з одним saleGroupId:
//   income  — amount = saleAmount (те, що отримав ти)
//   expense — amount = qty*costSnapshot + Σ(materials cost*qty) + taxAmount
// Прибуток = saleAmount − (собівартість товару + розхідники + податок).
// Обрані матеріали СПИСУЮТЬСЯ зі складу (stock), як і при звичайній посилці.
//
// clientRequestId (необов'язково) — ключ ідемпотентності з фронтенду (lib/requestGuards.js
// once): повтор того самого запиту повертає результат першого продажу, а не створює другий
// і не списує склад ще раз. Запамʼятовується лише успішний (201) результат.
router.post("/sale", async (req, res) => {
  const { status, body } = await once(idempotencyKey(req, "sale"), () => recordSale(req), (r) => r.status === 201);
  res.status(status).json(body);
});

async function recordSale(req) {
  const {
    productId,
    qty = 1,
    saleAmount,
    taxEnabled = false,
    materials = [],
    saleType = "regular",
    dropSoldPrice,
    chatId,
    occurredAt,
  } = req.body;

  if (!productId) {
    return { status: 400, body: { error: "Потрібне поле productId — вибери товар" } };
  }
  // !(x > 0), а не x <= 0: Number("abc") — NaN, а NaN <= 0 хибне, тож сміття в сумі раніше
  // проходило перевірку й записувалось як продаж на 0 грн зі списанням складу.
  if (!(Number(saleAmount) > 0)) {
    return { status: 400, body: { error: "Потрібне поле saleAmount (додатне число)" } };
  }
  if (!["regular", "drop", "wholesale"].includes(saleType)) {
    return { status: 400, body: { error: 'saleType має бути "regular", "drop" або "wholesale"' } };
  }
  const q = Math.max(1, Math.round(Number(qty) || 1));
  const at = optionalDate(occurredAt, "Дата продажу");

  const [product, business, chat] = await Promise.all([
    prisma.product.findFirst({ where: { id: productId, businessId: req.businessId } }),
    prisma.business.findUnique({
      where: { id: req.businessId },
      select: { fopEnabled: true, fopGroup: true, fopTaxRate: true },
    }),
    // chatId дозволено лише для "drop" і лише партнерський чат ЦЬОГО бізнесу — інакше
    // мовчки ігноруємо (не 400, щоб не ламати збереження продажу через дрібницю).
    saleType === "drop" && chatId
      ? prisma.chat.findFirst({ where: { id: chatId, businessId: req.businessId, category: "partner" } })
      : null,
  ]);
  if (!product) {
    return { status: 400, body: { error: "Товар не знайдено" } };
  }

  // Розхідники: [{ id, qty }] → сума їхньої собівартості (cost знімок на момент продажу)
  const materialsQty = Array.isArray(materials)
    ? materials.filter((m) => m && m.id).map((m) => ({ id: m.id, qty: Math.max(1, Math.round(Number(m.qty) || 1)) }))
    : [];
  let materialsCostTotal = 0;
  const materialsSnapshot = [];
  if (materialsQty.length > 0) {
    const supplyItems = await prisma.supplyItem.findMany({
      where: { id: { in: materialsQty.map((m) => m.id) }, businessId: req.businessId },
    });
    const byId = new Map(supplyItems.map((s) => [s.id, s]));
    for (const m of materialsQty) {
      const item = byId.get(m.id);
      if (!item) continue;
      const cost = item.cost || 0;
      materialsCostTotal += cost * m.qty;
      materialsSnapshot.push({ id: item.id, name: item.name, qty: m.qty, cost });
    }
  }

  const costSnapshot = product.cost ?? 0;
  const sellTotal = Math.round(Number(saleAmount) || 0);
  // Податок — АВТОМАТИЧНО за ставкою з налаштувань ФОП (fopTaxRate ?? 5%), як у Огляді.
  const taxRate = business?.fopTaxRate ?? 5;
  const tax = taxEnabled ? Math.round(sellTotal * (taxRate / 100)) : 0;
  const costTotal = costSnapshot * q;
  const expenseTotal = costTotal + materialsCostTotal + tax;
  const profit = sellTotal - expenseTotal;
  const saleGroupId = `sale_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const name = product.name || "Товар";
  const saleLabel = saleType === "drop" ? "Продаж по дропу" : saleType === "wholesale" ? "Оптовий продаж" : "Продаж";
  const desc = `${saleLabel}: ${name} ×${q}`;
  // dropSoldPrice лишається необов'язковим довідковим полем (не бере участі в profit) —
  // додається до опису, лише якщо власник реально його вписав.
  const extra = saleType === "drop" && dropSoldPrice != null && Number(dropSoldPrice) > 0
    ? ` (дропер продав за ${Math.round(Number(dropSoldPrice))} ₴)`
    : "";
  const description = desc + extra;
  const base = {
    businessId: req.businessId,
    saleGroupId,
    productId: product.id,
    productName: name,
    qty: q,
    costSnapshot,
    packagingCost: 0,
    caseCost: 0,
    taxAmount: tax,
    saleType,
    dropSoldPrice: saleType === "drop" && dropSoldPrice != null && Number(dropSoldPrice) > 0 ? Math.round(Number(dropSoldPrice)) : null,
    chatId: chat ? chat.id : null,
    occurredAt: at,
    materialsSnapshot: materialsSnapshot.length ? materialsSnapshot.map((m) => ({ id: m.id, qty: m.qty })) : null,
  };
  // Склад розхідників продажу — кладемо в notes обох записів пари (простий JSON-рядок),
  // щоб було видно, які матеріали пішли на конкретну продажу.
  const materialsNote = materialsSnapshot.length
    ? ` | Розхідники: ${materialsSnapshot.map((m) => `${m.name} ×${m.qty} (${m.cost} ₴/шт)`).join(", ")}`
    : "";

  await prisma.$transaction([
    prisma.transaction.create({
      data: { ...base, type: "income", amount: sellTotal, description, notes: materialsNote || null },
    }),
    prisma.transaction.create({
      data: { ...base, type: "expense", amount: expenseTotal, description: `${description} — витрати (собівартість ${costTotal} ₴${materialsCostTotal ? ` + розхідники ${materialsCostTotal} ₴` : ""}${tax ? ` + податок ${tax} ₴ (${taxRate}%)` : ""})${materialsNote}`, notes: materialsNote || null },
    }),
    // Списуємо обрані матеріали зі складу — як при звичайній посилці (supplyDeduction)
    ...materialsSnapshot.map((m) =>
      prisma.supplyItem.update({ where: { id: m.id }, data: { stock: { decrement: m.qty } } })
    ),
    // І сам товар — ручний продаж це вже ЗАВЕРШЕНА, реальна подія (на відміну від замовлення
    // через Нову Пошту, де склад списується лише при статусі "delivered", бо до того посилку
    // ще можуть відмовити), тож списувати нема на що чекати. Пропускаємо лише товари з
    // Ринку (sourceListingId) — це не власний склад цього бізнесу, той самий виняток, що і
    // в services/novaposhta.js.
    ...(!product.sourceListingId
      ? [prisma.product.update({ where: { id: product.id }, data: { stock: { decrement: q } } })]
      : []),
  ]);

  return {
    status: 201,
    body: { ok: true, saleGroupId, profit, saleAmount: sellTotal, expenseTotal, costTotal, materialsCostTotal, tax, taxRate },
  };
}

// DELETE /api/transactions/:id
router.delete("/:id", async (req, res) => {
  const existing = await prisma.transaction.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
  });
  if (!existing) return res.status(404).json({ error: "Запис не знайдено" });

  // Якщо це половина ручного продажу (saleGroupId) — видаляємо ОБИДВА записи пари,
  // щоб не лишати «дохід без витрат» чи навпаки. Продаж списував зі складу і сам товар,
  // і розхідники (POST /sale вище) — видалення запису (напр. помилково створений) має
  // повернути те саме назад, інакше склад лишається тихо занижений назавжди.
  if (existing.saleGroupId) {
    const updates = [
      prisma.transaction.deleteMany({ where: { businessId: req.businessId, saleGroupId: existing.saleGroupId } }),
    ];
    if (existing.productId) {
      const product = await prisma.product.findFirst({ where: { id: existing.productId, businessId: req.businessId } });
      // sourceListingId — той самий виняток, що і при списанні (товар не власного складу).
      if (product && !product.sourceListingId) {
        updates.push(
          prisma.product.update({ where: { id: existing.productId }, data: { stock: { increment: existing.qty } } })
        );
      }
    }
    const snapshotMaterials = (existing.materialsSnapshot || []).filter((m) => m?.id && m?.qty);
    if (snapshotMaterials.length > 0) {
      // Матеріал могли вже прибрати зі списку між продажем і видаленням транзакції — звіряємо,
      // які реально ще існують, і відновлюємо лише їх (batch $transaction нижче все одно не
      // дозволяє "спробувати й пропустити" окремий запит, лише все-або-нічого).
      const stillExist = await prisma.supplyItem.findMany({
        where: { id: { in: snapshotMaterials.map((m) => m.id) }, businessId: req.businessId },
        select: { id: true },
      });
      const existingIds = new Set(stillExist.map((s) => s.id));
      for (const m of snapshotMaterials) {
        if (!existingIds.has(m.id)) continue;
        updates.push(prisma.supplyItem.update({ where: { id: m.id }, data: { stock: { increment: m.qty } } }));
      }
    }
    await prisma.$transaction(updates);
  } else {
    await prisma.transaction.delete({ where: { id: req.params.id } });
  }
  res.status(204).end();
});

// GET /api/transactions/export?period=day|week|month|all — .xlsx лише з ручних записів
// Фінансів за період, прямо з цієї вкладки (на відміну від GET /api/reports/export у
// Налаштуваннях, який вивантажує ВЕСЬ бізнес — замовлення+фінанси+статистику по місяцях).
router.get("/export", async (req, res) => {
  const period = req.query.period || "month";
  const transactions = await prisma.transaction.findMany({
    where: {
      businessId: req.businessId,
      ...(period === "all" ? {} : { occurredAt: { gte: periodStart(period) } }),
    },
    orderBy: { occurredAt: "desc" },
  });
  const rows = transactions.map((t) => ({
    Дата: t.occurredAt.toISOString().slice(0, 10),
    Тип: t.type === "income" ? "Дохід" : "Витрата",
    Сума: t.amount,
    Опис: t.description,
  }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), "Фінанси");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="finansy.xlsx"');
  res.send(buffer);
});

function taxPeriodStart(period, now = new Date()) {
  if (period === "year") return new Date(now.getFullYear(), 0, 1);
  if (period === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
  const q = Math.floor(now.getMonth() / 3);
  return new Date(now.getFullYear(), q * 3, 1); // квартал — за замовчуванням, ФОП декларують найчастіше поквартально
}

function taxPeriodLabel(period, start) {
  if (period === "year") return `${start.getFullYear()} рік`;
  if (period === "month") return `${String(start.getMonth() + 1).padStart(2, "0")}.${start.getFullYear()}`;
  return `${Math.floor(start.getMonth() / 3) + 1} квартал ${start.getFullYear()}`;
}

const TAX_AI_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "2-4 речення українською: коротке пояснення цифр декларації простими словами" },
    checklist: {
      type: "array",
      items: { type: "string" },
      description: "3-6 коротких пунктів — що власнику перевірити/зробити перед поданням у кабінет платника",
    },
  },
  required: ["summary", "checklist"],
  additionalProperties: false,
};

// GET /api/transactions/tax-declaration?period=quarter|month|year — рахує чернетку цифр
// декларації ФОП з РЕАЛЬНИХ даних CRM (виручка з Order + дохід з ручних Transaction) за
// ставками з Business.fop* (Налаштування), і просить AI коротко пояснити їх людською мовою.
// НЕ подає нічого нікуди — саме подання лишається за власником, у нього в кабінеті
// платника податків, бо безпечного офіційного API для цього немає.
router.get("/tax-declaration", async (req, res) => {
  const business = await prisma.business.findUnique({
    where: { id: req.businessId },
    select: {
      name: true, aiProvider: true, fopEnabled: true, fopGroup: true,
      fopFixedTaxMonthly: true, fopEsvMonthly: true, fopTaxRate: true,
    },
  });
  if (!business?.fopEnabled || !business.fopGroup) {
    return res.status(400).json({ error: "ФОП не увімкнено (або не вказано групу) в Налаштуваннях — спершу заповни це там" });
  }

  const period = ["month", "quarter", "year"].includes(req.query.period) ? req.query.period : "quarter";
  const start = taxPeriodStart(period);
  const monthsInPeriod = period === "year" ? 12 : period === "quarter" ? 3 : 1;

  const [orders, transactions] = await Promise.all([
    prisma.order.findMany({
      where: { businessId: req.businessId, resolvedAt: { gte: start }, status: { not: "refused" } },
      select: { amount: true },
    }),
    prisma.transaction.findMany({ where: { businessId: req.businessId, occurredAt: { gte: start } } }),
  ]);
  const ordersRevenue = orders.reduce((s, o) => s + o.amount, 0);
  const manualIncome = transactions.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const revenue = ordersRevenue + manualIncome; // "дохід ФОП" — усе, що фактично надійшло, а не чистий прибуток
  // Ручні продажі (saleGroupId) — теж замовлення: рахуємо їх кількість у звіті.
  const saleTxns = transactions.filter((t) => t.saleGroupId);
  const manualSalesCount = new Set(saleTxns.map((t) => t.saleGroupId)).size;

  const esvMonthly = business.fopEsvMonthly ?? FOP_ESV_DEFAULT;
  const esvTotal = Math.round(esvMonthly * monthsInPeriod);

  let unifiedTax = 0;
  if (business.fopGroup === "2") {
    const fixedMonthly = business.fopFixedTaxMonthly ?? FOP_GROUP2_DEFAULT_TAX;
    unifiedTax = Math.round(fixedMonthly * monthsInPeriod);
  } else {
    unifiedTax = Math.round(revenue * ((business.fopTaxRate ?? 5) / 100));
  }

  const totalTax = esvTotal + unifiedTax;
  const numbers = {
    period,
    periodLabel: taxPeriodLabel(period, start),
    fopGroup: business.fopGroup,
    revenue,
    ordersCount: orders.length + manualSalesCount,
    esvTotal,
    unifiedTax,
    totalTax,
  };

  let ai = { summary: "", checklist: [] };
  try {
    ai = await getStructuredCompletion({
      provider: business.aiProvider,
      businessId: req.businessId,
      system:
        "Ти допомагаєш власнику ФОП в Україні зрозуміти чернетку його податкової декларації, порахованої CRM з реальних " +
        "даних продажів. НІКОЛИ не вигадуй числа — використовуй лише ті, що дані в userContent. Пиши українською, просто, " +
        "без канцеляриту. Завжди нагадай, що це чернетка для звірки, а подання декларації і сплату робить сам власник " +
        "у кабінеті платника податків (ФОП не автоматизуємо, бо це офіційна дія перед державою).",
      userContent: JSON.stringify(numbers),
      schema: TAX_AI_SCHEMA,
      schemaName: "tax_declaration_draft",
      maxTokens: 700,
    });
  } catch (err) {
    console.error("tax-declaration AI summary failed:", err.message);
    ai = {
      summary: `Не вдалось згенерувати AI-пояснення (${err.message}), але цифри нижче пораховані коректно з даних CRM.`,
      checklist: [],
    };
  }

  res.json({ ...numbers, ...ai });
});

module.exports = router;
