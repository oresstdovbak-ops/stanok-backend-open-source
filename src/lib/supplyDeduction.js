const prisma = require("./prisma");

// Автосписання матеріалів/подарунків (SupplyItem) при створенні реальної ЕН — той самий
// момент, коли власник фактично пакує посилку. Списує:
//  1) універсальні матеріали (productId === null, qtyPerShipment > 0) — в КОЖНУ посилку,
//     завжди рівно qtyPerShipment, незалежно від кількості товару;
//  2) матеріали, прив'язані саме до товару (productId проставлено) — qtyPerShipment тут це
//     "на ОДНУ одиницю товару", а не на посилку: якщо в накладній 2-3 пари, а не одна (order.qty
//     чи відповідний extraItems[].qty), матеріал списується стільки ж разів. Власник явно просив
//     це виправити — раніше фіксоване число списувалось один раз незалежно від кількості пар.
// qtyPerShipment = -1 — режим "1 на модель": у посилку йде РІВНО ОДНА штука цієї категорії
// (напр. один чохол на одну продану модель), а який саме варіант (колір/модель) — обирає
// власник при створенні накладної (поле createTtn.supplyPick з id варіанта) або, якщо вибір
// не передано, списується перший наявний на складі.
// Best-effort і мовчазний: помилка тут не повинна ламати щойно створену ЕН.
async function deductSupplyItemsForOrder(businessId, order, opts = {}) {
  try {
    const productIds = [order.productId, ...((order.extraItems || []).map((i) => i.productId).filter(Boolean))];

    // Кількість кожного товару в цій накладній — множник для матеріалів, прив'язаних саме
    // до нього (див. коментар вище).
    const qtyByProductId = new Map();
    qtyByProductId.set(order.productId, (qtyByProductId.get(order.productId) || 0) + (order.qty || 1));
    for (const extra of order.extraItems || []) {
      if (!extra.productId) continue;
      qtyByProductId.set(extra.productId, (qtyByProductId.get(extra.productId) || 0) + (Number(extra.qty) || 1));
    }

    const items = await prisma.supplyItem.findMany({
      where: {
        businessId,
        qtyPerShipment: { not: 0 },
        OR: [{ productId: null }, { productId: { in: productIds } }],
      },
      orderBy: [{ stock: "desc" }, { createdAt: "asc" }],
    });

    // Власник може передати, який саме варіант "1 на модель" покласти: { [supplyId]: qty }
    const pick = (opts && opts.supplyPick) || {};
    const pickIds = new Set(Object.keys(pick).filter((id) => Number(pick[id]) > 0));
    // Категорії, для яких у цій посилці вже взяли "1 на модель" — щоб не взяти два чохли
    // одного типу, якщо в списку кілька варіантів (чорний/білий/синій).
    const usedOnePerCategory = new Set();

    const updates = [];
    // 1) Спершу ЯВНО обрані власником варіанти (supplyPick) — вони мають пріоритет,
    //    навіть якщо інший варіант категорії має більший залишок.
    for (const item of items) {
      if (!pickIds.has(item.id)) continue;
      if (item.qtyPerShipment === -1) {
        const qty = Math.max(1, Math.round(Number(pick[item.id]) || 1));
        updates.push(prisma.supplyItem.update({ where: { id: item.id }, data: { stock: { decrement: qty } } }));
        usedOnePerCategory.add(item.category);
      }
    }
    // 2) Решта: автосписання. Для qtyPerShipment=-1 — лише один варіант категорії.
    for (const item of items) {
      if (pickIds.has(item.id)) continue; // вже оброблено вище
      if (item.qtyPerShipment === -1) {
        if (usedOnePerCategory.has(item.category)) continue;
        if (item.stock <= 0) continue; // немає на складі — пропускаємо
        updates.push(prisma.supplyItem.update({ where: { id: item.id }, data: { stock: { decrement: 1 } } }));
        usedOnePerCategory.add(item.category);
      } else {
        const multiplier = item.productId ? qtyByProductId.get(item.productId) || 1 : 1;
        updates.push(
          prisma.supplyItem.update({ where: { id: item.id }, data: { stock: { decrement: item.qtyPerShipment * multiplier } } })
        );
      }
    }

    if (updates.length > 0) {
      await prisma.$transaction(updates);
    }
  } catch (err) {
    console.error(`[supplyDeduction] бізнес ${businessId}, замовлення ${order.id}:`, err.message);
  }
}

module.exports = { deductSupplyItemsForOrder };
