const prisma = require("./prisma");

// Ринок: коли товар прив'язаний до лістингу (MarketplaceListing.stockProductId, див.
// routes/marketplace.js) і його залишок падає до 0 — лістинг автоматично йде в неактивні,
// щоб інші власники CRM не бачили в наявності те, чого фізично нема. Коли залишок знову
// з'являється (нова поставка/поповнення у вкладці "Товари") — лістинг так само автоматично
// повертається в активні. Викликається звідусіль, де може змінитись Product.stock: ручне
// редагування (routes/products.js PATCH) і автосписання за замовленням
// (productStockDeduction.js). Лістинги БЕЗ прив'язки цей виклик не чіпає (updateMany з
// порожнім where нічого не знайде) — там active і далі керує сам власник вручну.
async function syncListingActiveForStock(productId, newStock) {
  await prisma.marketplaceListing.updateMany({
    where: { stockProductId: productId },
    data: { active: newStock > 0 },
  });
}

module.exports = { syncListingActiveForStock };
