// Пул ключів Groq/Mistral для DUM-E. Живий інцидент 2026-09-14: спільний єдиний
// GROQ_API_KEY б'ється об вузький 8000 токенів/хв ліміт (спільний на ВСІХ бізнесів
// платформи) вже за кілька запитів поспіль, а запасний MISTRAL_API_KEY того ж дня виявився
// заблокований на рівні акаунта (console.mistral.ai — "немає доступу", навіть анонімно; не
// рятує ні оплата, ні очікування — рахунок явно не про "почекати ще трохи"). Рішення:
// кілька окремих акаунтів на кожного провайдера замість одного — GROQ_API_KEY,
// GROQ_API_KEY_2, GROQ_API_KEY_3, ... (те саме MISTRAL_API_KEY_N) підхоплюються
// автоматично з env, без зміни коду при додаванні ще одного акаунта в майбутньому.
function collectKeys(baseName) {
  const keys = [];
  if (process.env[baseName]) keys.push(process.env[baseName]);
  let i = 2;
  while (process.env[`${baseName}_${i}`]) {
    keys.push(process.env[`${baseName}_${i}`]);
    i += 1;
  }
  return keys;
}

// Раунд-робін по пулу + коротке "охолодження" ключа, що щойно впіймав 429 — наступний виклик
// (навіть у зовсім іншому запиті/бізнесі, бо пул спільний на весь процес) одразу бере ІНШИЙ
// ключ пулу, а не знову той самий, який все одно ще не відновився.
function makePool(keys) {
  let cursor = 0;
  const cooldownUntil = new Map(); // key -> timestamp ms, до якого не пропонувати цей ключ

  function next() {
    if (keys.length === 0) return null;
    const now = Date.now();
    for (let attempt = 0; attempt < keys.length; attempt++) {
      const key = keys[cursor % keys.length];
      cursor += 1;
      if ((cooldownUntil.get(key) || 0) <= now) return key;
    }
    // усі ключі зараз "охолоджуються" — все одно віддаємо якийсь: спроба з живим шансом на
    // 429 краще за гарантовану відмову без жодного запиту.
    return keys[cursor % keys.length];
  }

  function markRateLimited(key, cooldownMs = 60000) {
    if (key) cooldownUntil.set(key, Date.now() + cooldownMs);
  }

  return {
    next,
    markRateLimited,
    get size() {
      return keys.length;
    },
  };
}

const groqPool = makePool(collectKeys("GROQ_API_KEY"));
const mistralPool = makePool(collectKeys("MISTRAL_API_KEY"));

module.exports = { groqPool, mistralPool };
