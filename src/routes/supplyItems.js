const asyncRouter = require("../lib/asyncRouter");
const prisma = require("../lib/prisma");
const { requireAuth, requirePermission } = require("../lib/auth");
const { nonNegativeInt } = require("../lib/requestGuards");

const router = asyncRouter();
router.use(requireAuth);

// Матеріали/подарунки, що кладуться в посилку РАЗОМ з товаром, але самі товаром не є —
// власні коробки, чохли-подарунки під конкретну модель у різних кольорах, стікери зовні/
// всередині тощо. Власна вкладка "Матеріали" (Business.serviceStuffEnabled вмикає/вимикає
// лише показ на фронті — сам роут працює завжди).
// Категорії редаговані по бізнесу (Business.supplyCategories, settings.js) — не hardcoded
// список, тож перевіряємо проти реального списку конкретного бізнесу, а не фіксованого.
const DEFAULT_CATEGORIES = ["Коробка", "Чохол", "Стікер зовні", "Стікер всередині", "Інше"];
async function normalizeCategory(businessId, raw) {
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { supplyCategories: true } });
  const categories = business?.supplyCategories?.length ? business.supplyCategories : DEFAULT_CATEGORIES;
  return categories.includes(raw) ? raw : categories[categories.length - 1] || "Інше";
}

router.get("/meta/categories", async (req, res) => {
  const business = await prisma.business.findUnique({ where: { id: req.businessId }, select: { supplyCategories: true } });
  res.json(business?.supplyCategories?.length ? business.supplyCategories : DEFAULT_CATEGORIES);
});

// GET /api/supply-items — з назвою прив'язаного товару (product), якщо є
router.get("/", async (req, res) => {
  const items = await prisma.supplyItem.findMany({
    where: { businessId: req.businessId },
    include: { product: { select: { id: true, name: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json(items);
});

// POST /api/supply-items — { name, category?, variant?, cost?, stock?, qtyPerShipment?, productId?, notes? }
// qtyPerShipment — скільки штук іде в ОДНУ посилку: 0 = не списувати, N = обов'язково N шт,
// -1 = «1 на модель» (рівно одна штука категорії в посилку, який варіант — обирає власник
// при створенні накладної, supplyPick).
// productId — дозволено проставляти лише для категорій зі списку Business.supplyBindableCategories
// (settings.js) — матеріал тоді списується лише для замовлень саме цього товару, а не в кожну
// посилку. Для інших категорій productId завжди null.
router.post("/", requirePermission("products"), async (req, res) => {
  const { name, variant, notes, productId } = req.body;
  if (!name) return res.status(400).json({ error: "Потрібне поле name" });
  const category = await normalizeCategory(req.businessId, req.body.category);
  if (productId) {
    const product = await prisma.product.findFirst({ where: { id: productId, businessId: req.businessId } });
    if (!product) return res.status(400).json({ error: "Товар не знайдено" });
    const business = await prisma.business.findUnique({ where: { id: req.businessId }, select: { supplyBindableCategories: true } });
    if (!(business?.supplyBindableCategories || []).includes(category)) {
      return res.status(400).json({ error: "Для цієї категорії прив'язка до товару не увімкнена (Налаштування → Матеріали)" });
    }
  }
  const item = await prisma.supplyItem.create({
    data: {
      businessId: req.businessId,
      name,
      category,
      variant: variant || null,
      cost: req.body.cost != null && req.body.cost !== "" ? Number(req.body.cost) : 0,
      stock: req.body.stock != null && req.body.stock !== "" ? Number(req.body.stock) : 0,
      qtyPerShipment: req.body.qtyPerShipment != null && req.body.qtyPerShipment !== "" ? Number(req.body.qtyPerShipment) : 0,
      productId: productId || null,
      notes: notes || null,
    },
    include: { product: { select: { id: true, name: true } } },
  });
  res.status(201).json(item);
});

// PATCH /api/supply-items/:id
router.patch("/:id", requirePermission("products"), async (req, res) => {
  const existing = await prisma.supplyItem.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Запис не знайдено" });

  const { name, variant, notes, stock, qtyPerShipment, productId } = req.body;
  const data = {};
  if (name !== undefined) data.name = name;
  if (req.body.category !== undefined) data.category = await normalizeCategory(req.businessId, req.body.category);
  if (variant !== undefined) data.variant = variant || null;
  if (notes !== undefined) data.notes = notes || null;
  if (req.body.cost !== undefined) data.cost = Number(req.body.cost) || 0;
  if (stock !== undefined) data.stock = nonNegativeInt(stock, "Залишок");
  if (qtyPerShipment !== undefined) data.qtyPerShipment = Number(qtyPerShipment) || 0;
  if (productId !== undefined) {
    if (productId) {
      const product = await prisma.product.findFirst({ where: { id: productId, businessId: req.businessId } });
      if (!product) return res.status(400).json({ error: "Товар не знайдено" });
      const category = data.category !== undefined ? data.category : existing.category;
      const business = await prisma.business.findUnique({ where: { id: req.businessId }, select: { supplyBindableCategories: true } });
      if (!(business?.supplyBindableCategories || []).includes(category)) {
        return res.status(400).json({ error: "Для цієї категорії прив'язка до товару не увімкнена (Налаштування → Матеріали)" });
      }
    }
    data.productId = productId || null;
  }

  const item = await prisma.supplyItem.update({
    where: { id: req.params.id },
    data,
    include: { product: { select: { id: true, name: true } } },
  });
  res.json(item);
});

// GET /api/supply-items/reorder-analysis — той самий "Аналіз перезамовлення", що і для
// товарів (routes/products.js), але для матеріалів: замість "скільки на складі" — швидкість
// ВИТРАТИ матеріалу за налаштоване вікно (Business.reorderWindowDays) і скільки днів лишилось
// з урахуванням лід-тайму постачальника (Business.reorderLeadDays). Той самий тумблер і ті самі
// налаштування, що й для товарів (Налаштування → Автоматизація) — окремого вмикача нема.
//
// Швидкість витрати виводимо з тих самих замовлень (Order), що рухають склад товару, бо саме
// вони й спричиняють автосписання матеріалу (lib/supplyDeduction.js):
//  - матеріал прив'язаний до товару (productId), "Обов'язково: N шт на одиницю товару" —
//    списується N разів на кожну продану одиницю цього товару → витрата = N × продажі товару.
//  - матеріал без прив'язки (productId=null), "Обов'язково: N шт/посилку" — списується N шт.
//    у КОЖНУ накладну незалежно від товару чи кількості → витрата = N × кількість накладних.
//  - "Вибирати із категорії" (qtyPerShipment=-1) — реально в кожній накладній береться РІВНО
//    ОДНА одиниця з усіх варіантів категорії (власник обирає при створенні ЕН), а якого саме
//    варіанта — ми не логуємо історично. Наближено ділимо кількість накладних порівну між усіма
//    варіантами-"братами" тієї ж категорії (і того ж productId) — це середня оцінка, не точна.
// Як і для товарів, рахує лише order.productId (головна позиція накладної) — extraItems
// (друга+ позиція) в цю статистику поки не потрапляють.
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
  const recentDays = Math.min(10, Math.max(3, Math.round(windowDays / 4)));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const recentSince = new Date(Date.now() - recentDays * 24 * 60 * 60 * 1000);

  const [items, orders] = await Promise.all([
    prisma.supplyItem.findMany({
      where: { businessId: req.businessId, qtyPerShipment: { not: 0 } },
      include: { product: { select: { id: true, name: true } } },
    }),
    prisma.order.findMany({
      where: { businessId: req.businessId, createdAt: { gte: since }, status: { not: "refused" } },
      select: { productId: true, qty: true, createdAt: true },
    }),
  ]);

  const ordersByProductId = new Map();
  for (const o of orders) {
    if (!ordersByProductId.has(o.productId)) ordersByProductId.set(o.productId, []);
    ordersByProductId.get(o.productId).push(o);
  }

  // Кількість "братів" по категорії — для рівного ділення "Вибирати із категорії" (див. коментар вище).
  const siblingCount = new Map(); // ключ: `${category}::${productId||""}`
  for (const it of items) {
    if (it.qtyPerShipment !== -1) continue;
    const key = `${it.category}::${it.productId || ""}`;
    siblingCount.set(key, (siblingCount.get(key) || 0) + 1);
  }

  const results = items
    .map((it) => {
      const relevantOrders = it.productId ? ordersByProductId.get(it.productId) || [] : orders;
      const recentOrders = relevantOrders.filter((o) => o.createdAt >= recentSince);

      let totalUnits, recentUnits, approximate;
      if (it.qtyPerShipment === -1) {
        const siblings = siblingCount.get(`${it.category}::${it.productId || ""}`) || 1;
        totalUnits = relevantOrders.length / siblings;
        recentUnits = recentOrders.length / siblings;
        approximate = true;
      } else if (it.productId) {
        totalUnits = relevantOrders.reduce((s, o) => s + (o.qty || 1), 0) * it.qtyPerShipment;
        recentUnits = recentOrders.reduce((s, o) => s + (o.qty || 1), 0) * it.qtyPerShipment;
        approximate = false;
      } else {
        totalUnits = relevantOrders.length * it.qtyPerShipment;
        recentUnits = recentOrders.length * it.qtyPerShipment;
        approximate = false;
      }

      const overallRate = totalUnits / windowDays;
      const recentRate = recentUnits / recentDays;
      const dailyRate = Math.max(overallRate, recentRate);
      const accelerating = recentRate > overallRate * 1.3 && recentUnits >= 2;

      const daysLeft = dailyRate > 0 ? it.stock / dailyRate : null;
      const reorderNow = daysLeft != null && daysLeft <= leadDays;
      const recommendedQty = dailyRate > 0 ? Math.max(0, Math.ceil(dailyRate * leadDays * 1.5 - it.stock)) : 0;

      return {
        supplyItemId: it.id,
        name: it.name,
        category: it.category,
        variant: it.variant,
        productId: it.productId,
        productName: it.product?.name || null,
        approximate,
        usedInWindow: Number(totalUnits.toFixed(1)),
        windowDays,
        dailyRate: Number(dailyRate.toFixed(2)),
        accelerating,
        currentStock: it.stock,
        daysLeft: daysLeft != null ? Number(daysLeft.toFixed(1)) : null,
        reorderNow,
        recommendedQty,
      };
    })
    .filter((a) => a.reorderNow)
    .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));

  res.json({ leadDays, windowDays, items: results });
});

// DELETE /api/supply-items/:id
router.delete("/:id", requirePermission("products"), async (req, res) => {
  const existing = await prisma.supplyItem.findFirst({ where: { id: req.params.id, businessId: req.businessId } });
  if (!existing) return res.status(404).json({ error: "Запис не знайдено" });
  await prisma.supplyItem.delete({ where: { id: req.params.id } });
  res.status(204).end();
});

module.exports = router;
