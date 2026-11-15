const prisma = require("./prisma");
const { syncListingActiveForStock } = require("./marketplaceListingSync");

// Склад і замовлення. Є ДВА правила, залежно від Order.stockOnCreate:
//
// 1) НОВЕ (stockOnCreate = true, з 2026-09-18): товар списується ОДРАЗУ при створенні
//    замовлення (reserveStockForOrder) і НЕ списується вдруге, коли НП підтверджує "видано".
//    Назад на склад товар повертається лише коли відмовну посилку відправник ФАКТИЧНО забрав
//    (novaposhta.js → syncReturnsForIntegration, або кнопка "Повернення отримано"), а не
//    коли НП просто виставила статус "відмова" — поки посилка їде назад, товару в руках нема.
//    Так само повертаємо, якщо замовлення видалили, поки воно ще "new" (посилку не здавали).
//
// 2) СТАРЕ (stockOnCreate = false): замовлення, створені ДО цього правила — списуються при
//    delivered (deductProductStockForOrder нижче), відмова склад не чіпає. Свідомо не
//    міняємо заднім числом, щоб не зсунути залишки клієнтів.

// Що саме треба списати за замовленням: [{ productId, qty }] — лише реальні товари каталогу
// (без заглушки "Невизначений товар" і без дроп-товарів з Ринку: їхня наявність — чуже
// sourceListing.qtyAvailable, не власне поле stock). Та сама арифметика кількості, що була у
// старому deductProductStockForOrder.
async function computeDeductions(order) {
  const deductions = [];

  const product = await prisma.product.findUnique({
    where: { id: order.productId },
    select: { sourceListingId: true, price: true, dropPrice: true, isPlaceholder: true },
  });
  if (product && !product.sourceListingId && !product.isPlaceholder) {
    let qty;
    if (order.extraItems || order.qty !== 1) {
      // "Створити ТТН" дає явне поле кількості (+ окремі товари в extraItems) — довіряємо
      // йому напряму. Коли в накладній кілька РІЗНИХ товарів, сума замовлення покриває їх усіх,
      // тож співвідношення amount/ціна для основного товару вже нічого не значить.
      qty = order.qty;
    } else {
      // Старі шляхи створення (чат "Нове замовлення", Jarvis) не мають поля кількості — якщо
      // клієнт/дропер узяв 2+ шт одним накладеним платежем, це видно лише з того, що сума
      // кратна ціні за 1 шт. Партнерські (дроп) замовлення звіряємо з dropPrice.
      const chat = order.chatId
        ? await prisma.chat.findUnique({ where: { id: order.chatId }, select: { category: true } })
        : null;
      const unitPrice = chat?.category === "partner" && product.dropPrice ? product.dropPrice : product.price;
      qty = unitPrice > 0 ? Math.max(1, Math.round(order.amount / unitPrice)) : 1;
    }
    deductions.push({ productId: order.productId, qty });
  }

  // Додаткові товари в тій самій накладній — кожен за своїм qty. Допункти, вписані вручну без
  // прив'язки до каталогу, мають productId: null — такі не чіпаємо (prisma падає на `in: [null]`).
  if (Array.isArray(order.extraItems) && order.extraItems.length > 0) {
    const extraIds = order.extraItems.map((i) => i.productId).filter(Boolean);
    if (extraIds.length > 0) {
      const extraProducts = await prisma.product.findMany({
        where: { id: { in: extraIds } },
        select: { id: true, sourceListingId: true, isPlaceholder: true },
      });
      const byId = new Map(extraProducts.map((p) => [p.id, p]));
      for (const item of order.extraItems) {
        const extraProduct = item.productId ? byId.get(item.productId) : null;
        if (extraProduct && !extraProduct.sourceListingId && !extraProduct.isPlaceholder) {
          deductions.push({ productId: item.productId, qty: item.qty });
        }
      }
    }
  }
  return deductions;
}

// direction: -1 списати, +1 повернути.
async function applyDeductions(deductions, direction) {
  for (const d of deductions) {
    const updated = await prisma.product
      .update({
        where: { id: d.productId },
        data: { stock: { [direction < 0 ? "decrement" : "increment"]: d.qty } },
        select: { stock: true },
      })
      // Товар могли видалити за час доставки — тоді повертати вже нікуди, це не помилка.
      .catch((err) => (err.code === "P2025" ? null : Promise.reject(err)));
    if (updated) await syncListingActiveForStock(d.productId, updated.stock);
  }
}

// НОВЕ правило: списати при створенні замовлення. Ідемпотентно — умовний updateMany як
// "замок" (count === 1 лише для одного виклику), тож повторний виклик/гонка двох крон-задач
// не спише двічі. Повертає true, якщо списання відбулось саме зараз.
async function reserveStockForOrder(order) {
  const claimed = await prisma.order.updateMany({
    where: { id: order.id, stockOnCreate: false },
    data: { stockOnCreate: true },
  });
  if (claimed.count !== 1) return false;

  const deductions = await computeDeductions(order);
  await applyDeductions(deductions, -1);
  await prisma.order.update({ where: { id: order.id }, data: { stockDeducted: deductions } });
  return true;
}

// Повернути на склад рівно те, що списали при створенні. Один раз (stockReturnedAt-замок).
// Для старих замовлень (stockOnCreate=false) нічого не робить — там склад при відмові не
// списувався. Повертає true, якщо повернення відбулось саме зараз.
async function restoreStockForOrder(order) {
  const claimed = await prisma.order.updateMany({
    where: { id: order.id, stockOnCreate: true, stockReturnedAt: null },
    data: { stockReturnedAt: new Date() },
  });
  if (claimed.count !== 1) return false;

  const fresh = await prisma.order.findUnique({ where: { id: order.id }, select: { stockDeducted: true } });
  const deductions = Array.isArray(fresh?.stockDeducted) ? fresh.stockDeducted : [];
  await applyDeductions(deductions, +1);
  return true;
}

// Замовлення видаляють: якщо посилку ще не здавали (status "new") — товар нікуди не поїхав,
// повертаємо на склад. Для transit/delivered/refused не повертаємо автоматично: товар у
// дорозі/в клієнта/їде назад — його повернення визначається фактичним поверненням посилки.
async function restoreStockOnDelete(order) {
  if (order.status !== "new") return false;
  return restoreStockForOrder(order);
}

// СТАРЕ правило (stockOnCreate=false): списання при delivered. Лишається як було.
async function deductProductStockForOrder(order) {
  const deductions = await computeDeductions(order);
  await applyDeductions(deductions, -1);
}

module.exports = { deductProductStockForOrder, reserveStockForOrder, restoreStockForOrder, restoreStockOnDelete };
