const XLSX = require("xlsx");
const path = require("path");
const prisma = require("../lib/prisma");

function monthKey(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// Спільні дані для .xlsx і Google Sheets — три набори рядків: сирі замовлення, сирі
// фінансові записи, і статистика по місяцях (та сама формула прибутку, що й GET
// /api/orders/stats, але порахована для кожного місяця окремо). `since` (Date, необов'язково)
// обрізає історію знизу — для ручного завантаження за конкретний період; автоматичні
// режими (локальний файл/Google Sheets) завжди беруть усю історію (since не передається).
async function buildReportData(businessId, { since } = {}) {
  const [orders, transactions] = await Promise.all([
    prisma.order.findMany({
      where: { businessId, ...(since ? { createdAt: { gte: since } } : {}) },
      // select, не голий "product: true" — інакше Product.photo (Bytes?) тягнеться в кожен
      // рядок звіту (той самий фікс, що в routes/orders.js).
      include: { product: { select: { id: true, name: true, cost: true, dropPrice: true } }, chat: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.transaction.findMany({
      where: { businessId, ...(since ? { occurredAt: { gte: since } } : {}) },
      orderBy: { occurredAt: "asc" },
    }),
  ]);

  const ordersRows = orders.map((o) => ({
    Дата: o.createdAt.toISOString().slice(0, 10),
    Товар: o.product?.name || "",
    Клієнт: o.chat?.name || "",
    Сума: o.amount,
    Собівартість: o.product?.cost ?? "",
    ТТН: o.ttn || "",
    Статус: o.status,
    "Виплата дроперу": o.payoutAmount ?? "",
    "Витрати на доставку": o.deliveryFee || 0,
  }));

  const transactionsRows = transactions.map((t) => ({
    Дата: t.occurredAt.toISOString().slice(0, 10),
    Тип: t.type === "income" ? "Дохід" : "Витрата",
    Сума: t.amount,
    Опис: t.description,
  }));

  // Групуємо по місяцях за тією ж формулою, що й GET /api/orders/stats (routes/orders.js) —
  // revenue/cogs/деліверіКост/payoutCost/manualExpenses/manualIncome/netProfit/refusalRate.
  const monthly = new Map();
  const getMonth = (key) => {
    if (!monthly.has(key)) {
      monthly.set(key, {
        Місяць: key,
        Оборот: 0,
        Собівартість: 0,
        "Витрати на доставку": 0,
        "Виплати дроперам": 0,
        "Ручні витрати": 0,
        "Ручний дохід": 0,
        "Чистий прибуток": 0,
        Замовлень: 0,
        Відмов: 0,
      });
    }
    return monthly.get(key);
  };

  for (const o of orders) {
    const m = getMonth(monthKey(o.createdAt));
    m["Замовлень"] += 1;
    if (o.status === "refused") {
      m["Відмов"] += 1;
      m["Витрати на доставку"] += o.deliveryFee || 0;
    } else {
      m["Оборот"] += o.amount;
      m["Собівартість"] += o.product?.cost || 0;
      m["Виплати дроперам"] += o.payoutAmount || 0;
    }
  }
  for (const t of transactions) {
    const m = getMonth(monthKey(t.occurredAt));
    // Ручні продажі (saleGroupId) — це замовлення: дохід іде в оборот, витрати — у ручні,
    // кількість — у замовлення. Рахуємо пару лише один раз (по income-частині).
    if (t.saleGroupId) {
      if (t.type === "income") {
        m["Замовлень"] += 1;
        m["Оборот"] += t.amount;
      } else {
        m["Ручні витрати"] += t.amount;
      }
      continue;
    }
    if (t.type === "expense") m["Ручні витрати"] += t.amount;
    else m["Ручний дохід"] += t.amount;
  }
  const monthlyRows = [...monthly.values()]
    .sort((a, b) => a["Місяць"].localeCompare(b["Місяць"]))
    .map((m) => {
      const totalExpenses = m["Витрати на доставку"] + m["Виплати дроперам"] + m["Ручні витрати"];
      const netProfit = m["Оборот"] - m["Собівартість"] - totalExpenses + m["Ручний дохід"];
      const refusalRate = m["Замовлень"] ? (m["Відмов"] / m["Замовлень"]) * 100 : 0;
      return { ...m, "Чистий прибуток": netProfit, "% відмов": Number(refusalRate.toFixed(1)) };
    });

  return { monthlyRows, ordersRows, transactionsRows };
}

async function buildReportWorkbook(businessId, options) {
  const { monthlyRows, ordersRows, transactionsRows } = await buildReportData(businessId, options);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(monthlyRows), "Статистика по місяцях");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(ordersRows), "Замовлення");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(transactionsRows), "Фінанси");
  return workbook;
}

// Перезаписує повний звіт локальним файлом на диску (шлях обирає власник у Налаштуваннях
// через діалог вибору папки в desktop-застосунку). Регенерує ввесь файл наново щоразу —
// простіше й надійніше за дописування рядків (жодного ризику дублів/пропусків при збоях).
async function writeReportToDisk(businessId) {
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business || business.autoReportMode !== "local" || !business.autoReportPath) {
    return { skipped: true };
  }
  const workbook = await buildReportWorkbook(businessId);
  const filePath = path.join(business.autoReportPath, "wardrobe-crm-звіт.xlsx");
  XLSX.writeFile(workbook, filePath);
  return { written: true, filePath };
}

async function writeAllLocalReports() {
  const businesses = await prisma.business.findMany({
    where: { autoReportMode: "local", autoReportPath: { not: null } },
    select: { id: true },
  });
  let written = 0;
  for (const b of businesses) {
    try {
      await writeReportToDisk(b.id);
      written += 1;
    } catch (err) {
      console.error(`Auto-report write failed for business ${b.id}:`, err.message);
    }
  }
  return { written };
}

module.exports = { buildReportData, buildReportWorkbook, writeReportToDisk, writeAllLocalReports };
