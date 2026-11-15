const XLSX = require("xlsx");
const path = require("path");
const prisma = require("../lib/prisma");
const { getStructuredCompletion } = require("./aiProvider");

// Платформи, що можуть входити у звіт по лідах. Назви — канонічні source-значення Chat.source.
const PLATFORMS = ["instagram", "telegram", "prom", "olx"];
const PLATFORM_LABELS = {
  instagram: "Instagram",
  telegram: "Telegram",
  prom: "Prom",
  olx: "OLX",
};

// AI-аналіз коштує грошей і часу, тож він має сенс лише для АКТИВНИХ лідів — тих, хто
// реально зараз видимий у списку "Чати" (той самий фільтр, що й GET /api/chats:
// archived:false, blocked:false, листування за останні дні). Чати з усієї історії,
// які вже прибрані зі списку чи мовчали місяцями, не перевіряємо — інакше кожен прогін
// щоночі ганяв би AI по сотнях старих чатів (саме те, що власник попросив не робити).
// Кількість днів береться з періоду звіту (leadsReportDays), але не менше 7.

// Схема відповіді AI: булеве рішення + дослівна цитата-доказ (той самий evidence-gate
// підхід, що в aiInsights.js analyzeChat — модель не може просто "вирішити", що купівля
// була, без реальної фрази в переписці, інакше слабша модель штампує bought=true на всьому).
const BOUGHT_SCHEMA = {
  type: "object",
  properties: {
    bought: { type: "boolean" },
    evidence_quote: { type: ["string", "null"] },
  },
  required: ["bought", "evidence_quote"],
  additionalProperties: false,
};

const BOUGHT_SYSTEM =
  "Ти — аналітик продажів у CRM магазину навушників. Тобі дають переписку клієнта з " +
  "продавцем. Визнач, чи клієнт РЕАЛЬНО КУПИВ товар (оформив замовлення, оплатив, отримав " +
  "посилку, домовився про відправку і вона відбулась, надіслав гроші тощо).\n" +
  "bought=true ставиш ЛИШЕ якщо в переписці є ДОСЛІВНА фраза (в evidence_quote, символ у " +
  "символ, мовою оригіналу), яка сама по собі є прямим підтвердженням доконаної покупки: " +
  "\"оплатив\", \"переказав\", \"забрав\", \"отримав посилку\", \"оформив замовлення\", " +
  "\"відправте\", \"скиньте номер ТТН\" у відповідь на оформлення, підтвердження адреси/ФІП для " +
  "доставки тощо. Також вважай покупкою, якщо клієнт НАДІСЛАВ ДАНІ ДЛЯ ВІДПРАВКИ: ім'я та " +
  "прізвище, місто, номер відділення/поштомату Нової Пошти, номер телефону для доставки — " +
  "це означає, що угода відбулась (людина не дає адресу доставки, якщо нічого не купує). " +
  "Також вважай покупкою, якщо продавець ПІДТВЕРДИВ відправку і клієнт не " +
  "заперечив (\"відправив вам\", \"ТТН ...\", \"завтра прийде\") — це доконаний факт угоди.\n" +
  "bought=false, якщо: лише питання ціни/наявності, \"хочу купити\", \"подумаю\", обіцянки на " +
  "майбутнє (\"завтра оплачу\", \"ввечері напишу\"), торг, або взагалі немає згадки про " +
  "купівлю. Намір чи обіцянка — це НЕ покупка.\n" +
  "Якщо дослівної фрази-доказу в переписці немає — bought=false, evidence_quote=null. Не " +
  "перефразовуй і не вигадуй цитату.";

function normalizeForMatch(s) {
  return s
    .toLowerCase()
    .replace(/['ʼ`’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Чи чат вважається таким, що купив, БЕЗ залучення AI: у нього є замовлення, яке не
// відмінене (refused = клієнт відмовився/повернув — це не покупка). Статуси new/transit/
// delivered — угода відбулась (delivered — забрав, transit — в дорозі, new — оформлено).
function hasConfirmedOrder(orders) {
  return orders.some((o) => o.status !== "refused");
}

// Український номер телефону: +380XXXXXXXXX / 380XXXXXXXXX / 0XXXXXXXXX (з пробілами/дефісами).
const PHONE_RE = /(\+?3?8?0[\s\-]?\d{2}[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2})/;
// Згадка адреси доставки: відділення/поштомат/Нова пошта/місто/вулиця/адреса.
const ADDRESS_RE =
  /(відділенн|відділення|поштомат|нова\s*пошта|нової\s*пошти|м\.\s?[а-яіїєґa-z]|місто\s?[а-яіїєґa-z]|вул\.|улица|город\s?[а-яіїєґa-z]|адрес|адреса|№\s?\d)/i;

// Чи клієнт у цьому чаті лишив дані для відправки (ПІБ + місто/відділення + телефон).
// Це практично завжди означає покупку: людина не дає адресу доставки, якщо нічого не купує.
// Власник явно попросив: "якщо написав дані для відправки — це вже можна рахувати що купив".
function hasShippingDetails(chat) {
  // 1) Збережений отримувач при створенні ТТН — найнадійніший маркер.
  const rec = chat.savedRecipient;
  if (rec && (rec.phone || rec.cityName || rec.warehouseDescription)) {
    return true;
  }
  // 2) Евристика по переписці: телефон + згадка адреси доставки.
  if (!chat.messages || chat.messages.length === 0) {
    return false;
  }
  const clientText = chat.messages
    .filter((m) => m.direction === "in")
    .map((m) => m.text || "")
    .join("\n");
  if (!clientText.trim()) return false;
  return PHONE_RE.test(clientText) && ADDRESS_RE.test(clientText);
}

// Дата, коли клієнт РЕАЛЬНО купив: найраніше підтверджене замовлення (createdAt),
// або дата повідомлення, де він лишив дані для відправки (перше з телефоном).
// Повертає Date | null. Використовується для розбивки "купило" ПО ДНЯХ.
function boughtAtDate(chat) {
  const orders = chat.orders || [];
  const confirmed = orders
    .filter((o) => o.status !== "refused" && o.createdAt)
    .map((o) => new Date(o.createdAt));
  if (confirmed.length > 0) {
    return new Date(Math.min(...confirmed.map((d) => d.getTime())));
  }
  // Дані для відправки: шукаємо перше повідомлення клієнта, що містить телефон.
  const rec = chat.savedRecipient;
  if (rec && (rec.phone || rec.cityName || rec.warehouseDescription)) {
    // Точну дату не знаємо — беремо дату першого повідомлення чату (наближено).
    const first = chat.messages && chat.messages.length ? new Date(chat.messages[0].createdAt) : null;
    return first;
  }
  if (chat.messages && chat.messages.length) {
    for (const m of chat.messages) {
      if (m.direction === "in" && m.text && PHONE_RE.test(m.text)) {
        return new Date(m.createdAt);
      }
    }
  }
  return null;
}

// Дата першого повідомлення чату (Date | null).
function firstMessageDate(chat) {
  const first = chat.messages && chat.messages.length ? chat.messages[0].createdAt : null;
  return first ? new Date(first) : null;
}

const dayKeyOf = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fmtDay = (d) => `${d.getDate()}.${d.getMonth() + 1}`;

// Відбирає чати для AI-аналізу: активні (archived:false, blocked:false, листування за
// останні `days` днів — той самий фільтр, що й у списку "Чати"), без підтвердженого
// замовлення, без даних для відправки і з хоч якимись повідомленнями.
async function findChatsForAi(businessId, platforms, days = 7) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const chats = await prisma.chat.findMany({
    where: {
      businessId,
      source: { in: platforms },
      archived: false,
      blocked: false,
      lastMessageAt: { gte: since },
    },
    include: {
      messages: { orderBy: { createdAt: "asc" }, take: 20 },
      orders: { select: { status: true } },
    },
  });
  return chats.filter((c) => !hasConfirmedOrder(c.orders) && !hasShippingDetails(c) && c.messages.length > 0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Один AI-запит: чи купив клієнт у цьому чаті. Evidence-gate: bought приймаємо лише з
// дослівною цитатою в переписці (той самий захист від галюцинацій, що в aiInsights).
async function aiChatBought(chat, aiProvider) {
  const transcript = chat.messages
    .map((m) => `${m.direction === "in" ? "Клієнт" : "Продавець"}: ${m.text}`)
    .join("\n");
  if (!transcript.trim()) return false;
  const raw = await getStructuredCompletion({
    provider: aiProvider,
    businessId: chat.businessId,
    schema: BOUGHT_SCHEMA,
    schemaName: "chat_bought_check",
    maxTokens: 300,
    system: BOUGHT_SYSTEM,
    userContent: transcript,
  });
  const quote = raw.evidence_quote || "";
  const hasQuote = normalizeForMatch(transcript).includes(normalizeForMatch(quote));
  return Boolean(raw.bought) && hasQuote;
}

// Розраховує дані звіту по лідах за обраний період.
//
// ЛОГІКА (фінальна, узгоджена з власником):
//  - "Написало" за день = унікальні клієнти, що ЗВЕРТАЛИСЬ цього дня:
//      * чати, чиє перше повідомлення (messages[0].createdAt) — цього дня, АБО
//      * замовлення (Order.createdAt) цього дня — навіть якщо чат потім видалено,
//        людина ж звернулась, щоб купити.
//  - "Купило" за день = унікальні клієнти, що КУПИЛИ цього дня:
//      * замовлення (Order.createdAt, status != refused), включно з чатами, що
//        видалені після замовлення (Order зберігає chatId → source), АБО
//      * чат, де клієнт лишив дані для відправки (телефон+адреса / savedRecipient).
//  Завжди "купило" ≤ "написало" (хто купив — той звертався). AI НЕ використовується —
//  власник просив не тратити токени; покупка = замовлення або дані для відправки.
//
// Повертає { rows, dailyRows, wroteByPlatform, boughtByPlatform, aiCheckedChats: 0,
//            totalWrote, totalBought }.
async function buildLeadsReportData(businessId, { platforms, days } = {}) {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: {
      leadsReportPlatforms: true,
      leadsReportDays: true,
      leadsReportDailyMode: true,
    },
  });
  const selected =
    platforms && platforms.length > 0
      ? platforms
      : business?.leadsReportPlatforms?.length
      ? business.leadsReportPlatforms
      : PLATFORMS;
  const dailyMode = business?.leadsReportDailyMode || "combined";

  // Період: з параметра, інакше з налаштувань бізнесу, інакше 30 днів. 0 = вся історія.
  const periodDays =
    days !== undefined && days !== null ? days : business?.leadsReportDays ?? 30;
  const since = periodDays > 0 ? new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000) : null;

  // ── 1) ЗАМОВЛЕННЯ за період (джерело правди про покупки, чати можуть бути видалені) ──
  const orders = await prisma.order.findMany({
    where: {
      businessId,
      status: { not: "refused" },
      ...(since ? { createdAt: { gte: since } } : {}),
    },
    select: { id: true, createdAt: true, chatId: true, chat: { select: { source: true } } },
  });

  // ── 2) ЧАТИ обраних платформ (для "написало" по першому повідомленню + дані відправки) ──
  const chats = await prisma.chat.findMany({
    where: { businessId, source: { in: selected }, blocked: false },
    include: {
      messages: { orderBy: { createdAt: "asc" }, take: 20 },
    },
  });

  const wroteByPlatform = {};
  const boughtByPlatform = {};
  for (const p of selected) {
    wroteByPlatform[p] = 0;
    boughtByPlatform[p] = 0;
  }

  // daily: key "YYYY-MM-DD" -> { wroteSet:Set(chatId|orderId), boughtSet:Set(...), byPlatform:{} }
  const daily = new Map();
  const getDay = (dayKey) => {
    if (!daily.has(dayKey)) {
      daily.set(dayKey, { wroteSet: new Set(), boughtSet: new Set(), byPlatform: {} });
    }
    return daily.get(dayKey);
  };
  const bumpPlatform = (entry, source, field) => {
    entry.byPlatform[source] = entry.byPlatform[source] || { wrote: 0, bought: 0 };
    entry.byPlatform[source][field] += 1;
  };
  const inPeriod = (d) => !since || new Date(d) >= since;

  // ── 3) "Написало": чати, чиє ПЕРШЕ повідомлення в періоді ──
  for (const c of chats) {
    const first = firstMessageDate(c);
    if (!first || !inPeriod(first)) continue;
    const key = dayKeyOf(first);
    const entry = getDay(key);
    entry.wroteSet.add(`chat:${c.id}`);
    wroteByPlatform[c.source] = (wroteByPlatform[c.source] || 0) + 1;
    bumpPlatform(entry, c.source, "wrote");
  }

  // ── 4) "Купило": замовлення за період (дата = Order.createdAt, чат може бути видалений) ──
  for (const o of orders) {
    if (!inPeriod(o.createdAt)) continue;
    const key = dayKeyOf(new Date(o.createdAt));
    const entry = getDay(key);
    const source = o.chat?.source || "unknown";
    // Купівля зараховується
    entry.boughtSet.add(`order:${o.id}`);
    boughtByPlatform[source] = (boughtByPlatform[source] || 0) + 1;
    bumpPlatform(entry, source, "bought");
    // Хто купив — той звертався: якщо цей клієнт ще не в "написало" дня, додаємо.
    // Для чату з першим повідомленням в інший день — зараховуємо в день ЗАМОВЛЕННЯ,
    // щоб "написало" ніколи не було меншим за "купило".
    const clientKey = o.chatId ? `chat:${o.chatId}` : `order:${o.id}`;
    if (!entry.wroteSet.has(clientKey)) {
      entry.wroteSet.add(clientKey);
      wroteByPlatform[source] = (wroteByPlatform[source] || 0) + 1;
      bumpPlatform(entry, source, "wrote");
    }
  }

  // ── 5) "Купило" додатково: чати з даними для відправки БЕЗ замовлення ──
  // (клієнт лишив телефон+адресу — це теж покупка, власник так визначив)
  for (const c of chats) {
    if (hasConfirmedOrder(c.orders || [])) continue; // вже пораховано через замовлення
    if (!hasShippingDetails(c)) continue;
    const at = boughtAtDate(c);
    if (!at || !inPeriod(at)) continue;
    const key = dayKeyOf(at);
    const entry = getDay(key);
    entry.boughtSet.add(`chat:${c.id}`);
    boughtByPlatform[c.source] = (boughtByPlatform[c.source] || 0) + 1;
    bumpPlatform(entry, c.source, "bought");
    // І в "написало" дня (якщо ще не там)
    if (!entry.wroteSet.has(`chat:${c.id}`)) {
      entry.wroteSet.add(`chat:${c.id}`);
      wroteByPlatform[c.source] = (wroteByPlatform[c.source] || 0) + 1;
      bumpPlatform(entry, c.source, "wrote");
    }
  }

  // ── 6) Рядки по платформах + розбивка по днях ──
  const rows = selected.map((p) => ({
    Платформа: PLATFORM_LABELS[p] || p,
    Написало: wroteByPlatform[p] || 0,
    "Із них купило": boughtByPlatform[p] || 0,
  }));

  const totalWrote = rows.reduce((s, r) => s + r["Написало"], 0);
  const totalBought = rows.reduce((s, r) => s + r["Із них купило"], 0);
  rows.push({ Платформа: "Разом", Написало: totalWrote, "Із них купило": totalBought });

  // dailyRows: всі дні періоду (навіть з нулями). combined — Написало/Купило разом;
  // perPlatform — колонки на кожну платформу.
  const dailyRows = buildDailyRows(daily, selected, dailyMode, periodDays);

  return {
    rows,
    dailyRows,
    wroteByPlatform,
    boughtByPlatform,
    aiCheckedChats: 0,
    totalWrote,
    totalBought,
  };
}

// Будує список рядків "По днях": кожен день періоду з нулями. Режим combined:
// [{ Дата, Написало, "Із них купило" }]; perPlatform: [{ Дата, "Instagram написало",
// "Instagram купило", "Telegram написало", ... }].
// daily: Map<dayKey, { wroteSet, boughtSet, byPlatform: {source: {wrote, bought}} }>
function buildDailyRows(daily, selected, mode, periodDays) {
  // Діапазон днів: від початку періоду (або найранішого дня) до сьогодні
  let start;
  if (periodDays > 0) {
    start = new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000);
  } else {
    const keys = Array.from(daily.keys()).sort();
    start = keys.length ? new Date(keys[0]) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  }
  start.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const rows = [];
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const key = dayKeyOf(d);
    const e = daily.get(key);
    const wroteCount = e ? e.wroteSet.size : 0;
    const boughtCount = e ? e.boughtSet.size : 0;
    if (mode === "perPlatform") {
      const row = { Дата: fmtDay(d) };
      for (const p of selected) {
        const pe = e?.byPlatform?.[p];
        row[`${PLATFORM_LABELS[p] || p} написало`] = pe?.wrote || 0;
        row[`${PLATFORM_LABELS[p] || p} купило`] = pe?.bought || 0;
      }
      // Замовлення з видаленим чатом (source "unknown") — окрема колонка, щоб не губити
      if (e?.byPlatform?.unknown) {
        row["Без платформи написало"] = e.byPlatform.unknown.wrote || 0;
        row["Без платформи купило"] = e.byPlatform.unknown.bought || 0;
      }
      rows.push(row);
    } else {
      rows.push({ Дата: fmtDay(d), Написало: wroteCount, "Із них купило": boughtCount });
    }
  }
  return rows;
}

// .xlsx-workbook: ОДИН лист "Ліди" — тільки розбивка ПО ДНЯХ (юзер і так знає, яку платформу
// обрав, тож верхня підтаблиця "По платформах" зайва). Внизу рядок "Разом" з сумами.
function buildLeadsWorkbook(data) {
  const headers = data.dailyRows && data.dailyRows.length > 0 ? Object.keys(data.dailyRows[0]) : ["Дата", "Написало", "Із них купило"];
  const aoa = [
    ["По днях", ...headers.slice(1).map(() => "")].slice(0, headers.length),
    headers,
    ...(data.dailyRows || []).map((r) => headers.map((h) => r[h] ?? "")),
    ["", "", ""],
    // Підсумок: суми по стовпцях (для combined — Написало/Купило; для perPlatform — по платформах)
    ["Разом", ...headers.slice(1).map((h) => (data.dailyRows || []).reduce((s, r) => s + (Number(r[h]) || 0), 0))],
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = headers.map((h) => ({ wch: Math.max(12, (h || "").length + 2) }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, ws, "Ліди");
  return workbook;
}

// Перезаписує локальний .xlsx на диску (шлях обирає власник у Налаштуваннях через діалог
// вибору папки в desktop-застосунку) — той самий підхід, що writeReportToDisk.
// За замовчуванням — один файл "wardrobe-crm-ліди.xlsx" з усіма платформами рядками.
// Якщо business.leadsReportPerPlatform — окремий файл на кожну обрану платформу
// ("wardrobe-crm-ліди-instagram.xlsx", "-telegram.xlsx" тощо) у ту саму папку.
async function writeLeadsReportToDisk(businessId) {
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (
    !business ||
    !business.leadsReportEnabled ||
    business.leadsReportMode !== "local" ||
    !business.leadsReportPath
  ) {
    return { skipped: true };
  }
  const platforms = business.leadsReportPlatforms?.length ? business.leadsReportPlatforms : PLATFORMS;

  if (business.leadsReportPerPlatform) {
    let writtenFiles = [];
    let aiChecked = 0;
    for (const p of platforms) {
      const data = await buildLeadsReportData(businessId, { platforms: [p] });
      const workbook = buildLeadsWorkbook(data);
      const filePath = path.join(business.leadsReportPath, `wardrobe-crm-ліди-${p}.xlsx`);
      XLSX.writeFile(workbook, filePath);
      writtenFiles.push(filePath);
      aiChecked += data.aiCheckedChats;
    }
    return { written: true, files: writtenFiles, aiCheckedChats: aiChecked };
  }

  const data = await buildLeadsReportData(businessId);
  const workbook = buildLeadsWorkbook(data);
  const filePath = path.join(business.leadsReportPath, "wardrobe-crm-ліди.xlsx");
  XLSX.writeFile(workbook, filePath);
  return { written: true, filePath, aiCheckedChats: data.aiCheckedChats };
}

async function writeAllLocalLeadsReports() {
  const businesses = await prisma.business.findMany({
    where: { leadsReportEnabled: true, leadsReportMode: "local", leadsReportPath: { not: null } },
    select: { id: true },
  });
  let written = 0;
  let aiChecked = 0;
  for (const b of businesses) {
    try {
      const result = await writeLeadsReportToDisk(b.id);
      if (result.written) {
        written += 1;
        aiChecked += result.aiCheckedChats || 0;
      }
    } catch (err) {
      console.error(`Leads report local write failed for business ${b.id}:`, err.message);
    }
  }
  return { written, aiCheckedChats: aiChecked };
}

module.exports = {
  PLATFORMS,
  PLATFORM_LABELS,
  aiChatBought,
  buildLeadsReportData,
  buildLeadsWorkbook,
  writeLeadsReportToDisk,
  writeAllLocalLeadsReports,
  // Експортовано для routes/adsaiRead.js (2026-08-27, атрибуція по оголошенню) — те саме
  // визначення "купив", що вже рахує звіт по лідах вище, а не друга паралельна правда.
  hasConfirmedOrder,
  hasShippingDetails,
};
