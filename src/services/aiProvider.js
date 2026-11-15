const Anthropic = require("@anthropic-ai/sdk");
const axios = require("axios");
const { getBusinessAnthropicKey } = require("../lib/anthropicKey");
const { enqueueAiCall } = require("../lib/aiRateLimiter");
const { groqPool, mistralPool } = require("../lib/aiKeyPool");

// Кожен виклик Claude тепер будується на ключі КОНКРЕТНОГО бізнесу (lib/anthropicKey.js) —
// жодного спільного/дефолтного ключа власника платформи більше нема. timeout — без нього і
// axios, і Anthropic SDK чекають відповідь нескінченно; підвисле з'єднання інакше заморожує
// "AI-перевірка"/"Перевірити всі" назавжди без жодної помилки.
function anthropicClientFor(apiKey) {
  return new Anthropic({ apiKey, timeout: 90000 });
}

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Mistral La Plateforme (free "Experiment" tier) — резервний безкоштовний провайдер для
// DUM-E: 50000 токенів/хв проти 8000 у Groq. OpenAI-сумісний формат запиту/відповіді,
// тож підміняється прозоро в межах того самого запиту. Той самий підхід, що в jarvis.js.
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Groq (безкоштовний тариф) має низький per-minute ліміт — перевірено живим запитом: серія
// послідовних AI-перевірок чатів (напр. "Перевірити всі" по десятках чатів) б'ється об 429 вже
// на 4-5му запиті поспіль. Раніше кожен такий запит просто падав з помилкою — при 80 чатах у
// бізнесі це означало, що реально перевірялась лише жменька перших, а решта мовчки провалювались.
// Тепер: на 429 чекаємо (Retry-After від Groq, якщо є, інакше зростаючий бекоф) і пробуємо ще
// раз, замість здаватись одразу — той самий запит, просто з паузою, а не інша логіка.
// Так само ретраїмо і на 500/502/503/504 — перевірено живим запитом: Groq інколи віддає 503
// "Service Unavailable" на разовий перевантажений момент, а не через щось не так із самим
// запитом, тож немає сенсу одразу здаватись і показувати власнику технічну помилку.
function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

// axios на 4xx/5xx кидає err.message = "Request failed with status code 400" — саме ЦЕ
// голе повідомлення й летіло у власника в UI, назавжди ховаючи, ЩО саме Groq не сприйняв
// (з'їдений transcript, не той формат схеми тощо). Без справжньої причини кожна спроба
// полагодити 400 була навмання — тому симптом і повертався знову й знову. Тут дістаємо
// реальний текст помилки з тіла відповіді (OpenAI-сумісний Groq віддає { error: { message } }).
function extractAxiosErrorMessage(err) {
  const data = err.response?.data;
  if (!data) return err.message;
  const detail = data.error?.message || data.error || data.message || (typeof data === "string" ? data : JSON.stringify(data));
  return detail ? `${err.message}: ${detail}` : err.message;
}

// Публічна назва лишається groqStructuredCompletion (усі виклики нижче в файлі й з інших
// модулів не змінюються) — сама реалізація тепер проходить через enqueueAiCall
// (lib/aiRateLimiter.js), щоб паралельні виклики з різних чатів/бізнесів (aiInsights.js на
// "Перевірити всі", автопілот з кількох крон-тиків тощо) не стартували в Groq/Mistral усі
// одночасно й не били спільний TPM-ліміт одним сплеском.
function groqStructuredCompletion(args) {
  return enqueueAiCall(() => groqStructuredCompletionImpl(args));
}

// 2026-09-10, живий інцидент (власник упіймав на 2-й спробі під час запису відео) — пряма
// вимога вирішити раз і назавжди. Живий пошук БІЛЬШОГО безкоштовного ліміту в межах Groq:
// - "llama-3.1-8b-instant" (стара довідка нижче в jarvis.js) прибрана з каталогу Groq
//   взагалі — 404 "model does not exist".
// - "qwen/qwen3.6-27b" — теж reasoning-модель, ліміт виходу ще ТІСНІШИЙ (1000 токенів/хв).
// - "groq/compound-mini" на перший погляд мав TPM 70000 (у 8.75 раза більше за gpt-oss-20b),
//   АЛЕ це лише "обгортка": під капотом вона сама викликає llama-3.3-70b-versatile чи
//   gpt-oss-120b — а в ТИХ окремий, вужчий ліміт (12000/8000 токенів/хв), який і б'ється,
//   перевірено живим запитом. Опублікований ліміт "обгортки" ввів в оману, реальної
//   переваги нема.
// Висновок: увесь безкоштовний модельний ряд Groq зараз впирається в схожий вузький
// діапазон (8-12 тис. токенів/хв) — це стеля самого Groq free tier, не вибір конкретної
// моделі. Mistral (50000 токенів/хв, окрема інфраструктура) лишається найбільшим реальним
// запасом із того, що є без нового провайдера — пробуємо його першим, Groq (gpt-oss-20b,
// "low" — не "high", щоб не спалювати бюджет на роздуми) — швидким запасним варіантом.
async function groqStructuredCompletionImpl({ system, userContent, schema, schemaName, maxTokens }) {
  const hasMistral = mistralPool.size > 0;
  const hasGroq = groqPool.size > 0;
  if (!hasMistral && !hasGroq) {
    throw new Error("GROQ_API_KEY/MISTRAL_API_KEY не налаштовано на сервері");
  }

  const messages = [
    { role: "system", content: system },
    { role: "user", content: userContent },
  ];

  if (hasMistral) {
    const mistralKey = mistralPool.next();
    try {
      const { data } = await axios.post(
        MISTRAL_URL,
        {
          model: "mistral-small-latest",
          messages,
          response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
          max_tokens: maxTokens,
        },
        { headers: { Authorization: `Bearer ${mistralKey}` }, timeout: 12000 }
      );
      return JSON.parse(data.choices[0].message.content);
    } catch (mistralErr) {
      if (mistralErr.response?.status === 429) mistralPool.markRateLimited(mistralKey);
      if (!hasGroq) throw new Error(extractAxiosErrorMessage(mistralErr));
      // падаємо на Groq нижче — та сама швидка одна спроба, без сну
    }
  }

  // Живий інцидент 2026-09-14: один спільний GROQ_API_KEY впирався у 8000 токенів/хв на всю
  // платформу вже за кілька послідовних запитів. Тепер пул кількох акаунтів (lib/aiKeyPool.js)
  // — на 429/перевантаження пробуємо ІНШИЙ ключ пулу (до groqPool.size спроб), перш ніж
  // здатись, а не одразу віддаємо власнику технічну помилку з одного вичерпаного ключа.
  const groqAttempts = Math.max(1, groqPool.size);
  let lastGroqErr;
  for (let attempt = 0; attempt < groqAttempts; attempt++) {
    const groqKey = groqPool.next();
    try {
      const { data } = await axios.post(
        GROQ_URL,
        {
          model: "openai/gpt-oss-20b",
          messages,
          response_format: {
            type: "json_schema",
            json_schema: { name: schemaName, strict: true, schema },
          },
          // "low", не "high" — на "high" ця reasoning-модель регулярно спалює ввесь maxTokens
          // на приховані "роздуми" і лишає 0 на сам JSON (перевірено живим запитом
          // 2026-09-08: 500 з 500 токенів пішло в reasoning_tokens). Тут Groq — вже запасний
          // варіант ПІСЛЯ Mistral, тож "чесна швидка відповідь низької точності" краще за
          // "гарантовану відмову через порожній вивід".
          reasoning_effort: "low",
          max_completion_tokens: maxTokens,
        },
        { headers: { Authorization: `Bearer ${groqKey}` }, timeout: 12000 }
      );
      return JSON.parse(data.choices[0].message.content);
    } catch (groqErr) {
      lastGroqErr = groqErr;
      if (groqErr.response?.status === 429) {
        groqPool.markRateLimited(groqKey);
        continue; // пробуємо наступний ключ пулу без сну — сам 429 уже й так зайняв час
      }
      throw new Error(extractAxiosErrorMessage(groqErr));
    }
  }
  throw new Error(extractAxiosErrorMessage(lastGroqErr));
}

// Anthropic SDK кидає APIError з .status і розпарсеним тілом у .error (форма
// { type: "error", error: { type, message } }) — для вичерпаного балансу message
// містить "credit balance" ("Your credit balance is too low to access the API...").
// Той самий детектор, що й у jarvis.js (services/jarvis.js) — тут окремо, бо різні файли.
function isAnthropicLowBalanceError(err) {
  const message = (err?.error?.error?.message || err?.message || "").toLowerCase();
  return message.includes("credit balance") || message.includes("insufficient_quota");
}

// Повертає структурований JSON-результат від AI. provider "claude" — Claude (надійніший),
// АЛЕ лише якщо в businessId підключено ВЛАСНИЙ Anthropic-ключ (Integration type "anthropic",
// lib/anthropicKey.js) — інакше без жодної спроби торкнутись чужого ключа одразу йдемо на
// provider "groq" — безкоштовний openai/gpt-oss-20b на Groq зі строгим json_schema (response
// format гарантовано відповідає схемі, як і в Claude).
// Використовується лише для аналізу чатів (не для дій із реальними наслідками).
async function getStructuredCompletion({ provider, businessId, system, userContent, schema, schemaName, maxTokens, reasoningEffort = "low" }) {
  const apiKey = provider === "claude" && businessId ? await getBusinessAnthropicKey(businessId) : null;
  if (provider !== "claude" || !apiKey) {
    return groqStructuredCompletion({ system, userContent, schema, schemaName, maxTokens, reasoningEffort });
  }

  try {
    // Anthropic SDK кидає .status напряму на об'єкті помилки (не .response.status, як axios) —
    // той самий isRetryableStatus підходить, бо коди перевантаження (503/529 що SDK теж мапить
    // під 500-ку) там ті самі.
    let attempt = 0;
    let response;
    const anthropicClient = anthropicClientFor(apiKey);
    while (true) {
      try {
        response = await anthropicClient.messages.create({
          model: "claude-opus-4-8",
          max_tokens: maxTokens,
          thinking: { type: "adaptive" },
          output_config: { effort: reasoningEffort, format: { type: "json_schema", schema } },
          system,
          messages: [{ role: "user", content: userContent }],
        });
        break;
      } catch (anthropicErr) {
        attempt += 1;
        if (!isRetryableStatus(anthropicErr.status) || attempt >= 3) throw anthropicErr;
        await sleep(attempt * 2000);
      }
    }
    const textBlock = response.content.find((b) => b.type === "text");
    return JSON.parse(textBlock.text);
  } catch (err) {
    // На вичерпаному балансі Anthropic ЦЬОГО бізнесу — тихо переключаємось на безкоштовний
    // Groq замість того, щоб кожна AI-перевірка (теги, дублікати, дані отримувача) просто
    // падала з технічною помилкою про кредити. Той самий підхід, що вже є в jarvis.js.
    if (!isAnthropicLowBalanceError(err) || !groqPool.size) throw err;
    return groqStructuredCompletion({ system, userContent, schema, schemaName, maxTokens, reasoningEffort });
  }
}

// Вилучає {isProduct, name, price} З ФОТО поста (не з тексту) — фолбек для Telegram-постів,
// де продавець пише саму назву/ціну лише преміум-емодзі-стікерами (анімовані, без unicode-
// кодпоінта — див. коментар біля decodeEmojiUrl у platformImport.js), тож текстовий парсинг
// не знаходить нічого. Якщо до поста прикріплене фото товару з наліпленою ціною — модель
// читає його прямо з картинки. Лише Claude вміє "бачити" (той самий підхід, що в jarvis.js
// для фото у чаті) — якщо бізнес ще не підключив СВІЙ ключ Anthropic (Налаштування →
// AI-асистент), повертаємо null і виклик-фолбек мовчки лишає пост як був, без вигаданої ціни.
async function getVisionProductExtract({ businessId, imageBase64, imageMediaType }) {
  const apiKey = await getBusinessAnthropicKey(businessId);
  if (!apiKey) return null;

  const schema = {
    type: "object",
    properties: {
      isProduct: {
        type: "boolean",
        description: "true лише якщо на фото реально видно конкретний товар на продаж (не банер розіграшу, не логотип каналу, не декоративна картинка)",
      },
      name: { type: ["string", "null"], description: "Коротка назва товару з фото (бренд/модель), або null, якщо isProduct=false чи назва не читається" },
      price: { type: ["number", "null"], description: "Ціна в гривнях, ЯКЩО вона реально видна на фото (цінник/наліпка) — інакше null, не вгадувати" },
    },
    required: ["isProduct", "name", "price"],
    additionalProperties: false,
  };

  try {
    const anthropicClient = anthropicClientFor(apiKey);
    const response = await anthropicClient.messages.create({
      model: "claude-opus-4-8",
      max_tokens: 400,
      output_config: { effort: "low", format: { type: "json_schema", schema } },
      system:
        "Дивишся на фото з поста в Telegram-каналі магазину — текст поста складався лише з емодзі-стікерів, " +
        "тож інформацію про товар треба взяти саме з фото. Визнач: чи видно на фото конкретний товар на продаж, " +
        "яка в нього назва (бренд/модель, якщо читається), і чи видно на фото ціну (цінник/наліпка/підпис). " +
        "Чесне null краще за вигадану ціну чи назву, яких на фото насправді немає.",
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: imageMediaType, data: imageBase64 } },
            { type: "text", text: "Що це за товар і яка в нього ціна?" },
          ],
        },
      ],
    });
    const textBlock = response.content.find((b) => b.type === "text");
    return JSON.parse(textBlock.text);
  } catch {
    // best-effort — фото не завантажилось/не розпізналось, пост лишається як був
    return null;
  }
}

module.exports = { getStructuredCompletion, getVisionProductExtract };
