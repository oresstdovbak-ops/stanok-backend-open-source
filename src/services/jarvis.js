const Anthropic = require("@anthropic-ai/sdk");
const axios = require("axios");
const prisma = require("../lib/prisma");
const { sendChatMessage } = require("./chatMessaging");
const { searchCities, searchWarehouses, listShipments, dismissShipment, cancelOrderShipment, tagChatOrdered } = require("./novaposhta");
const { createTtnForOrder } = require("./ttn");
const { normalizePhone } = require("../lib/phone");
const { withLock } = require("../lib/requestGuards");
const { deductSupplyItemsForOrder } = require("../lib/supplyDeduction");
const { reserveStockForOrder, restoreStockOnDelete } = require("../lib/productStockDeduction");
const { getBusinessAnthropicKey } = require("../lib/anthropicKey");
const { validateRemindVia } = require("../lib/reminderVia");
const { groqPool, mistralPool } = require("../lib/aiKeyPool");

// Той самий select, що в routes/orders.js — Product.photo/photoMimeType (Bytes?) інакше
// потрапляють у tool-результат, який іде НАЗАД У ПРОМПТ AI-моделі (тут це особливо погано:
// не просто зайвий payload у мережі, а сирі байти фото серед тексту, що читає модель).
const ORDER_PRODUCT_SELECT = { id: true, name: true, price: true, cost: true, dropPrice: true, sourceListingId: true };

// Той самий підрахунок, що й GET /api/orders/stats (Огляд) — дублюємо тут за тим самим
// підходом, що вже є в проєкті (periodStart теж дублюється між orders.js/transactions.js),
// а не імпортуємо з роута, бо роут не експортує внутрішню логіку.
function periodStart(period) {
  const now = new Date();
  if (period === "day") return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === "week") {
    const d = new Date(now);
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

// повний текст останнього повідомлення в списках чатів роздуває токени (перевірено:
// 20 чатів без обрізки = 7000+ токенів сам по собі) — для list_chats/list_unanswered_chats
// моделі достатньо короткого прев'ю, а не всього тексту
function truncateChatPreview(chat) {
  if (!chat.lastMessage || chat.lastMessage.length <= 100) return chat;
  return { ...chat, lastMessage: chat.lastMessage.slice(0, 100) + "…" };
}

// Кожен бізнес підключає СВІЙ ключ Anthropic (lib/anthropicKey.js) — Jarvis більше не має
// спільного клієнта на ключі власника платформи. timeout — без нього SDK за замовчуванням
// чекає відповідь Anthropic API нескінченно; підвисле з'єднання інакше заморожує чат Jarvis
// назавжди без жодної помилки власнику.
function anthropicClientFor(apiKey) {
  return new Anthropic({ apiKey, timeout: 90000 });
}
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Mistral La Plateforme (free "Experiment" tier) — резервний безкоштовний провайдер для
// DUM-E: 50000 токенів/хв проти 8000 у Groq. OpenAI-сумісний формат запиту/відповіді
// (перевірено живим запитом — той самий tools/tool_calls shape), тож підміняється прозоро
// в межах того самого запиту, без окремого UI чи іншої моделі для власника.
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// POST з повтором при 429 — ліміт токенів у цих провайдерів поповнюється поступово
// (лінійно за хвилину), тож коротка пауза не завжди вистачає.
async function postWithRetry(url, apiKey, payload, attempts, baseDelay) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      // Без timeout axios чекає відповідь нескінченно — якщо Groq/Mistral підвисне і не
      // закриє з'єднання, увесь запит (і UI власника) зависає назавжди без жодної помилки.
      return await axios.post(url, payload, { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 45000 });
    } catch (err) {
      if (err.response?.status === 429 && attempt < attempts - 1) {
        await sleep(baseDelay * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }
}

// Маленький одноразовий виклик без інструментів — для аналізу партіями (map-reduce), коли
// треба обробити купу даних, які разом не влізуть в один запит у межах free-tier ліміту
// токенів/хв. llama-3.1-8b-instant на Groq навмисно (не gpt-oss-20b): найшвидша модель і
// найбільший ліміт запитів/хв, а якість для короткого разового резюме достатня.
async function groqQuickComplete(systemMsg, userMsg, maxTokens = 400) {
  const messages = [
    { role: "system", content: systemMsg },
    { role: "user", content: userMsg },
  ];
  // Пул кількох Groq-акаунтів (lib/aiKeyPool.js, живий інцидент 2026-09-14: один спільний
  // ключ упирався у платформенний ліміт за кілька запитів поспіль) — на 429 пробуємо
  // наступний ключ пулу, перш ніж падати на Mistral.
  for (let attempt = 0; attempt < Math.max(1, groqPool.size); attempt++) {
    const groqKey = groqPool.next();
    if (!groqKey) break;
    try {
      const { data } = await postWithRetry(
        GROQ_URL,
        groqKey,
        { model: "llama-3.1-8b-instant", messages, temperature: 0.3, max_tokens: maxTokens },
        2,
        3000
      );
      return data.choices[0].message.content || "";
    } catch (err) {
      // РАНІШЕ тут перевірявся лише status===429 — пропускало реальний випадок "Request too
      // large... TPM" (Groq віддає це як 413, не 429) і "context length exceeded" (400): обидва
      // так само означають "цей запит на Groq не влізе", просто іншим кодом. Той самий фікс, що
      // вже є в aiProvider.js — на БУДЬ-яку помилку Groq пробуємо резервний Mistral (50000
      // токенів/хв проти 8000 у Groq), перш ніж здатись.
      if (err.response?.status === 429) {
        groqPool.markRateLimited(groqKey);
        continue; // ще є ключі пулу — пробуємо наступний, перш ніж іти на Mistral
      }
      if (!mistralPool.size) throw err;
      break; // не 429 — сенсу пробувати інший Groq-ключ нема, одразу на Mistral нижче
    }
  }
  if (!mistralPool.size) throw new Error("GROQ_API_KEY/MISTRAL_API_KEY не налаштовано на сервері");
  const { data } = await postWithRetry(
    MISTRAL_URL,
    mistralPool.next(),
    { model: "mistral-small-latest", messages, temperature: 0.3, max_tokens: maxTokens },
    3,
    2000
  );
  return data.choices[0].message.content || "";
}

const CLIENT_TAGS = ["Нове", "В переписці", "Зарезервовано", "Оформлено", "Відправлено", "Оплачено", "Відмова"];
const PARTNER_TAGS = ["Без замовлення", "Не відправлено", "Відправлено", "Очікує виплати", "Виплачено"];
const tagsFor = (category) => (category === "partner" ? PARTNER_TAGS : CLIENT_TAGS);

// Запобіжник від нескінченного циклу викликів. Реальний повний цикл "знайди чат (кирилиця
// не знайшла -> латиниця знайшла) -> прочитай переписку -> знайди місто -> знайди відділення
// (широко, потім уточнено по адресі з переписки) -> перевір існуюче замовлення -> товар ->
// створи замовлення -> створи ттн" чесно займає 9-10 кроків — 6 було замало, 10 теж виявилось
// замало (бюджет закінчувався до того, як модель встигала відповісти текстом після останнього
// інструменту). 20 лишає запас навіть із транслітерацією/уточненнями по дорозі.
const MAX_TOOL_ROUNDS = 20;

const ASSISTANT_NAME = { claude: "Jarvis", groq: "DUM-E" };

// Кожен інструмент — це реальна дія в CRM (та сама, що доступна з UI). Схема нейтральна
// (parameters — звичайний JSON Schema) і перетворюється під формат конкретного провайдера
// нижче (Claude/Anthropic vs Groq/OpenAI-сумісний), щоб не дублювати визначення двічі.
const TOOLS = [
  {
    name: "search_chats",
    description:
      "Знайти чати клієнтів/дроперів за ЮЗЕРНЕЙМОМ чату (ім'я в Instagram/Telegram) або телефоном, збереженим у CRM " +
      "(частковий, регістронезалежний пошук). НЕ підходить, якщо власник дав ім'я чи інші дані, які клієнт просто " +
      "написав У ТЕКСТІ переписки (напр. \"дані для відправки: Павло...\") — юзернейм чату часто зовсім інший і " +
      "ніяк не пов'язаний з реальним ім'ям людини. Для такого випадку використовуй search_messages. " +
      "Кожен результат може містити savedRecipient — підтверджені ПІБ/телефон/відділення з МИНУЛОГО create_ttn " +
      "для цього чату; якщо є, використовуй напряму замість повторного пошуку деталей у переписці.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Ім'я, юзернейм або телефон (або їх частина)" } },
      required: ["query"],
    },
  },
  {
    name: "search_messages",
    description:
      "Знайти чати за текстом САМИХ ПОВІДОМЛЕНЬ (а не юзернеймом чату) — використовуй, коли власник дає дані, " +
      "які клієнт написав У ПЕРЕПИСЦІ (реальне ім'я, адресу, частину номера телефону, назву товару тощо), а " +
      "search_chats за юзернеймом/телефоном чату нічого не знайшов. Повертає чати, у яких є повідомлення з цим " +
      "текстом, разом з уривком самого повідомлення.\n" +
      "Якщо ВЖЕ відомий конкретний chatId (напр. get_chat_messages не показав потрібні дані — ім'я/телефон/адресу " +
      "— бо вони давніші за останні 20 повідомлень) — передай chatId, щоб пошукати ГЛИБШЕ саме в цьому чаті " +
      "(напр. query: \"380\" для телефону, чи назву товару для старого замовлення), а не здогадуватись чи " +
      "одразу питати власника.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Текст або фраза, яку шукати в повідомленнях" },
        chatId: {
          type: "string",
          description: "Необов'язково: обмежити пошук ОДНИМ конкретним чатом (шукати глибше в його історії)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_chat_messages",
    description:
      "Прочитати останні повідомлення конкретного чату (щоб зрозуміти суть переписки перед дією). " +
      "Результат: { savedRecipient, messages } — savedRecipient (якщо не null) це вже підтверджені " +
      "ПІБ/телефон/відділення з МИНУЛОГО create_ttn для цього клієнта, використовуй їх напряму замість " +
      "пошуку в messages. Показані лише останні 20 messages — якщо потрібних даних там нема (і savedRecipient " +
      "теж немає), шукай глибше через search_messages з тим самим chatId, а не одразу питай власника.",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" } },
      required: ["chatId"],
    },
  },
  {
    name: "send_message_to_chat",
    description: "Написати клієнту/дроперу прямо в Telegram/Instagram від імені бізнесу. Використовуй лише коли власник явно просить написати щось конкретне.",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" }, text: { type: "string" } },
      required: ["chatId", "text"],
    },
  },
  {
    name: "set_chat_tag",
    description:
      "Змінити тег (стадію) чату. Клієнти: Нове / В переписці / Зарезервовано / Оформлено / Відправлено / Оплачено / Відмова. " +
      "\"Зарезервовано\" — клієнт хоче конкретний товар, але просив почекати (не купує зараз). " +
      "Партнери/дропери: Без замовлення / Не відправлено / Відправлено / Очікує виплати / Виплачено. " +
      "ВАЖЛИВО: створення ТТН (create_ttn) — це лише друк накладної, а НЕ фізична відправка. Одразу після " +
      "create_ttn тег лишається \"Не відправлено\" (партнер) — став \"Відправлено\" лише коли власник прямо " +
      "підтвердив, що посилку вже фізично віддали перевізнику/на відділення.",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" }, tag: { type: "string" } },
      required: ["chatId", "tag"],
    },
  },
  {
    name: "list_products",
    description: "Отримати список товарів бізнесу (id, назва, роздрібна ціна price, дроп-ціна dropPrice для партнерів/дроперів, собівартість cost) — потрібно перед створенням замовлення. У чаті з дропером/партнером (category=\"partner\") орієнтуйся на dropPrice, у звичайному клієнтському чаті — на price.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "get_order_for_chat",
    description: "Знайти останнє замовлення, пов'язане з чатом (щоб перевірити, чи вже є ТТН, перш ніж створювати нову).",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" } },
      required: ["chatId"],
    },
  },
  {
    name: "create_order",
    description: "Оформити нове замовлення (без ТТН). ОБОВ'ЯЗКОВО спочатку виклич list_products і візьми productId звідти — ніколи не вигадуй і не вгадуй productId (напр. не пиши назву товару замість id).",
    parameters: {
      type: "object",
      properties: {
        chatId: { type: "string" },
        productId: { type: "string" },
        amount: { type: "number", description: "Сума продажу, грн" },
        city: { type: "string", description: "Місто клієнта, вільний текст (необов'язково)" },
      },
      required: ["productId", "amount"],
    },
  },
  {
    name: "search_np_cities",
    description: "Пошук міста в довіднику Нової Пошти за назвою — перед створенням ТТН обов'язково знайди точний cityRef.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "search_np_warehouses",
    description: "Пошук відділень/поштоматів Нової Пошти в конкретному місті (cityRef із search_np_cities) за номером або назвою вулиці.",
    parameters: {
      type: "object",
      properties: { cityRef: { type: "string" }, query: { type: "string" } },
      required: ["cityRef"],
    },
  },
  {
    name: "create_ttn",
    description:
      "Створити реальну ЕН (накладну) Нової Пошти для замовлення напряму через API. Спочатку обов'язково знайди cityRef (search_np_cities) і warehouseRef (search_np_warehouses) — не вигадуй їх. Замовлення (orderId) має вже існувати і не мати ttn — якщо замовлення ще нема, спершу створи його через create_order і візьми orderId з його результату (поле orderId у відповіді create_order). orderId — це ЗАВЖДИ id замовлення, а НЕ id чату (chatId). " +
      "Дані отримувача (ПІБ/телефон/відділення) автоматично зберігаються в чаті після успішного створення — якщо в результаті search_chats/get_chat_messages для цього чату вже є поле savedRecipient, це підтверджені дані з МИНУЛОГО замовлення того ж клієнта: використовуй їх напряму, не шукай в переписці заново (хіба що власник явно сказав, що щось змінилось — нова адреса тощо).",
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string", description: "id замовлення (з create_order/get_order_for_chat) — не chatId" },
        firstName: { type: "string" },
        lastName: { type: "string" },
        phone: { type: "string", description: "У форматі 380XXXXXXXXX" },
        cityRef: { type: "string" },
        cityName: { type: "string", description: "Назва міста (з результату search_np_cities) — зберігається для показу при повторному замовленні" },
        warehouseRef: { type: "string" },
        warehouseDescription: { type: "string", description: "Опис відділення (з результату search_np_warehouses) — зберігається для показу при повторному замовленні" },
        weight: { type: "number", description: "Вага, кг (за замовчуванням 0.5)" },
        codAmount: { type: "number", description: "Накладений платіж, грн (за замовчуванням — сума замовлення). Передай 0, якщо власник просить відправити БЕЗ контролю оплати/без накладеного платежу." },
        hasPrepay: {
          type: "boolean",
          description:
            "true, лише якщо власник ЯВНО каже, що клієнт частину чи всю суму вже переказав напряму (не через накладений платіж) — напр. \"клієнт уже кинув 200 грн, стягни лише 300\" чи \"повна передоплата, накладеного нема\". Коли true — codAmount ОБОВ'ЯЗКОВО має бути явно вказаний і МЕНШИЙ за суму замовлення (0 — для повної передоплати); ніколи не залишай codAmount порожнім/не переданим у такому разі, інакше система підставить ПОВНУ суму замовлення й клієнта стягнуть повторно.",
        },
        description: { type: "string", description: "Опис відправлення (за замовчуванням — назва товару)" },
      },
      required: ["orderId", "firstName", "lastName", "phone", "cityRef", "warehouseRef"],
    },
  },
  {
    name: "create_transaction",
    description: "Додати ручний запис витрати або доходу у вкладку «Фінанси» (пакування, реклама, оренда, пряма оплата на реквізити тощо — те, що не рахується автоматично із замовлень).",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["expense", "income"], description: "expense — витрата, income — дохід" },
        amount: { type: "number", description: "Сума, грн (додатне число)" },
        description: { type: "string" },
      },
      required: ["type", "amount", "description"],
    },
  },
  {
    name: "list_unanswered_chats",
    description: "Список чатів, де останнє повідомлення від клієнта ще без відповіді (непрочитане вхідне) — щоб перевірити, чи хтось сидить без відповіді.",
    parameters: {
      type: "object",
      properties: { category: { type: "string", enum: ["client", "partner"], description: "Необов'язково — фільтр за клієнтами чи партнерами/дроперами" } },
    },
  },
  {
    name: "analyze_all_chats",
    description: "Проаналізувати ВСІ активні чати одразу і дати короткий висновок по кожному (суть переписки, чи потрібна дія) — використовуй саме цей інструмент для запитів типу 'проаналізуй всю історію чатів', 'дай підсумок по всіх чатах', 'перевір усі переписки детально'. Обробляє чати частинами, може зайняти кілька секунд.",
    parameters: {
      type: "object",
      properties: { category: { type: "string", enum: ["client", "partner"], description: "Необов'язково — фільтр за клієнтами чи партнерами/дроперами" } },
    },
  },
  {
    name: "list_chats",
    description: "Гортати/переглянути список чатів (без пошуку за конкретним іменем) — за категорією і/або тегом, найновіші спочатку.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["client", "partner"] },
        tag: { type: "string", description: "Фільтр за конкретним тегом (напр. \"Нове\")" },
        limit: { type: "number", description: "Скільки чатів повернути (за замовчуванням 20, максимум 50)" },
      },
    },
  },
  {
    name: "archive_chat",
    description: "Прибрати чат зі списку (замовлення закрите/оплачене). Історія лишається, чат повернеться сам, якщо клієнт напише знову.",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" } },
      required: ["chatId"],
    },
  },
  {
    name: "set_chat_category",
    description: "Перевести чат між «клієнт» і «дропер/партнер» — набір тегів і сенс переписки відповідно міняється.",
    parameters: {
      type: "object",
      properties: { chatId: { type: "string" }, category: { type: "string", enum: ["client", "partner"] } },
      required: ["chatId", "category"],
    },
  },
  {
    name: "create_product",
    description: "Додати новий товар у каталог.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        price: { type: "number", description: "Ціна продажу, грн" },
        cost: { type: "number", description: "Собівартість, грн" },
      },
      required: ["name", "price", "cost"],
    },
  },
  {
    name: "update_product",
    description: "Змінити назву/ціну/собівартість існуючого товару.",
    parameters: {
      type: "object",
      properties: {
        productId: { type: "string" },
        name: { type: "string" },
        price: { type: "number" },
        cost: { type: "number" },
      },
      required: ["productId"],
    },
  },
  {
    name: "delete_product",
    description: "Прибрати товар із каталогу. Не можна, якщо за ним уже є замовлення (щоб не зіпсувати історію продажів).",
    parameters: {
      type: "object",
      properties: { productId: { type: "string" } },
      required: ["productId"],
    },
  },
  {
    name: "list_orders",
    description: "Список замовлень за період — товар, сума, статус, ттн.",
    parameters: {
      type: "object",
      properties: { period: { type: "string", enum: ["day", "week", "month"], description: "За замовчуванням month" } },
    },
  },
  {
    name: "update_delivery_fee",
    description: "Вказати фактичну вартість доставки туди-назад для відмовленого замовлення.",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" }, deliveryFee: { type: "number" } },
      required: ["orderId", "deliveryFee"],
    },
  },
  {
    name: "mark_payout_paid",
    description: "Позначити виплату дроперу як здійснену (paid) або повернути в очікування (pending).",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" }, payoutStatus: { type: "string", enum: ["pending", "paid"] } },
      required: ["orderId", "payoutStatus"],
    },
  },
  {
    name: "delete_order",
    description: "Видалити замовлення повністю (напр. тестове, помилково оформлене, або створене не на того клієнта). Якщо в замовлення вже є реальна ЕН Нової Пошти — цей самий інструмент автоматично скасує її й на самій Новій Пошті, окремого інструменту для видалення ТТН не існує і не потрібно.",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
    },
  },
  {
    name: "list_transactions",
    description: "Список ручних записів витрат/доходів (вкладка «Фінанси») за період.",
    parameters: {
      type: "object",
      properties: { period: { type: "string", enum: ["day", "week", "month"], description: "За замовчуванням month" } },
    },
  },
  {
    name: "delete_transaction",
    description: "Видалити ручний запис витрати/доходу.",
    parameters: {
      type: "object",
      properties: { transactionId: { type: "string" } },
      required: ["transactionId"],
    },
  },
  {
    name: "get_stats",
    description: "Загальна статистика (Огляд): оборот, собівартість, чистий прибуток, витрати, % відмов за період.",
    parameters: {
      type: "object",
      properties: { period: { type: "string", enum: ["day", "week", "month"], description: "За замовчуванням month" } },
    },
  },
  {
    name: "list_np_cabinet_shipments",
    description: "Посилки, які реально є в акаунті Нової Пошти, але не прив'язані до жодного замовлення в CRM (могли оформити напряму в кабінеті НП).",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "create_note",
    description:
      "Зберегти довільну нотатку (список постачальників, домовленості, будь-що, що власник просить 'запам'ятати'). " +
      "Це НЕ редагування самого застосунку — просто запис, який потім видно у вкладці Jarvis і можна попросити знайти/показати. " +
      "Якщо власник просить НАГАДАТИ про щось у конкретний час ('нагадай мені завтра о 9 написати клієнту') — став remindAt: " +
      "CRM сама надішле нагадування в обраний канал (remindVia) у цей момент.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Короткий заголовок (необов'язково)" },
        text: { type: "string" },
        remindAt: {
          type: "string",
          description:
            "Необов'язково: коли нагадати, ISO 8601 з датою і часом у майбутньому (напр. \"2026-08-14T09:00:00\"). " +
            "Порахуй абсолютну дату сам, орієнтуючись на поточну дату/час із системного контексту — власник каже відносно ('завтра', 'через годину').",
        },
        remindVia: {
          type: "string",
          enum: ["crm", "telegram"],
          description:
            "Куди слати нагадування (лише разом з remindAt): 'crm' (типово — дзвіночок-сповіщення в CRM) або " +
            "'telegram' (в особистий Telegram власника — лише якщо власник просив саме Telegram, і Telegram реально підключений).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "list_notes",
    description: "Показати збережені нотатки (усі, або відфільтровані за словом у пошуку) — разом з часом нагадування, якщо його поставлено.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Необов'язково: шукати лише нотатки, що містять цей текст" } },
    },
  },
  {
    name: "delete_note",
    description: "Видалити нотатку за її noteId (з list_notes).",
    parameters: {
      type: "object",
      properties: { noteId: { type: "string" } },
      required: ["noteId"],
    },
  },
  {
    name: "dismiss_np_shipment",
    description: "Прибрати посилку зі списку «Посилки з кабінету». Якщо на цю ТТН є замовлення в CRM з реальною ЕН (створеною через create_ttn) — інструмент спочатку скасує ЕН і на самій Новій Пошті, а тоді видалить замовлення; якщо звʼязаного замовлення нема (посилку оформили напряму в кабінеті НП, поза CRM) — просто ховає запис зі списку, саму ЕН не чіпає.",
    parameters: {
      type: "object",
      properties: { ttn: { type: "string" } },
      required: ["ttn"],
    },
  },
];

const claudeTools = TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

// DUM-E — на безкоштовному тарифі Groq (openai/gpt-oss-20b): ліміт лише 8000 токенів/хв,
// а повна схема всіх 28 інструментів сама по собі важить ~7000+ токенів на кожен виклик —
// перевірено живим запитом, впирались у rate_limit_exceeded вже на другому запиті. Тож DUM-E
// отримує компактний "базовий" набір — це і рішення проблеми з лімітом, і логічно збігається
// з тим, що він слабший/менш повновладний за Jarvis.
const GROQ_TOOL_NAMES = new Set([
  "search_chats", "search_messages", "get_chat_messages", "send_message_to_chat", "set_chat_tag",
  "list_products", "get_order_for_chat", "create_order", "delete_order",
  "search_np_cities", "search_np_warehouses", "create_ttn",
  "create_transaction", "list_unanswered_chats", "list_chats", "get_stats",
  "analyze_all_chats", "create_note", "list_notes", "delete_note",
]);
const groqTools = TOOLS.filter((t) => GROQ_TOOL_NAMES.has(t.name)).map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.parameters },
}));

async function executeTool(businessId, name, input) {
  switch (name) {
    case "search_chats": {
      // Запит цілим рядком ("pavlo rud") майже ніколи не збігається з юзернеймом чату
      // ("pashok.rud") — власник дає РЕАЛЬНЕ ім'я, юзернейм може бути зовсім іншим і містити
      // лише його частину (прізвище, нікнейм). Розбиваємо на окремі слова й шукаємо збіг по
      // будь-якому з них (як уже зроблено в search_messages нижче), інакше ранжуємо за
      // кількістю РІЗНИХ слів, що збіглись — щоб найкращий кандидат був першим, а не губився
      // серед просто недавніх чатів.
      const terms = String(input.query || "")
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 2);
      if (terms.length === 0) return [];

      const chats = await prisma.chat.findMany({
        where: {
          businessId,
          OR: terms.flatMap((t) => [
            { name: { contains: t, mode: "insensitive" } },
            { phone: { contains: t } },
          ]),
        },
        take: 30,
        orderBy: { lastMessageAt: "desc" },
      });

      const scored = chats
        .map((c) => {
          const haystack = `${c.name || ""} ${c.phone || ""}`.toLowerCase();
          const score = terms.filter((t) => haystack.includes(t.toLowerCase())).length;
          return { c, score };
        })
        .sort((a, b) => b.score - a.score);

      return scored.slice(0, 15).map(({ c }) => ({
        id: c.id,
        name: c.name,
        phone: c.phone,
        tag: c.tag,
        category: c.category,
        source: c.source,
        lastMessage: c.lastMessage,
        // Підтверджені ПІБ/телефон/відділення з МИНУЛОГО create_ttn для цього чату, якщо є —
        // готові дані для повторного замовлення, не треба заново шукати в переписці.
        savedRecipient: c.savedRecipient || null,
      }));
    }

    case "search_messages": {
      // Точний збіг усієї фрази — занадто крихкий (модель рідко формулює запит слово-в-слово
      // так само, як написав клієнт). Розбиваємо на окремі значущі слова (>=3 символи, щоб не
      // ловити шум типу "і"/"на") і шукаємо повідомлення, де є БУДЬ-ЯКЕ з них — а далі ранжуємо
      // чати за тим, скільки РІЗНИХ слів запиту в них збіглось.
      const words = String(input.query || "")
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 3);
      const searchTerms = words.length > 0 ? words : [String(input.query || "").trim()].filter(Boolean);
      if (searchTerms.length === 0) return [];

      const messages = await prisma.message.findMany({
        where: {
          chat: { businessId },
          ...(input.chatId ? { chatId: input.chatId } : {}),
          OR: searchTerms.map((w) => ({ text: { contains: w, mode: "insensitive" } })),
        },
        include: { chat: { select: { id: true, name: true, phone: true, tag: true, category: true, source: true } } },
        orderBy: { createdAt: "desc" },
        take: 100, // ширший пул перед групуванням — інакше топ-N повідомлень можуть належати 2-3 найактивнішим чатам
      });

      // З chatId шукаємо ГЛИБШЕ в ОДНОМУ конкретному чаті — потрібні можуть бути кілька
      // різних повідомлень (ім'я в одному, телефон в іншому), тож повертаємо кандидатів
      // напряму, а не згортаємо до одного "найкращого" на весь чат, як нижче для пошуку
      // серед багатьох чатів.
      if (input.chatId) {
        return messages.slice(0, 15).map((m) => ({
          direction: m.direction,
          text: m.text && m.text.length > 300 ? m.text.slice(0, 300) + "…" : m.text,
          createdAt: m.createdAt,
        }));
      }

      const byChat = new Map();
      for (const m of messages) {
        const matchedWordsCount = searchTerms.filter((w) => m.text.toLowerCase().includes(w.toLowerCase())).length;
        const existing = byChat.get(m.chat.id);
        if (!existing || matchedWordsCount > existing.matchedWordsCount) {
          byChat.set(m.chat.id, { chat: m.chat, message: m, matchedWordsCount });
        }
      }

      return Array.from(byChat.values())
        .sort((a, b) => b.matchedWordsCount - a.matchedWordsCount)
        .slice(0, 15)
        .map(({ chat, message }) => ({
          chatId: chat.id,
          chatName: chat.name,
          phone: chat.phone,
          tag: chat.tag,
          category: chat.category,
          source: chat.source,
          matchedMessage: message.text && message.text.length > 300 ? message.text.slice(0, 300) + "…" : message.text,
        }));
    }

    case "get_chat_messages": {
      const chat = await prisma.chat.findFirst({ where: { id: input.chatId, businessId } });
      if (!chat) throw new Error("Чат не знайдено");
      const messages = await prisma.message.findMany({
        where: { chatId: input.chatId },
        orderBy: { createdAt: "desc" },
        take: 20,
      });
      // без обрізки один чат з довгою перепискою сам зжирає весь бюджет токенів безкоштовної
      // моделі за один виклик (перевірено) — 300 символів вистачає для адреси/телефону/імені
      return {
        // Підтверджені ПІБ/телефон/відділення з МИНУЛОГО create_ttn для цього чату, якщо є —
        // не треба заново шукати їх нижче в messages чи через search_messages.
        savedRecipient: chat.savedRecipient || null,
        messages: messages.reverse().map((m) => ({
          direction: m.direction,
          text: m.text && m.text.length > 300 ? m.text.slice(0, 300) + "…" : m.text,
          createdAt: m.createdAt,
        })),
      };
    }

    case "send_message_to_chat": {
      const message = await sendChatMessage(businessId, input.chatId, input.text);
      // Власник попросив Jarvis написати щось конкретне — теж людське рішення, тож
      // призупиняємо AI-автопілот для цього чату (services/aiAutopilot.js), як і при
      // ручному повідомленні через звичайну вкладку "Чати".
      await prisma.chat.update({ where: { id: input.chatId }, data: { aiAutoReplyPaused: true } }).catch(() => {});
      return { sent: true, messageId: message.id };
    }

    case "set_chat_tag": {
      const chat = await prisma.chat.findFirst({ where: { id: input.chatId, businessId } });
      if (!chat) throw new Error("Чат не знайдено");
      const validTags = tagsFor(chat.category);
      if (!validTags.includes(input.tag)) {
        throw new Error(`tag має бути одним з: ${validTags.join(", ")}`);
      }
      await prisma.chat.update({ where: { id: input.chatId }, data: { tag: input.tag } });
      return { updated: true };
    }

    case "list_products": {
      const products = await prisma.product.findMany({ where: { businessId } });
      return products.map((p) => ({ id: p.id, name: p.name, price: p.price, dropPrice: p.dropPrice, cost: p.cost }));
    }

    case "get_order_for_chat": {
      const order = await prisma.order.findFirst({
        where: { businessId, chatId: input.chatId },
        orderBy: { createdAt: "desc" },
        include: { product: { select: ORDER_PRODUCT_SELECT } },
      });
      if (!order) return { found: false };
      return {
        found: true,
        orderId: order.id,
        product: order.product?.name,
        amount: order.amount,
        city: order.city,
        ttn: order.ttn,
        status: order.status,
      };
    }

    case "create_order": {
      const product = await prisma.product.findFirst({ where: { id: input.productId, businessId } });
      if (!product) throw new Error("Товар не знайдено — спочатку виклич list_products");
      if (input.chatId) {
        const chat = await prisma.chat.findFirst({ where: { id: input.chatId, businessId } });
        if (!chat) throw new Error("Чат не знайдено");
      }
      const order = await prisma.order.create({
        data: {
          businessId,
          productId: input.productId,
          chatId: input.chatId || null,
          city: input.city || null,
          amount: Number(input.amount),
        },
      });
      await reserveStockForOrder(order);
      return { orderId: order.id };
    }

    case "search_np_cities": {
      const integration = await prisma.integration.findFirst({ where: { businessId, type: "novaposhta", connected: true } });
      if (!integration?.credentials?.apiKey) throw new Error("Нова Пошта не підключена");
      return await searchCities(integration.credentials.apiKey, input.query);
    }

    case "search_np_warehouses": {
      const integration = await prisma.integration.findFirst({ where: { businessId, type: "novaposhta", connected: true } });
      if (!integration?.credentials?.apiKey) throw new Error("Нова Пошта не підключена");
      const warehouses = await searchWarehouses(integration.credentials.apiKey, input.cityRef, input.query || "", input.cityName);
      // повний список відділень (до 20, кожне з довгим описом адреси) сам по собі важить
      // тисячі символів — моделі для вибору достатньо перших кількох, якщо власник не шукав
      // конкретне відділення (input.query)
      const trimmed = input.query ? warehouses : warehouses.slice(0, 8);
      return trimmed.map((w) => ({
        ref: w.ref,
        number: w.number,
        category: w.category,
        description: w.description && w.description.length > 70 ? w.description.slice(0, 70) + "…" : w.description,
      }));
    }

    // Та сама функція, що й у кнопки «Створити ТТН» (lib/ttnCreation.js): замок від подвійного
    // створення, оголошена вартість = сума замовлення (не накладений платіж), запис отримувача,
    // списання матеріалів. Власної копії цієї логіки тут навмисно немає.
    case "create_ttn": {
      const { np } = await createTtnForOrder({
        businessId,
        orderId: input.orderId,
        recipient: {
          firstName: input.firstName,
          lastName: input.lastName,
          phone: input.phone,
          cityRef: input.cityRef,
          cityName: input.cityName,
          warehouseRef: input.warehouseRef,
          warehouseDescription: input.warehouseDescription,
        },
        // cost не передаємо: оголошена вартість = сума замовлення. codAmount: не передано —
        // сума замовлення; явний 0 — без накладеного платежу (повна передоплата).
        shipment: { weight: input.weight, description: input.description, codAmount: input.codAmount },
        hasPrepay: input.hasPrepay,
      });
      return { ttn: np.ttn };
    }

    case "create_transaction": {
      if (!["expense", "income"].includes(input.type)) throw new Error('type має бути "expense" або "income"');
      if (!(Number(input.amount) > 0)) throw new Error("amount має бути додатним числом");
      const transaction = await prisma.transaction.create({
        data: { businessId, type: input.type, amount: Number(input.amount), description: input.description },
      });
      return { transactionId: transaction.id };
    }

    case "list_unanswered_chats": {
      const chats = await prisma.chat.findMany({
        where: {
          businessId,
          archived: false,
          blocked: false,
          ...(input.category ? { category: input.category } : {}),
          messages: { some: { direction: "in", read: false } },
        },
        select: { id: true, name: true, category: true, tag: true, lastMessage: true, lastMessageAt: true },
        orderBy: { lastMessageAt: "desc" },
        take: 30,
      });
      return chats.map(truncateChatPreview);
    }

    case "analyze_all_chats": {
      const chats = await prisma.chat.findMany({
        where: {
          businessId,
          archived: false,
          blocked: false,
          ...(input.category ? { category: input.category } : {}),
        },
        select: {
          id: true,
          name: true,
          category: true,
          tag: true,
          lastMessageAt: true,
          messages: { orderBy: { createdAt: "desc" }, take: 3, select: { direction: true, text: true } },
        },
        orderBy: { lastMessageAt: "desc" },
        take: 60,
      });
      if (chats.length === 0) return { totalChats: 0, summary: "Немає активних чатів." };

      // жоден одиничний запит з даними по 60 чатах не влізе в безкоштовний ліміт токенів/хв
      // (перевірено), тому ріжемо на партії по 6 і резюмуємо кожну окремим маленьким запитом —
      // разом усі партії покривають усю історію, кожна окремо лишається в межах ліміту
      const BATCH_SIZE = 6;
      const batches = [];
      for (let i = 0; i < chats.length; i += BATCH_SIZE) batches.push(chats.slice(i, i + BATCH_SIZE));

      const batchSummaries = [];
      for (const [i, batch] of batches.entries()) {
        if (i > 0) await sleep(1200); // не бити в per-minute ліміт чергою запитів без пауз
        const block = batch
          .map((c) => {
            const msgs = c.messages
              .slice()
              .reverse()
              .map((m) => `${m.direction === "in" ? "клієнт" : "менеджер"}: ${(m.text || "").slice(0, 150)}`)
              .join(" | ");
            return `— ${c.name} [${c.category}/${c.tag}]: ${msgs || "(без повідомлень)"}`;
          })
          .join("\n");
        const text = await groqQuickComplete(
          "Ти аналізуєш групу чатів CRM дропшип-бізнесу. Для КОЖНОГО чату зі списку дай ОДНЕ коротке " +
            "речення українською: суть переписки і чи потрібна дія (напр. 'без відповіді від нас', " +
            "'домовились про доставку', 'скарга', 'просто цікавився'). Формат: '- ім'я: висновок'. Без вступів і висновків.",
          block,
          350
        );
        batchSummaries.push(text.trim());
      }

      return { totalChats: chats.length, summary: batchSummaries.join("\n") };
    }

    case "list_chats": {
      const chats = await prisma.chat.findMany({
        where: {
          businessId,
          archived: false,
          blocked: false,
          ...(input.category ? { category: input.category } : {}),
          ...(input.tag ? { tag: input.tag } : {}),
        },
        select: { id: true, name: true, category: true, tag: true, phone: true, lastMessage: true, lastMessageAt: true },
        orderBy: { lastMessageAt: "desc" },
        take: Math.min(Number(input.limit) || 20, 50),
      });
      return chats.map(truncateChatPreview);
    }

    case "archive_chat": {
      const chat = await prisma.chat.findFirst({ where: { id: input.chatId, businessId } });
      if (!chat) throw new Error("Чат не знайдено");
      await prisma.chat.update({ where: { id: input.chatId }, data: { archived: true } });
      return { archived: true };
    }

    case "set_chat_category": {
      const chat = await prisma.chat.findFirst({ where: { id: input.chatId, businessId } });
      if (!chat) throw new Error("Чат не знайдено");
      if (!["client", "partner"].includes(input.category)) throw new Error('category має бути "client" або "partner"');
      const nextTags = tagsFor(input.category);
      const data = { category: input.category };
      if (!nextTags.includes(chat.tag)) data.tag = nextTags[0];
      await prisma.chat.update({ where: { id: input.chatId }, data });
      return { updated: true };
    }

    case "create_product": {
      if (!input.name || input.price == null || input.cost == null) throw new Error("Потрібні: name, price, cost");
      const product = await prisma.product.create({
        data: { businessId, name: input.name, price: Number(input.price), cost: Number(input.cost) },
      });
      return { productId: product.id };
    }

    case "update_product": {
      const existing = await prisma.product.findFirst({ where: { id: input.productId, businessId } });
      if (!existing) throw new Error("Товар не знайдено");
      const data = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.price !== undefined) data.price = Number(input.price);
      if (input.cost !== undefined) data.cost = Number(input.cost);
      await prisma.product.update({ where: { id: input.productId }, data });
      return { updated: true };
    }

    case "delete_product": {
      const existing = await prisma.product.findFirst({ where: { id: input.productId, businessId } });
      if (!existing) throw new Error("Товар не знайдено");
      const ordersCount = await prisma.order.count({ where: { productId: input.productId } });
      if (ordersCount > 0) {
        throw new Error(`Не можна прибрати: за цим товаром вже є ${ordersCount} замовл. — інакше зіпсується історія продажів і прибуток`);
      }
      await prisma.product.delete({ where: { id: input.productId } });
      return { deleted: true };
    }

    case "list_orders": {
      const orders = await prisma.order.findMany({
        where: { businessId, createdAt: { gte: periodStart(input.period || "month") } },
        include: { product: { select: ORDER_PRODUCT_SELECT } },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return orders.map((o) => ({
        orderId: o.id,
        product: o.product?.name,
        city: o.city,
        amount: o.amount,
        ttn: o.ttn,
        status: o.status,
        payoutAmount: o.payoutAmount,
        payoutStatus: o.payoutStatus,
      }));
    }

    case "update_delivery_fee": {
      const existing = await prisma.order.findFirst({ where: { id: input.orderId, businessId } });
      if (!existing) throw new Error("Замовлення не знайдено");
      if (input.deliveryFee == null || Number(input.deliveryFee) < 0) throw new Error("deliveryFee має бути невід'ємним числом");
      await prisma.order.update({ where: { id: input.orderId }, data: { deliveryFee: Number(input.deliveryFee) } });
      return { updated: true };
    }

    case "mark_payout_paid": {
      const existing = await prisma.order.findFirst({ where: { id: input.orderId, businessId } });
      if (!existing) throw new Error("Замовлення не знайдено");
      if (!["pending", "paid"].includes(input.payoutStatus)) throw new Error('payoutStatus має бути "pending" або "paid"');
      await prisma.order.update({ where: { id: input.orderId }, data: { payoutStatus: input.payoutStatus } });
      return { updated: true };
    }

    case "delete_order": {
      const existing = await prisma.order.findFirst({ where: { id: input.orderId, businessId } });
      if (!existing) throw new Error("Замовлення не знайдено");
      await cancelOrderShipment(businessId, existing); // best-effort — не блокує видалення, якщо скасувати на НП не вдалось
      await restoreStockOnDelete(existing);
      await prisma.order.delete({ where: { id: input.orderId } });
      return { deleted: true };
    }

    case "list_transactions": {
      const transactions = await prisma.transaction.findMany({
        where: { businessId, occurredAt: { gte: periodStart(input.period || "month") } },
        orderBy: { occurredAt: "desc" },
        take: 50,
      });
      return transactions.map((t) => ({ transactionId: t.id, type: t.type, amount: t.amount, description: t.description, occurredAt: t.occurredAt }));
    }

    case "delete_transaction": {
      const existing = await prisma.transaction.findFirst({ where: { id: input.transactionId, businessId } });
      if (!existing) throw new Error("Запис не знайдено");
      await prisma.transaction.delete({ where: { id: input.transactionId } });
      return { deleted: true };
    }

    case "get_stats": {
      const period = input.period || "month";
      const start = periodStart(period);
      const [orders, transactions] = await Promise.all([
        // resolvedAt, не createdAt — той самий принцип, що й у GET /api/orders/stats (orders.js):
        // оборот рахується за датою отримання/повернення, а не створення замовлення.
        prisma.order.findMany({ where: { businessId, resolvedAt: { gte: start } }, include: { product: { select: ORDER_PRODUCT_SELECT } } }),
        prisma.transaction.findMany({ where: { businessId, occurredAt: { gte: start } } }),
      ]);
      const sold = orders.filter((o) => o.status !== "refused");
      const refused = orders.filter((o) => o.status === "refused");
      const revenue = sold.reduce((s, o) => s + o.amount, 0);
      const cogs = sold.reduce((s, o) => s + (o.product?.cost || 0), 0);
      const deliveryCost = refused.reduce((s, o) => s + o.deliveryFee, 0);
      const payoutCost = sold.reduce((s, o) => s + (o.payoutAmount || 0), 0);
      const manualExpenses = transactions.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
      const manualIncome = transactions.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
      const totalExpenses = deliveryCost + payoutCost + manualExpenses;
      const netProfit = revenue - cogs - totalExpenses + manualIncome;
      const refusalRate = orders.length ? (refused.length / orders.length) * 100 : 0;
      return {
        period,
        revenue,
        cogs,
        totalExpenses,
        netProfit,
        refusalRate: Number(refusalRate.toFixed(1)),
        ordersCount: orders.length,
        refusedCount: refused.length,
      };
    }

    case "list_np_cabinet_shipments": {
      const result = await listShipments(businessId, { days: 7 });
      if (!result.connected) throw new Error("Нова Пошта не підключена");
      if (result.error) throw new Error(result.error);
      return result.shipments;
    }

    case "create_note": {
      if (!input.text) throw new Error("Потрібне поле text");
      let remindAt = null;
      if (input.remindAt) {
        const d = new Date(input.remindAt);
        if (Number.isNaN(d.getTime())) throw new Error("remindAt має бути валідною ISO-датою");
        if (d.getTime() <= Date.now()) throw new Error("remindAt має бути в майбутньому");
        remindAt = d;
      }
      let remindVia;
      if (remindAt && input.remindVia) {
        const remindViaError = await validateRemindVia(businessId, input.remindVia);
        if (remindViaError) throw new Error(remindViaError);
        remindVia = input.remindVia;
      }
      const note = await prisma.note.create({
        data: { businessId, title: input.title || null, text: input.text, remindAt, ...(remindVia ? { remindVia } : {}) },
      });
      return { noteId: note.id, remindAt: note.remindAt, remindVia: note.remindVia };
    }

    case "list_notes": {
      const notes = await prisma.note.findMany({
        where: {
          businessId,
          ...(input.query ? { text: { contains: input.query, mode: "insensitive" } } : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: 30,
      });
      return notes.map((n) => ({ noteId: n.id, title: n.title, text: n.text, remindAt: n.remindAt, remindVia: n.remindAt ? n.remindVia : undefined, updatedAt: n.updatedAt }));
    }

    case "delete_note": {
      const existing = await prisma.note.findFirst({ where: { id: input.noteId, businessId } });
      if (!existing) throw new Error("Нотатку не знайдено");
      await prisma.note.delete({ where: { id: input.noteId } });
      return { deleted: true };
    }

    case "dismiss_np_shipment": {
      const order = await prisma.order.findFirst({
        where: { businessId, ttn: input.ttn, npDocRef: { not: null } },
      });
      if (order) {
        await cancelOrderShipment(businessId, order); // best-effort — не блокує видалення
        await restoreStockOnDelete(order);
        await prisma.order.delete({ where: { id: order.id } });
        return { deleted: true };
      }
      await dismissShipment(businessId, input.ttn);
      return { dismissed: true };
    }

    default:
      throw new Error(`Невідомий інструмент: ${name}`);
  }
}

// businessInfo — Business.aiBusinessInfo (Налаштування → «Дані для ШІ»), вільний текст від
// власника про те, чого ШІ не може сам вичитати з даних CRM (реквізити ФОП, умови передоплати
// тощо). Необов'язковий — секція просто не додається, якщо власник нічого не вказав.
function systemPrompt(model, businessInfo) {
  return (
    `Ти — ${ASSISTANT_NAME[model]}, вбудований асистент у Wardrobe CRM (дропшип-бізнес навушників/AirPods в Україні). ` +
    "Власник пише тобі прямо, з командами чи питаннями — ти виконуєш дії через доступні інструменти.\n\n" +
    // Потрібно для create_note.remindAt — інакше "нагадай завтра о 9" нема від чого рахувати
    // (модель сама не знає поточну дату/час, а часовий пояс сервера — не власника).
    `Поточні дата й час (Europe/Kyiv): ${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}.\n\n` +
    "НАЙГОЛОВНІШЕ ПРАВИЛО: ти НІКОЛИ не вигадуєш дані — жодних товарів, чатів, замовлень, цін, ттн, статусів. " +
    "Кожен факт про CRM (список товарів, дані чату, статус замовлення тощо) МОЖЕ прийти лише з реального " +
    "виклику відповідного інструменту. Якщо тобі потрібен факт, а ти ще не викликав інструмент, який його " +
    "дає — спочатку виклич інструмент, і лише тоді відповідай, спираючись на його реальний результат. Якщо " +
    "інструмент повернув помилку чи порожній результат — так прямо і скажи власнику, не заповнюй прогалину " +
    "вигаданими прикладами. Це стосується і id: chatId/orderId/productId/transactionId НІКОЛИ не вигадується " +
    "і не збирається \"за шаблоном\" (напр. якийсь схожий на дату/час рядок) — це РЕАЛЬНИЙ рядок, який " +
    "приходить лише з поля id/orderId/productId у результаті виклику search_chats/search_messages/list_chats/ " +
    "create_order/get_order_for_chat тощо. Немає такого id під рукою — спочатку знайди його інструментом.\n\n" +
    "Інші правила:\n" +
    "- Відповідай тією самою мовою, якою власник написав своє ОСТАННЄ повідомлення (українська, " +
    "російська, англійська чи будь-яка інша) — незалежно від того, якою мовою написані попередні " +
    "повідомлення в розмові чи ці інструкції. Якщо останнє повідомлення змішує мови або це просто " +
    "ім'я/число — орієнтуйся на мову розмови загалом.\n" +
    "- Якщо власник відповідає коротко (напр. \"1\", \"перший\", \"так\", назвою одного з варіантів) на список, " +
    "який ти ЩОЙНО сам показав — це вибір ІЗ ТОГО списку, а не новий окремий запит. Візьми відповідний id " +
    "(chatId/orderId/...) саме з того варіанту списку в твоєму попередньому повідомленні, і дій відповідно до " +
    "того, що вже обговорювалось (напр. якщо перед цим шукали чат, щоб створити ттн — після \"1\" продовжуй " +
    "саме створення ттн для обраного чату, а не берись за щось інше на кшталт видалення).\n" +
    "- Перш ніж діяти з конкретним чатом, якщо власник не дав chatId напряму — знайди чат через search_chats " +
    "за іменем/телефоном, який він назвав. Якщо знайшлось декілька схожих — уточни, який саме. Імена чатів у " +
    "CRM часто латиницею (юзернейми з Telegram/Instagram) — якщо власник назвав ім'я кирилицею і пошук нічого " +
    "не знайшов, спробуй транслітерацію латиницею (напр. \"сетік\" → \"setik\"), але УВАЖНО перевіряй результат: " +
    "\"pavlo\" як підрядок збігається і з \"pavlovych\" — це РІЗНІ люди, не бери перший-ліпший збіг наосліп, " +
    "звір з тим, що власник розповів про клієнта (свіжість переписки, деталі замовлення). Якщо власник дав " +
    "ім'я чи дані, які клієнт сам НАПИСАВ У ПОВІДОМЛЕННІ (а не юзернейм чату) — це до search_messages, а не " +
    "search_chats: юзернейм в Instagram/Telegram майже завжди не збігається з реальним ім'ям людини.\n" +
    "- Перш ніж створювати ТТН — обов'язково викликай search_np_cities і search_np_warehouses, щоб отримати " +
    "реальні cityRef/warehouseRef. Ніколи не вигадуй ці значення.\n" +
    "- send_message_to_chat використовуй лише коли власник явно просить написати клієнту щось конкретне — " +
    "не пиши клієнтам з власної ініціативи.\n" +
    "- Після виконання дій коротко підсумуй власнику, що саме зроблено, спираючись лише на " +
    "реальні результати інструментів.\n" +
    "- Якщо не вистачає інформації для дії (наприклад, не знайшов чат, чи власник не назвав суму) — краще " +
    "перепитай, ніж вигадуй.\n" +
    "- Якщо для частини прохання просто немає відповідного інструменту — прямо скажи, що цього ти зробити " +
    "не можеш, замість того щоб пробувати обхідні шляхи чи викликати інструменти навмання.\n" +
    "- Видалення (delete_product, delete_order, delete_transaction) і прибирання чату (archive_chat) — " +
    "тільки коли власник прямо назвав конкретний товар/замовлення/запис/чат, який видалити. Ніколи не " +
    "видаляй \"на власний розсуд\" чи \"щоб прибрати зайве\" без явної вказівки, що саме." +
    (model === "groq"
      ? "\n\nТи працюєш на безкоштовному тарифі з дуже малим лімітом токенів на запит. Якщо власник просить " +
        "щось широке (\"проаналізуй всю історію чатів\", \"перевір усі чати детально\", \"дай підсумок по всіх " +
        "чатах\" тощо) — використовуй саме analyze_all_chats (він сам ділить чати на партії, щоб не впертись " +
        "у ліміт). НЕ намагайся замінити його ручним викликом get_chat_messages по кожному чату одразу — " +
        "це завжди впаде в ліміт.\n\n" +
        "- Власник часто пише КІЛЬКА дій в одному повідомленні (напр. \"створи накладну і зміни тег\") — " +
        "це нормально, виконуй їх ПОСЛІДОВНО, одним інструментом за раз (спочатку розберись із першою дією " +
        "до кінця, тоді переходь до другої), а не намагайся спланувати все одразу.\n" +
        "- \"Без контролю оплати\" / \"без накладеного платежу\" / \"без післяплати\" в create_ttn означає " +
        "codAmount: 0 — це ЯВНЕ значення, а не \"пропустити поле\".\n" +
        "- НІКОЛИ не відповідай повністю порожнім повідомленням (без тексту і без виклику інструменту) — " +
        "якщо не певен, що робити далі, або запит незрозумілий, напиши про це власнику текстом і, якщо " +
        "треба, перепитай деталь, замість мовчазної порожньої відповіді."
      : "") +
    (businessInfo && businessInfo.trim()
      ? "\n\nДодаткова інформація про бізнес від власника (реквізити, умови оплати, манера спілкування тощо, " +
        "Налаштування → «Дані для ШІ») — спирайся на неї, коли це доречно проханню (напр. власник просить " +
        "продиктувати клієнту реквізити чи умови передоплати), але для товарів/цін/замовлень усе одно " +
        "звіряй з реальними інструментами (list_products тощо), а не лише з цим текстом:\n" +
        businessInfo.trim()
      : "")
  );
}

async function logTool(businessId, model, toolName, text) {
  await prisma.jarvisMessage.create({ data: { businessId, role: "tool", toolName, text, model } });
}

// Anthropic SDK кидає APIError з .status і розпарсеним тілом у .error (форма
// { type: "error", error: { type, message } }) — для вичерпаного балансу message
// містить "credit balance" ("Your credit balance is too low to access the API...").
function isAnthropicLowBalanceError(err) {
  const message = (err?.error?.error?.message || err?.message || "").toLowerCase();
  return message.includes("credit balance") || message.includes("insufficient_quota");
}

// budget_tokens для extended thinking — вищий рівень означає, що модель довше
// "обдумує" крок перед дією замість одразу вигадувати відповідь.
const CLAUDE_THINKING_BUDGET = { low: 0, medium: 2000, high: 8000 };

async function runClaudeTurn(businessId, messages, toolLog, effort = "medium", apiKey, businessInfo) {
  const budget = CLAUDE_THINKING_BUDGET[effort] ?? CLAUDE_THINKING_BUDGET.medium;
  const anthropicClient = anthropicClientFor(apiKey);
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await anthropicClient.messages.create({
      model: "claude-opus-4-8",
      max_tokens: budget > 0 ? budget + 1500 : 1500,
      temperature: budget > 0 ? undefined : 0.2, // temperature несумісний з увімкненим thinking
      ...(budget > 0 ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
      system: systemPrompt("claude", businessInfo),
      tools: claudeTools,
      messages,
    });

    const toolUseBlocks = response.content.filter((b) => b.type === "tool_use");
    if (toolUseBlocks.length === 0) {
      const textBlock = response.content.find((b) => b.type === "text");
      return textBlock?.text || "";
    }

    messages.push({ role: "assistant", content: response.content });

    const toolResults = [];
    for (const block of toolUseBlocks) {
      let resultContent;
      try {
        const result = await executeTool(businessId, block.name, block.input);
        resultContent = JSON.stringify(result);
        toolLog.push({ tool: block.name, input: block.input, ok: true });
      } catch (err) {
        resultContent = JSON.stringify({ error: err.message });
        toolLog.push({ tool: block.name, input: block.input, ok: false, error: err.message });
      }
      await logTool(businessId, "claude", block.name, resultContent);
      toolResults.push({ type: "tool_result", tool_use_id: block.id, content: resultContent });
    }
    messages.push({ role: "user", content: toolResults });
  }
  return null; // забагато кроків
}

async function runGroqTurn(businessId, oaMessages, toolLog, effort = "high") {
  if (!groqPool.size && !mistralPool.size) {
    throw new Error("GROQ_API_KEY/MISTRAL_API_KEY не налаштовано на сервері");
  }
  // Groq за замовчуванням; якщо впремось у 429 на ВСІХ ключах пулу (lib/aiKeyPool.js) і не
  // вирулимо повторами — перемикаємось на Mistral і лишаємось на ньому до кінця цього запиту
  // (сенсу вертатись на Groq немає, поки пул не встигне охолонути). Прозоро для власника —
  // це все ще один "DUM-E".
  let provider = groqPool.size ? "groq" : "mistral";

  // Перевірено живим запитом: на складному багатоклаузульному проханні модель інколи
  // повертає ГЕТЬ порожню відповідь (0 tool_calls, порожній content, finish_reason "stop")
  // вже на першому ж раунді — за 2-3с, тобто навіть не спробувавши. Це не легітимне "я
  // закінчив", а деградована відповідь; без ретраю власник лишався без жодної дії і без
  // зрозумілого пояснення чому.
  let emptyRetries = 0;
  const MAX_EMPTY_RETRIES = 2;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    // раунди без паузи стріляють майже одночасно — при багатокроковій задачі (пошук чату ->
    // читання -> НП -> створення ттн) кумулятивні токени кількох раундів підряд можуть
    // впертись у per-minute ліміт, навіть якщо кожен раунд окремо малий
    if (round > 0) await sleep(1000);

    let data;
    if (provider === "groq") {
      // Живий інцидент 2026-09-14: один спільний ключ упирався у платформенний ліміт за
      // кілька запитів поспіль. Пул кількох Groq-акаунтів (lib/aiKeyPool.js) — на 429
      // пробуємо ІНШИЙ ключ пулу (до groqPool.size спроб цього раунду), перш ніж здаватись
      // на Mistral.
      let groqOk = false;
      for (let gAttempt = 0; gAttempt < Math.max(1, groqPool.size); gAttempt++) {
        const groqKey = groqPool.next();
        if (!groqKey) break;
        try {
          ({ data } = await postWithRetry(
            GROQ_URL,
            groqKey,
            {
              model: "openai/gpt-oss-20b",
              messages: oaMessages,
              tools: groqTools,
              tool_choice: "auto",
              temperature: 0.2, // менше "творчості" — менше шансів вигадати дані замість виклику інструменту
              reasoning_effort: effort,
            },
            2,
            3000
          ));
          groqOk = true;
          break;
        } catch (err) {
          if (err.response?.status === 429) {
            groqPool.markRateLimited(groqKey);
            continue; // ще є ключі пулу — пробуємо наступний
          }
          // РАНІШЕ тут перевірявся лише status===429 — пропускало реальний випадок "Request
          // too large... TPM" (Groq віддає це як 413) і "context length exceeded" (400): обидва
          // так само означають "цей запит на Groq не влізе" незалежно від ключа — і так само
          // вирішуються переходом на Mistral (вищий ліміт токенів і більше контекстне вікно),
          // а не сирим текстом помилки в чат власника. Той самий підхід, що вже є в
          // groqQuickComplete вище і в aiProvider.js.
          if (mistralPool.size) {
            provider = "mistral";
            break;
          }
          throw err;
        }
      }
      // Усі ключі пулу впертись у 429 цього раунду (а не в 413/400, який уже перемкнув вище)
      if (!groqOk && provider === "groq") {
        if (mistralPool.size) {
          provider = "mistral";
        } else {
          throw new Error("Усі Groq-ключі тимчасово перевантажені (429), а резервний Mistral не налаштовано");
        }
      }
    }
    if (provider === "mistral") {
      const mistralKey = mistralPool.next();
      try {
        ({ data } = await postWithRetry(
          MISTRAL_URL,
          mistralKey,
          {
            model: "mistral-small-latest",
            messages: oaMessages,
            tools: groqTools,
            tool_choice: "auto",
            temperature: 0.2,
          },
          3,
          2000
        ));
      } catch (err) {
        if (err.response?.status === 429) mistralPool.markRateLimited(mistralKey);
        throw err;
      }
    }
    const message = data.choices[0].message;
    const finishReason = data.choices[0].finish_reason;

    if (!message.tool_calls || message.tool_calls.length === 0) {
      // gpt-oss-20b інколи витрачає весь бюджет токенів на приховані "роздуми" і не встигає
      // написати відповідь (finish_reason "length", content == "") — краще чесно повідомити
      // власнику, що дії виконались, ніж мовчазна порожня бульбашка в чаті
      if (!message.content && finishReason === "length" && toolLog.length > 0) {
        return "Дії виконано (" + toolLog.map((t) => t.tool).join(", ") + "), але не вистачило токенів дописати підсумок. Дивись деталі вище/у списках CRM.";
      }

      // Ще нічого не зроблено (жодного інструменту) і відповідь порожня — пробуємо ще раз
      // з явним нагадуванням замість того, щоб одразу здатись на першій же деградованій
      // відповіді моделі.
      if (!message.content?.trim() && toolLog.length === 0 && emptyRetries < MAX_EMPTY_RETRIES) {
        emptyRetries++;
        oaMessages.push({
          role: "user",
          content:
            "Твоя попередня відповідь була порожньою. Виконай прохання через доступні інструменти (виклич " +
            "потрібні tool calls) — не залишай відповідь порожньою і без дій.",
        });
        continue;
      }
      return message.content || "";
    }

    oaMessages.push({ role: "assistant", content: message.content || null, tool_calls: message.tool_calls });

    for (const call of message.tool_calls) {
      let resultContent;
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(call.function.arguments || "{}");
        const result = await executeTool(businessId, call.function.name, parsedArgs);
        resultContent = JSON.stringify(result);
        toolLog.push({ tool: call.function.name, input: parsedArgs, ok: true });
      } catch (err) {
        resultContent = JSON.stringify({ error: err.message });
        toolLog.push({ tool: call.function.name, input: parsedArgs, ok: false, error: err.message });
      }
      await logTool(businessId, "groq", call.function.name, resultContent);
      oaMessages.push({ role: "tool", tool_call_id: call.id, content: resultContent });
    }
  }
  return null;
}

// model: "claude" (Jarvis, платний, надійніший) | "groq" (DUM-E, безкоштовний тест).
// effort: "low" | "medium" | "high" — скільки "старанності"/роздумів дати моделі перед
// відповіддю (для groq — реальний параметр reasoning_effort, для claude — бюджет
// extended thinking). Вищий рівень повільніший, але менш схильний вигадувати чи
// хапатись за перший-ліпший інструмент.
// image: { mediaType, data (base64 без префіксу data:) } — лише Claude вміє "бачити";
// gpt-oss-20b (DUM-E) текстова модель без зору.
async function runJarvisTurn(businessId, userText, model = "claude", effort, image) {
  if (image && model === "groq") {
    throw new Error("DUM-E не вміє розпізнавати зображення — переключись на Jarvis, щоб показати фото");
  }

  // Просять Jarvis (Claude), але цей бізнес ще не підключив СВІЙ ключ Anthropic — жодної
  // спроби торкнутись чужого/спільного ключа, одразу й прозоро переходимо на безкоштовний
  // DUM-E (той самий підхід, що нижче для вичерпаного балансу вже підключеного ключа).
  let noOwnKeyNotice = null;
  const apiKey = model === "claude" ? await getBusinessAnthropicKey(businessId) : null;
  if (model === "claude" && !apiKey) {
    if (image) {
      throw new Error("Jarvis (Claude) ще не підключений — додай свій ключ Anthropic у Налаштування → AI-асистент, щоб розпізнавати фото. DUM-E поки текст-only.");
    }
    model = "groq";
    noOwnKeyNotice = "Jarvis (Claude) ще не підключений — додай свій ключ Anthropic у Налаштування → AI-асистент. Поки що відповідаю як безкоштовний DUM-E.\n\n";
  }

  await prisma.jarvisMessage.create({
    data: { businessId, role: "user", text: image ? `${userText}\n[додано зображення]` : userText },
  });

  // Business.aiBusinessInfo — вільний текст власника (реквізити, умови оплати тощо,
  // Налаштування → «Дані для ШІ») — підмішується в системний промпт обох моделей нижче.
  const businessForPrompt = await prisma.business.findUnique({ where: { id: businessId }, select: { aiBusinessInfo: true } });
  const businessInfo = businessForPrompt?.aiBusinessInfo || null;

  const history = await prisma.jarvisMessage.findMany({
    where: { businessId },
    orderBy: { createdAt: "asc" },
    take: 60,
  });
  // Історія спільна для показу в UI, але в контекст конкретної моделі підмішуємо лише її
  // власні попередні відповіді (role="user" — завжди, бо це слова власника) — інакше
  // перемикання Jarvis/DUM-E плутає модель чужими діями з попередніх реплік.
  // Порожня text у збереженій репліці (буває, якщо модель одного разу повернула пустий
  // рядок) отруює ВЕСЬ подальший контекст: OpenAI-сумісні провайдери (Mistral/Groq)
  // відкидають з 400 assistant-повідомлення без content і без tool_calls — і DUM-E
  // ламається на кожному наступному ході, поки цей рядок лишається в історії.
  let conversational = history
    .filter((m) => m.role === "user" || (m.role === "assistant" && m.model === model))
    .filter((m) => m.text && m.text.trim() !== "")
    .map((m) => ({ role: m.role, text: m.text }));

  // DUM-E (Groq free-tier, 8000 токенів/хв) реально перевірено ловить rate_limit і
  // губиться в непов'язаних інструментах, коли в контекст тягнеться уся історія — тут
  // важливіше вкластись у ліміт і лишатись зосередженим на поточному ході, ніж пам'ятати
  // розмову за кілька днів. Jarvis (Claude) лишається на повних 60 — платний тариф, великий
  // контекст, і саме там довга пам'ять справді корисна.
  if (model === "groq") conversational = conversational.slice(-16);

  const toolLog = [];
  let finalText;
  let usedModel = model;

  const buildGroqMessages = () => [
    { role: "system", content: systemPrompt("groq", businessInfo) },
    ...conversational.slice(-16).map((m) => ({ role: m.role, content: m.text })),
  ];

  if (model === "groq") {
    finalText = await runGroqTurn(businessId, buildGroqMessages(), toolLog, effort || "medium");
  } else {
    const messages = conversational.map((m) => ({ role: m.role, content: m.text }));
    // Останнє повідомлення в масиві — саме те, яке ми щойно додали в БД (поточний хід
    // власника) — якщо є фото, підміняємо його рядок-контент на блоки image+text.
    if (image) {
      const last = messages[messages.length - 1];
      last.content = [
        { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
        { type: "text", text: userText },
      ];
    }
    try {
      finalText = await runClaudeTurn(businessId, messages, toolLog, effort || "medium", apiKey, businessInfo);
    } catch (err) {
      if (!isAnthropicLowBalanceError(err)) throw err;
      // На балансі Anthropic закінчились кошти — замість "агресивної" технічної помилки
      // від API тихо переключаємось на DUM-E (Groq, безкоштовний) для цього ж ходу і
      // попереджаємо про це власника одним спокійним реченням. Фото DUM-E не бачить —
      // тут довелось би просити переслати текстом окремо, тож у цьому разі просто
      // повідомляємо й не намагаємось відповісти замість Jarvis.
      if (image) {
        finalText = "Тимчасово немає коштів на балансі Anthropic, а DUM-E ще не вміє розпізнавати зображення. Спробуй, будь ласка, трохи згодом.";
      } else {
        usedModel = "groq";
        const groqText = await runGroqTurn(businessId, buildGroqMessages(), toolLog, effort || "medium");
        finalText = `Тимчасово немає коштів на балансі Anthropic — відповідаю як DUM-E.\n\n${groqText || ""}`;
      }
    }
  }

  if (noOwnKeyNotice && typeof finalText === "string") finalText = noOwnKeyNotice + finalText;

  let text;
  if (finalText === null) {
    text = "Забагато кроків поспіль — зупиняюсь, щоб не зациклитись. Уточни, будь ласка, що саме потрібно зробити.";
  } else if (!finalText.trim()) {
    // Порожній рядок (а не null) означає, що модель відповіла, але без тексту — зберігати
    // це як є не можна: наступний хід з такою реплікою в історії ламає OpenAI-сумісних
    // провайдерів (див. фільтр conversational вище). Розрізняємо: якщо щось таки встигло
    // виконатись (toolLog не порожній) — власник має про це знати, а не читати нейтральне
    // "спробуй ще раз", ніби взагалі нічого не сталось.
    if (toolLog.length > 0) {
      text = "Дії виконано (" + toolLog.map((t) => t.tool).join(", ") + "), але не вдалось дописати підсумок текстом. Перевір результат у CRM.";
    } else if (usedModel === "groq") {
      text = "DUM-E не зміг обробити цей запит навіть після повтору — жодної дії НЕ виконано. Спробуй ще раз простішими короткими командами або, для складних багатокрокових прохань, перемкнись на Jarvis.";
    } else {
      text = "Не вдалося сформувати відповідь. Спробуй переформулювати запит.";
    }
  } else {
    text = finalText;
  }
  await prisma.jarvisMessage.create({ data: { businessId, role: "assistant", text, model: usedModel } });
  return { text, actions: toolLog, model: usedModel };
}

// Експортуємо трохи внутрішнього — services/aiAutopilot.js перевикористовує той самий
// executeTool/TOOLS/anthropicClientFor, щоб не дублювати логіку create_ttn/create_order тощо
// (і будь-який майбутній фікс у Jarvis автоматично підхоплюється і автопілотом).
module.exports = {
  runJarvisTurn,
  executeTool,
  TOOLS,
  anthropicClientFor,
  CLAUDE_THINKING_BUDGET,
  logTool,
  isAnthropicLowBalanceError,
};
