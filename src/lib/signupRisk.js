// Антифрод-перевірка при реєстрації/зміні даних бізнесу — шукає збіги з ІНШИМИ бізнесами
// (контакти/назва/товари/інтеграції), які натякають, що це той самий реальний продавець,
// який завів другий акаунт заради ще одного безкоштовного місяця. НЕ блокує й НЕ вкорочує
// тріал сам по собі (рішення власника 2026-09-05) — лише пише прапорці на бізнес, які власник
// бачить і сам вирішує на /platform-admin (routes/platformAdmin.js GET/POST /flagged-signups).
//
// Викликається:
//  - одразу після реєстрації (routes/auth.js) — контактні сигнали (телефон/пошта/telegram/назва)
//    вже доступні на цей момент, товарів/інтеграцій у нового бізнесу ще немає.
//  - періодично кроном (index.js, раз на 30 хв) для всіх ще неоплачених бізнесів, зареєстрованих
//    не більш як SIGNUP_RISK_RECHECK_WINDOW_DAYS тому — щоб зловити пізніші сигнали (товари,
//    підключені інтеграції), не чіпляючи виклик у кожен файл routes/products.js/integrations.js.
const prisma = require("./prisma");
// Той самий нормалізатор телефону, що й скрізь у проєкті (services/aiInsights.js тощо) —
// канонічний формат 380XXXXXXXXX, з тими самими виправленнями типових помилок вводу.
const { normalizePhone } = require("./phone");

const SIGNUP_RISK_RECHECK_WINDOW_DAYS = 45; // трохи більше за 30-денний тріал — запас на затримку крону

// ---- нормалізація контактів ----

// Gmail ігнорує крапки в лівій частині й усе після "+" (тегова адреса) — той самий ящик під
// різним записом. Для інших доменів лишаємо як є (не всі провайдери так поводяться).
function normalizeEmail(email) {
  if (!email) return null;
  const lower = String(email).trim().toLowerCase();
  const at = lower.indexOf("@");
  if (at === -1) return lower;
  let local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.split("+")[0].replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

function normalizeTelegram(username) {
  if (!username) return null;
  return String(username).trim().toLowerCase().replace(/^@/, "");
}

function normalizeName(name) {
  if (!name) return null;
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/["'«»`]/g, "")
    .replace(/\s+/g, " ");
}

// Схожість двох рядків по біграмах (коефіцієнт Дайса) — без зовнішніх бібліотек, простий і
// достатній для "майже та сама назва" (напр. "Wardrobe AirPods" / "Wardrobe AirPods Shop").
function bigrams(str) {
  const s = `_${str}_`;
  const set = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    set.set(bg, (set.get(bg) || 0) + 1);
  }
  return set;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  let overlap = 0;
  for (const [bg, count] of A) {
    if (B.has(bg)) overlap += Math.min(count, B.get(bg));
  }
  const total = [...A.values()].reduce((s, n) => s + n, 0) + [...B.values()].reduce((s, n) => s + n, 0);
  return total ? (2 * overlap) / total : 0;
}

// ---- ідентичність підключеної інтеграції (для збігу "той самий акаунт на іншому CRM-бізнесі") ----
// Не всі типи мають придатний зовнішній ідентифікатор — повертаємо null для решти (нічого не
// звіряємо, а не фолсимо на випадковий збіг порожніх значень).
function integrationIdentity(integration) {
  const cred = integration.credentials || {};
  if (integration.type === "olx") return integration.accountKey || null; // зовнішній user id OLX
  if (integration.type === "instagram") return integration.accountKey || cred.username || null;
  if (integration.type === "telegram") return cred.botId || null;
  if (["prom", "rozetka", "kasta", "epicentr"].includes(integration.type)) {
    return cred.apiKeyFingerprint || cred.tokenFingerprint || null;
  }
  return null;
}

const SCORE = {
  phone: 40,
  email: 40,
  telegram: 40,
  nameExact: 15,
  nameSimilar: 8,
  integration: 35,
  products: 30,
};

const NAME_SIMILARITY_THRESHOLD = 0.82;
const PRODUCT_MATCH_MIN_COUNT = 3; // мінімум однакових товарів, щоб вважати це збігом каталогу
const PRODUCT_MATCH_MIN_RATIO = 0.5; // або половина (менша з двох) каталогів співпала

function productSignature(p) {
  return `${normalizeName(p.name)}|${p.price}|${p.cost}`;
}

// Основна функція — рахує ВСІ прапорці заново (ідемпотентно, не накопичує старе) і пише в БД.
// businessId — чий акаунт перевіряємо; порівнюємо з УСІМА іншими бізнесами (крім тих, що
// поділяють той самий ownerGroupId — санкціонована фіча "кілька своїх бізнесів", не фрод —
// і тестових акаунтів розробника isTest=true, з обох боків порівняння).
async function evaluateSignupRisk(businessId) {
  const me = await prisma.business.findUnique({
    where: { id: businessId },
    select: {
      id: true, name: true, email: true, phone: true, telegramUsername: true,
      ownerGroupId: true, isTest: true, isGuest: true, subscriptionActive: true,
    },
  });
  // Гості (POST /api/auth/guest) — без контакту й з однаковою дефолтною назвою "Новий бізнес",
  // тож вони б лише "збігались" одне з одним (127 хибних спрацювань, 2026-09-18). Реальна
  // перевірка запускається на POST /complete-registration, коли з'являються контакт і назва.
  if (!me || me.isTest || me.isGuest || me.subscriptionActive) return null;

  const others = await prisma.business.findMany({
    where: {
      id: { not: businessId },
      isTest: false,
      isGuest: false,
      ...(me.ownerGroupId ? { NOT: { ownerGroupId: me.ownerGroupId } } : {}),
    },
    select: { id: true, name: true, email: true, phone: true, telegramUsername: true },
    take: 5000,
  });

  const myPhone = normalizePhone(me.phone);
  const myEmail = normalizeEmail(me.email);
  const myTelegram = normalizeTelegram(me.telegramUsername);
  const myName = normalizeName(me.name);

  const flags = [];

  for (const other of others) {
    if (myPhone && myPhone === normalizePhone(other.phone)) {
      flags.push({ type: "phone", score: SCORE.phone, matchedBusinessId: other.id, matchedBusinessName: other.name, detail: `Той самий номер телефону, що й у «${other.name}»` });
    }
    if (myEmail && myEmail === normalizeEmail(other.email)) {
      flags.push({ type: "email", score: SCORE.email, matchedBusinessId: other.id, matchedBusinessName: other.name, detail: `Та сама пошта (з урахуванням +тегів/крапок Gmail), що й у «${other.name}»` });
    }
    if (myTelegram && myTelegram === normalizeTelegram(other.telegramUsername)) {
      flags.push({ type: "telegram", score: SCORE.telegram, matchedBusinessId: other.id, matchedBusinessName: other.name, detail: `Той самий Telegram-юзернейм, що й у «${other.name}»` });
    }
    const otherName = normalizeName(other.name);
    if (myName && otherName) {
      if (myName === otherName) {
        flags.push({ type: "name_exact", score: SCORE.nameExact, matchedBusinessId: other.id, matchedBusinessName: other.name, detail: `Однакова назва бізнесу з «${other.name}»` });
      } else if (diceSimilarity(myName, otherName) >= NAME_SIMILARITY_THRESHOLD) {
        flags.push({ type: "name_similar", score: SCORE.nameSimilar, matchedBusinessId: other.id, matchedBusinessName: other.name, detail: `Дуже схожа назва бізнесу на «${other.name}»` });
      }
    }
  }

  // Інтеграції — той самий зовнішній акаунт (OLX/Instagram/Telegram-бот/Prom тощо), підключений
  // ще до ІНШОГО бізнесу на платформі.
  const myIntegrations = await prisma.integration.findMany({
    where: { businessId, connected: true },
    select: { type: true, accountKey: true, credentials: true },
  });
  const identities = myIntegrations.map((i) => ({ type: i.type, identity: integrationIdentity(i) })).filter((i) => i.identity);
  if (identities.length) {
    const otherIds = new Set(others.map((o) => o.id));
    const candidateIntegrations = await prisma.integration.findMany({
      where: {
        connected: true,
        businessId: { in: [...otherIds] },
        type: { in: [...new Set(identities.map((i) => i.type))] },
      },
      select: { businessId: true, type: true, accountKey: true, credentials: true },
    });
    const businessNameById = new Map(others.map((o) => [o.id, o.name]));
    const matchedAlready = new Set(); // не дублювати кілька прапорців за той самий бізнес+тип
    for (const mine of identities) {
      for (const cand of candidateIntegrations) {
        if (cand.type !== mine.type) continue;
        const candIdentity = integrationIdentity(cand);
        if (!candIdentity || candIdentity !== mine.identity) continue;
        const key = `${cand.businessId}:${cand.type}`;
        if (matchedAlready.has(key)) continue;
        matchedAlready.add(key);
        flags.push({
          type: "integration",
          score: SCORE.integration,
          matchedBusinessId: cand.businessId,
          matchedBusinessName: businessNameById.get(cand.businessId) || "?",
          detail: `Той самий підключений акаунт ${cand.type}, що й у «${businessNameById.get(cand.businessId) || "?"}»`,
        });
      }
    }
  }

  // Товари — збіг каталогу (назва+ціна+собівартість) з іншим бізнесом.
  const myProducts = await prisma.product.findMany({ where: { businessId }, select: { name: true, price: true, cost: true } });
  if (myProducts.length) {
    const mySignatures = new Set(myProducts.map(productSignature));
    const prices = [...new Set(myProducts.map((p) => p.price))];
    const costs = [...new Set(myProducts.map((p) => p.cost))];
    const otherIds = [...new Set(others.map((o) => o.id))];
    if (prices.length && costs.length && otherIds.length) {
      const candidateProducts = await prisma.product.findMany({
        where: { businessId: { in: otherIds }, price: { in: prices }, cost: { in: costs } },
        select: { businessId: true, name: true, price: true, cost: true },
      });
      const countByBusiness = new Map();
      for (const cp of candidateProducts) {
        if (!mySignatures.has(productSignature(cp))) continue;
        countByBusiness.set(cp.businessId, (countByBusiness.get(cp.businessId) || 0) + 1);
      }
      const businessNameById = new Map(others.map((o) => [o.id, o.name]));
      for (const [otherId, count] of countByBusiness) {
        const ratio = count / Math.min(myProducts.length, candidateProducts.filter((p) => p.businessId === otherId).length || 1);
        if (count >= PRODUCT_MATCH_MIN_COUNT || ratio >= PRODUCT_MATCH_MIN_RATIO) {
          flags.push({
            type: "products",
            score: SCORE.products,
            matchedBusinessId: otherId,
            matchedBusinessName: businessNameById.get(otherId) || "?",
            detail: `${count} однакових товарів (назва+ціна+собівартість) з «${businessNameById.get(otherId) || "?"}»`,
          });
        }
      }
    }
  }

  const score = flags.reduce((s, f) => s + f.score, 0);

  await prisma.business.update({
    where: { id: businessId },
    data: {
      signupRiskScore: score,
      signupRiskFlags: flags,
      signupRiskCheckedAt: new Date(),
    },
  });

  return { score, flags };
}

// Кандидати для періодичного крон-рескану (index.js) — ще не оплачені й зареєстровані не
// задавно (див. коментар вгорі файлу), тестові виключені одразу запитом.
async function findRecheckCandidateIds() {
  const since = new Date(Date.now() - SIGNUP_RISK_RECHECK_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await prisma.business.findMany({
    where: { isTest: false, isGuest: false, subscriptionActive: false, createdAt: { gte: since } },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

module.exports = {
  evaluateSignupRisk,
  findRecheckCandidateIds,
  normalizePhone,
  normalizeEmail,
  normalizeTelegram,
  normalizeName,
  diceSimilarity,
};
