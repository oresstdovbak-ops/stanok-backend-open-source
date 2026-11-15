const axios = require("axios");
const prisma = require("../lib/prisma");
const { normalizeName } = require("./platformImport");
// Через об'єкт модуля, не деструктуризацію — щоб тести могли підмінити виклик ШІ.
const aiProvider = require("./aiProvider");

// Двосторонній обмін каталогом з маркетплейсами — ОКРЕМО в кожен бік:
//   • ІМПОРТ (платформа → CRM): buildImportPlan/applyImportPlan — що дозаповнити в наших товарах
//     (артикул, ціна, залишок, фото) і чи заводити товари, яких у нас нема. Поля вибирає власник.
//   • ЗВІРКА (CRM ↔ платформа): compareStock — де залишки розходяться.
//   • ПУШ (CRM → платформа): services/stockPush.js.
// Товар з платформи зіставляється з нашим у три кроки (від найточнішого): збережений зв'язок
// (Product.externalIds[платформа]) → артикул → нормалізована назва. Жодного fuzzy-збігу.

const PLATFORMS = ["prom", "rozetka", "kasta"];
// Поля, які імпорт вміє дозаповнювати.
const FIELDS = ["article", "price", "stock", "photo"];

// ─── Читання каталогу платформ ────────────────────────────────────────────────────────────

async function fetchPromItems(integration) {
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
    if (pageItems.length < 100) break;
  }
  return items.map((p) => ({
    platform: "prom",
    externalId: String(p.id),
    name: p.name || "",
    article: p.sku ? String(p.sku).trim() : null,
    price: p.price != null ? Number(p.price) : null,
    stock: p.quantity_in_stock != null ? Number(p.quantity_in_stock) : null,
    imageUrl: p.main_image || p.images?.[0]?.url || null,
  }));
}

async function fetchRozetkaItems(integration) {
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
      article: p.article ? String(p.article).trim() : null,
      price: p.price != null ? Number(p.price) : null,
      stock: p.stock_quantity != null ? Number(p.stock_quantity) : null,
      imageUrl: p.photo?.[0] || p.photo_preview?.[0] || null,
    }));
}

// Kasta: артикулом поки не заповнюємо — у відповіді каталогу нема однозначного поля артикула
// (є `code` і `hub_sku`, але вони не збігаються з артикулами Prom/Rozetka того ж товару), а
// записати в товар чужий код гірше, ніж не записати нічого.
async function fetchKastaItems(integration) {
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
      article: null,
      price: p.new_price != null ? Number(p.new_price) : null,
      stock: p.total_stock != null ? Number(p.total_stock) : null,
      imageUrl: p.images?.[0] || null,
    }));
}

const FETCHERS = { prom: fetchPromItems, rozetka: fetchRozetkaItems, kasta: fetchKastaItems };

// Тягне каталог обраних платформ. Помилка однієї платформи не валить решту — вона лишається в
// errors, власник бачить, чого саме не вдалось отримати.
// canLink[платформа] — чи можна зберігати зв'язок товар↔лістинг: externalIds зберігає ОДИН id на
// платформу, тож при кількох акаунтах однієї платформи (мультиакаунт) зв'язок був би
// неоднозначним — тоді зіставляємо лише за артикулом/назвою, без запису зв'язку.
async function gatherCatalog(businessId, platforms) {
  const wanted = platforms.filter((p) => PLATFORMS.includes(p));
  const itemsByPlatform = {};
  const errors = {};
  const canLink = {};
  for (const platform of wanted) {
    const integrations = await prisma.integration.findMany({ where: { businessId, type: platform, connected: true } });
    if (integrations.length === 0) {
      errors[platform] = `${platform} не підключено`;
      continue;
    }
    canLink[platform] = integrations.length === 1;
    itemsByPlatform[platform] = [];
    for (const integration of integrations) {
      try {
        itemsByPlatform[platform].push(...(await FETCHERS[platform](integration)));
      } catch (err) {
        errors[platform] = err.response?.data?.errors?.message || err.response?.data?.message || err.message;
      }
    }
  }
  return { itemsByPlatform, errors, canLink };
}

// ─── Зіставлення ──────────────────────────────────────────────────────────────────────────

const normArticle = (a) => String(a || "").trim().toLowerCase();

// З кількох лістингів одного й того ж товару на платформі (клієнти часто дублюють каталог —
// FOTONX має ~85 таких на Prom) беремо той, що з найбільшим залишком: порожній дубль не має
// затирати реальний залишок.
function bestOf(list) {
  return list.reduce((best, it) => ((it.stock ?? -1) > (best.stock ?? -1) ? it : best), list[0]);
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const it of items) {
    const key = keyFn(it);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(it);
  }
  return map;
}

// Для однієї платформи: Map<productId, {item, via}> + Set<externalId> "спожитих" лістингів (тих,
// що вже відповідають якомусь нашому товару, — з них не треба створювати нові товари).
// promHints: Map<productId, promId> — для Kasta: її unique_sku_id має вигляд "rzid_<id оголошення Prom>"
// (Kasta бере товари з Prom; перевірено на реальному каталозі: 149 із 151 збігаються), тож якщо наш товар
// зіставлено з цим оголошенням Prom — це точний збіг; у самої Kasta артикулів нема.
// forced: Map<productId, externalId> — пари, які власник сам підтвердив (підказка ШІ зі звірки
// назв): беруться першими, точніше за будь-які автоматичні правила.
function matchPlatform(products, items, promHints, forced) {
  const byExt = new Map(items.map((i) => [i.externalId, i]));
  const byPromId = new Map();
  for (const i of items) {
    const m = /^rzid_(\d+)$/.exec(i.externalId);
    if (m) byPromId.set(m[1], i);
  }
  const byArticle = groupBy(items, (i) => normArticle(i.article));
  const byName = groupBy(items, (i) => normalizeName(i.name));
  const matches = new Map();
  const consumed = new Set();

  const take = (product, item, via, group) => {
    matches.set(product.id, { item, via });
    consumed.add(item.externalId);
    for (const g of group || []) consumed.add(g.externalId);
  };

  // 0) підтверджені власником пари (ШІ-підказка)
  for (const p of products) {
    const fx = forced?.get(p.id);
    const item = fx ? byExt.get(String(fx)) : null;
    if (item && !consumed.has(item.externalId)) take(p, item, "ai", null);
  }
  // 1) збережений зв'язок
  for (const p of products) {
    if (matches.has(p.id)) continue;
    const linked = p.externalIds?.[items[0]?.platform];
    const item = linked ? byExt.get(String(linked)) : null;
    if (item) take(p, item, "link", byName.get(normalizeName(item.name)));
  }
  // 1б) Kasta ↔ Prom: "rzid_<id>" == id оголошення Prom, з яким наш товар уже зіставлено
  for (const p of products) {
    if (matches.has(p.id)) continue;
    const promId = promHints?.get(p.id) || p.externalIds?.prom;
    const item = promId ? byPromId.get(String(promId)) : null;
    if (item && !consumed.has(item.externalId)) take(p, item, "prom-id", byName.get(normalizeName(item.name)));
  }
  // 2) артикул
  for (const p of products) {
    if (matches.has(p.id)) continue;
    const key = normArticle(p.article);
    const group = key ? byArticle.get(key)?.filter((i) => !consumed.has(i.externalId)) : null;
    if (group?.length) take(p, bestOf(group), "article", byArticle.get(key));
  }
  // 3) назва
  for (const p of products) {
    if (matches.has(p.id)) continue;
    const key = normalizeName(p.name);
    const group = key ? byName.get(key)?.filter((i) => !consumed.has(i.externalId)) : null;
    if (group?.length) take(p, bestOf(group), "name", byName.get(key));
  }
  return { matches, consumed };
}

// Підказки для Kasta: які наші товари вже зіставлено з яким оголошенням Prom (див. matchPlatform).
function promHintsFor(products, itemsByPlatform) {
  if (!itemsByPlatform.prom?.length) return undefined;
  const { matches } = matchPlatform(products, itemsByPlatform.prom);
  return new Map([...matches].map(([pid, m]) => [pid, m.item.externalId]));
}

// [{ productId, platform, externalId }] → { [platform]: Map<productId, externalId> }
function forcedMapFrom(list) {
  const out = {};
  for (const f of Array.isArray(list) ? list : []) {
    if (!f?.productId || !f?.platform || !f?.externalId) continue;
    if (!out[f.platform]) out[f.platform] = new Map();
    out[f.platform].set(f.productId, String(f.externalId));
  }
  return out;
}

// ─── ІМПОРТ ───────────────────────────────────────────────────────────────────────────────

const isEmpty = {
  article: (p) => !p.article,
  price: (p) => !p.price,
  stock: (p) => !p.stock,
  photo: (p) => !p.photoMimeType,
};

function proposeChanges(product, matched, { fields, overwrite, link, canLink }) {
  const changes = {};
  const pick = (field) => {
    const vals = matched.map((m) => m.item[field === "photo" ? "imageUrl" : field]);
    if (field === "stock") {
      const nums = vals.filter((v) => v != null);
      return nums.length ? Math.max(...nums) : null;
    }
    if (field === "price") return vals.find((v) => v != null && v > 0) ?? null;
    return vals.find(Boolean) ?? null;
  };
  for (const field of fields) {
    const to = pick(field);
    if (to == null) continue;
    const current = field === "photo" ? (product.photoMimeType ? "є" : null) : product[field];
    if (field !== "photo" && current === to) continue;
    if (!overwrite && !isEmpty[field](product)) continue;
    changes[field] = { from: current ?? null, to };
  }
  if (link) {
    const newLinks = {};
    for (const m of matched) {
      if (canLink[m.item.platform] && String(product.externalIds?.[m.item.platform] || "") !== m.item.externalId) {
        newLinks[m.item.platform] = m.item.externalId;
      }
    }
    if (Object.keys(newLinks).length) changes.link = newLinks;
  }
  return changes;
}

// Не зберігає нічого — лише рахує, що зміниться. options: { platforms, fields, overwrite, link,
// createMissing }. fields — підмножина FIELDS (власник обирає, що дозаповнювати).
async function buildImportPlan(businessId, options) {
  const platforms = (options.platforms || []).filter((p) => PLATFORMS.includes(p));
  const fields = (options.fields || []).filter((f) => FIELDS.includes(f));
  const overwrite = Boolean(options.overwrite);
  const link = options.link !== false;
  const createMissing = Boolean(options.createMissing);

  const { itemsByPlatform, errors, canLink } = await gatherCatalog(businessId, platforms);
  const products = await prisma.product.findMany({
    where: { businessId, isPlaceholder: false },
    select: { id: true, name: true, article: true, price: true, stock: true, externalIds: true, photoMimeType: true, sourceListingId: true },
  });
  const own = products.filter((p) => !p.sourceListingId);

  const matchedByProduct = new Map(); // productId -> [{item, via}]
  const consumedAll = new Set(); // "platform:externalId"
  const hints = promHintsFor(own, itemsByPlatform);
  const forcedByPlatform = forcedMapFrom(options.forcedMatches);
  for (const platform of platforms) {
    const items = itemsByPlatform[platform];
    if (!items?.length) continue;
    const { matches, consumed } = matchPlatform(own, items, hints, forcedByPlatform[platform]);
    for (const [pid, m] of matches) {
      if (!matchedByProduct.has(pid)) matchedByProduct.set(pid, []);
      matchedByProduct.get(pid).push(m);
    }
    for (const id of consumed) consumedAll.add(`${platform}:${id}`);
  }

  const rows = [];
  for (const p of own) {
    const matched = matchedByProduct.get(p.id);
    if (!matched) continue;
    const changes = proposeChanges(p, matched, { fields, overwrite, link, canLink });
    if (Object.keys(changes).length === 0) continue;
    rows.push({
      productId: p.id,
      name: p.name,
      matchedBy: matched.map((m) => `${m.item.platform}:${m.via}`),
      changes,
      photoUrl: changes.photo ? matched.map((m) => m.item.imageUrl).find(Boolean) : null,
    });
  }

  // Товари, яких у нас нема (нічого не спожило їх лістинг) — кандидати на створення.
  const toCreate = [];
  if (createMissing) {
    const existingNames = new Set(products.map((p) => normalizeName(p.name)));
    const groups = new Map();
    for (const platform of platforms) {
      for (const item of itemsByPlatform[platform] || []) {
        if (consumedAll.has(`${platform}:${item.externalId}`)) continue;
        const key = normalizeName(item.name);
        if (!key || existingNames.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
    }
    for (const [key, items] of groups) {
      const best = bestOf(items);
      const nums = items.map((i) => i.stock).filter((v) => v != null);
      toCreate.push({
        key,
        name: best.name.trim(),
        article: items.map((i) => i.article).find(Boolean) || null,
        price: items.map((i) => i.price).find((v) => v != null && v > 0) ?? 0,
        stock: nums.length ? Math.max(...nums) : 0,
        imageUrl: items.map((i) => i.imageUrl).find(Boolean) || null,
        links: Object.fromEntries(
          [...new Map(items.filter((i) => canLink[i.platform]).map((i) => [i.platform, i.externalId])).entries()]
        ),
      });
    }
  }

  // Наші товари, для яких жодна платформа не знайшла відповідника — кандидати на ШІ-зіставлення.
  const anyItems = Object.values(itemsByPlatform).some((v) => v.length > 0);
  const unmatched = anyItems ? own.filter((p) => !matchedByProduct.has(p.id)).map((p) => ({ productId: p.id, name: p.name })) : [];

  return {
    rows,
    toCreate,
    unmatched,
    errors,
    stats: {
      platformItems: Object.fromEntries(Object.entries(itemsByPlatform).map(([k, v]) => [k, v.length])),
      matchedProducts: matchedByProduct.size,
      catalogProducts: own.length,
    },
  };
}

// URL фото приходить з каталогу платформи (його контролює сам продавець), а завантажує його наш
// сервер — без перевірки продавець міг би підставити внутрішню адресу (localhost, 169.254.169.254,
// приватна мережа) і забрати її вміст як "фото товару". Тому: лише http(s), не IP-літерал/localhost
// і лише відповідь з Content-Type image/* (не "вгадуємо" jpeg для чужого контенту).
function isSafePhotoUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  if (host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host)) return false; // IPv6 / IPv4-літерал
  return true;
}

async function downloadPhoto(url) {
  if (!isSafePhotoUrl(url)) throw new Error("небезпечний URL фото");
  const { data, headers } = await axios.get(url, { responseType: "arraybuffer", timeout: 10000, maxContentLength: 5 * 1024 * 1024, maxRedirects: 2 });
  const type = String(headers["content-type"] || "");
  if (!type.startsWith("image/")) throw new Error("це не зображення");
  return { bytes: Buffer.from(data), mime: type.split(";")[0] };
}

// Застосовує план (перераховується заново — дані могли змінитись між переглядом і кліком).
// options.productIds — застосувати лише до цих товарів (галочки власника); options.createKeys —
// які з кандидатів на створення заводити (за замовчуванням усі, якщо createMissing).
async function applyImportPlan(businessId, options) {
  const plan = await buildImportPlan(businessId, options);
  const onlyIds = Array.isArray(options.productIds) ? new Set(options.productIds) : null;
  const onlyKeys = Array.isArray(options.createKeys) ? new Set(options.createKeys) : null;

  let updated = 0;
  let created = 0;
  const photoErrors = [];

  for (const row of plan.rows) {
    if (onlyIds && !onlyIds.has(row.productId)) continue;
    const data = {};
    const c = row.changes;
    if (c.article) data.article = String(c.article.to);
    if (c.price) data.price = Math.round(Number(c.price.to));
    if (c.stock) data.stock = Math.round(Number(c.stock.to));
    if (c.link) {
      const existing = await prisma.product.findUnique({ where: { id: row.productId }, select: { externalIds: true } });
      data.externalIds = { ...(existing?.externalIds || {}), ...c.link };
    }
    if (c.photo && row.photoUrl) {
      try {
        const { bytes, mime } = await downloadPhoto(row.photoUrl);
        data.photo = bytes;
        data.photoMimeType = mime;
      } catch (err) {
        photoErrors.push(row.name);
      }
    }
    if (Object.keys(data).length === 0) continue;
    await prisma.product.update({ where: { id: row.productId }, data });
    updated += 1;
  }

  for (const cand of plan.toCreate) {
    if (onlyKeys && !onlyKeys.has(cand.key)) continue;
    const data = {
      businessId,
      name: cand.name,
      price: Math.round(cand.price || 0),
      cost: 0,
      stock: Math.round(cand.stock || 0),
      ...(cand.article ? { article: cand.article } : {}),
      ...(Object.keys(cand.links).length ? { externalIds: cand.links } : {}),
    };
    if ((options.fields || []).includes("photo") && cand.imageUrl) {
      try {
        const { bytes, mime } = await downloadPhoto(cand.imageUrl);
        data.photo = bytes;
        data.photoMimeType = mime;
      } catch {
        photoErrors.push(cand.name);
      }
    }
    await prisma.product.create({ data });
    created += 1;
  }

  return { updated, created, photoErrors, errors: plan.errors };
}

// ─── Зв'язок товарів з оголошеннями за артикулом ──────────────────────────────────────────

// Способи зіставлення, яким довіряємо для ЗАПИСУ зв'язку: збережений зв'язок, id Prom в id Kasta,
// артикул, підтвердження власника. Зіставлення лише за назвою сюди не входить — його достатньо для
// показу в імпорті/звірці, але не для того, щоб мовчки пушити склад у чужий товар.
const TRUSTED_LINK_VIA = new Set(["link", "prom-id", "article", "ai"]);

// Знаходить для наших товарів оголошення на платформах (за артикулом; Kasta — через Prom) і
// зберігає зв'язок у Product.externalIds — на ньому тримається пуш складу на Rozetka/Kasta/Prom.
// Повертає { linked: { платформа: кількість нових зв'язків }, errors }.
async function linkProductsByArticle(businessId, platforms) {
  const wanted = platforms.filter((p) => PLATFORMS.includes(p));
  if (wanted.length === 0) return { linked: {}, errors: {} };
  // Для Kasta потрібен каталог Prom (її unique_sku_id = "rzid_<id оголошення Prom>"), навіть якщо
  // власник не вибрав Prom для пуша.
  const fetchList = wanted.includes("kasta") && !wanted.includes("prom") ? [...wanted, "prom"] : wanted;
  const { itemsByPlatform, errors, canLink } = await gatherCatalog(businessId, fetchList);
  const products = await prisma.product.findMany({
    where: { businessId, isPlaceholder: false, sourceListingId: null },
    select: { id: true, name: true, article: true, externalIds: true },
  });
  const hints = promHintsFor(products, itemsByPlatform);

  const linked = {};
  for (const platform of wanted) {
    const items = itemsByPlatform[platform];
    if (!items?.length || !canLink[platform]) continue;
    const { matches } = matchPlatform(products, items, hints);
    for (const [productId, m] of matches) {
      if (!TRUSTED_LINK_VIA.has(m.via)) continue;
      const product = products.find((p) => p.id === productId);
      if (String(product.externalIds?.[platform] || "") === m.item.externalId) continue;
      const externalIds = { ...(product.externalIds || {}), [platform]: m.item.externalId };
      await prisma.product.update({ where: { id: productId }, data: { externalIds } });
      product.externalIds = externalIds;
      linked[platform] = (linked[platform] || 0) + 1;
    }
  }
  return { linked, errors };
}

// ─── ЗВІРКА складу ────────────────────────────────────────────────────────────────────────

// Показує по кожному нашому товару, що зараз на платформах, і де це не збігається зі складом CRM.
async function compareStock(businessId, platforms) {
  const wanted = platforms.filter((p) => PLATFORMS.includes(p));
  const { itemsByPlatform, errors, canLink } = await gatherCatalog(businessId, wanted);
  const products = await prisma.product.findMany({
    where: { businessId, isPlaceholder: false, sourceListingId: null },
    select: { id: true, name: true, article: true, stock: true, externalIds: true },
  });

  const perPlatform = {};
  const hints = promHintsFor(products, itemsByPlatform);
  for (const platform of wanted) {
    if (itemsByPlatform[platform]?.length) perPlatform[platform] = matchPlatform(products, itemsByPlatform[platform], hints).matches;
  }

  const rows = products.map((p) => {
    const platformsInfo = {};
    let mismatch = false;
    for (const platform of Object.keys(perPlatform)) {
      const m = perPlatform[platform].get(p.id);
      if (!m) {
        platformsInfo[platform] = null;
        continue;
      }
      const stock = m.item.stock;
      platformsInfo[platform] = { stock, externalId: m.item.externalId, via: m.via };
      if (stock != null && stock !== p.stock) mismatch = true;
    }
    return { productId: p.id, name: p.name, article: p.article, crmStock: p.stock, platforms: platformsInfo, mismatch };
  });
  rows.sort((a, b) => Number(b.mismatch) - Number(a.mismatch) || a.name.localeCompare(b.name));
  return {
    rows,
    errors,
    canLink,
    stats: {
      total: rows.length,
      mismatched: rows.filter((r) => r.mismatch).length,
      notOnAnyPlatform: rows.filter((r) => Object.values(r.platforms).every((v) => !v)).length,
    },
  };
}

// ─── ШІ-зіставлення товарів зі зміненою назвою ────────────────────────────────────────────
// Назва товару в CRM і в оголошенні на платформі часто різні (ru/uk, інший порядок слів, скорочення,
// маркетинговий текст). Правила вище (зв'язок → артикул → точна назва) такі товари не зіставляють.
// Тут ШІ (той самий безкоштовний DUM-E, що й в інших місцях CRM) лише ПРОПОНУЄ пару; нічого не
// записується без підтвердження власника. Артикул/ціну/залишок беремо з даних платформи, а не від ШІ —
// ШІ вибирає лише, який лістинг відповідає товару, ніколи не "придумує" значення.

const UNIT_ALIASES = {
  w: "w", "вт": "w", "мм": "mm", mm: "mm", v: "v", "в": "v", ma: "ma", "ма": "ma", a: "a", "а": "a",
  "ом": "ohm", ohm: "ohm", "мкф": "uf", uf: "uf", "гц": "hz", hz: "hz", lm: "lm", "лм": "lm", "см": "cm", cm: "cm", "кг": "kg", kg: "kg",
};
const UNIT_RE = /(\d+(?:[.,]\d+)?)\s*(w|вт|мм|mm|v|в|ma|ма|a|а|ом|ohm|мкф|uf|гц|hz|lm|лм|см|cm|кг|kg)(?![\p{L}\d])/giu;

// Значення з одиницями (5W, 20мм, 12В): Map<одиниця, Set<число>>. Різні значення тієї ж одиниці
// (1W проти 3W, 5мм проти 8мм) майже напевно означають РІЗНІ товари — страховка від помилки ШІ.
function unitTokens(name) {
  const out = new Map();
  for (const m of String(name || "").matchAll(UNIT_RE)) {
    const unit = UNIT_ALIASES[m[2].toLowerCase()];
    if (!unit) continue;
    if (!out.has(unit)) out.set(unit, new Set());
    out.get(unit).add(Number(m[1].replace(",", ".")));
  }
  return out;
}

function unitConflict(a, b) {
  const ua = unitTokens(a);
  const ub = unitTokens(b);
  for (const [unit, va] of ua) {
    const vb = ub.get(unit);
    if (vb && ![...va].some((x) => vb.has(x))) return true;
  }
  return false;
}

// Спрощення для порівняння укр/рос написання: "светодиод" ≈ "свитлодиод".
function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/ё/g, "е").replace(/ы/g, "и").replace(/э/g, "е").replace(/[ъь']/g, "")
    .replace(/і/g, "и").replace(/ї/g, "и").replace(/є/g, "е").replace(/ґ/g, "г");
}

function trigramSet(s) {
  const t = normText(s).replace(/[^\p{L}\d]+/gu, "");
  const set = new Set();
  for (let i = 0; i + 3 <= t.length; i++) set.add(t.slice(i, i + 3));
  return set;
}

function codeTokens(s) {
  return new Set((normText(s).match(/[\p{L}]*\d+[\p{L}\d]*/gu) || []).filter((x) => x.length >= 2));
}

// Груба схожість для відбору кандидатів (не для рішення — рішення за ШІ): спільні триграми,
// числа з одиницями і кодові токени (F8, 5050, 2616).
function similarity(a, b) {
  const ta = trigramSet(a);
  const tb = trigramSet(b);
  let inter = 0;
  for (const g of ta) if (tb.has(g)) inter++;
  const jaccard = ta.size + tb.size - inter > 0 ? inter / (ta.size + tb.size - inter) : 0;
  const ca = codeTokens(a);
  let codes = 0;
  for (const c of codeTokens(b)) if (ca.has(c)) codes++;
  const ua = unitTokens(a);
  let units = 0;
  for (const [unit, vb] of unitTokens(b)) {
    const va = ua.get(unit);
    if (va && [...vb].some((x) => va.has(x))) units++;
  }
  return jaccard + 0.15 * codes + 0.2 * units;
}

// Порції й кількість кандидатів свідомо малі: безкоштовний Groq має ліміт ~8000 токенів/хв на всю
// платформу (див. services/aiProvider.js) — більший запит просто впирається в 429.
const AI_CANDIDATES_PER_PRODUCT = 8;
const AI_MAX_PRODUCTS_PER_CALL = 8;

function topCandidates(product, items) {
  return items
    .filter((it) => !unitConflict(product.name, it.name))
    .map((it) => ({ it, score: similarity(product.name, it.name) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, AI_CANDIDATES_PER_PRODUCT);
}

const QTY_RE = /(^|[^\p{L}\d])\d+\s*(шт|pcs|pc)(?![\p{L}])/iu;

const AI_MATCH_SCHEMA = {
  type: "object",
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer", description: "Номер товару CRM зі списку, рахуючи з 1" },
          candidate: { type: ["integer", "null"], description: "Номер кандидата ВСЕРЕДИНІ списку цього товару (з 1) або null, якщо жоден не той самий товар" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          reason: { type: "string", description: "Дуже коротко (до 12 слів), чому це той самий товар" },
        },
        required: ["index", "candidate", "confidence", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["matches"],
  additionalProperties: false,
};

const AI_MATCH_SYSTEM =
  "Ти допомагаєш продавцю зіставити товари з його CRM з оголошеннями на маркетплейсі. Для кожного товару CRM " +
  "нижче дано пронумерований список кандидатів-оголошень. Назви можуть відрізнятись: українська/російська, інший " +
  "порядок слів, скорочення, маркетинговий текст — але це має бути ТОЙ САМИЙ фізичний товар. " +
  "Обирай кандидата ЛИШЕ якщо впевнений: збігаються тип товару і ключові характеристики (потужність, розмір, " +
  "напруга, колір, модель, кількість у комплекті). Якщо характеристики різні (1W проти 3W, 5мм проти 8мм, інший " +
"колір чи модель) — це ІНШИЙ товар, став candidate: null. Якщо сумніваєшся — confidence \"low\" або null. " +
  "Якщо у назві товару CRM НЕМАЄ характеристики, за якою кандидати між собою відрізняються (напр. потужність " +
  "чи кількість у комплекті), — не вгадуй: candidate: null. Якщо є кілька майже однакових кандидатів — обирай " +
  "того, чия назва найточніше збігається з назвою CRM, без зайвих характеристик (напр. без \"100ШТ\", якщо у CRM цього нема). " +
  "НІКОЛИ не вигадуй; не виводь артикули й числа — лише номер кандидата. Кожен товар CRM має отримати рівно один запис.";

// Короткий кеш каталогу платформ на час серії ШІ-запитів (клієнт шле товари порціями по 12 —
// без кешу кожна порція заново тягла б увесь каталог платформи).
const CATALOG_CACHE_TTL_MS = 3 * 60 * 1000;
const catalogCache = new Map();
async function gatherCatalogCached(businessId, platforms) {
  const key = `${businessId}:${[...platforms].sort().join(",")}`;
  const hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < CATALOG_CACHE_TTL_MS) return hit.data;
  const data = await gatherCatalog(businessId, platforms);
  catalogCache.set(key, { at: Date.now(), data });
  if (catalogCache.size > 50) catalogCache.delete(catalogCache.keys().next().value);
  return data;
}

// options: { platforms, productIds (до 12) }. Повертає пропозиції ШІ — нічого не зберігає.
async function aiMatchProducts(businessId, options) {
  const platforms = (options.platforms || []).filter((p) => PLATFORMS.includes(p));
  const ids = [...new Set(options.productIds || [])].slice(0, AI_MAX_PRODUCTS_PER_CALL);
  if (platforms.length === 0 || ids.length === 0) return { matches: [], errors: {} };

  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { aiProvider: true } });
  const { itemsByPlatform, errors } = await gatherCatalogCached(businessId, platforms);
  const products = await prisma.product.findMany({
    where: { businessId, isPlaceholder: false, sourceListingId: null },
    select: { id: true, name: true, article: true, externalIds: true },
  });
  const chosen = products.filter((p) => ids.includes(p.id));

  const matches = [];
  const rank = { high: 2, medium: 1 };
  let rateLimited = false;
  let retryAfterSec = 0;
  for (const platform of platforms) {
    const items = itemsByPlatform[platform];
    if (!items?.length) continue;
    // Які лістинги вже зіставлені звичайними правилами — їх ШІ не чіпає.
    const { matches: known, consumed } = matchPlatform(products, items);
    const free = items.filter((it) => !consumed.has(it.externalId));
    const todo = chosen.filter((p) => !known.has(p.id));
    if (todo.length === 0 || free.length === 0) continue;

    const perProduct = todo.map((p) => topCandidates(p, free));
    const userContent = todo
      .map((p, i) => `${i + 1}. Товар CRM: ${p.name}\n` + perProduct[i].map((c, j) => `   ${j + 1}) ${c.it.name}`).join("\n"))
      .join("\n\n");

    let result;
    try {
      result = await aiProvider.getStructuredCompletion({
        provider: business?.aiProvider,
        businessId,
        system: AI_MATCH_SYSTEM,
        userContent,
        schema: AI_MATCH_SCHEMA,
        schemaName: "product_match",
        maxTokens: Math.min(3000, 300 + todo.length * 110),
        reasoningEffort: "medium",
      });
    } catch (err) {
      errors[platform] = `ШІ зараз недоступний: ${err.message}`;
      // Ліміт безкоштовного ШІ ("try again in 17.49s") — клієнт повторить цю порцію після паузи.
      if (/429|rate limit/i.test(err.message)) {
        rateLimited = true;
        const m = /in\s+([\d.]+)\s*s/i.exec(err.message);
        retryAfterSec = Math.max(retryAfterSec, Math.min(60, Math.ceil(m ? Number(m[1]) : 20)));
      }
      continue;
    }

    const proposals = [];
    for (const m of result?.matches || []) {
      const p = todo[(m.index || 0) - 1];
      if (!p || m.candidate == null || !(m.confidence in rank)) continue;
      const cand = perProduct[m.index - 1][m.candidate - 1];
      if (!cand) continue;
      // Страховка: ШІ помилково зіставив товари з різними характеристиками — відкидаємо.
      if (unitConflict(p.name, cand.it.name)) continue;
      // Якщо існує кандидат, ЯВНО схожіший за назвою, ніж обраний ШІ, — не віримо "high" наосліп
      // (типова помилка: обрано варіант із зайвою характеристикою, напр. "100ШТ"): знижуємо до
      // "medium", такі пари власник бачить без попередньої галочки.
      let confidence = m.confidence;
      const bestScore = perProduct[m.index - 1][0]?.score ?? 0;
      if (confidence === "high" && cand.score < bestScore - 0.05) confidence = "medium";
      // Обраний лістинг має кількість у комплекті ("100ШТ"), якої нема в назві CRM, а серед
      // кандидатів є майже так само схожий БЕЗ неї — це різні варіанти, не вгадуємо: "medium".
      if (confidence === "high" && QTY_RE.test(cand.it.name) && !QTY_RE.test(p.name)) {
        const plain = perProduct[m.index - 1].find((c) => c !== cand && !QTY_RE.test(c.it.name) && c.score >= cand.score - 0.1);
        if (plain) confidence = "medium";
      }
      proposals.push({
        productId: p.id,
        name: p.name,
        platform,
        externalId: cand.it.externalId,
        listingName: cand.it.name,
        article: cand.it.article,
        price: cand.it.price,
        stock: cand.it.stock,
        confidence,
        reason: String(m.reason || "").slice(0, 160),
        score: cand.score,
      });
    }
    // Один лістинг — не більш як одному товару: лишаємо найвпевненіший збіг.
    const bestByListing = new Map();
    for (const pr of proposals) {
      const cur = bestByListing.get(pr.externalId);
      if (!cur || rank[pr.confidence] > rank[cur.confidence] || (rank[pr.confidence] === rank[cur.confidence] && pr.score > cur.score)) {
        bestByListing.set(pr.externalId, pr);
      }
    }
    matches.push(...bestByListing.values());
  }
  return { matches: matches.map(({ score, ...rest }) => rest), errors, rateLimited, retryAfterSec };
}

module.exports = { buildImportPlan, applyImportPlan, compareStock, aiMatchProducts, linkProductsByArticle, gatherCatalog, matchPlatform, isSafePhotoUrl, unitConflict, similarity, PLATFORMS, FIELDS };
