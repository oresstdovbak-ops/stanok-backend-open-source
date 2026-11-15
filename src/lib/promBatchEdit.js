// Пакетне редагування товарів на Prom (POST /products/edit і /products/edit_by_external_id) і
// правильне читання його відповіді.
//
// Живий інцидент 2026-10-08 (клієнт FOTONX: «синхронізував, а CRM каже помилка / не видно, що
// оновилось»). Перевірено живими запитами на його кабінеті, як Prom насправді відповідає:
//   • processed_ids — лише товари, у яких щось РЕАЛЬНО ЗМІНИЛОСЬ;
//   • товар, у якого на Prom уже стоїть те саме число, Prom не згадує взагалі — ні в
//     processed_ids, ні в errors (це не збій: залишок і так збігається);
//   • неіснуючий товар — завжди явна помилка {"id": "Продукт не найден"};
//   • відхилений товар (напр. оптовий без «Мінімального замовлення») — явна помилка, решту
//     пачки Prom при цьому обробляє нормально.
// Раніше код рахував успіхом лише processed_ids. Через це: кнопка пуша одного товару показувала
// «товар не знайдено на платформі», коли залишок на Prom уже збігався; великий пуш писав
// «оновлено 11» зі 162; а товар не позначався пушнутим (Product.stockPushedValue), тож автопуш
// слав би весь каталог знову щохвилини.

// post(items) → тіло відповіді Prom ({ processed_ids, errors }). items: [{ id, ... }].
// Повертає { processedIds: string[] (змінено), unchangedIds: string[] (уже збігалось),
//            errors: { [id]: причина } }.
async function editInBatches(items, post, { chunkSize = 100 } = {}) {
  const processedIds = [];
  const unchangedIds = [];
  const errors = {};
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const data = await post(chunk);
    // Тіло без processed_ids/errors (HTML, {"error": ...}) — це не «все збігається», а збій запиту.
    if (!data || typeof data !== "object" || !Array.isArray(data.processed_ids)) {
      throw new Error(`Prom повернув неочікувану відповідь: ${JSON.stringify(data ?? null).slice(0, 200)}`);
    }
    const ok = new Set(data.processed_ids.map(String));
    const rejected = data.errors && typeof data.errors === "object" ? data.errors : {};
    Object.assign(errors, rejected);
    for (const p of chunk) {
      const id = String(p.id);
      if (ok.has(id)) processedIds.push(id);
      else if (!(id in rejected)) unchangedIds.push(id);
    }
  }
  return { processedIds, unchangedIds, errors };
}

// Причина відмови Prom по одному товару → текст для власника. Prom віддає її і рядком, і
// вкладеним об'єктом ({"_schema": {"minimum_order_quantity": ["..."]}}, {"id": "Продукт не найден"}).
function describePromItemError(reason) {
  const raw = typeof reason === "string" ? reason : JSON.stringify(reason ?? "");
  if (/minimum_order_quantity/.test(raw)) {
    return "на Prom товар продається оптом, але не заповнено «Мінімальне замовлення» — заповни його в кабінеті Prom, інакше Prom не приймає зміну залишку";
  }
  if (/не найден|не знайден|not found/i.test(raw)) return "товар не знайдено на Prom (оголошення видалено або артикул не збігається)";
  return raw.slice(0, 200);
}

module.exports = { editInBatches, describePromItemError };
