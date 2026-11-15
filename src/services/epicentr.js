const axios = require("axios");

// Епіцентр Маркетплейс Merchant API (merchant-api.epicentrm.com.ua/swagger, інструкція —
// supportm.epicentrk.ua/robota-z-endpointamy-api-onovlennia-tsin-ta-naiavnosti). Авторизація —
// Bearer-токен з кабінету (Налаштування компанії → API); без токена API відповідає
// 403 {"message":"Auth token is not provided"} — перевірено живим запитом.
const EPICENTR_API_URL = "https://merchant-api.epicentrm.com.ua";

function classifyEpicentrError(err) {
  const status = err.response?.status;
  const data = err.response?.data;
  if (status === 401 || status === 403) {
    // Живі відповіді: 403 {"message":"Auth token is not provided"} / {"message":"Invalid token"}.
    // Інший текст при 403 — це вже не токен (напр. компанії не відкрито доступ до API), показуємо як є.
    const message = data && typeof data === "object" && data.message ? String(data.message) : "";
    if (!message || /token/i.test(message)) {
      return "Епіцентр не прийняв токен — перевір його в кабінеті (Налаштування компанії → API) і перепідключи в «Інтеграціях»";
    }
    return `Епіцентр відмовив у доступі: ${message.slice(0, 200)}`;
  }
  if (status === 429) return "Епіцентр: забагато запитів, спробуй за кілька хвилин";
  if (data && typeof data === "object") {
    if (data.message) return `Епіцентр: ${String(data.message).slice(0, 200)}`;
    return `Епіцентр відхилив запит: ${JSON.stringify(data).slice(0, 200)}`;
  }
  if (status) return `Епіцентр API повернув неочікувану відповідь (HTTP ${status})`;
  return err.message;
}

// У Епіцентру НЕМА кількості на складі — лише одне з трьох значень наявності. Тому залишок CRM
// зводимо до нього: є хоч 1 шт. — "в наявності"; 0 — на вибір власника (Business.stockZeroPresence,
// той самий перемикач, що й для Prom): "під замовлення" або "немає в наявності".
function availabilityFor(stock, zeroPresence) {
  if (stock > 0) return "in_stock";
  return zeroPresence === "order" ? "under_the_order" : "not_available";
}

// Розшифровка кодів помилок Епіцентру, які власник реально може побачити при пуші наявності.
function describeItemError(item) {
  const raw = item?.errors ? JSON.stringify(item.errors) : "";
  if (raw.includes("validation.identifier.required")) return "артикул не передано";
  if (item?.status === "forbidden") return "товар з таким артикулом не знайдено в кабінеті Епіцентру";
  return raw.slice(0, 200) || "Епіцентр не прийняв оновлення";
}

// POST /v1/offers — масове оновлення наявності. Товар шукаємо за АРТИКУЛОМ (поле sku = «Артикул»
// у кабінеті Епіцентру, має збігатися буква в букву), тож окремий зв'язок (externalIds), як у
// Rozetka/Kasta, тут не потрібен. Шлемо ТІЛЬКИ availability, ціну не чіпаємо.
// Відповідь — статус ПО КОЖНОМУ запису:
//   enqueued / processed — прийнято;
//   skipped   — значення вже таке саме на Епіцентрі (batch_update.item.cache_noop): для нас це успіх;
//   forbidden — артикул не знайдено у цій компанії або помилка в даних.
// Інструкція каже "до 1000 змін у запиті", але опис помилки validation.count.max — "більше 200",
// тож беремо менше з двох.
// products: [{ id, sku, stock }]. Повертає { updated: [id товару CRM], failed: { id товару CRM: причина } }.
const EPICENTR_PUSH_CHUNK_SIZE = 200;
async function pushStockToEpicentr(integration, products, { zeroPresence } = {}) {
  const token = integration.credentials?.token;
  if (!token) throw new Error("Епіцентр не підключено");

  // Один артикул — один запис: дублікати в списку Епіцентр пропускає (обробляє лише останній).
  const bySku = new Map();
  for (const p of products) {
    const entry = bySku.get(p.sku) || { sku: p.sku, stock: 0, ids: [] };
    entry.stock = Math.max(entry.stock, p.stock || 0);
    entry.ids.push(p.id);
    bySku.set(p.sku, entry);
  }
  const entries = [...bySku.values()];

  const updated = [];
  const failed = {};
  for (let i = 0; i < entries.length; i += EPICENTR_PUSH_CHUNK_SIZE) {
    const chunk = entries.slice(i, i + EPICENTR_PUSH_CHUNK_SIZE);
    const { data } = await axios.post(
      `${EPICENTR_API_URL}/v1/offers`,
      { items: chunk.map((e) => ({ sku: e.sku, availability: availabilityFor(e.stock, zeroPresence) })) },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" }, timeout: 20000 }
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    // Записи відповіді йдуть у тому ж порядку, що й у запиті; на випадок, якщо кількість не
    // збіглась, — шукаємо за артикулом.
    const sameOrder = items.length === chunk.length;
    chunk.forEach((e, idx) => {
      const item = sameOrder ? items[idx] : items.find((it) => it?.sku != null && String(it.sku) === e.sku);
      const ok = item && ["enqueued", "processed", "skipped"].includes(item.status);
      if (ok) updated.push(...e.ids);
      else for (const id of e.ids) failed[id] = item ? describeItemError(item) : "Епіцентр не повернув результат по цьому товару";
    });
  }
  return { updated, failed };
}

module.exports = { pushStockToEpicentr, classifyEpicentrError, availabilityFor };
