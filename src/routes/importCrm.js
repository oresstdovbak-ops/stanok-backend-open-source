const crypto = require("crypto");
const asyncRouter = require("../lib/asyncRouter");
const multer = require("multer");
const XLSX = require("xlsx");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { normalizePhone } = require("../lib/phone");
const { logActivity } = require("../lib/activityLog");
const { fetchKeyCrmRows, fetchSalesDriveRows } = require("../services/crmMigration");

// Імпорт даних з ІНШИХ CRM (Налаштування → "Імпорт з інших CRM") — власник, що переходить з
// KeyCRM/Bitrix24/amoCRM/будь-чого іншого, експортує звідти Excel/CSV і завантажує тут. У цій
// CRM немає окремої моделі "Клієнт" — клієнти є Chat-записами (Instagram/Telegram-переписка),
// тож імпортовані клієнти стають Chat із source:"imported" (свій SOURCE_META на фронті), без
// реальної переписки. Товари імпортуються існуючим POST /api/products/import (routes/products.js)
// — тут дублювати не треба, фронт лише лінкує туди.

const router = asyncRouter();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// .csv читаємо як UTF-8 текст напряму — інакше xlsx губить кирилицю без BOM (той самий
// прийом, що products.js POST /import).
function parseFile(file) {
  const isCsv = file.originalname?.toLowerCase().endsWith(".csv");
  // CSV: raw:true — інакше SheetJS сам "вгадує" тип комірки з тексту і для дат типу
  // "05.01.2026" застосовує американський порядок місяць.день, підмінюючи 5 січня на
  // 1 травня БЕЗ жодної помилки (перевірено живим імпортом при розробці — саме так і
  // сталось). raw:true лишає все текстом, і власний parseDate() нижче коректно розбирає
  // укр. дд.мм.рррр. Для .xlsx цього не робимо: там дата — вже готове число з календаря
  // Excel (сам користувач вводив через дейтпікер), а не вгадування з рядка, підміни немає.
  const workbook = isCsv
    ? XLSX.read(file.buffer.toString("utf8"), { type: "string", raw: true })
    : XLSX.read(file.buffer, { type: "buffer" });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { defval: null });
}

// Розпізнає колонку незалежно від точної назви заголовка — синоніми охоплюють укр/рос/англ,
// бо різні CRM (KeyCRM, Bitrix24, amoCRM, SalesDrive...) підписують колонки по-різному.
function makeFinder(row) {
  const keys = Object.keys(row);
  return (...aliases) => {
    const key = keys.find((k) => aliases.includes(String(k).trim().toLowerCase()));
    const val = key !== undefined ? row[key] : undefined;
    return val === null || val === undefined ? undefined : val;
  };
}

function normalizeClientRow(row) {
  const find = makeFinder(row);
  return {
    name: find("ім'я", "імя", "имя", "клієнт", "клиент", "name", "customer", "фіо", "фио", "піб", "контакт", "contact", "full name"),
    phone: find("телефон", "номер телефону", "моб. телефон", "мобільний", "phone", "mobile", "номер"),
    city: find("місто", "город", "city"),
  };
}

function normalizeOrderRow(row) {
  const find = makeFinder(row);
  return {
    name: find("ім'я", "імя", "имя", "клієнт", "клиент", "name", "customer", "фіо", "фио", "піб", "контакт", "contact", "full name"),
    phone: find("телефон", "номер телефону", "моб. телефон", "мобільний", "phone", "mobile", "номер"),
    city: find("місто", "город", "city"),
    product: find("товар", "продукт", "найменування", "наименование", "product", "item", "модель"),
    qty: find("кількість", "кол-во", "количество", "qty", "quantity"),
    amount: find("сума", "сумма", "amount", "total", "вартість", "стоимость", "ціна", "price"),
    ttn: find("ттн", "накладна", "накладная", "tracking", "трек", "tracking number"),
    status: find("статус", "status"),
    date: find("дата", "date", "дата замовлення", "дата заказа"),
  };
}

const STATUS_ALIASES = {
  transit: ["в дорозі", "в пути", "transit", "відправлено", "отправлено", "shipped", "delivery"],
  delivered: ["доставлено", "виконано", "получено", "отримано", "delivered", "completed", "done", "оплачено", "paid", "успішно", "успешно"],
  refused: ["відмова", "отказ", "повернення", "возврат", "refused", "cancelled", "canceled", "скасовано", "відмінено"],
};
function normalizeStatus(raw) {
  if (!raw) return "new";
  const s = String(raw).trim().toLowerCase();
  for (const [status, aliases] of Object.entries(STATUS_ALIASES)) {
    if (aliases.includes(s)) return status;
  }
  return "new"; // "нове"/"новий"/"new"/будь-що нерозпізнане — безпечний дефолт
}

// Гнучкий парсинг дати рядка — джерела різні: Date-об'єкт (коли xlsx сам розпізнав комірку
// як дату), Excel serial number (число днів від 1899-12-30), рядок "дд.мм.рррр" (типовий
// укр. формат) або ISO-рядок. Невдалий парсинг — null, не помилка: дата опційна.
function parseDate(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number") {
    const d = new Date(Math.round((raw - 25569) * 86400 * 1000));
    return isNaN(d.getTime()) ? null : d;
  }
  const s = String(raw).trim();
  const dmy = s.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})/);
  if (dmy) {
    const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Спільна для /clients і /orders: знаходить чат-клієнта за нормалізованим телефоном
// (businessId+phone, будь-яке джерело — не дублюємо клієнта, що вже писав в Instagram/Telegram,
// просто тому, що імпорт бачить лише телефон), або створює новий Chat з source:"imported".
async function findOrCreateChatForClient(businessId, { name, phone, city }) {
  const normPhone = normalizePhone(phone);
  if (normPhone) {
    const existing = await prisma.chat.findFirst({ where: { businessId, phone: normPhone } });
    if (existing) return { chat: existing, created: false };
  }
  const trimmedName = name ? String(name).trim() : "";
  const chat = await prisma.chat.create({
    data: {
      businessId,
      source: "imported",
      externalId: `imported-${crypto.randomUUID()}`,
      name: trimmedName || normPhone || "Імпортований клієнт",
      phone: normPhone,
      tag: "Нове",
      category: "client",
      // GET /api/chats (Чати) показує лише чати з lastMessageAt за останні N днів (дефолт 7) —
      // без цього поля імпортований клієнт існував би в базі, але НІКОЛИ не з'явився б у
      // списку чатів (Prisma gte-фільтр виключає null). Перевірено живим запитом при розробці.
      lastMessageAt: new Date(),
      ...(city ? { savedRecipient: { cityName: String(city).trim() } } : {}),
    },
  });
  return { chat, created: true };
}

// Спільна обробка вже НОРМАЛІЗОВАНИХ рядків клієнтів (name/phone/city) — і для файлового
// імпорту (після normalizeClientRow, де назви колонок ще треба вгадати), і для прямого
// API-підключення (keyCRM/SalesDrive нижче, де поля вже відомі напряму зі схеми того API).
async function importClientRows(businessId, rows) {
  let created = 0;
  let skipped = 0;
  const errors = [];

  for (const raw of rows) {
    const { name, phone, city } = raw;
    if (!name && !phone) {
      errors.push({ row: raw, reason: "Немає ані імені, ані телефону" });
      continue;
    }
    const normPhone = normalizePhone(phone);
    if (normPhone) {
      const existing = await prisma.chat.findFirst({ where: { businessId, phone: normPhone } });
      if (existing) {
        skipped += 1;
        continue;
      }
    }
    await findOrCreateChatForClient(businessId, { name, phone, city });
    created += 1;
  }

  return { created, skipped, errors };
}

// Спільна обробка вже НОРМАЛІЗОВАНИХ рядків замовлень — той самий принцип, що importClientRows
// вище. Товар шукається за назвою (businessId+name); якщо не знайдено — створюється новим
// (cost:0, бо собівартість — внутрішні дані цього бізнесу, яких у чужому джерелі нема, власник
// повинен звірити її вручну після імпорту, звідси productsCreated у відповіді).
async function importOrderRows(businessId, rows) {
  let created = 0;
  let skipped = 0;
  let productsCreated = 0;
  const errors = [];

  for (const raw of rows) {
    const { name, phone, city, product, qty, amount, ttn, status, date } = raw;
    const productName = product ? String(product).trim() : "";
    const amountNum = amount !== undefined && amount !== null && amount !== "" ? Number(amount) : NaN;
    // amountNum <= 0 — не лише "порожньо/не число" (те вже ловить isNaN): чуже джерело цілком
    // може містити сміттєвий чи від'ємний рядок ("-150", підсумковий рядок таблиці тощо). Без
    // цієї перевірки такий рядок тихо ліг би в Order.amount від'ємним чи нульовим числом і
    // зіпсував би "Оборот"/"Прибуток" в Огляді без жодного сліду в UI.
    if (!productName || Number.isNaN(amountNum) || amountNum <= 0) {
      errors.push({ row: raw, reason: "Немає товару або коректної суми" });
      continue;
    }

    // ttn @unique на Order (глобально, як і скрізь у застосунку — номер ТТН від Нової Пошти
    // унікальний у реальному світі) — якщо накладна вже є в CRM, цей рядок майже напевно той
    // самий заказ з ПЕРЕТИНУ періодів двох імпортів (типовий сценарій: власник вивантажив
    // "останні 3 місяці", а пізніше — "останні 6 місяців", чи повторно запустив API-імпорт
    // за той самий період). Пропускаємо, а не дублюємо оборот/прибуток другим записом.
    const ttnValue = ttn ? String(ttn).trim() : null;
    if (ttnValue) {
      const existingTtn = await prisma.order.findUnique({ where: { ttn: ttnValue } });
      if (existingTtn) {
        skipped += 1;
        continue;
      }
    }

    let productRecord = await prisma.product.findFirst({ where: { businessId, name: productName } });
    if (!productRecord) {
      productRecord = await prisma.product.create({
        data: { businessId, name: productName, price: Math.round(amountNum), cost: 0 },
      });
      productsCreated += 1;
    }

    let chatId = null;
    if (phone || name) {
      const { chat } = await findOrCreateChatForClient(businessId, { name, phone, city });
      chatId = chat.id;
    }

    const parsedDate = parseDate(date);
    const orderStatus = normalizeStatus(status);
    // resolvedAt — САМЕ те поле, за яким рахується оборот/прибуток у "Огляді" (не createdAt,
    // див. коментар у prisma/schema.prisma при Order.resolvedAt) — без нього імпортовані
    // delivered/refused замовлення ніколи не потрапили б у фінансову статистику.
    const resolvedAt = orderStatus === "delivered" || orderStatus === "refused" ? parsedDate || new Date() : null;

    // Резервний дедуп для рядків БЕЗ ттн (типово — new/transit замовлення, ще без накладної) —
    // без нього повторний імпорт того самого джерела (чи періоду, що перетинається) мовчки
    // дублював би оборот. Навмисно вимагає parsedDate: без дати той самий клієнт, що двічі
    // купив той самий товар за ту саму суму (звичайна повторна покупка), false-positive
    // "дублем" і друга реальна покупка мовчки загубилась би — з датою ризик набагато нижчий
    // (два РІЗНІ замовлення з тим самим товаром/сумою в ту саму хвилину малоймовірні).
    if (!ttnValue && chatId && parsedDate) {
      const possibleDup = await prisma.order.findFirst({
        where: {
          businessId,
          productId: productRecord.id,
          chatId,
          amount: Math.round(amountNum),
          createdAt: { gte: new Date(parsedDate.getTime() - 60000), lt: new Date(parsedDate.getTime() + 60000) },
        },
      });
      if (possibleDup) {
        skipped += 1;
        continue;
      }
    }

    await prisma.order.create({
      data: {
        businessId,
        productId: productRecord.id,
        qty: Math.max(1, Number(qty) || 1),
        chatId,
        city: city ? String(city).trim() : null,
        amount: Math.round(amountNum),
        ttn: ttnValue,
        status: orderStatus,
        ...(resolvedAt ? { resolvedAt } : {}),
        ...(parsedDate ? { createdAt: parsedDate } : {}),
        externalSource: "crm_import",
      },
    });
    created += 1;
  }

  return { created, skipped, productsCreated, errors };
}

router.use(requireAuth);

// POST /api/import/clients — завантаження файлу .xlsx/.csv (multipart/form-data, поле "file")
// з КЛІЄНТАМИ з іншої CRM. Дублі (за телефоном) не створюються — рахуються як skipped.
router.post("/clients", requirePermission("chats"), upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Файл не додано (поле 'file')" });

  let rows;
  try {
    rows = parseFile(req.file);
  } catch (err) {
    return res.status(400).json({ error: "Не вдалось прочитати файл: " + err.message });
  }

  const result = await importClientRows(req.businessId, rows.map(normalizeClientRow));
  await logActivity(req, "crm_import.clients", { fileName: req.file.originalname, ...result, errors: result.errors.length });
  res.json(result);
});

// POST /api/import/orders — завантаження файлу .xlsx/.csv із ЗАМОВЛЕННЯМИ з іншої CRM.
router.post("/orders", requirePermission("chats"), upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Файл не додано (поле 'file')" });

  let rows;
  try {
    rows = parseFile(req.file);
  } catch (err) {
    return res.status(400).json({ error: "Не вдалось прочитати файл: " + err.message });
  }

  const result = await importOrderRows(req.businessId, rows.map(normalizeOrderRow));
  await logActivity(req, "crm_import.orders", { fileName: req.file.originalname, ...result, errors: result.errors.length });
  res.json(result);
});

// POST /api/import/keycrm — { apiKey } — тягне клієнтів+замовлення НАПРЯМУ з API keyCRM
// (services/crmMigration.js) і одразу імпортує. Ключ НЕ зберігається в базі — використовується
// лише для цього одного запуску, як і файл вище (це разова міграція, не постійна інтеграція
// з окремим Integration-рядком/кнопкою "відключити" — на відміну від Prom/OLX).
router.post("/keycrm", requirePermission("chats"), async (req, res) => {
  const apiKey = String(req.body?.apiKey || "").trim();
  if (!apiKey) return res.status(400).json({ error: "Вкажи API-ключ keyCRM" });

  let rows;
  try {
    rows = await fetchKeyCrmRows(apiKey);
  } catch (err) {
    if (err.response?.status === 401) return res.status(400).json({ error: "keyCRM не прийняв цей API-ключ — перевір, чи скопійовано правильно" });
    const detail = err.response?.data?.message || err.message;
    return res.status(502).json({ error: `Не вдалось звʼязатись з keyCRM: ${detail}` });
  }

  const clientsResult = await importClientRows(req.businessId, rows.clients);
  const ordersResult = await importOrderRows(req.businessId, rows.orders);
  await logActivity(req, "crm_import.clients", { source: "keycrm_api", ...clientsResult, errors: clientsResult.errors.length });
  await logActivity(req, "crm_import.orders", { source: "keycrm_api", ...ordersResult, errors: ordersResult.errors.length });
  res.json({ clients: clientsResult, orders: ordersResult });
});

// POST /api/import/salesdrive — { apiKey, domain } — той самий принцип, що keycrm вище, лише
// SalesDrive додатково вимагає піддомен акаунта (немає спільного API-хоста).
router.post("/salesdrive", requirePermission("chats"), async (req, res) => {
  const apiKey = String(req.body?.apiKey || "").trim();
  const domain = String(req.body?.domain || "").trim();
  if (!apiKey || !domain) return res.status(400).json({ error: "Вкажи і API-ключ, і піддомен акаунта SalesDrive" });

  let rows;
  try {
    rows = await fetchSalesDriveRows(apiKey, domain);
  } catch (err) {
    // Помилка формату домену (SALESDRIVE_HOST_RE у crmMigration.js) — не axios-помилка, у неї
    // нема err.response, тож перевіряємо окремо і показуємо як є, без зайвого "не вдалось звʼязатись".
    if (!err.response) return res.status(400).json({ error: err.message });
    if (err.response.status === 401 || err.response.status === 403) {
      return res.status(400).json({ error: "SalesDrive не прийняв цей API-ключ — перевір ключ і права доступу («Заявки — читання»)" });
    }
    const detail = err.response.data?.message || err.message;
    return res.status(502).json({ error: `Не вдалось звʼязатись з SalesDrive: ${detail}` });
  }

  const ordersResult = await importOrderRows(req.businessId, rows.orders);
  await logActivity(req, "crm_import.orders", { source: "salesdrive_api", ...ordersResult, errors: ordersResult.errors.length });
  res.json({ orders: ordersResult });
});

module.exports = router;
