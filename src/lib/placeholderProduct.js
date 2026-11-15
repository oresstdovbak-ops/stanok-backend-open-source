const prisma = require("./prisma");

// РІВНО ОДИН "Невизначений товар" на бізнес — використовується Prom/Rozetka/Kasta
// order-import (services/prom.js, rozetka.js, kasta.js), коли позицію замовлення не вдалось
// зіставити з жодним товаром каталогу (ні по externalIds, ні по article). Order.productId —
// обов'язкове поле (не можна створити замовлення взагалі без товару), тож повністю "нічого
// не створювати" тут неможливо — але замість того, щоб заводити НОВИЙ Product на КОЖНЕ таке
// замовлення (як було раніше — і ці товари потрапляли в YML-фід, який Prom сам вичитує й
// СТВОРЮЄ як нові товари на реальному кабінеті клієнта, живий інцидент на FOTONX 2026-09-18),
// усі незматчені замовлення тепер діляться ОДНИМ і тим самим товаром-заглушкою. isPlaceholder —
// такий товар ніколи не потрапляє в жоден фід/пуш на жодну платформу (див. фільтр у
// routes/products.js GET /prom-feed і POST /sync-stock). Власник бачить замовлення з
// "Невизначений товар" і може вручну поправити пізніше (дозаповнити артикул/собівартість —
// це змінить лише конкретний Order.productId ручним редагуванням, самої заглушки не чіпає).
const PLACEHOLDER_NAME = "Невизначений товар";

async function getOrCreatePlaceholderProduct(businessId) {
  const existing = await prisma.product.findFirst({
    where: { businessId, isPlaceholder: true },
  });
  if (existing) return existing;

  // findFirst+create без транзакції теоретично може створити дублікат при двох синках, що
  // стартували одночасно (Prom+Rozetka+Kasta крони — усі раз на 2 хв) — не критично (обидва
  // мають isPlaceholder:true, обидва однаково виключені з фіда), тож не ускладнюємо
  // транзакцією/lock заради рідкісної гонки без реальних наслідків.
  return prisma.product.create({
    data: { businessId, name: PLACEHOLDER_NAME, price: 0, cost: 0, isPlaceholder: true },
  });
}

module.exports = { getOrCreatePlaceholderProduct, PLACEHOLDER_NAME };
