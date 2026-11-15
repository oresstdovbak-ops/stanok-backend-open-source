const asyncRouter = require("../lib/asyncRouter");
const multer = require("multer");
const XLSX = require("xlsx");
const axios = require("axios");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { adjustStock } = require("../services/aiInsights");
const { buildYmlFeed } = require("../services/prom");
const { pushStock, STOCK_SYNC_SUPPORTED_TYPES } = require("../services/stockPush");
const { buildImportPlan, applyImportPlan, compareStock, aiMatchProducts, linkProductsByArticle } = require("../services/catalogSync");
const { gatherImportCandidates, importFromLink, normalizeName } = require("../services/platformImport");
const { logActivity } = require("../lib/activityLog");
const { syncListingActiveForStock } = require("../lib/marketplaceListingSync");
const { markActivationOnce } = require("../lib/adConversions");
const { nonNegativeInt } = require("../lib/requestGuards");

const router = asyncRouter();
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

// GET /api/products/prom-feed/:businessId?token=... — публічний (без JWT) YML-фід каталогу,
// який сам Prom періодично вичитує після POST /products/import_url (services/prom.js). Токен —
// не businessId-секрет власника, а окремий feedToken, згенерований при підключенні Prom
// (routes/integrations.js), щоб знання самого businessId не давало доступу до чужого каталогу.
router.get("/prom-feed/:businessId", async (req, res) => {
  const { businessId } = req.params;
  // Мультиакаунт: businessId може мати кілька Prom-магазинів, кожен зі своїм feedToken —
  // шукаємо серед УСІХ, а не лише accountKey "default" (яким токен раніше й обмежувався).
  const integrations = await prisma.integration.findMany({ where: { businessId, type: "prom" } });
  const integration = integrations.find((i) => i.credentials?.feedToken === req.query.token);
  if (!integration) {
    return res.status(403).send("Forbidden");
  }
  const [business, products] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId } }),
    // isPlaceholder:false — "Невизначений товар" (lib/placeholderProduct.js) НІКОЛИ не йде в
    // цей фід. Prom сам періодично вичитує це посилання й СТВОРЮЄ будь-який новий offer id як
    // реальний товар на кабінеті клієнта — заглушка там була б видимим "сміттєвим" товаром.
    prisma.product.findMany({ where: { businessId, sourceListingId: null, isPlaceholder: false } }),
  ]);
  res.type("application/xml").send(buildYmlFeed(business, products));
});

router.use(requireAuth);
// GET (список товарів) навмисно НЕ обмежений дозволом "products" — його потребують і
// Чати (вибір товару при оформленні замовлення), і Нова Пошта (форма створення ТТН),
// тож будь-який активний менеджер бачить список, а редагувати/додавати/видаляти може
// лише той, кому явно увімкнено дозвіл "Товари".

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
// Окремий (менший) multer-інстанс для фото товару — 4MB достатньо для довідкового фото
// (не оригінал для друку), не варто ділити ліміт з імпортом xlsx/csv вище.
const uploadPhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } });

// Розпізнає назву/ціну/собівартість незалежно від точної назви колонки в файлі
function normalizeRow(row) {
  const keys = Object.keys(row);
  const find = (...aliases) => {
    const key = keys.find((k) => aliases.includes(String(k).trim().toLowerCase()));
    return key !== undefined ? row[key] : undefined;
  };
  return {
    name: find("назва", "name", "модель", "товар", "product"),
    price: find("ціна", "price", "ціна продажу", "sale price"),
    cost: find("собівартість", "cost", "закупівельна ціна", "purchase price"),
    stock: find("залишок", "кількість", "склад", "stock", "quantity", "qty"),
  };
}

// Створює або оновлює товари з масиву розпарсених рядків. Товар з тою ж назвою — оновлюється.
async function importRows(businessId, rows) {
  let created = 0;
  let updated = 0;
  const errors = [];

  for (const raw of rows) {
    const { name, price, cost, stock } = normalizeRow(raw);
    if (!name || price == null || cost == null) {
      errors.push({ row: raw, reason: "Відсутнє поле назва/ціна/собівартість" });
      continue;
    }
    const stockData = stock != null && stock !== "" ? { stock: Number(stock) } : {};
    const existing = await prisma.product.findFirst({ where: { businessId, name: String(name) } });
    if (existing) {
      await prisma.product.update({
        where: { id: existing.id },
        data: { price: Number(price), cost: Number(cost), ...stockData },
      });
      updated += 1;
    } else {
      await prisma.product.create({
        data: { businessId, name: String(name), price: Number(price), cost: Number(cost), ...stockData },
      });
      created += 1;
    }
  }

  return { created, updated, errors };
}

// GET /api/products — список товарів із розрахованою маржею. Для товарів, узятих на
// дроп із Ринку (sourceListingId), "на складі" — не власне поле stock, а жива наявність
// з лістингу постачальника (MarketplaceListing.qtyAvailable): дропер не керує реальним
// складом, тож і не повинен вводити цю цифру вручну — вона завжди має відображати те,
// скільки постачальник насправді ще має.
router.get("/", async (req, res) => {
  const products = await prisma.product.findMany({
    where: { businessId: req.businessId },
    // select замість include: явно перелічуємо скалярні поля, щоб мати можливість
    // навмисно НЕ включати важкі байти photo — лише photoMimeType, з якого нижче
    // рахуємо прапорець hasPhoto. Сам файл фото віддається окремо, GET /:id/photo.
    select: {
      id: true,
      businessId: true,
      name: true,
      price: true,
      cost: true,
      dropPrice: true,
      wholesaleTiers: true,
      stock: true,
      supplierName: true,
      article: true,
      isPlaceholder: true,
      createdAt: true,
      sourceListingId: true,
      externalIds: true,
      photoMimeType: true,
      sourceListing: { select: { qtyAvailable: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const withMargin = products.map(({ sourceListing, photoMimeType, ...p }) => ({
    ...p,
    stock: sourceListing ? sourceListing.qtyAvailable : p.stock,
    stockFromListing: !!sourceListing,
    hasPhoto: !!photoMimeType,
    profit: p.price - p.cost,
    marginPct: p.price ? Math.round(((p.price - p.cost) / p.price) * 100) : 0,
  }));
  res.json(withMargin);
});

// GET /api/products/reorder-analysis — не "скільки на складі" сухо, а швидкість продажу за
// налаштоване вікно (Business.reorderWindowDays, власник обирає сам при вмиканні) + скільки
// днів лишилось до нуля з урахуванням лід-тайму постачальника (Business.reorderLeadDays,
// за замовчуванням 14 — "доставка з Китаю ~2 тижні"). "Продавець" — або РЕАЛЬНИЙ постачальник,
// вписаний вручну в товар (Product.supplierName, напр. конкретний завод у Китаї), або, якщо
// товар узятий на дроп із Ринку (sourceListingId), інший бізнес-CRM, у якого його взято.
// Самопідлаштування: якщо продажі за останні кілька днів пришвидшились відносно всього вікна,
// орієнтуємось на ШВИДШУ (свіжішу) швидкість — щоб не проґавити раптовий сплеск попиту,
// розмитий довгим середнім.
// ПРИМІТКА: рахує лише qty з ГОЛОВНОЇ позиції замовлення (Order.productId/qty) — товари,
// додані як extraItems (друга+ позиція в тій самій накладній), у швидкість продажу поки не
// потрапляють, бо там немає прямого зв'язку productId для join.
router.get("/reorder-analysis", async (req, res) => {
  const business = await prisma.business.findUnique({
    where: { id: req.businessId },
    select: { reorderAnalysisEnabled: true, reorderLeadDays: true, reorderWindowDays: true },
  });
  if (!business?.reorderAnalysisEnabled) {
    return res.status(400).json({ error: "Аналіз перезамовлення вимкнено в Налаштуваннях" });
  }

  const leadDays = business.reorderLeadDays || 14;
  const windowDays = business.reorderWindowDays || 30;
  // "Свіже" вікно для виявлення прискорення — чверть основного, але не менше 3 і не більше 10
  // днів (на 30-денному вікні це 7-8 днів, розумний баланс шуму й чутливості).
  const recentDays = Math.min(10, Math.max(3, Math.round(windowDays / 4)));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const recentSince = new Date(Date.now() - recentDays * 24 * 60 * 60 * 1000);

  const products = await prisma.product.findMany({
    where: { businessId: req.businessId },
    include: {
      sourceListing: { select: { qtyAvailable: true, business: { select: { id: true, name: true } } } },
      orders: { where: { createdAt: { gte: since }, status: { not: "refused" } }, select: { qty: true, createdAt: true } },
    },
  });

  const items = products
    .map((p) => {
      const soldTotal = p.orders.reduce((s, o) => s + (o.qty || 1), 0);
      const soldRecent = p.orders
        .filter((o) => o.createdAt >= recentSince)
        .reduce((s, o) => s + (o.qty || 1), 0);

      const overallRate = soldTotal / windowDays;
      const recentRate = soldRecent / recentDays;
      // Орієнтуємось на ШВИДШУ з двох — щоб реагувати на прискорення продажів раніше,
      // ніж це "розмиється" в довгому середньому за все вікно.
      const dailyRate = Math.max(overallRate, recentRate);
      const accelerating = recentRate > overallRate * 1.3 && soldRecent >= 2;

      const currentStock = p.sourceListing ? p.sourceListing.qtyAvailable : p.stock;
      const daysLeft = dailyRate > 0 ? currentStock / dailyRate : null;
      const reorderNow = daysLeft != null && daysLeft <= leadDays;
      // Буфер 1.5x лід-тайму — щоб перезамовлення не приходило рівно "впритул" до нуля.
      const recommendedQty = dailyRate > 0 ? Math.max(0, Math.ceil(dailyRate * leadDays * 1.5 - currentStock)) : 0;
      return {
        productId: p.id,
        name: p.name,
        supplierBusinessId: p.sourceListing?.business?.id || null,
        supplierName: p.sourceListing?.business?.name || p.supplierName || null,
        soldInWindow: soldTotal,
        windowDays,
        dailyRate: Number(dailyRate.toFixed(2)),
        accelerating,
        currentStock,
        daysLeft: daysLeft != null ? Number(daysLeft.toFixed(1)) : null,
        reorderNow,
        recommendedQty,
      };
    })
    // Раніше сюди потрапляв будь-який товар, який хоч щось продав за вікно — навіть із
    // запасом на 100-200+ днів, що робило попередження "варто перевірити" беззмістовним
    // (власник сам зауважив: показує позиції, де запасу явно вистачає з запасом). Реальний
    // сенс перезамовлення — коли часу на доставку від постачальника (leadDays) НЕ вистачає до
    // того, як товар скінчиться (daysLeft) — це й лишається єдиним критерієм.
    .filter((a) => a.reorderNow)
    .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));

  res.json({ leadDays, windowDays, items });
});

// Приводить сирий масив [{ minQty, price }] з фронту до валідного вигляду для збереження:
// відкидає рядки без обох чисел, округлює, сортує за minQty. [] → null (нема сходинок).
function normalizeWholesaleTiers(raw) {
  if (!Array.isArray(raw)) return undefined;
  const tiers = raw
    .filter((t) => t && t.minQty !== "" && t.minQty != null && t.price !== "" && t.price != null)
    .map((t) => ({ minQty: Math.max(1, Math.round(Number(t.minQty)) || 1), price: Math.max(0, Math.round(Number(t.price)) || 0) }))
    .sort((a, b) => a.minQty - b.minQty);
  return tiers.length ? tiers : null;
}

// POST /api/products — додати товар { name, price, cost, stock?, dropPrice?, wholesaleTiers?, supplierName? }
router.post("/", requirePermission("products"), async (req, res) => {
  const { name, price, cost, stock, dropPrice, wholesaleTiers, supplierName, article } = req.body;
  if (!name || price == null || cost == null) {
    return res.status(400).json({ error: "Потрібні поля: name, price, cost" });
  }
  const normalizedTiers = normalizeWholesaleTiers(wholesaleTiers);
  const product = await prisma.product.create({
    data: {
      businessId: req.businessId,
      name,
      price: Number(price),
      cost: Number(cost),
      ...(stock != null && stock !== "" ? { stock: Number(stock) } : {}),
      ...(dropPrice != null && dropPrice !== "" ? { dropPrice: Number(dropPrice) } : {}),
      ...(normalizedTiers !== undefined ? { wholesaleTiers: normalizedTiers } : {}),
      ...(supplierName != null && supplierName !== "" ? { supplierName: String(supplierName).trim() } : {}),
      ...(article != null && article !== "" ? { article: String(article).trim() } : {}),
    },
  });
  await logActivity(req, "product.create", { productId: product.id, name: product.name, price: product.price, cost: product.cost });
  // Activation-подія рекламних пікселів (lib/adConversions.js) — перший товар АБО перше
  // замовлення (orders.js) бізнесу, що раніше, 50% ваги ліда. Best-effort, не блокує відповідь.
  markActivationOnce(req.businessId, FRONTEND_URL, req.ip, req.headers["user-agent"]).catch((err) => console.error("markActivationOnce error:", err.message));
  res.status(201).json(product);
});

// POST /api/products/import — завантаження файлу .xlsx/.csv (multipart/form-data, поле "file")
router.post("/import", requirePermission("products"), upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Файл не додано (поле 'file')" });
  try {
    // .csv читаємо як UTF-8 текст напряму — інакше xlsx губить кирилицю без BOM.
    // .xlsx лишається бінарним буфером (там кодування вже прописане у форматі файлу).
    const isCsv = req.file.originalname?.toLowerCase().endsWith(".csv");
    const workbook = isCsv
      ? XLSX.read(req.file.buffer.toString("utf8"), { type: "string" })
      : XLSX.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });
    const result = await importRows(req.businessId, rows);
    await logActivity(req, "product.import_file", { fileName: req.file.originalname, created: result.created, updated: result.updated });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: "Не вдалось прочитати файл: " + err.message });
  }
});

// POST /api/products/import-sheet-url — { url } посилання на Google Sheets
// (таблиця має бути доступна "для всіх, у кого є посилання")
router.post("/import-sheet-url", requirePermission("products"), async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "Потрібне поле url" });

  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) return res.status(400).json({ error: "Це не схоже на посилання Google Sheets" });

  const gidMatch = url.match(/[#&]gid=([0-9]+)/);
  const csvUrl = `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=csv${
    gidMatch ? `&gid=${gidMatch[1]}` : ""
  }`;

  try {
    const { data } = await axios.get(csvUrl, { responseType: "arraybuffer", timeout: 20000 });
    const workbook = XLSX.read(Buffer.from(data).toString("utf8"), { type: "string" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });
    const result = await importRows(req.businessId, rows);
    await logActivity(req, "product.import_sheet", { url, created: result.created, updated: result.updated });
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error:
        "Не вдалось завантажити таблицю. Перевір, що доступ відкрито (Файл → Поділитися → Всі, хто має посилання).",
    });
  }
});

// POST /api/products/import-from-platforms — { platforms: ["prom","instagram","olx"] }
// Тягне товари/пости з ПІДКЛЮЧЕНИХ інтеграцій обраних платформ, нічого не зберігає —
// лише повертає список кандидатів для перегляду й галочок власником (services/platformImport.js).
router.post("/import-from-platforms", requirePermission("products"), async (req, res) => {
  const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  if (platforms.length === 0) return res.status(400).json({ error: "Обери хоч одну платформу" });
  res.json(await gatherImportCandidates(req.businessId, platforms));
});

// POST /api/products/import-from-link — { url } посилання на Telegram-пост чи канал
// (t.me/канал або t.me/канал/номер_поста) — публічна прев'ю-сторінка Telegram, без бота й
// без логіну. Повертає кандидатів у тому ж форматі, що import-from-platforms.
router.post("/import-from-link", requirePermission("products"), async (req, res) => {
  const url = String(req.body.url || "").trim();
  if (!url) return res.status(400).json({ error: "Встав посилання" });
  try {
    const candidates = await importFromLink(req.businessId, url);
    res.json({ candidates });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/products/import-from-platforms/apply — { items: [{ name, price?, cost?, dropPrice?, stock? }] }
// Заводить обрані власником кандидати як товари. cost/dropPrice/stock жодна платформа не
// віддає (лише ціну продажу, і то не завжди) — власник дописує їх прямо в тому ж вікні перед
// підтвердженням (0/порожньо, якщо не вписав — так само, як і за звичайного ручного
// додавання товару). Товар з такою ж назвою, що вже є в каталозі, — пропускаємо (не
// переписуємо мовчки поверх ручних правок власника).
router.post("/import-from-platforms/apply", requirePermission("products"), async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (items.length === 0) return res.status(400).json({ error: "Нічого обрати" });

  const existing = await prisma.product.findMany({ where: { businessId: req.businessId }, select: { name: true } });
  // normalizeName — та сама функція, що вже позначає кандидата "вже в Товарах" у модалці
  // (platformImport.js annotateAgainstCatalog). РАНІШЕ тут була слабша "trim+lowercase"
  // перевірка (без урахування дужок/лапок) — кандидат, якого модалка вже позначила
  // "alreadyInCatalog: true", міг однаково створити реальний дубль, якщо власник тицяв
  // чекбокс, не довіряючи позначці (перевірено: normalizeName("Кросівки Nike Air 42") ===
  // normalizeName("Кросівки Nike Air (42)"), а стара trim+lowercase — ні).
  const existingNames = new Set(existing.map((p) => normalizeName(p.name)));

  let created = 0;
  const skipped = [];
  for (const item of items) {
    const name = String(item.name || "").trim();
    if (!name) continue;
    if (existingNames.has(normalizeName(name))) {
      skipped.push(name);
      continue;
    }
    // Якщо кандидат прийшов із платформи, де є власний ID товару, яким можна зматчити
    // замовлення/залишок (Kasta — push складу, Rozetka — тепер зіставлення товару в
    // замовленні, services/rozetka.js) — зберігаємо зв'язок одразу при створенні, а не
    // лишаємо власнику непомітний другий крок "відкрити модалку ще раз і натиснути
    // Зв'язати" для товару, який щойно сам додав із цього ж кандидата.
    const linkableSource = Array.isArray(item.sources)
      ? item.sources.find((s) => (s?.platform === "kasta" || s?.platform === "rozetka") && s.externalId)
      : null;
    await prisma.product.create({
      data: {
        businessId: req.businessId,
        name,
        price: item.price != null && item.price !== "" ? Number(item.price) : 0,
        cost: item.cost != null && item.cost !== "" ? Number(item.cost) : 0,
        ...(item.dropPrice != null && item.dropPrice !== "" ? { dropPrice: Number(item.dropPrice) } : {}),
        ...(item.stock != null && item.stock !== "" ? { stock: Number(item.stock) } : {}),
        ...(linkableSource ? { externalIds: { [linkableSource.platform]: String(linkableSource.externalId) } } : {}),
      },
    });
    existingNames.add(name.toLowerCase());
    created += 1;
  }

  await logActivity(req, "product.import_platforms", { created, skipped: skipped.length });
  res.json({ created, skipped });
});

// PATCH /api/products/:id — оновити назву/ціну/собівартість/залишок на складі
router.patch("/:id", requirePermission("products"), async (req, res) => {
  const existing = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Товар не знайдено" });

  const { name, price, cost, stock, dropPrice, wholesaleTiers, supplierName, article } = req.body;
  if (stock !== undefined && existing.sourceListingId) {
    return res.status(400).json({
      error: "Наявність цього товару тягнеться з лістингу постачальника на Ринку — редагувати вручну не можна",
    });
  }
  // Товар, узятий на дроп із Ринку: cost тут ВЖЕ і є дроп-ціна (постачальника, іншого
  // бізнесу) — окрема власна "дроп ціна" для перепродажу СВОЇМ дроперам тут не застосовна,
  // тож поле недоступне для редагування (як і stock вище).
  if (dropPrice !== undefined && existing.sourceListingId) {
    return res.status(400).json({
      error: "Для товару з Ринку собівартість уже і є дроп-ціна постачальника — власну дроп-ціну тут вказати не можна",
    });
  }
  // Собівартість дроп-товару — це дроп-ціна постачальника, зафіксована умовами угоди на
  // Ринку (той самий take-хендлер записав cost = listing.dropPrice) — редагувати вручну не
  // можна, щоб не розійшлась з реальною ціною, яку продавець платить постачальнику. На
  // відміну від цього, price (ціна продажу кінцевому клієнту) редагувати МОЖНА — вона
  // приходить лише як рекомендація (РРЦ постачальника), не фіксована умовами угоди.
  if (cost !== undefined && existing.sourceListingId) {
    return res.status(400).json({
      error: "Для товару з Ринку собівартість — це дроп-ціна постачальника, зафіксована угодою, змінити тут не можна",
    });
  }

  // nonNegativeInt (lib/requestGuards.js): усі ці поля в схемі Int. Number("abc") → NaN чи
  // дробове значення раніше долітало до Prisma й поверталось як безликий 500 — тепер 400 з
  // назвою поля.
  const data = {};
  if (name !== undefined) data.name = name;
  if (price !== undefined) data.price = nonNegativeInt(price, "Ціна");
  if (cost !== undefined) data.cost = nonNegativeInt(cost, "Собівартість");
  if (stock !== undefined) data.stock = nonNegativeInt(stock, "Залишок");
  if (dropPrice !== undefined) data.dropPrice = dropPrice === "" || dropPrice === null ? null : nonNegativeInt(dropPrice, "Дроп-ціна");
  if (wholesaleTiers !== undefined) data.wholesaleTiers = normalizeWholesaleTiers(wholesaleTiers) ?? null;
  if (supplierName !== undefined) data.supplierName = supplierName?.trim() || null;
  if (article !== undefined) data.article = article?.trim() || null;

  // select замість (тепер уже небезпечного) дефолтного повернення всіх скалярних полів —
  // відколи в Product з'явився photo (Bytes?), дефолтний update() без select почав би тягнути
  // й віддавати клієнту сирі байти фото щоразу, коли редагується будь-яке поле товару з фото.
  const product = await prisma.product.update({
    where: { id: req.params.id },
    data,
    select: {
      id: true,
      businessId: true,
      name: true,
      price: true,
      cost: true,
      dropPrice: true,
      wholesaleTiers: true,
      stock: true,
      supplierName: true,
      article: true,
      isPlaceholder: true,
      createdAt: true,
      sourceListingId: true,
      externalIds: true,
    },
  });
  if (stock !== undefined) await syncListingActiveForStock(product.id, product.stock);

  await logActivity(req, "product.update", { productId: product.id, name: product.name, changes: data });
  res.json(product);
});

// POST /api/products/stock-assistant — { message } легкий AI-асистент внизу вкладки "Товари":
// власник пише вільним текстом ("прийшло 20 airpods pro 2"), товари й дельти зі складу
// оновлюються самі. requirePermission("products") — та сама дія, що й ручне редагування stock.
router.post("/stock-assistant", requirePermission("products"), async (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: "Потрібне поле message" });
  try {
    const result = await adjustStock(req.businessId, message);
    if (result.applied.length > 0) {
      await logActivity(req, "product.stock_adjust", {
        message,
        applied: result.applied.map((a) => ({ productName: a.productName, delta: a.delta, newStock: a.newStock })),
      });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: "Не вдалось розібрати повідомлення: " + err.message });
  }
});

// POST /api/products/sync-stock — { platforms: ["prom", ...] } — власник обирає, на які
// ПІДКЛЮЧЕНІ платформи запушити актуальний Product.stock ЦІЄЇ CRM (єдине "залізне" джерело
// правди — сюди НІКОЛИ нічого не пишеться назад з жодної платформи, лише ЗВІДСИ назовні).
// Кнопка "Синхронізувати склад" у вкладці "Товари" — ручний пуш залишків CRM на платформи
// (services/stockPush.js — та сама логіка, що й у автопуші). Автопуш вмикається окремо
// (PUT /stock-auto-push нижче), за замовчуванням вимкнений.
router.post("/sync-stock", requirePermission("products"), async (req, res) => {
  const requested = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  const platforms = requested.filter((p) => STOCK_SYNC_SUPPORTED_TYPES.includes(p));
  if (platforms.length === 0) {
    return res.status(400).json({ error: "Обери принаймні одну платформу, що підтримує синхронізацію складу" });
  }
  // resolveLinks: перед пушем зв'язуємо товари з оголошеннями за артикулом (усі платформи).
  const { results, linked, linkErrors } = await pushStock(req.businessId, platforms, { resolveLinks: true });
  await logActivity(req, "product.sync_stock", { platforms });
  res.json({ results, linked, linkErrors });
});

// POST /api/products/:id/push-stock — точковий пуш ОДНОГО товару на платформи, а не всього
// складу разом (POST /sync-stock вище) — власник сам вирішив, що для одного конкретного товару
// це безпечніше: менше шансів ненавмисно зачепити щось стороннє через масовий пуш. Без platforms
// у тілі — сам визначає, на які підключені платформи пушити (усі STOCK_SYNC_SUPPORTED_TYPES,
// що підключені); з platforms — звужує до переданих.
router.post("/:id/push-stock", requirePermission("products"), async (req, res) => {
  const product = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!product) return res.status(404).json({ error: "Товар не знайдено" });

  const requested = Array.isArray(req.body.platforms) ? req.body.platforms : null;
  const connectedIntegrations = await prisma.integration.findMany({
    where: { businessId: req.businessId, type: { in: STOCK_SYNC_SUPPORTED_TYPES }, connected: true },
    select: { type: true },
  });
  const connectedTypes = new Set(connectedIntegrations.map((i) => i.type));
  const platforms = (requested || STOCK_SYNC_SUPPORTED_TYPES).filter(
    (p) => STOCK_SYNC_SUPPORTED_TYPES.includes(p) && connectedTypes.has(p)
  );
  if (platforms.length === 0) {
    return res.status(400).json({ error: "Немає підключених платформ для пуша складу" });
  }

  const { results, linked, linkErrors } = await pushStock(req.businessId, platforms, {
    resolveLinks: true,
    productIds: [product.id],
  });
  await logActivity(req, "product.push_stock_single", { productId: product.id, name: product.name, platforms });
  res.json({ results, linked, linkErrors });
});

// ── Каталог платформ (services/catalogSync.js): імпорт і звірка — окремо від пуша вище ──────

// POST /api/products/catalog-import/preview
// { platforms: ["prom","rozetka","kasta"], fields: ["article","price","stock","photo"],
//   overwrite?: false, link?: true, createMissing?: false }
// Нічого не зберігає: повертає, які товари й що саме зміняться (rows) та які товари платформ
// відсутні в каталозі (toCreate). fields — що дозаповнювати; за замовчуванням лише ПОРОЖНІ поля,
// overwrite:true — перезаписує й наявні значення.
router.post("/catalog-import/preview", requirePermission("products"), async (req, res) => {
  const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  if (platforms.length === 0) return res.status(400).json({ error: "Обери хоч одну платформу" });
  if (!Array.isArray(req.body.fields) && !req.body.createMissing && req.body.link === false) {
    return res.status(400).json({ error: "Обери, що імпортувати" });
  }
  res.json(await buildImportPlan(req.businessId, req.body));
});

// POST /api/products/catalog-import/ai-match { platforms, productIds (до 12 за раз) }
// ШІ (DUM-E) пропонує, який лістинг платформи відповідає нашому товару, коли назви різні.
// Нічого не зберігає — лише пропозиції з рівнем впевненості; власник підтверджує в модалці, і
// підтверджені пари йдуть в /apply як forcedMatches. Клієнт шле товари порціями — безкоштовні
// ліміти ШІ (Mistral/Groq) не витримують сотні товарів одним запитом.
router.post("/catalog-import/ai-match", requirePermission("products"), async (req, res) => {
  const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  const productIds = Array.isArray(req.body.productIds) ? req.body.productIds : [];
  if (platforms.length === 0 || productIds.length === 0) return res.status(400).json({ error: "Потрібні platforms і productIds" });
  res.json(await aiMatchProducts(req.businessId, { platforms, productIds }));
});

// POST /api/products/catalog-import/apply — ті самі параметри + productIds? (галочки власника
// серед rows) + createKeys? (які з toCreate заводити). План перераховується заново.
router.post("/catalog-import/apply", requirePermission("products"), async (req, res) => {
  const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  if (platforms.length === 0) return res.status(400).json({ error: "Обери хоч одну платформу" });
  const result = await applyImportPlan(req.businessId, req.body);
  await logActivity(req, "product.catalog_import", { platforms, updated: result.updated, created: result.created });
  res.json(result);
});

// POST /api/products/stock-compare { platforms } — звірка: склад CRM проти платформ по кожному товару.
router.post("/stock-compare", requirePermission("products"), async (req, res) => {
  const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : [];
  if (platforms.length === 0) return res.status(400).json({ error: "Обери хоч одну платформу" });
  res.json(await compareStock(req.businessId, platforms));
});

// GET/PUT /api/products/stock-auto-push — автоматичний пуш складу на платформи (крон у index.js).
router.get("/stock-auto-push", requirePermission("products"), async (req, res) => {
  const b = await prisma.business.findUnique({
    where: { id: req.businessId },
    select: { stockAutoPush: true, stockAutoPushPlatforms: true, stockZeroPresence: true },
  });
  res.json({
    zeroPresence: b?.stockZeroPresence === "order" ? "order" : "not_available",
    enabled: b?.stockAutoPush || false,
    platforms: Array.isArray(b?.stockAutoPushPlatforms) ? b.stockAutoPushPlatforms : [],
    supported: STOCK_SYNC_SUPPORTED_TYPES,
  });
});

// PUT /api/products/stock-zero-presence { value: "not_available" | "order" } — що ставити на Prom
// і Епіцентрі, коли залишок 0: "немає в наявності" чи "під замовлення".
router.put("/stock-zero-presence", requirePermission("products"), async (req, res) => {
  const value = req.body.value;
  if (value !== "not_available" && value !== "order") return res.status(400).json({ error: "Невірне значення" });
  await prisma.business.update({ where: { id: req.businessId }, data: { stockZeroPresence: value } });
  await logActivity(req, "product.stock_zero_presence", { value });
  res.json({ zeroPresence: value });
});

router.put("/stock-auto-push", requirePermission("products"), async (req, res) => {
  const platforms = (Array.isArray(req.body.platforms) ? req.body.platforms : []).filter((p) => STOCK_SYNC_SUPPORTED_TYPES.includes(p));
  const enabled = Boolean(req.body.enabled);
  if (enabled && platforms.length === 0) {
    return res.status(400).json({ error: "Обери принаймні одну платформу для автопуша" });
  }
  await prisma.business.update({
    where: { id: req.businessId },
    data: { stockAutoPush: enabled, stockAutoPushPlatforms: platforms },
  });
  await logActivity(req, "product.stock_auto_push", { enabled, platforms });
  // Одразу зв'язуємо товари з оголошеннями за артикулом, щоб автопуш мав що пушити.
  let linked = {};
  if (enabled) {
    try {
      ({ linked } = await linkProductsByArticle(req.businessId, platforms));
    } catch {
      // не критично: зв'язок повториться при ручному пуші чи наступним оновленням за розкладом
    }
  }
  res.json({ enabled, platforms, linked });
});

// POST /api/products/:id/link-external — { platform, externalId } — зв'язує товар, який УЖЕ
// є в нашому каталозі, з конкретним лістингом на платформі (напр. Kasta unique_sku_id), щоб
// POST /sync-stock вище знав, у який саме товар на платформі писати. На відміну від
// import-from-platforms/apply (та лише СТВОРЮЄ нові товари, пропускаючи все, що вже в
// каталозі) — тут навпаки: товар уже є, ми лише зберігаємо зв'язок, без дубля.
router.post("/:id/link-external", requirePermission("products"), async (req, res) => {
  const platform = String(req.body.platform || "");
  const externalId = String(req.body.externalId || "");
  if (!platform || !externalId) return res.status(400).json({ error: "Потрібні platform і externalId" });

  const product = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!product) return res.status(404).json({ error: "Товар не знайдено" });

  const externalIds = { ...(product.externalIds || {}), [platform]: externalId };
  await prisma.product.update({ where: { id: product.id }, data: { externalIds } });
  res.json({ ok: true, externalIds });
});

// DELETE /api/products/:id
router.delete("/:id", requirePermission("products"), async (req, res) => {
  const existing = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Товар не знайдено" });

  // Товар, за яким уже є замовлення, видаляти не можна — інакше поїде історія продажів
  // і розрахунок прибутку за минулі періоди.
  const ordersCount = await prisma.order.count({ where: { productId: req.params.id } });
  if (ordersCount > 0) {
    return res.status(400).json({
      error: `Не можна прибрати: за цим товаром вже є ${ordersCount} замовл. — інакше зіпсується історія продажів і прибуток`,
    });
  }

  await prisma.product.delete({ where: { id: req.params.id } });
  await logActivity(req, "product.delete", { productId: existing.id, name: existing.name });
  res.status(204).end();
});

// POST /api/products/:id/photo — завантажити довідкове фото товару (multipart/form-data,
// поле "photo"). Потрібне для точнішого впізнавання товару при імпорті з зашумлених
// постів платформ (services/platformImport.js) і, у перспективі, для звірки товару з
// фото в чаті через AI vision (див. коментар у schema.prisma). mimetype перевіряємо
// на бекенді, а не довіряємо клієнтському accept="image/*" — його тривіально підмінити.
router.post("/:id/photo", requirePermission("products"), (req, res, next) => {
  // uploadPhoto.single(...) як звичайний middleware-аргумент кидає MulterError (напр.
  // LIMIT_FILE_SIZE) у next(err), яке без цієї обгортки долітало до загального
  // error-handler'а (index.js) і поверталось як 500 "Внутрішня помилка сервера" — власник
  // бачив би незрозумілий збій замість чіткого "файл завеликий". Сьогоднішній UI завжди
  // стискає фото до ≤800px перед аплоадом, тож на практиці це не спрацьовує — але прямий
  // виклик API (не через UI) відразу впирався б у цю саму дірку.
  uploadPhoto.single("photo")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: "Файл завеликий (максимум 4 МБ)" });
    return res.status(400).json({ error: "Не вдалось завантажити файл: " + err.message });
  });
}, async (req, res) => {
  const existing = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Товар не знайдено" });
  if (!req.file) return res.status(400).json({ error: "Файл не додано (поле 'photo')" });

  const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp"];
  if (!allowedMimeTypes.includes(req.file.mimetype)) {
    return res.status(400).json({ error: "Дозволені формати фото: JPEG, PNG, WEBP" });
  }

  await prisma.product.update({
    where: { id: req.params.id },
    data: { photo: req.file.buffer, photoMimeType: req.file.mimetype },
  });
  res.json({ hasPhoto: true });
});

// DELETE /api/products/:id/photo — прибрати фото товару.
router.delete("/:id/photo", requirePermission("products"), async (req, res) => {
  const existing = await prisma.product.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Товар не знайдено" });

  await prisma.product.update({
    where: { id: req.params.id },
    data: { photo: null, photoMimeType: null },
  });
  res.json({ hasPhoto: false });
});

// GET /api/products/:id/photo — віддає саме зображення. Без requirePermission("products") —
// та сама логіка, що й GET / (список) вище: перегляд товару (тут — і його фото) потрібен
// будь-якому активному менеджеру (напр. звірка товару в чаті), а не лише тому, кому явно
// увімкнено дозвіл "Товари" — той дозвіл лишається лише на редагування/додавання/видалення.
router.get("/:id/photo", async (req, res) => {
  const existing = await prisma.product.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
    select: { photo: true, photoMimeType: true },
  });
  if (!existing?.photo) return res.status(404).end();

  // Content-Type беремо зі значення, вже провалідованого й збереженого на POST — ніколи
  // не з клієнтського заголовка запиту (тут клієнт узагалі нічого не надсилає, окрім id).
  res.set("Content-Type", existing.photoMimeType);
  res.send(existing.photo);
});

module.exports = router;
