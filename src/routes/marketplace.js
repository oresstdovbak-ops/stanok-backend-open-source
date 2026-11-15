const asyncRouter = require("../lib/asyncRouter");
const multer = require("multer");
const XLSX = require("xlsx");
const axios = require("axios");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { createNotification } = require("../lib/notifications");

const router = asyncRouter();
router.use(requireAuth);
router.use(requirePermission("market"));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Валідує й нормалізує масив цінових сходинок { minQty, price } — це ДОДАТКОВІ знижки
// за обсяг понад 1 шт (базова ціна за 1 шт — окреме поле dropPrice).
function normalizeTiers(rawTiers) {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) return [];
  return rawTiers
    .map((t) => ({ minQty: Number(t.minQty), price: Number(t.price) }))
    .filter((t) => t.minQty > 1 && t.price > 0)
    .sort((a, b) => a.minQty - b.minQty);
}

const MAX_PHOTOS = 9;
function normalizePhotos(rawPhotos) {
  if (!Array.isArray(rawPhotos)) return [];
  return rawPhotos.filter(Boolean).slice(0, MAX_PHOTOS);
}

// Ринок навмисно вузький — тільки під нішу цієї платформи (навушники/AirPods,
// брендований одяг), без загальних маркетплейс-категорій типу авто чи нерухомість.
const CATEGORIES = ["Навушники/AirPods", "Одяг", "Взуття", "Аксесуари", "Інше"];
function normalizeCategory(raw) {
  return CATEGORIES.includes(raw) ? raw : "Інше";
}

const listingInclude = {
  priceTiers: { orderBy: { minQty: "asc" } },
  business: { select: { name: true, verified: true } },
  stockProduct: { select: { id: true, stock: true } },
};

// Якщо лістинг прив'язаний до власного товару (stockProductId) — "Залишок" показуємо
// ЖИВИМ (Product.stock на момент запиту), а не застиглим qtyAvailable, яке лишається лише
// фолбеком (лістинги без прив'язки або якщо товар видалили — onDelete: SetNull зняв зв'язок).
// includeLinkId=true лишає stockProductId у відповіді (потрібно власнику лістингу для
// форми редагування — щоб дропдаун одразу показував обраний товар); для чужих переглядів
// (GET /) це внутрішній id чужого товару, який фронту дивитись нема чого — прибираємо.
function withLiveQty(listing, includeLinkId) {
  const { stockProduct, stockProductId, ...rest } = listing;
  return {
    ...rest,
    ...(includeLinkId ? { stockProductId } : {}),
    qtyAvailable: stockProduct ? stockProduct.stock : listing.qtyAvailable,
  };
}

// Рейтинг надійності бізнесу: середня оцінка з усіх отриманих відгуків +
// % угод, доведених до виплати (paid), із загальної кількості взятих (taken і далі).
// Рахується "наживо" з реальних даних (Deal/Review) — не вгадування, а статистика по факту.
async function reputationFor(businessId) {
  const [reviews, deals] = await Promise.all([
    prisma.marketplaceReview.findMany({ where: { toBusinessId: businessId } }),
    prisma.marketplaceDeal.findMany({ where: { dropperBusinessId: businessId } }),
  ]);
  const reviewCount = reviews.length;
  const avgRating = reviewCount ? reviews.reduce((s, r) => s + r.rating, 0) / reviewCount : null;
  const dealsCount = deals.length;
  const paidCount = deals.filter((d) => d.status === "paid").length;
  const completionRate = dealsCount ? (paidCount / dealsCount) * 100 : null;
  return {
    reviewCount,
    avgRating: avgRating != null ? Number(avgRating.toFixed(1)) : null,
    dealsCount,
    paidCount,
    completionRate: completionRate != null ? Number(completionRate.toFixed(0)) : null,
  };
}

// GET /api/marketplace?category=...&search=... — переглянути лістинги ІНШИХ бізнесів
router.get("/", async (req, res) => {
  const { category, search } = req.query;
  const listings = await prisma.marketplaceListing.findMany({
    where: {
      active: true,
      businessId: { not: req.businessId },
      ...(category && category !== "all" ? { category } : {}),
      ...(search ? { name: { contains: search, mode: "insensitive" } } : {}),
    },
    include: listingInclude,
    orderBy: { createdAt: "desc" },
  });
  const withReputation = await Promise.all(
    listings.map(async (l) => ({ ...withLiveQty(l, false), reputation: await reputationFor(l.businessId) }))
  );
  res.json(withReputation);
});

// GET /api/marketplace/mine — власні виставлені лістинги
router.get("/mine", async (req, res) => {
  const listings = await prisma.marketplaceListing.findMany({
    where: { businessId: req.businessId },
    include: listingInclude,
    orderBy: { createdAt: "desc" },
  });
  res.json(listings.map((l) => withLiveQty(l, true)));
});

// GET /api/marketplace/reputation/:businessId — рейтинг надійності конкретного бізнесу
router.get("/reputation/:businessId", async (req, res) => {
  res.json(await reputationFor(req.params.businessId));
});

// GET /api/marketplace/categories — список доступних категорій (для селекта у формі)
router.get("/meta/categories", (req, res) => res.json(CATEGORIES));

// POST /api/marketplace — виставити товар на дроп/опт для інших власників CRM
// { name, category?, description?, photos?: string[] (макс 9), dropPrice, suggestedPrice?,
//   qtyAvailable, priceTiers?: [{minQty, price}, ...] } — priceTiers лише для знижок понад 1 шт
router.post("/", async (req, res) => {
  const { name, description, suggestedPrice, qtyAvailable, dropPrice, stockProductId } = req.body;
  const photos = normalizePhotos(req.body.photos);
  const priceTiers = normalizeTiers(req.body.priceTiers);
  const category = normalizeCategory(req.body.category);
  if (!name || dropPrice == null || Number(dropPrice) <= 0) {
    return res.status(400).json({ error: "Потрібні поля: name і dropPrice (дроп-ціна за 1 шт)" });
  }
  let linkedProduct = null;
  if (stockProductId) {
    linkedProduct = await prisma.product.findFirst({ where: { id: stockProductId, businessId: req.businessId } });
    if (!linkedProduct) return res.status(400).json({ error: "Товар не знайдено у вашому каталозі" });
  }
  const listing = await prisma.marketplaceListing.create({
    data: {
      businessId: req.businessId,
      name,
      category,
      description: description || null,
      photos,
      dropPrice: Number(dropPrice),
      suggestedPrice: suggestedPrice ? Number(suggestedPrice) : null,
      qtyAvailable: linkedProduct ? linkedProduct.stock : qtyAvailable ? Number(qtyAvailable) : 0,
      stockProductId: linkedProduct ? linkedProduct.id : null,
      // Прив'язка одразу до товару, якого вже нема в наявності — лістинг варто публікувати
      // неактивним, а не активним з залишком 0 (те саме, що робить syncListingActiveForStock
      // для вже існуючих лістингів, коли Product.stock падає до 0/зʼявляється знову).
      ...(linkedProduct ? { active: linkedProduct.stock > 0 } : {}),
      priceTiers: { create: priceTiers },
    },
    include: listingInclude,
  });

  // Сповіщаємо всіх, хто підписаний саме на ЦЬОГО постачальника (MarketplaceFollow), що
  // з'явився новий лістинг — не блокує відповідь власнику лістингу, якщо щось піде не так.
  prisma.marketplaceFollow
    .findMany({ where: { targetBusinessId: req.businessId }, select: { businessId: true } })
    .then((follows) =>
      Promise.all(
        follows.map((f) =>
          createNotification(f.businessId, {
            type: "market_new_listing",
            title: `Новий лістинг від ${listing.business.name}`,
            body: `${listing.name} — ${listing.dropPrice} грн/шт`,
            meta: { listingId: listing.id, supplierBusinessId: req.businessId },
          })
        )
      )
    )
    .catch((err) => console.error("market_new_listing notify failed:", err.message));

  res.status(201).json(withLiveQty(listing, true));
});

// PATCH /api/marketplace/:id — оновити свій лістинг (ціни/кількість/активність/фото)
router.patch("/:id", async (req, res) => {
  const existing = await prisma.marketplaceListing.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
  });
  if (!existing) return res.status(404).json({ error: "Лістинг не знайдено" });

  const { name, description, suggestedPrice, qtyAvailable, active, dropPrice, stockProductId } = req.body;
  const data = {};
  if (name !== undefined) data.name = name;
  if (req.body.category !== undefined) data.category = normalizeCategory(req.body.category);
  if (description !== undefined) data.description = description;
  if (req.body.photos !== undefined) data.photos = normalizePhotos(req.body.photos);
  if (dropPrice !== undefined) data.dropPrice = Number(dropPrice);
  if (suggestedPrice !== undefined) data.suggestedPrice = suggestedPrice ? Number(suggestedPrice) : null;
  if (active !== undefined) data.active = Boolean(active);

  // Прив'язка до товару — якщо задано, "Залишок" далі й у відповіді, і при кожному
  // наступному GET рахується від живого Product.stock (withLiveQty), тож qtyAvailable
  // тут — лише разовий знімок на момент збереження (потрібен як фолбек, якщо товар
  // згодом видалять — onDelete: SetNull зніме зв'язок і поверне цей знімок).
  let nextStockProductId = existing.stockProductId;
  if (stockProductId !== undefined) {
    if (!stockProductId) {
      data.stockProductId = null;
      nextStockProductId = null;
    } else {
      const linkedProduct = await prisma.product.findFirst({ where: { id: stockProductId, businessId: req.businessId } });
      if (!linkedProduct) return res.status(400).json({ error: "Товар не знайдено у вашому каталозі" });
      data.stockProductId = linkedProduct.id;
      data.qtyAvailable = linkedProduct.stock;
      nextStockProductId = linkedProduct.id;
      // Щойно прив'язали до товару, якого вже нема в наявності — і власник явно не вказав
      // active в цьому ж запиті — вимикаємо лістинг одразу, а не чекаємо наступної зміни
      // Product.stock (те саме, що робить syncListingActiveForStock для вже прив'язаних).
      if (active === undefined) data.active = linkedProduct.stock > 0;
    }
  }
  // Ручне редагування qtyAvailable діє лише для лістингів БЕЗ прив'язки — інакше введене
  // вручну число одразу перекрилось би живим значенням при наступному GET і мовчки
  // "не збереглось" би, збиваючи з пантелику.
  if (qtyAvailable !== undefined && !nextStockProductId) {
    data.qtyAvailable = Number(qtyAvailable);
  }

  if (req.body.priceTiers !== undefined) {
    await prisma.marketplacePriceTier.deleteMany({ where: { listingId: req.params.id } });
    data.priceTiers = { create: normalizeTiers(req.body.priceTiers) };
  }

  const listing = await prisma.marketplaceListing.update({
    where: { id: req.params.id },
    data,
    include: listingInclude,
  });

  // Дроп-ціна реально змінилась — сповіщаємо кожен бізнес, який уже взяв цей товар на дроп
  // (Product.sourceListingId), окремим Notification'ом. Не історія цін (власник цього не
  // просив) — лише разовий сигнал "ціна щойно змінилась".
  if (dropPrice !== undefined && Number(dropPrice) !== existing.dropPrice) {
    prisma.product
      .findMany({ where: { sourceListingId: existing.id }, select: { businessId: true }, distinct: ["businessId"] })
      .then((droppers) =>
        Promise.all(
          droppers.map((d) =>
            createNotification(d.businessId, {
              type: "market_price_change",
              title: `Постачальник змінив ціну: ${listing.name}`,
              body: `Було ${existing.dropPrice} грн/шт → тепер ${listing.dropPrice} грн/шт`,
              meta: { listingId: listing.id, oldPrice: existing.dropPrice, newPrice: listing.dropPrice },
            })
          )
        )
      )
      .catch((err) => console.error("market_price_change notify failed:", err.message));
  }

  res.json(withLiveQty(listing, true));
});

// POST /api/marketplace/follow/:businessId — підписатись на постачальника (сповіщення про
// нові лістинги — не про конкретний товар, тому "обране" окремо не реалізовано)
router.post("/follow/:businessId", async (req, res) => {
  if (req.params.businessId === req.businessId) {
    return res.status(400).json({ error: "Не можна підписатись на себе" });
  }
  const follow = await prisma.marketplaceFollow.upsert({
    where: { businessId_targetBusinessId: { businessId: req.businessId, targetBusinessId: req.params.businessId } },
    update: {},
    create: { businessId: req.businessId, targetBusinessId: req.params.businessId },
  });
  res.status(201).json(follow);
});

// DELETE /api/marketplace/follow/:businessId
router.delete("/follow/:businessId", async (req, res) => {
  await prisma.marketplaceFollow.deleteMany({
    where: { businessId: req.businessId, targetBusinessId: req.params.businessId },
  });
  res.status(204).end();
});

// GET /api/marketplace/meta/following — id постачальників, на яких я підписаний (позначити кнопку "Підписано" у списку)
router.get("/meta/following", async (req, res) => {
  const follows = await prisma.marketplaceFollow.findMany({
    where: { businessId: req.businessId },
    select: { targetBusinessId: true },
  });
  res.json(follows.map((f) => f.targetBusinessId));
});

// DELETE /api/marketplace/:id
router.delete("/:id", async (req, res) => {
  const existing = await prisma.marketplaceListing.findFirst({
    where: { id: req.params.id, businessId: req.businessId },
  });
  if (!existing) return res.status(404).json({ error: "Лістинг не знайдено" });

  await prisma.marketplaceListing.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

// POST /api/marketplace/:id/take — "взяти на дроп": створює товар у власному каталозі
// дропера. Ціна = suggestedPrice (якщо є, інакше dropPrice), собівартість = dropPrice
// (базова ціна за 1 шт — те, що дропер винен постачальнику за одиницю). Заодно заводить
// MarketplaceDeal — угоду, по якій далі й рахується рейтинг надійності (shipped -> paid -> відгук).
router.post("/:id/take", async (req, res) => {
  const listing = await prisma.marketplaceListing.findFirst({ where: { id: req.params.id, active: true } });
  if (!listing) return res.status(404).json({ error: "Лістинг не знайдено" });
  if (listing.businessId === req.businessId) {
    return res.status(400).json({ error: "Не можна взяти власний лістинг" });
  }

  const product = await prisma.product.create({
    data: {
      businessId: req.businessId,
      name: listing.name,
      price: listing.suggestedPrice || listing.dropPrice,
      cost: listing.dropPrice,
      sourceListingId: listing.id,
    },
  });

  await prisma.marketplaceDeal.create({
    data: {
      listingId: listing.id,
      supplierBusinessId: listing.businessId,
      dropperBusinessId: req.businessId,
      productId: product.id,
      qty: Number(req.body.qty) > 0 ? Number(req.body.qty) : 1,
    },
  });

  res.status(201).json(product);
});

const dealInclude = {
  listing: { select: { id: true, name: true } },
  supplierBusiness: { select: { id: true, name: true } },
  dropperBusiness: { select: { id: true, name: true } },
  reviews: true,
};

// GET /api/marketplace/deals?role=dropper|supplier — свої угоди (обидві ролі: узяв сам / у мене взяли)
router.get("/deals", async (req, res) => {
  const role = req.query.role === "supplier" ? "supplierBusinessId" : "dropperBusinessId";
  const deals = await prisma.marketplaceDeal.findMany({
    where: { [role]: req.businessId },
    include: dealInclude,
    orderBy: { createdAt: "desc" },
  });
  res.json(deals);
});

// PATCH /api/marketplace/deals/:id — { status?, ttn? }
// Дропер переводить "taken" -> "shipped" (лишає ttn — підтвердження, що відправив клієнту);
// постачальник переводить "shipped" -> "paid" (підтверджує, що розрахувався з дропером).
// Кожна сторона може міняти лише свою частину угоди.
router.patch("/deals/:id", async (req, res) => {
  const deal = await prisma.marketplaceDeal.findUnique({ where: { id: req.params.id } });
  if (!deal) return res.status(404).json({ error: "Угоду не знайдено" });

  const isDropper = deal.dropperBusinessId === req.businessId;
  const isSupplier = deal.supplierBusinessId === req.businessId;
  if (!isDropper && !isSupplier) return res.status(403).json({ error: "Це не ваша угода" });

  const { status, ttn } = req.body;
  const data = {};

  if (status !== undefined) {
    if (isDropper && deal.status === "taken" && status === "shipped") data.status = "shipped";
    else if (isSupplier && deal.status === "shipped" && status === "paid") data.status = "paid";
    // Скасувати можна лише те, що ще не завершене виплатою — інакше вже розрахована
    // угода (гроші передані) могла мовчки "зникнути" зі статистики/рейтингу заднім числом.
    else if (status === "cancelled" && ["taken", "shipped"].includes(deal.status)) data.status = "cancelled";
    else return res.status(400).json({ error: "Недопустимий перехід статусу для цієї ролі" });
  }
  if (ttn !== undefined && isDropper) data.ttn = ttn || null;

  const updated = await prisma.marketplaceDeal.update({ where: { id: req.params.id }, data, include: dealInclude });
  res.json(updated);
});

// POST /api/marketplace/deals/:id/review — { rating: 1-5, comment? } — залишити відгук
// контрагенту по угоді (один відгук з одного боку на одну угоду, і тільки після paid).
router.post("/deals/:id/review", async (req, res) => {
  const deal = await prisma.marketplaceDeal.findUnique({ where: { id: req.params.id } });
  if (!deal) return res.status(404).json({ error: "Угоду не знайдено" });

  const isDropper = deal.dropperBusinessId === req.businessId;
  const isSupplier = deal.supplierBusinessId === req.businessId;
  if (!isDropper && !isSupplier) return res.status(403).json({ error: "Це не ваша угода" });
  if (deal.status !== "paid") return res.status(400).json({ error: "Відгук можна лишити тільки після завершення угоди (виплати)" });

  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "rating має бути цілим числом від 1 до 5" });
  }

  const toBusinessId = isDropper ? deal.supplierBusinessId : deal.dropperBusinessId;

  try {
    const review = await prisma.marketplaceReview.create({
      data: { dealId: deal.id, fromBusinessId: req.businessId, toBusinessId, rating, comment: req.body.comment || null },
    });
    res.status(201).json(review);
  } catch (err) {
    if (err.code === "P2002") return res.status(400).json({ error: "Ви вже лишили відгук по цій угоді" });
    throw err;
  }
});

// GET /api/marketplace/:id/messages — переписка з власником лістингу
router.get("/:id/messages", async (req, res) => {
  const listing = await prisma.marketplaceListing.findUnique({ where: { id: req.params.id } });
  if (!listing) return res.status(404).json({ error: "Лістинг не знайдено" });

  const messages = await prisma.marketplaceMessage.findMany({
    where: {
      listingId: req.params.id,
      OR: [
        { fromBusinessId: req.businessId, toBusinessId: listing.businessId },
        { fromBusinessId: listing.businessId, toBusinessId: req.businessId },
      ],
    },
    orderBy: { createdAt: "asc" },
  });

  // Відкрив переписку — усе адресоване мені в ній вважається прочитаним.
  await prisma.marketplaceMessage.updateMany({
    where: { listingId: req.params.id, toBusinessId: req.businessId, read: false },
    data: { read: true },
  });

  res.json(messages);
});

// POST /api/marketplace/:id/messages — { text } написати власнику лістингу (або відповісти)
router.post("/:id/messages", async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "Потрібне поле text" });

  const listing = await prisma.marketplaceListing.findUnique({ where: { id: req.params.id } });
  if (!listing) return res.status(404).json({ error: "Лістинг не знайдено" });

  const toBusinessId = listing.businessId === req.businessId ? req.body.toBusinessId : listing.businessId;
  if (!toBusinessId) return res.status(400).json({ error: "Потрібне поле toBusinessId (відповідь власнику листингу)" });

  // Власник лістингу може лише ВІДПОВІДАТИ тим, хто вже йому писав про цей лістинг —
  // інакше toBusinessId (довільний businessId з тіла запиту) дозволяв написати першим
  // будь-якому чужому бізнесу без жодного попереднього контакту.
  if (listing.businessId === req.businessId) {
    const priorContact = await prisma.marketplaceMessage.findFirst({
      where: { listingId: listing.id, fromBusinessId: toBusinessId, toBusinessId: req.businessId },
    });
    if (!priorContact) return res.status(400).json({ error: "Цей бізнес ще не писав про цей лістинг" });
  }

  const message = await prisma.marketplaceMessage.create({
    data: { listingId: listing.id, fromBusinessId: req.businessId, toBusinessId, text },
  });
  res.status(201).json(message);
});

// GET /api/marketplace/meta/conversations — усі листи, де я учасник, згруповані по лістингу+співрозмовнику.
// Розмови, які я сам прибрав (MarketplaceConversationHidden), не показуються — АЛЕ якщо
// співрозмовник написав щось нове ПІСЛЯ того, як я прибрав, розмова повертається сама
// (те саме, що й з архівованими чатами клієнтів — нове повідомлення важливіше за старе "прибрав").
router.get("/meta/conversations", async (req, res) => {
  const [messages, hidden] = await Promise.all([
    prisma.marketplaceMessage.findMany({
      where: { OR: [{ fromBusinessId: req.businessId }, { toBusinessId: req.businessId }] },
      include: {
        listing: { select: { id: true, name: true } },
        fromBusiness: { select: { id: true, name: true } },
        toBusiness: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.marketplaceConversationHidden.findMany({ where: { businessId: req.businessId } }),
  ]);
  const hiddenAtByKey = new Map(hidden.map((h) => [`${h.listingId}:${h.otherBusinessId}`, h.hiddenAt]));

  const byKey = new Map();
  for (const m of messages) {
    const otherId = m.fromBusinessId === req.businessId ? m.toBusinessId : m.fromBusinessId;
    const otherName = m.fromBusinessId === req.businessId ? m.toBusiness.name : m.fromBusiness.name;
    const key = `${m.listingId}:${otherId}`;
    const hiddenAt = hiddenAtByKey.get(key);
    if (hiddenAt && m.createdAt <= hiddenAt) continue; // прибрано і нічого новішого немає — не показуємо
    if (!byKey.has(key)) {
      byKey.set(key, {
        listingId: m.listingId,
        listingName: m.listing.name,
        otherBusinessId: otherId,
        otherBusinessName: otherName,
        lastMessage: m.text,
        lastMessageAt: m.createdAt,
        unreadCount: 0,
      });
    }
    if (m.toBusinessId === req.businessId && !m.read) {
      byKey.get(key).unreadCount += 1;
    }
  }

  res.json(Array.from(byKey.values()));
});

// DELETE /api/marketplace/meta/conversations/:listingId/:otherBusinessId — "видалити чат"
// лише для мене (businessId з токена). Співрозмовник і далі бачить усю переписку як є.
router.delete("/meta/conversations/:listingId/:otherBusinessId", async (req, res) => {
  const { listingId, otherBusinessId } = req.params;
  await prisma.marketplaceConversationHidden.upsert({
    where: { businessId_listingId_otherBusinessId: { businessId: req.businessId, listingId, otherBusinessId } },
    update: { hiddenAt: new Date() },
    create: { businessId: req.businessId, listingId, otherBusinessId },
  });
  res.status(204).end();
});

// --- Імпорт лістингів з Excel/CSV/Google Sheets ---
// Формат: один рядок = одна цінова сходинка (від кількості + ціна). Рядки з однаковою
// "назвою" групуються в один лістинг — рядок з "від кількості" = 1 (або порожнім) стає
// базовою dropPrice, решта — додатковими опт-сходинками. Фото — посилання, можна кілька
// через кому (до 9).
function normalizeListingRow(row) {
  const keys = Object.keys(row);
  const find = (...aliases) => {
    const key = keys.find((k) => aliases.includes(String(k).trim().toLowerCase()));
    return key !== undefined ? row[key] : undefined;
  };
  return {
    name: find("назва", "name", "товар", "product"),
    category: find("категорія", "category"),
    description: find("опис", "description"),
    photos: find("фото", "photo", "image", "зображення", "photo url"),
    qtyFrom: find("від кількості", "qty_from", "quantity_from", "мінімальна кількість", "min qty", "від"),
    price: find("ціна", "price", "опт-ціна", "wholesale price", "опт", "дроп-ціна"),
  };
}

async function importListingRows(businessId, rows) {
  const grouped = new Map();
  const errors = [];

  for (const raw of rows) {
    const { name, category, description, photos, qtyFrom, price } = normalizeListingRow(raw);
    if (!name || price == null) {
      errors.push({ row: raw, reason: "Відсутнє поле назва/ціна" });
      continue;
    }
    const key = String(name);
    if (!grouped.has(key)) {
      grouped.set(key, {
        name: key,
        category: category ? normalizeCategory(String(category)) : "Інше",
        description: description ? String(description) : null,
        photos: photos ? String(photos).split(",").map((s) => s.trim()).filter(Boolean) : [],
        rows: [],
      });
    }
    const entry = grouped.get(key);
    if (!entry.description && description) entry.description = String(description);
    if (entry.photos.length === 0 && photos) {
      entry.photos = String(photos).split(",").map((s) => s.trim()).filter(Boolean);
    }
    entry.rows.push({ minQty: qtyFrom ? Number(qtyFrom) : 1, price: Number(price) });
  }

  let created = 0;
  for (const listing of grouped.values()) {
    const sorted = listing.rows.sort((a, b) => a.minQty - b.minQty);
    const dropRow = sorted.find((r) => r.minQty <= 1) || sorted[0];
    const tiers = normalizeTiers(sorted.filter((r) => r !== dropRow));

    await prisma.marketplaceListing.create({
      data: {
        businessId,
        name: listing.name,
        category: listing.category,
        description: listing.description,
        photos: normalizePhotos(listing.photos),
        dropPrice: dropRow.price,
        priceTiers: { create: tiers },
      },
    });
    created += 1;
  }

  return { created, errors };
}

// POST /api/marketplace/import — завантаження файлу .xlsx/.csv (multipart/form-data, поле "file")
router.post("/import", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Файл не додано (поле 'file')" });
  try {
    const isCsv = req.file.originalname?.toLowerCase().endsWith(".csv");
    const workbook = isCsv
      ? XLSX.read(req.file.buffer.toString("utf8"), { type: "string" })
      : XLSX.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });
    const result = await importListingRows(req.businessId, rows);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: "Не вдалось прочитати файл: " + err.message });
  }
});

// POST /api/marketplace/import-sheet-url — { url } посилання на Google Sheets
router.post("/import-sheet-url", async (req, res) => {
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
    const result = await importListingRows(req.businessId, rows);
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error:
        "Не вдалось завантажити таблицю. Перевір, що доступ відкрито (Файл → Поділитися → Всі, хто має посилання).",
    });
  }
});

module.exports = router;
