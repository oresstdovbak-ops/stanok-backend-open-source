const axios = require("axios");
const prisma = require("../lib/prisma");
const { getValidAccessToken: getValidOlxAccessToken } = require("./olx");
const { getStructuredCompletion, getVisionProductExtract } = require("./aiProvider");

// Завантажує фото поста як base64 для vision-фолбеку нижче (fetchTelegramPosts). Content-Type
// з відповіді telegram-cdn зазвичай "image/jpeg" — якщо його раптом нема чи він не image/*
// (нетипова відповідь CDN), підстраховуємось дефолтом, а не падаємо: Anthropic API все одно
// вимагає конкретний media_type із фіксованого списку.
async function fetchImageAsBase64(url) {
  const { data, headers } = await axios.get(url, { responseType: "arraybuffer", timeout: 15000 });
  const contentType = headers["content-type"] || "";
  const mediaType = contentType.startsWith("image/") ? contentType.split(";")[0] : "image/jpeg";
  return { data: Buffer.from(data).toString("base64"), mediaType };
}

// Групуємо кандидатів за НОРМАЛІЗОВАНОЮ назвою — той самий принцип, що вже виправив баг
// вибору товару в aiInsights.js: суворий збіг (лише регістр/пробіли/пунктуація), БЕЗ
// fuzzy/substring — інакше різні товари ризикують злитись в один рядок так само, як там.
// Краще показати власнику два окремі кандидати, ніж помилково об'єднати різне.
function normalizeName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[«»"'.,!?()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Групує сирі кандидати (з будь-якого джерела — platforms чи посилання нижче) за
// нормалізованою назвою і позначає ті, що вже є в каталозі (Товари) цього бізнесу. Спільна
// для gatherImportCandidates і importFromLink — щоб посилання, вставлене вручну, лягало в
// той самий список з тим самим дедупом, а не окремим "другим сортом".
async function annotateAgainstCatalog(businessId, raw) {
  const existingProducts = await prisma.product.findMany({ where: { businessId }, select: { id: true, name: true } });
  const existingByName = new Map(existingProducts.map((p) => [normalizeName(p.name), p]));

  const groups = new Map();
  for (const item of raw) {
    const key = normalizeName(item.name);
    if (!key) continue;
    if (!groups.has(key)) {
      const existing = existingByName.get(key);
      groups.set(key, {
        id: key,
        name: item.name.trim(),
        price: item.price,
        // stock — лише Prom реально віддає його в списку товарів (fetchPromCandidates вище);
        // Instagram/Telegram/OLX не мають структурованого залишку, там завжди null, і власник
        // дописує його сам у модалці, як і раніше.
        stock: item.stock ?? null,
        imageUrl: item.imageUrl,
        description: item.description,
        platforms: [],
        sources: [],
        alreadyInCatalog: Boolean(existing),
        existingProductId: existing?.id || null,
      });
    }
    const group = groups.get(key);
    group.platforms.push(item.platform);
    group.sources.push({ platform: item.platform, externalId: item.externalId, permalink: item.permalink });
    if (group.price == null && item.price != null) group.price = item.price;
    // МАКСИМУМ, не "перший ненульовий": живий кейс FOTONX показав, що ~85 товарів мають ПО
    // ДВА лістинги на самому Prom з ОДНАКОВОЮ назвою (клієнт колись задублював каталог) —
    // один порожній (quantity_in_stock: 0, presence: not_available), другий з реальним
    // залишком. Prom API віддає товари від найновішого id, і саме новіший дубль майже
    // завжди порожній — зі старою умовою (перший ненульовий виграє) group.stock майже
    // щоразу застигав на 0, а реальний залишок зі старшого дубля відкидався мовчки.
    if (item.stock != null && (group.stock == null || item.stock > group.stock)) group.stock = item.stock;
    if (!group.imageUrl && item.imageUrl) group.imageUrl = item.imageUrl;
    if (!group.description && item.description) group.description = item.description;
  }

  return [...groups.values()];
}

// Prom: офіційний REST API (my.prom.ua/api/v1), той самий apiKey, що вже підключено для
// фіда/замовлень (services/prom.js) — тут лише читаємо список, нічого не пишемо назад.
//
// /products/list ВІДДАЄ НЕ ВЕСЬ КАТАЛОГ ОДНИМ ВИКЛИКОМ — максимум `limit` (100) товарів за
// раз, courier-пагінація через last_id (id останнього товару попередньої сторінки). РАНІШЕ
// тут був один запит із limit:100 і без цього циклу — для магазину з каталогом понад 100
// товарів (реальний випадок: клієнт FOTONX, 249 товарів на Prom) решта товарів була НАЗАВЖДИ
// невидима для модалки "Імпортувати з платформ": жодна кількість повторних кліків "Імпорт"
// не могла їх дістати, бо кожен виклик повторював рівно ту саму першу сторінку. Перевірено
// живим запитом до Prom API цього самого клієнта: 249 товарів = 3 сторінки по 100/100/49.
// Захисна межа (50 сторінок = 5000 товарів) — не нескінченний цикл, якщо Prom колись поверне
// той самий last_id повторно.
async function fetchPromCandidates(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) throw new Error("Prom не підключено");

  const items = [];
  let lastId = null;
  for (let page = 0; page < 50; page++) {
    const params = { limit: 100 };
    if (lastId) params.last_id = lastId;
    const { data } = await axios.get("https://my.prom.ua/api/v1/products/list", {
      headers: { Authorization: `Bearer ${apiKey}` },
      params,
      timeout: 20000,
    });
    const pageItems = data?.products || [];
    if (pageItems.length === 0) break;
    items.push(...pageItems);
    lastId = pageItems[pageItems.length - 1].id;
    if (pageItems.length < 100) break; // остання сторінка
  }

  return items.map((p) => ({
    platform: "prom",
    externalId: String(p.id),
    name: p.name || "",
    price: p.price != null ? Number(p.price) : null,
    // Prom реально віддає залишок (quantity_in_stock) у тому ж списку — раніше це поле
    // ігнорувалось, і власнику доводилось вручну вписувати залишок для КОЖНОГО кандидата
    // в модалці, хоча дані вже були в самій відповіді API.
    stock: p.quantity_in_stock != null ? Number(p.quantity_in_stock) : null,
    imageUrl: p.images?.[0]?.url || p.image?.url || p.main_image || null,
    description: null,
    permalink: null,
  }));
}

// Kasta HUB API (hub.kasta.ua/api-docs, живий Swagger, перевірено 2026-09-15 напряму — не
// вгадано) — той самий принцип, що fetchPromCandidates вище: лише ЧИТАЄМО каталог
// постачальника, нічого не пишемо. Авторизація — НЕ Bearer, токен напряму в Authorization
// header (підтверджено докою: "Authorization: <your-token-here>").
//
// unique_sku_id — ВЛАСНИЙ ідентифікатор товару від постачальника (те саме поле, що приймає
// POST /products/update-stock/id для реального пуша залишку, lib/kasta.js) — якщо він null
// (товар колись завантажили на Kasta без цього поля, наприклад напряму через їхній кабінет),
// пуш складу для нього неможливий У ПРИНЦИПІ (Kasta REST API не має способу оновити залишок
// інакше, ніж по вже відомому їй ідентифікатору) — такі товари сюди не включаємо, щоб не
// показувати власнику кандидата, якого однаково не можна буде зв'язати.
async function fetchKastaCandidates(integration) {
  const token = integration.credentials?.token;
  if (!token) throw new Error("Kasta не підключено");

  const items = [];
  let cursor = null;
  for (let page = 0; page < 50; page++) {
    const { data } = await axios.get("https://hub.kasta.ua/api/products/list", {
      headers: { Authorization: token },
      params: cursor ? { cursor } : {},
      timeout: 20000,
    });
    const pageItems = data?.items || [];
    items.push(...pageItems);
    cursor = data?.cursor ?? null;
    if (!cursor || pageItems.length === 0) break;
  }

  return items
    .filter((p) => p.unique_sku_id)
    .map((p) => ({
      platform: "kasta",
      externalId: String(p.unique_sku_id),
      name: p.name_uk || "",
      price: p.new_price != null ? Number(p.new_price) : null,
      stock: p.total_stock != null ? Number(p.total_stock) : null,
      imageUrl: p.images?.[0] || null,
      description: p.description || null,
      permalink: null,
    }));
}

// Каталог товарів кабінету Rozetka (api-seller.rozetka.com.ua/apidoc, "Модуль Товари" —
// GET /goods/all, живий Swagger, перевірено напряму на акаунті FOTONX, не вгадано). rz_item_id
// — ВЛАСНИЙ ідентифікатор товару в Rozetka — те саме поле, що приходить у кожному замовленні
// як order.items_photos[].id (перевірено живим збігом: id з реального замовлення === rz_item_id
// того самого товару в каталозі, аж до збігу назви) — саме через нього services/rozetka.js
// зможе зматчити позицію замовлення з нашим Product, щойно власник один раз натисне
// "Зв'язати з Rozetka" (той самий POST /:id/link-external, що вже працює для Kasta — платформа
// там просто рядок, не хардкод).
async function fetchRozetkaCandidates(integration) {
  const token = integration.credentials?.token;
  if (!token) throw new Error("Rozetka не підключено");

  const items = [];
  for (let page = 1; page <= 50; page++) {
    const { data } = await axios.get("https://api-seller.rozetka.com.ua/goods/all", {
      headers: { Authorization: `Bearer ${token}` },
      params: { page },
      timeout: 20000,
    });
    if (data?.success === false) throw new Error(data?.errors?.message || "Rozetka API повернула помилку");
    const pageItems = data?.content?.items || [];
    items.push(...pageItems);
    const totalCount = data?.content?._meta?.totalCount ?? items.length;
    if (items.length >= totalCount || pageItems.length === 0) break;
  }

  return items
    .filter((p) => p.rz_item_id)
    .map((p) => ({
      platform: "rozetka",
      externalId: String(p.rz_item_id),
      name: p.name_ua || p.name || "",
      price: p.price != null ? Number(p.price) : null,
      stock: p.stock_quantity != null ? Number(p.stock_quantity) : null,
      imageUrl: p.photo_preview?.[0] || p.photo?.[0] || null,
      description: null,
      permalink: p.url || null,
    }));
}

// Витягує ціну з вільного тексту поста/підпису (Instagram/Telegram — жодна структурована
// ціна там не приходить, лише текст). Власник сам сформулював правило: якщо це справді пост
// про товар — у описі 100% написана ціна, тож "не знайшли ціну" І Є фільтром "це не пост
// про товар" (не окрема евристика поверх іншої — рівно те саме правило вирішує обидва
// питання: показувати цей пост як кандидата чи ні, і якою ціною його заповнити).
// Суворо number-adjacent-до-валюти/слова-ціни — жодного "здається, це схоже на ціну".
//
// Знайдено полюванням на баги (три реальні, підтверджені живим тестом):
// 1. "1.350 грн"/"1,350 грн" (роздільник тисяч) раніше давало 350, не 1350 — крапка/кома не
//    входили в дозволений клас символів усередині числа, regex просто починав збіг ПІСЛЯ них.
// 2. "Опт 1200 грн, роздріб 1500 грн" раніше бралась ПЕРША знайдена ціна (1200, оптова) —
//    те саме для "Було 2000 грн, тепер 1500 грн" (бралась стара ціна). Тепер збираємо ВСІ
//    цінові згадки й обираємо за контекстним словом ("роздріб"/"тепер"/"акція" переважує;
//    "опт" відсіюється), а якщо кілька РІЗНИХ цін лишаються без жодного маркера — null
//    (той самий принцип "чесне "не знаю" краще за вгадану ціну", що вже усюди в цьому файлі).
// 3. "Ціна: 45$"/"45 у.о." раніше тихо ставало 45 ГРН (~40x заниження) — патерн "ціна:"/
//    "вартість:" без явної валюти поруч тепер явно відхиляє суму, якщо одразу після неї
//    стоїть ознака іншої валюти ($/USD/у.о./y.o.), а не мовчки трактує число як гривні.
function parsePriceFromText(text) {
  if (!text) return null;
  const NUM_RE = "(\\d{1,3}(?:[ .,]\\d{3})+|\\d+)";
  const toNum = (s) => Number(s.replace(/[ .,]/g, ""));

  const taggedRe = new RegExp(`${NUM_RE}\\s*(?:грн\\.?|uah|₴)|(?:₴|uah)\\s*${NUM_RE}`, "gi");
  const candidates = [];
  let m;
  while ((m = taggedRe.exec(text))) {
    const num = toNum(m[1] || m[2]);
    if (Number.isFinite(num) && num > 0) {
      candidates.push({ num, context: text.slice(Math.max(0, m.index - 20), m.index).toLowerCase() });
    }
  }
  if (candidates.length > 0) {
    const retail = candidates.find((c) => /роздр|тепер|акці|знижк/.test(c.context));
    if (retail) return retail.num;
    const nonWholesale = candidates.filter((c) => !/опт\b/.test(c.context));
    if (nonWholesale.length === 1) return nonWholesale[0].num;
    if (new Set(candidates.map((c) => c.num)).size > 1) return null; // кілька різних цін, жодного маркера — не вгадуємо
    return candidates[0].num;
  }

  const generic = text.match(new RegExp(`(?:ціна|вартість|price)\\s*[:\\-—]?\\s*${NUM_RE}(\\s*\\S*)?`, "i"));
  if (generic) {
    if (/^(\$|usd|у\.?\s?о\.?|y\.?\s?o\.?)/i.test((generic[2] || "").trim())) return null;
    const num = toNum(generic[1]);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

// Instagram: Business Login (instagram_business_basic — той самий scope, що вже
// запитується при підключенні в routes/integrations.js) дає доступ до /media акаунта —
// це ВЛАСНІ пости підключеного акаунта, не довільний чужий пост за посиланням. Ціну беремо
// з підпису через parsePriceFromText (детерміновано, не AI-вгадуванням) — той самий виклик
// одночасно й ФІЛЬТРУЄ пости без ціни (не товар — не показуємо як кандидата взагалі), і
// заповнює ціну знайденим числом, як власник і просив.
async function fetchInstagramCandidates(integration) {
  const token = integration.credentials?.pageAccessToken;
  const igUserId = integration.credentials?.igUserId;
  if (!token || !igUserId) throw new Error("Instagram не підключено");
  const { data } = await axios.get(`https://graph.instagram.com/v21.0/${igUserId}/media`, {
    params: { fields: "caption,media_url,permalink,media_type", access_token: token, limit: 50 },
    timeout: 20000,
  });
  const items = data?.data || [];
  return items
    .map((m) => {
      const caption = m.caption || "";
      const firstLine = caption.split("\n")[0].slice(0, 80).trim();
      return {
        platform: "instagram",
        externalId: m.id,
        name: firstLine || "Пост без підпису",
        price: parsePriceFromText(caption),
        imageUrl: m.media_type === "VIDEO" ? null : m.media_url || null,
        description: caption || null,
        permalink: m.permalink || null,
      };
    })
    .filter((c) => c.price != null);
}

// Код-рівня запобіжник проти вигаданої назви (той самий принцип, що вже виправив вибір товару
// в aiInsights.js — matchProductByName / голосування 2-з-3: чесне "не знаю" краще за
// правдоподібну вигадку). Промпт нижче явно забороняє вигадувати назву, але сам по собі промпт
// — не гарантія: якщо в пості після емодзі-стікерів (custom-emoji, які stripHtml лишає
// порожніми) реальних слів не лишилось, модель іноді все одно "домальовує" щось на кшталт
// бренду. Тому НЕ довіряємо cleanName наосліп — перевіряємо звичайним кодом, чи вона взагалі
// спирається на реальне слово з сирого тексту поста.
function wordsOf(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[«»"'.,!?()#:;/\\]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

// true, якщо ПРИНАЙМНІ ПОЛОВИНА слів cleanName (3+ символи) реально є в сирому тексті поста —
// тобто назва справді ЗВІДКИСЬ узята, а не вигадана. РАНІШЕ вимагалось лише ОДНЕ спільне
// слово — знайдено полюванням на баги: це ловить лише повну вигадку, а не "одне реальне слово
// + вигаданий бренд" (напр. сирий текст лише "Кросівки, ціна 1200грн, розмір 42", AI видає
// "Кросівки Nike Air" — "кросівки" збігається, і повний вигаданий "Nike Air" проходив би далі
// як ніби надійне джерело). Поріг 50% (а не 100%) свідомо лишає прохід законній транслітерації
// бренду (сирий текст "айфон", AI дає "iPhone" — це те саме слово іншим алфавітом, а не
// вигадка) — перевірено живим тестом на обох кейсах: часткова вигадка тепер відхиляється,
// транслітерація й повністю обґрунтовані назви — ні.
function sharesRealWord(cleanName, rawText) {
  const cleanWords = wordsOf(cleanName);
  if (cleanWords.size === 0) return false;
  const rawWords = wordsOf(rawText);
  let grounded = 0;
  for (const w of cleanWords) {
    if (rawWords.has(w)) grounded++;
  }
  return grounded / cleanWords.size >= 0.5;
}

// Ціна в тексті (parsePriceFromText) — лише ДЕШЕВИЙ попередній фільтр (відсікає очевидно
// нетоварні пости без жодного числа взагалі, не витрачаючи на них AI-виклик). Сам по собі
// він недостатній: розіграш "Умови: підписка на канал, приз — 2 кави по 100 грн" теж має
// число, схоже на ціну, але товаром не є. Тому після нього — ОДИН пакетний AI-виклик, що
// читає кожен пост У КОНТЕКСТІ (а не за формальною наявністю цифри) і вирішує, чи це РЕАЛЬНО
// оголошення про продаж товару, і якщо так — дає чисту назву товару без емодзі/маркетингу.
// Не викликається для Prom/OLX — там ціна вже структурована, вгадувати нема що.
async function classifyProductPosts(businessId, items) {
  if (items.length === 0) return [];
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { aiProvider: true } });

  const schema = {
    type: "object",
    properties: {
      posts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            index: { type: "integer", description: "Номер поста зі списку нижче, рахуючи з 1" },
            isProduct: {
              type: "boolean",
              description:
                "true лише якщо цей пост — оголошення про продаж КОНКРЕТНОГО товару. false для розіграшів/конкурсів " +
                "(навіть із призом і числом у тексті), умов участі, знижок/промокодів без конкретного товару, " +
                "привітань, заклику підписатись, анонсів без ціни на щось конкретне тощо.",
            },
            cleanName: {
              type: ["string", "null"],
              description:
                "Коротка чиста назва товару з поста (бренд/модель/варіант, без емодзі й маркетингового тексту) — " +
                "null, якщо isProduct=false. Лише слова, які РЕАЛЬНО є в тексті поста (можна прибрати емодзі/маркетинг " +
                "навколо них, але не вигадувати нові) — якщо реальних слів-назв не лишилось, це isProduct=false, а не привід придумати щось.",
            },
          },
          required: ["index", "isProduct", "cleanName"],
          additionalProperties: false,
        },
      },
    },
    required: ["posts"],
    additionalProperties: false,
  };

  const userContent = items
    .map((it, i) => `${i + 1}. ${(it.description || it.name || "").slice(0, 500)}`)
    .join("\n\n");

  const result = await getStructuredCompletion({
    provider: business?.aiProvider,
    businessId,
    schema,
    schemaName: "post_classify",
    maxTokens: Math.min(4000, 200 + items.length * 80),
    reasoningEffort: "medium",
    system:
      "Кожен пост нижче — з Instagram/Telegram цього бізнесу, у кожного вже знайдено число, схоже на ціну. " +
      "Визнач для КОЖНОГО (за номером index) — чи це РЕАЛЬНО оголошення про продаж конкретного товару, а не " +
      "щось інше з числом у тексті випадково (розіграш/конкурс з умовами, знижка без конкретного товару, " +
      "привітання, заклик підписатись тощо). isProduct=true лише для справжніх товарних постів; для них — " +
      "cleanName: коротка чиста назва товару (бренд/модель/варіант), без емодзі й маркетингового тексту. " +
      "Деякі продавці в Telegram пишуть пости лише кастомними emoji-стікерами (анімовані, без тексту) — " +
      "їхній текст у тебе вже прийде майже порожнім, лишиться хіба число ціни. Якщо в тексті поста після " +
      "емодзі не лишилось РЕАЛЬНИХ СЛІВ, що називають товар (тільки ціна/заклики/маркетинг) — isProduct: false. " +
      "НІКОЛИ не вигадуй назву товару, якої буквально немає в тексті — власник імпортує кандидата як є, і " +
      "вигадана назва (бренд/модель, яких у пості не було) гірша за відсутність кандидата в списку.",
    userContent,
  });

  const byIndex = new Map((result.posts || []).map((p) => [p.index, p]));
  return items
    .map((it, i) => {
      const verdict = byIndex.get(i + 1);
      if (!verdict?.isProduct) return null;
      const cleanName = verdict.cleanName?.trim() || "";
      const rawText = it.description || it.name || "";
      // Не довіряємо cleanName наосліп, навіть попри заборону в промпті вище: якщо в ній нема
      // ЖОДНОГО слова з сирого тексту поста — схоже на вигадку (типовий випадок: пост із самих
      // емодзі-стікерів, де реальних слів не лишилось), і краще відкотитись до сирої назви
      // поста (it.name), ніж показати власнику правдоподібний, але вигаданий бренд/модель.
      const name = cleanName && sharesRealWord(cleanName, rawText) ? cleanName : it.name;
      return { ...it, name };
    })
    .filter(Boolean);
}

// OLX: Partner API (той самий OAuth, що вже підключений для повідомлень — services/olx.js),
// scope "read" уже запитано при підключенні. /api/partner/ads — власні оголошення акаунта.
//
// Заголовок Version: живий запит показав "Unsupported API version" на "2.0" (те саме
// значення, що ПРАЦЮЄ для /threads у services/olx.js — різні ресурси партнерського API,
// схоже, очікують різні версії). Замість другого здогаду навмання — пробуємо відомі
// значення по черзі, перше, що спрацює, і використовується; якщо помилка НЕ про версію
// (інша причина — токен/права) — не пробуємо далі, а віддаємо її як є.
async function fetchOlxCandidates(integration) {
  const accessToken = await getValidOlxAccessToken(integration);
  const versionsToTry = ["1.0", "2.0"];
  let lastErr;
  for (const version of versionsToTry) {
    try {
      const { data } = await axios.get("https://www.olx.ua/api/partner/ads", {
        headers: { Authorization: `Bearer ${accessToken}`, Version: version },
        params: { limit: 50, offset: 0 },
        timeout: 20000,
      });
      const items = data?.data || data || [];
      return items.map((ad) => ({
        platform: "olx",
        externalId: String(ad.id),
        name: ad.title || "",
        price: ad.price?.value != null ? Number(ad.price.value) : null,
        imageUrl: ad.photos?.[0]?.link ? String(ad.photos[0].link).replace("{width}", "400").replace("{height}", "300") : null,
        description: ad.description || null,
        permalink: ad.url || null,
      }));
    } catch (err) {
      lastErr = err;
      const msg = String(err.response?.data?.error || err.response?.data?.message || err.message || "").toLowerCase();
      if (!msg.includes("version")) throw err; // не про версію — інша причина, більше не пробуємо
    }
  }
  throw lastErr;
}

// Telegram НЕМА серед FETCHERS нижче (те, що йде через "Синхронізувати" з підключеної
// інтеграції): Telegram Bot API технічно не має методу "віддай історію постів каналу заднім
// числом" — бот бачить лише те, що прийшло, поки він уже доданий і слухає. Але для ПУБЛІЧНИХ
// каналів є інший, чесний шлях — публічна прев'ю-сторінка Telegram (t.me/s/<канал>), та сама,
// що відкривається в браузері будь-кому без логіну й без бота. Саме нею користується
// fetchTelegramPosts нижче — не через "Синхронізувати", а через окреме поле "вставити
// посилання" (importFromLink), бо це разова дія за конкретним посиланням, а не підключена
// інтеграція з power API, як Prom/Instagram/OLX.
const FETCHERS = {
  prom: fetchPromCandidates,
  instagram: fetchInstagramCandidates,
  olx: fetchOlxCandidates,
  kasta: fetchKastaCandidates,
  rozetka: fetchRozetkaCandidates,
};

// Живий запит до реального публічного каналу підтвердив структуру: емодзі в прев'ю-сторінці
// Telegram рендеряться як <i class="emoji" style="background-image:url('.../<HEX>.png')">
// (без тексту всередині), де <HEX> — це UTF-8-байти самого емодзі, закодовані як hex у назві
// файлу (перевірено: F09F94A4 -> 🔤, F09F92B5 -> 💵 і т.д.). Тобто справжній гліф РЕАЛЬНО
// відновлюваний з URL, а не втрачений — і власник має рацію, що товари в Telegram часто
// описані саме через послідовність емодзі-міток (💵 ціна, 🔥 хіт, ✅ наявність тощо), тож
// відновлюємо їх у текст, а не викидаємо.
function decodeEmojiUrl(url) {
  const hexMatch = String(url || "").match(/\/([0-9A-Fa-f]+)\.(?:png|webp)(?:\?.*)?$/);
  if (!hexMatch) return "";
  try {
    return Buffer.from(hexMatch[1], "hex").toString("utf8");
  } catch {
    return "";
  }
}

function stripHtml(html) {
  return String(html || "")
    // Кастомні/преміум-емодзі (анімовані стікери) не мають unicode-кодпоінта в URL (це
    // окремий files.telegram документ) — їх реальний гліф з HTML не відновити, лишаємо
    // порожньо (а не технічну заглушку), решта звичайних емодзі відновлюються нижче.
    .replace(/<i[^>]*class="[^"]*custom-emoji[^"]*"[^>]*>[\s\S]*?<\/i>/gi, "")
    .replace(/<i[^>]*class="[^"]*emoji[^"]*"[^>]*background-image:url\('([^']+)'\)[^>]*>[\s\S]*?<\/i>/gi, (_, url) =>
      decodeEmojiUrl(url)
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    // Ціни в товарних постах часто пишуть "кейкап"-цифрами (1️⃣3️⃣5️⃣0️⃣ замість "1350") для
    // ефекту — це справжні цифри, лише з невидимими комбінуючими символами (U+FE0F/U+20E3)
    // поміж них, через які звичайний regex цін (parsePriceFromText нижче) їх не бачить як
    // одне число. Прибираємо комбінуючі символи, лишаючи саму цифру — "1️⃣3️⃣5️⃣0️⃣" стає "1350".
    .replace(/([0-9])️?⃣/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Протокол необов'язковий — власник (справедливо) вводить так, як показано в плейсхолдері
// поля ("t.me/канал"), без "https://", і це мало б розпізнаватись так само, як повний URL.
const TELEGRAM_LINK_RE = /^(?:https?:\/\/)?t\.me\/(?:s\/)?([a-zA-Z0-9_]{4,32})(?:\/(\d+))?\/?(?:\?.*)?$/;

// Тягне пости з публічної прев'ю-сторінки Telegram-каналу (t.me/s/<канал>) — HTML, не API,
// тож розбір навмисно "поблажливий": одна не знайдена деталь (фото/текст) пропускає лише
// це поле, не весь пост, і одна не розпізнана структура пропускає лише пост, не весь запит.
// Сторінка показує ОБМЕЖЕНУ кількість останніх постів (не повну історію) і лише для
// ПУБЛІЧНИХ каналів — приватний канал чи неіснуючий юзернейм просто дають порожній список.
async function fetchTelegramPosts(channel, onlyPostId, businessId) {
  const { data: html } = await axios.get(`https://t.me/s/${channel}`, {
    timeout: 15000,
    headers: { "User-Agent": "Mozilla/5.0 (compatible; WardrobeCRM/1.0)" },
  });

  const blocks = String(html).split('class="tgme_widget_message_wrap').slice(1);
  const posts = [];
  // Ліміт на vision-виклики за один прохід (нижче) — публічна сторінка каналу може віддати
  // до кількох десятків постів, і якщо продавець постійно пише лише емодзі-стікерами, наївна
  // реалізація зробила б по одному дорогому AI-виклику на КОЖЕН такий пост. 6 — з запасом
  // покриває типовий "останні кілька постів без тексту", не перетворюючи один імпорт на
  // десятки викликів Claude.
  let visionCallsLeft = 6;
  for (const block of blocks) {
    const postMatch = block.match(/data-post="[^"/]+\/(\d+)"/);
    const postId = postMatch?.[1];
    if (!postId) continue;
    if (onlyPostId && postId !== String(onlyPostId)) continue;

    const textMatch = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    const text = textMatch ? stripHtml(textMatch[1]) : "";
    const photoMatch = block.match(/tgme_widget_message_photo_wrap"[^>]*background-image:url\('([^']+)'\)/);
    let price = parsePriceFromText(text);
    let visionName = null;

    // Фолбек, коли текст поста порожній чи без ціни (типовий кейс — пост лише з преміум-
    // емодзі-стікерів, які decodeEmojiUrl/stripHtml вище не можуть відновити в текст: у них
    // немає unicode-кодпоінта в URL, лише окремий Lottie-файл): якщо до поста прикріплене
    // фото товару — пробуємо "прочитати" назву/ціну прямо з картинки через vision. Best-effort:
    // немає ключа Anthropic, канал перевантажений (ліміт вище), чи фото не розпізналось —
    // просто працюємо як раніше, без вигаданої ціни.
    if (!price && photoMatch?.[1] && businessId && visionCallsLeft > 0) {
      visionCallsLeft--;
      try {
        const { data: imageBase64, mediaType: imageMediaType } = await fetchImageAsBase64(photoMatch[1]);
        const extracted = await getVisionProductExtract({ businessId, imageBase64, imageMediaType });
        if (extracted?.isProduct) {
          if (extracted.price != null) price = Number(extracted.price);
          if (extracted.name) visionName = extracted.name;
        }
      } catch {
        // мовчки — vision тут лише додатковий шанс, не критичний шлях імпорту
      }
    }

    // Той самий фільтр, що для Instagram (див. коментар біля parsePriceFromText): без ціни —
    // не товар, не показуємо як кандидата взагалі (тепер уже й vision-фолбек не допоміг).
    // Виняток — коли шукали КОНКРЕТНИЙ пост за номером (onlyPostId): власник сам вибрав саме
    // цей пост посиланням, тож пропускати його через фільтр не варто — просто ціна лишиться
    // порожньою на вписати вручну.
    if (!price && !onlyPostId) continue;

    posts.push({
      platform: "telegram",
      externalId: postId,
      name: visionName || text.split("\n")[0].slice(0, 80).trim() || `Пост #${postId}`,
      price,
      imageUrl: photoMatch?.[1] || null,
      description: text || null,
      permalink: `https://t.me/${channel}/${postId}`,
      // Vision уже сам вирішив isProduct=true по фото — нижче (importFromLink) такий пост НЕ
      // проганяємо ще раз через текстовий classifyProductPosts: той дивиться лише на майже
      // порожній text/description цього поста і за власним правилом ("нема реальних слів —
      // isProduct: false") відкинув би саме те, що vision щойно підтвердив по картинці.
      _visionVerified: Boolean(visionName),
    });
  }
  return posts;
}

// { url } — посилання на конкретний пост (t.me/канал/123) чи на цілий канал
// (t.me/канал або t.me/s/канал, повертає кілька останніх постів). Повертає кандидатів у
// ТОМУ Ж форматі, що platform-кандидати вище, звірених з каталогом через ту саму
// annotateAgainstCatalog — щоб фронт показував їх в одному спільному списку.
async function importFromLink(businessId, url) {
  const match = String(url || "").trim().match(TELEGRAM_LINK_RE);
  if (!match) {
    throw new Error(
      "Розпізнаю поки лише посилання на Telegram (t.me/канал або t.me/канал/номер_поста) — і лише публічні канали."
    );
  }
  const [, channel, postId] = match;
  let posts;
  try {
    posts = await fetchTelegramPosts(channel, postId, businessId);
  } catch (err) {
    if (err.response?.status === 404) {
      throw new Error("Канал не знайдено — перевір юзернейм, або він приватний (публічна прев'ю-сторінка є лише для публічних каналів).");
    }
    throw err;
  }
  if (posts.length === 0) {
    throw new Error(
      postId
        ? "Цей пост не знайшовся серед останніх постів каналу — прев'ю-сторінка Telegram показує лише кілька останніх, старіші звідти не витягти."
        : "Постів не знайдено — канал або приватний, або в ньому поки немає публічних постів."
    );
  }
  // Класифікація "це справді товар?" — лише коли переглядаємо ВЕСЬ канал (кілька постів на
  // вибір). Коли власник сам вставив посилання на КОНКРЕТНИЙ пост — це вже його свідомий
  // вибір, зайве відфільтровувати те, що він сам обрав. Пости, які vision уже підтвердив по
  // фото (_visionVerified — fetchTelegramPosts вище) теж не проганяємо через текстовий
  // класифікатор: у нього майже порожній text/description, і за власним правилом він би
  // відкинув саме те, що vision щойно підтвердив по картинці.
  const toClassify = postId ? [] : posts.filter((p) => !p._visionVerified);
  const preVerified = postId ? [] : posts.filter((p) => p._visionVerified);
  const classified = postId ? posts : [...preVerified, ...(await classifyProductPosts(businessId, toClassify))];
  if (classified.length === 0) {
    throw new Error("У цьому каналі не знайшлось постів, які виглядають як оголошення про продаж товару (лише розіграші/анонси/інше).");
  }
  return annotateAgainstCatalog(businessId, classified);
}

// Тягне товари/пости з обраних ПІДКЛЮЧЕНИХ платформ (кожна — окремо, одна помилка не валить
// решту), групує однакові за нормалізованою назвою (щоб той самий товар, знайдений одразу
// на кількох майданчиках, зайняв один рядок зі списком джерел), і позначає кандидатів, чия
// назва вже збігається з наявним товаром у Товарах — щоб власник не завів дубль.
async function gatherImportCandidates(businessId, platforms) {
  const wanted = [...new Set(platforms)].filter((p) => FETCHERS[p]);
  const integrations = await prisma.integration.findMany({
    where: { businessId, type: { in: wanted }, connected: true },
  });
  // OLX може мати КІЛЬКА підключених рядків (мультиакаунт) — раніше тут був byType (один
  // рядок на тип, findMany "останній вигравав"), і товари з акаунтів 2..30 мовчки губились.
  // Групуємо в масив на тип і тягнемо кандидатів з КОЖНОГО підключеного акаунту.
  const byType = {};
  for (const i of integrations) (byType[i.type] ||= []).push(i);

  const errors = {};
  const raw = [];
  for (const platform of wanted) {
    const platformIntegrations = byType[platform] || [];
    if (platformIntegrations.length === 0) {
      errors[platform] = "Платформу не підключено (вкладка «Інтеграції»)";
      continue;
    }
    for (const integration of platformIntegrations) {
      try {
        raw.push(...(await FETCHERS[platform](integration)));
      } catch (err) {
        // Сирий текст помилки платформи (не наша здогадка) — той самий підхід, що вже є для
        // OLX OAuth callback (routes/integrations.js): приватний інструмент лише для власника,
        // тож зручніше побачити реальну причину одразу тут, ніж губити її в логах Render.
        const detail = err.response?.data?.error?.message || err.response?.data?.error || err.response?.data || err.message;
        // Кілька акаунтів однієї платформи можуть падати з різних причин — не затираємо
        // помилку попереднього акаунту мовчки, приєднуємо через мітку акаунту.
        const label = integration.label ? ` (${integration.label})` : "";
        const msg = typeof detail === "string" ? detail : JSON.stringify(detail);
        errors[platform] = errors[platform] ? `${errors[platform]}; ${msg}${label}` : `${msg}${label}`;
      }
    }
  }

  // Класифікація "це справді товар?" — лише для платформ, де ціна взята з ВІЛЬНОГО ТЕКСТУ
  // (Instagram/Telegram): там і трапляються хибні спрацювання (розіграш з призом, у якого
  // теж є число). Prom/OLX віддають структуровану ціну самого товару — там нема що уточнювати.
  const needsClassification = raw.filter((it) => it.platform === "instagram" || it.platform === "telegram");
  const structured = raw.filter((it) => it.platform !== "instagram" && it.platform !== "telegram");
  const classified = needsClassification.length > 0 ? await classifyProductPosts(businessId, needsClassification) : [];

  const candidates = await annotateAgainstCatalog(businessId, [...structured, ...classified]);
  return { candidates, errors };
}

module.exports = { gatherImportCandidates, importFromLink, classifyProductPosts, normalizeName };
