const axios = require("axios");
const prisma = require("../lib/prisma");
const { sendAutoShipMessage } = require("./chatMessaging");
const { deductProductStockForOrder, restoreStockForOrder, restoreStockOnDelete } = require("../lib/productStockDeduction");
const { notifyImportant } = require("../lib/notifyImportant");
const { notifyAdsaiConversion } = require("../lib/adsaiClient");

const NP_API_URL = "https://api.novaposhta.ua/v2.0/json/";

// Мапа статусів Нової Пошти (StatusCode) на наші внутрішні статуси.
// Коди 1 і 2 перевірено живим запитом: 1 = "Відправник самостійно створив цю накладну,
// але ще не надав до відправки" (щойно створена ЕН, нічого фізично не сталось), 2 = "Видалено".
// Раніше вони потрапляли в "transit" за замовчуванням, тому щойно створена, ще не відправлена
// накладна одразу показувала "В дорозі" — це і був баг.
// Перевірено живим запитом на реальній накладній: код 7 повернувся для замовлення, яке
// просто чекало на відділенні (PossibilityCreateRefusal: false, жодної відмови) — попереднє
// мапування (7/8 → "відмова") було banально неправильним і псувало прибуток/% відмов для
// звичайних, ще не забраних посилок. Правильний перелік — з офіційного enum
// TrackingDocumentStatus Нової Пошти: 7/8 — "у цільовому відділенні/поштоматі" (норма, просто
// чекає), 102/103/105/106/111 — реальні відмова/скасування/повернення.
function mapStatus(statusCode) {
  const code = Number(statusCode);
  if ([102, 103, 105, 106, 111].includes(code)) return "refused"; // відмова / скасування / повернення
  // 9 — отримано; 10 — отримано, переказ за накладений платіж буде надіслано; 11 — отримано,
  // переказ видано. Раніше delivered був лише код 9, тож посилки з 10/11 (тобто всі з
  // накладеним платежем після видачі) назавжди висіли "в дорозі".
  if (code === 9 || code === 10 || code === 11) return "delivered";
  if (code === 1 || code === 2 || code === 3) return "new"; // ще не здано перевізнику / скасовано / не знайдено
  if (code === 7 || code === 8) return "arrived"; // прибуло на цільове відділення/поштомат, чекає на видачу — раніше мапилось у "transit", тому в UI показувало оманливе "В дорозі" для посилки, що вже фізично на місці
  return "transit"; // все інше — фізично вже в дорозі / на складі / очікує забору / зміна адреси тощо
}

// Тег клієнтського чату слідує за реальним статусом накладної: щойно створена, ще не
// здана перевізнику → "Оформлено", в дорозі → "Відправлено", прибуло на відділення/поштомат
// → "У відділенні", отримано (гроші зібрано кур'єром) → "Оплачено", відмова → "Відмова".
const CLIENT_TAG_BY_STATUS = {
  new: "Оформлено",
  transit: "Відправлено",
  arrived: "У відділенні",
  delivered: "Оплачено",
  refused: "Відмова",
};

// Партнерські (дроп) чати мають інший сенс тегу — не стадію продажу, а стан розрахунку з
// дропером — тож і інший, коротший цикл: "delivered" тут веде НЕ в "Виплачено" (Нова Пошта
// нічого не знає про виплату дроперу — це внутрішній переказ), а лише в "Очікує виплати" —
// сигнал власнику, що пора звірити оплату. Останній крок ("Виплачено") — окремо, через
// AI-аналіз переписки (checkPartnerPayouts у aiInsights.js), не через трекінг. "refused" тут
// без відповідника (нема partner-тега на відмову) — той order просто не міняє тег чату.
//
// Виняток — повна передоплата (див. partnerTagForStatus нижче): коли по дроп-посилці
// накладений платіж підтверджено РІВНО 0, дропер уже скинув повну дроп-ціну заздалегідь і
// кур'єру при видачі збирати нема чого — власнику ніхто нічого не винен, тож "Очікує виплати"
// тут зайвий сигнал.
const PARTNER_TAG_BY_STATUS = {
  new: "Не відправлено",
  transit: "Відправлено",
  arrived: "Відправлено", // партнерський цикл не розрізняє "в дорозі" й "на відділенні" — для дропера обидва це просто "Відправлено"
  delivered: "Очікує виплати",
};

// Той самий PARTNER_TAG_BY_STATUS, але з поправкою на повну передоплату: якщо по дроп-посилці
// накладений платіж (codAmount) підтверджено РІВНО 0 — дропер скинув повну дроп-ціну ще ДО
// відправки, курʼєру при видачі збирати нічого, і "видано" тут означає "розрахунок уже
// закрито", а не "власнику треба виплатити". Тож для цього випадку "delivered" імплікує одразу
// "Виплачено", а не "Очікує виплати" — і CRM не шле нагадування про виплату (див.
// notifyImportant нижче, умова прив'язана саме до nextTag === "Очікує виплати").
// codAmount === null (ще невідомо/звичайна посилка) чи будь-яке ненульове значення —
// поведінка не міняється.
function partnerTagForStatus(status, codAmount) {
  if (status === "delivered" && codAmount === 0) return "Виплачено";
  return PARTNER_TAG_BY_STATUS[status];
}

// Порядок стадій партнерського циклу — потрібен, коли в того самого дропера одночасно
// активні ДВІ (і більше) накладні (новий цикл почався, поки за попереднім ще не
// розрахувались). Без цього тег чату просто "їхав" за останньою накладною, що змінила
// статус у цій синхронізації — і щойно нова, ранньостадійна накладна робила крок (напр.
// "Не відправлено" → "Відправлено"), вона тихо ВІДКОЧУВАЛА тег назад із "Очікує виплати"
// від старішої, ще не виплаченої накладної — власник губив із виду, що комусь досі винен
// гроші.
const PARTNER_TAG_RANK = {
  "Без замовлення": -1,
  "Не відправлено": 0,
  "Відправлено": 1,
  "Очікує виплати": 2,
  "Виплачено": 3,
};

// Серед тегів, які випливають зі статусів УСІХ ще НЕ розрахованих (payoutStatus != "paid")
// активних (неархівних) накладних цього чату, повертає найпросунутіший — якщо в різних
// накладних різні стадії, старша перемагає, і власник не втрачає сигнал про менш
// просунуту (виплата/відправка), яка все одно потребує його уваги.
//
// НАВМИСНО не приймає поточний тег чату як "підлогу" (раніше приймав — і саме це було
// багом): "Виплачено" вже й так має найвищий ранг і природно переможе, ПОКИ хоч одна
// накладна цього циклу ще не позначена payoutStatus="paid" (див. фільтр у виклику нижче).
// Але щойно останню таку накладну розрахували (вручну кнопкою чи AI-аналізом переписки,
// checkPartnerPayouts — обидва тепер ставлять payoutStatus="paid" саме на ній) — цикл
// закритий, і стара "Виплачено" більше НЕ повинна виступати вічною підлогою для наступної,
// генуїнно нової накладної того самого дропера. Без цієї зміни тег назавжди застигав на
// "Виплачено", навіть коли за новим замовленням щойно почався новий цикл.
function mostAdvancedPartnerTag(impliedTags) {
  const candidates = impliedTags.filter(Boolean);
  if (candidates.length === 0) return null;
  return candidates.reduce((best, t) => ((PARTNER_TAG_RANK[t] ?? -1) > (PARTNER_TAG_RANK[best] ?? -1) ? t : best), candidates[0]);
}

// Сума, яку НП фактично стягує з нас за повернення при відмові клієнта (BackwardDeliveryData) —
// раніше вносилась вручну, тепер тягнеться напряму з відповіді NP.
function extractRedeliverySum(r) {
  const n = Number(r.RedeliverySum);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Оголошена сума накладеного платежу (та, яку кур'єр має стягнути з клієнта при видачі).
// Звіряємо з нашим Order.amount — розбіжність означає помилку (не той TTN, забули оновити
// суму після знижки тощо), яку варто перевірити вручну.
function extractCodAmount(r) {
  if (r.AfterpaymentOnGoodsCost == null || r.AfterpaymentOnGoodsCost === "") return null;
  const n = Number(r.AfterpaymentOnGoodsCost);
  return Number.isFinite(n) ? n : null;
}

// Синхронізує накладні одного бізнесу за його власним ключем Нової Пошти.
async function syncForIntegration(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) return { updated: 0 };

  const pending = await prisma.order.findMany({
    where: { businessId: integration.businessId, ttn: { not: null }, status: { in: ["new", "transit", "arrived"] } },
  });
  if (pending.length === 0) return { updated: 0 };

  const { data } = await axios.post(
    NP_API_URL,
    {
      apiKey,
      modelName: "TrackingDocument",
      calledMethod: "getStatusDocuments",
      methodProperties: {
        Documents: pending.map((o) => ({ DocumentNumber: o.ttn, Phone: "" })),
      },
    },
    { timeout: 20000 }
  );

  const results = data?.data || [];
  let updated = 0;

  for (const r of results) {
    const order = pending.find((o) => o.ttn === r.Number);
    if (!order) continue;

    // Код 2 = ЕН видалено на самій Новій Пошті (напр. власник видалив її прямо в кабінеті
    // НП). Якщо в нас це замовлення ще "new" (не здане перевізнику), нічого реального не
    // сталось — видаляємо замовлення повністю, а не позначаємо "new"/архівуємо, інакше воно
    // зависає в списку назавжди й даремно рахується в оборот/прибуток "Огляду".
    if (Number(r.StatusCode) === 2 && order.status === "new") {
      await restoreStockOnDelete(order); // посилку не здавали — товар повертається на склад
      await prisma.order.delete({ where: { id: order.id } });
      continue;
    }

    const newStatus = mapStatus(r.StatusCode);
    const changes = {};
    const justShipped = order.status === "new" && newStatus !== "new";
    const codAmount = extractCodAmount(r);
    // Оголошена (оціночна) вартість — з того самого запиту трекінгу, що й codAmount
    // (AnnouncedPrice; той самий, що вже читає getShipmentInfo нижче в цьому файлі).
    const declaredValue = Number(r.AnnouncedPrice) || 0;

    if (newStatus !== order.status) changes.status = newStatus;

    // Замовлення резолюється (оборот/прибуток + списання товару) РІВНО один раз — або
    // природно (Нова Пошта підтвердила "видано"/відмову), або РАНІШЕ, якщо накладений
    // платіж підтверджено РІВНО 0 при непорожній оціночній вартості: клієнт заплатив
    // повністю наперед ("Наложка 0, повна оплата"), курʼєру при видачі збирати нічого,
    // тож немає сенсу чекати фізичної доставки — власник уже отримав гроші, а товар уже
    // пішов зі складу тим самим моментом. Обидва варіанти зведено в ОДИН прапорець (а не
    // дві незалежні умови), інакше на замовленні, що стає "видано" в ТІЙ САМІЙ синхронізації,
    // де вперше побачили codAmount === 0, обидві спрацювали б одночасно і товар списався б
    // зі складу двічі.
    const naturallyResolved = (newStatus === "delivered" || newStatus === "refused") && newStatus !== order.status;
    const prepaidConfirmed = codAmount === 0 && declaredValue > 0;
    const shouldResolveNow = !order.resolvedAt && (naturallyResolved || prepaidConfirmed);

    // Оборот/прибуток в "Огляді" рахується не за датою СТВОРЕННЯ замовлення, а за датою
    // резолюції — власник свідомо попросив: відправив 30-го, забрали 2-го наступного місяця →
    // рахується в оборот нового місяця. Товар/собівартість/виплата дроперу (звичайна ціна чи
    // дроп-ціна) для цього замовлення вже визначені при його створенні — "Огляд" (GET /stats)
    // рахує прибуток з них так само, як і для будь-якого іншого замовлення, різниці тут
    // не потребує.
    if (shouldResolveNow) {
      changes.resolvedAt = new Date();
    }

    // Тільки на відмові: раніше власник вводив цю суму вручну в таблиці НП, тепер бере її
    // напряму з NP, як тільки статус переходить у "refused".
    if (newStatus === "refused") {
      // ТТН зворотної доставки, що НП створила під відмову — за її статусом (а не за самою
      // відмовою) визначаємо, коли товар ФАКТИЧНО повернувся до відправника (syncReturnsForIntegration).
      const returnTtn = extractReturnTtn(r);
      if (returnTtn && returnTtn !== order.returnTtn) changes.returnTtn = returnTtn;
      const redeliverySum = extractRedeliverySum(r);
      if (redeliverySum != null && redeliverySum !== order.deliveryFee) {
        changes.deliveryFee = redeliverySum;
      }
    }

    // codAmount === 0 — це нормальна повна передоплата (див. вище), а не розбіжність із сумою
    // замовлення, тож не позначаємо її як codMismatch (не змушуємо власника звіряти вручну те,
    // що системою й так щойно розпізнано як "повна оплата"). order.hasPrepay — те саме, але для
    // ЧАСТКОВОЇ передоплати (власник явно позначив галочкою при створенні ТТН): codAmount тут
    // теж свідомо МЕНШИЙ за amount (мінімалка, а не 0), і це так само не помилка, а очікувана
    // розбіжність.
    // ВАЖЛИВО: суплюємо мовчання лише для "codAmount < amount" (саме ЦЕ й означає передоплата),
    // а НЕ для будь-якого codAmount != amount. Раніше `!order.hasPrepay` глушило codMismatch
    // ПОВНІСТЮ й НАЗАВЖДИ для замовлення, щойно galочку раз поставили — навіть якщо Нова Пошта
    // згодом підтвердить codAmount, який раптом ПЕРЕВИЩУЄ amount (напр. довантажений сюрчардж) —
    // а це вже реальна аномалія, яку власник має побачити, а не тиха "очікувана передоплата".
    const mismatch =
      codAmount != null &&
      codAmount !== 0 &&
      codAmount !== order.amount &&
      !(order.hasPrepay && codAmount < order.amount);
    if (mismatch !== order.codMismatch) changes.codMismatch = mismatch;

    // Реальний накладений платіж з НП (може відрізнятись від order.amount — саме заради цього
    // й читаємо AfterpaymentOnGoodsCost, а не лише для мітки codMismatch вище) — зберігаємо, щоб
    // стовпець "Накладений платіж" у таблиці НП показував факт, а не завжди суму продажу. Разом
    // з тим самим фіксом у POST /orders/:id/create-ttn (index.js) для ЕН, створених напряму з CRM.
    if (codAmount != null && codAmount !== order.codAmount) changes.codAmount = codAmount;

    if (Object.keys(changes).length > 0) {
      await prisma.order.update({ where: { id: order.id }, data: changes });
      updated += 1;
    }

    // Автоповідомлення клієнту (якщо увімкнено в налаштуваннях) — саме тут, а не при
    // створенні ТТН: це перший момент, коли Нова Пошта підтверджує, що посилку реально
    // здано перевізнику, а не просто зарезервовано накладну.
    if (justShipped) {
      await sendAutoShipMessage(order.businessId, order.chatId, order.ttn);
    }

    // Тег чату сам "їде" за реальним статусом накладної — власнику не треба вручну
    // перемикати "Оформлено" → "Відправлено" → "Оплачено"/"Відмова" (клієнти) чи
    // "Не відправлено" → "Відправлено" → "Очікує виплати" (партнери) по кожному замовленню.
    if (changes.status && order.chatId) {
      const chat = await prisma.chat.findUnique({ where: { id: order.chatId }, select: { category: true, tag: true, name: true } });
      let nextTag = null;
      if (chat && chat.category === "partner") {
        // Той самий дропер міг устигнути отримати НОВЕ замовлення, поки за попереднім ще не
        // розрахувались — враховуємо статуси ВСІХ його активних накладних (не лише тієї, що
        // щойно змінилась), інакше друга накладна на ранній стадії тихо відкочує тег назад
        // і ховає прострочену виплату за першою. АЛЕ вже РОЗРАХОВАНІ накладні (payoutStatus
        // "paid") у цей підрахунок не йдуть — інакше стара закрита угода (виплачена місяць
        // тому, ще не архівована) назавжди тримала б тег на "Очікує виплати"/"Виплачено" і не
        // давала б побачити реальний стан щойно початого нового циклу. Див. коментар біля
        // mostAdvancedPartnerTag.
        const siblingOrders = await prisma.order.findMany({
          where: {
            chatId: order.chatId,
            archived: false,
            id: { not: order.id },
            NOT: { status: "delivered", payoutStatus: "paid" },
          },
          select: { status: true, codAmount: true },
        });
        const impliedTags = [
          partnerTagForStatus(changes.status, codAmount),
          ...siblingOrders.map((o) => partnerTagForStatus(o.status, o.codAmount)),
        ];
        nextTag = mostAdvancedPartnerTag(impliedTags);

        // Повна передоплата (codAmount === 0) на ЦІЙ накладній сама себе "розраховує" — НП
        // уже підтвердила, що курʼєру при видачі збирати нічого, тож payoutStatus іде в
        // "paid" одразу, а не чекає ручного/AI підтвердження (checkPartnerPayouts тут узагалі
        // ні до чого — ця накладна не про текст переписки). Без цього кроку саме ця накладна
        // назавжди лишалась би "delivered, payoutStatus=pending" і тримала тег на собі через
        // фільтр siblingOrders вище — той самий баг "застиглого Виплачено", лише з іншого боку.
        if (partnerTagForStatus(changes.status, codAmount) === "Виплачено" && order.payoutStatus !== "paid") {
          await prisma.order.update({ where: { id: order.id }, data: { payoutStatus: "paid" } });
        }
      } else if (chat) {
        nextTag = CLIENT_TAG_BY_STATUS[changes.status] || null;
      }
      if (nextTag && chat.tag !== nextTag) {
        // aiNote (якщо є) стосувався СТАРОГО тегу — після автоматичної зміни тегу лишати його
        // й показувати поруч з новим тегом лише збиває з пантелику (виглядає, ніби AI досі
        // заперечує щойно оновлений тег).
        await prisma.chat.update({ where: { id: order.chatId }, data: { tag: nextTag, aiNote: null, aiMismatch: false } });
        // Партнерський цикл щойно перейшов у "Очікує виплати" — Нова Пошта підтвердила, що
        // дропер отримав посилку, тож саме зараз "назріла" виплата йому. Це єдина "важлива"
        // подія в партнерському циклі, яку варто донести одразу (Виплачено — вже вручну/AI-
        // аналізом переписки, checkPartnerPayouts, не через трекінг).
        if (chat.category === "partner" && nextTag === "Очікує виплати") {
          await notifyImportant(order.businessId, {
            type: "dropper_payout_due",
            title: `💸 Пора виплатити дроперу — «${chat.name || ""}»`.trim(),
            body: `Нова Пошта підтвердила, що посилку отримано (ТТН ${order.ttn}). Перевір суму й познач «Виплачено», коли розрахуєшся.`,
            meta: { chatId: order.chatId, orderId: order.id },
          }).catch((err) => console.warn(`[novaposhta] notifyImportant (виплата дроперу) не вдалось:`, err.message));
        }
      }
    }

    // Списуємо товар зі складу рівно один раз — тим самим shouldResolveNow, що й вище
    // (природна видача або підтверджена передоплата), і НЕ на відмові (посилка повертається,
    // товар нікуди не пішов — так було й раніше, коли ця умова звірялась лише з "delivered").
    // pending вибирається лише зі status in ["new","transit","arrived"], тож для природної
    // резолюції це завжди перший і єдиний раз; для передоплати — !order.resolvedAt вище вже
    // гарантує те саме.
    // Нове правило складу (stockOnCreate) — товар уже списано при створенні замовлення,
    // списувати вдруге не можна; це лише для старих замовлень.
    if (shouldResolveNow && newStatus !== "refused" && !order.stockOnCreate) {
      await deductProductStockForOrder(order);
    }

    // AdsAI (окремий продукт, lib/adsaiClient.js) — та сама подія "гроші реально визнані",
    // що й списання товару вище: шлемо лише коли це справжній продаж (не "refused" — відмову
    // AdsAI не повинен бачити як конверсію).
    if (shouldResolveNow && newStatus !== "refused") {
      notifyAdsaiConversion(order.businessId, {
        orderId: order.id,
        amount: order.amount,
        productId: order.productId,
        qty: order.qty,
        extraItems: order.extraItems,
        chatId: order.chatId,
      }).catch((err) => console.warn(`[novaposhta] notifyAdsaiConversion не вдалось:`, err.message));
    }
  }

  return { updated };
}

// Запитує в Нової Пошти актуальні статуси для всіх накладних усіх бізнесів, що ще не
// "закриті" (delivered/refused), і оновлює їх у нашій БД. Викликається за розкладом (cron)
// або вручну — по одному ключу Нової Пошти на бізнес.
async function syncNovaPoshtaStatuses(businessId) {
  const integrations = await prisma.integration.findMany({
    where: { type: "novaposhta", connected: true, ...(businessId ? { businessId } : {}) },
  });
  if (integrations.length === 0) return { skipped: true, reason: "novaposhta не підключена" };

  let updated = 0;
  let returned = 0;
  for (const integration of integrations) {
    // Збій одного бізнесу (чужий ключ, баг у даних одного замовлення) не має зупиняти
    // синхронізацію решти — раніше один виняток тут обривав увесь цикл для всіх клієнтів.
    try {
      const result = await syncForIntegration(integration);
      updated += result.updated;
    } catch (err) {
      console.error(`[novaposhta] sync статусів, business ${integration.businessId}:`, err.message);
    }
    try {
      const result = await syncReturnsForIntegration(integration);
      returned += result.returned;
    } catch (err) {
      console.error(`[novaposhta] sync повернень, business ${integration.businessId}:`, err.message);
    }
  }
  return { updated, returned };
}

// ТТН зворотної доставки з відповіді НП по оригінальній (відмовленій) ТТН: на ній лишається
// статус 102, а LastCreatedOnTheBasisNumber (тип CargoReturn) — номер ТТН повернення.
function extractReturnTtn(r) {
  if (r?.LastCreatedOnTheBasisDocumentType === "CargoReturn" && r.LastCreatedOnTheBasisNumber) {
    return String(r.LastCreatedOnTheBasisNumber);
  }
  return null;
}

// Повертає на склад товар відмовлених замовлень (нове правило складу, stockOnCreate), коли
// відправник фактично забрав посилку назад: ТТН повернення має статус 9/10/11 ("отримано").
// Статус 7 ("прибула у відділення") — ще НЕ вважаємо: посилка лежить на відділенні, у руках її нема.
async function syncReturnsForIntegration(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) return { returned: 0 };

  const refused = await prisma.order.findMany({
    where: {
      businessId: integration.businessId,
      status: "refused",
      stockOnCreate: true,
      stockReturnedAt: null,
      ttn: { not: null },
    },
  });
  if (refused.length === 0) return { returned: 0 };

  const track = async (numbers) => {
    if (numbers.length === 0) return [];
    const { data } = await axios.post(
      NP_API_URL,
      {
        apiKey,
        modelName: "TrackingDocument",
        calledMethod: "getStatusDocuments",
        methodProperties: { Documents: numbers.map((n) => ({ DocumentNumber: n, Phone: "" })) },
      },
      { timeout: 20000 }
    );
    return data?.data || [];
  };

  // Крок 1: для відмов, у яких ще не знаємо ТТН повернення, — питаємо оригінальну ТТН.
  const noReturnTtn = refused.filter((o) => !o.returnTtn);
  for (const r of await track(noReturnTtn.map((o) => o.ttn))) {
    const found = extractReturnTtn(r);
    const order = noReturnTtn.find((o) => o.ttn === r.Number);
    if (found && order) {
      await prisma.order.update({ where: { id: order.id }, data: { returnTtn: found } });
      order.returnTtn = found;
    }
  }

  // Крок 2: статус самих ТТН повернення.
  const withReturn = refused.filter((o) => o.returnTtn);
  let returned = 0;
  for (const r of await track(withReturn.map((o) => o.returnTtn))) {
    if (![9, 10, 11].includes(Number(r.StatusCode))) continue;
    const order = withReturn.find((o) => o.returnTtn === r.Number);
    if (order && (await restoreStockForOrder(order))) returned += 1;
  }
  return { returned };
}

function npDate(d) {
  return String(d.getDate()).padStart(2, "0") + "." + String(d.getMonth() + 1).padStart(2, "0") + "." + d.getFullYear();
}

function isTerminalState(stateName) {
  const s = (stateName || "").toLowerCase();
  return s.includes("отримано") || s.includes("видано") || s.includes("відмов") || s.includes("поверне");
}

// Список накладних під цим ключем Нової Пошти — напряму з кабінету НП, а не лише тих,
// що вже прив'язані до Order у нашій БД. Показує і те, що хтось міг оформити прямо в
// кабінеті НП, минаючи CRM.
//
// "days" — НЕ жорсткий фільтр по даті створення: NP-запит бере ширше вікно (days*4, але
// не менше 60), а показуємо ми накладну, якщо вона АБО створена за останні `days` днів,
// АБО ще активна (не отримана/не видана/не відмова) незалежно від дати створення — інакше
// давня, але ще не завершена посилка (напр. "Змінено адресу" тижневої давнини) мовчки
// зникала б зі списку, хоча вона й досі потребує уваги. Завершені старі накладні прибираються
// вручну (dismissShipment), а не автоматично по даті.
// archived: true — перемикає на протилежну вибірку: не активні "Посилки з кабінету", а ті,
// що прибрали кнопкою "✕" (архів). Для них навпаки НЕ фільтруємо "старе й термінальне" —
// архівні записи здебільшого й є термінальними (отримано/видано), тож звичайний фільтр
// прибрав би саме те, що архів має показувати.
async function listShipments(businessId, { days = 7, archived = false } = {}) {
  const integration = await prisma.integration.findFirst({ where: { businessId, type: "novaposhta", connected: true } });
  const apiKey = integration?.credentials?.apiKey;
  if (!apiKey) return { connected: false, shipments: [] };

  const now = new Date();
  const fetchDays = Math.max(days * 4, 60);
  const fetchFrom = new Date(now.getTime() - fetchDays * 24 * 60 * 60 * 1000);
  const recentCutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const { data } = await axios.post(
    NP_API_URL,
    {
      apiKey,
      modelName: "InternetDocument",
      calledMethod: "getDocumentList",
      methodProperties: { DateTimeFrom: npDate(fetchFrom), DateTimeTo: npDate(now), Page: "1" },
    },
    { timeout: 20000 }
  );

  if (!data?.success) {
    return { connected: true, error: (data?.errors || []).join("; ") || "Нова Пошта повернула помилку", shipments: [] };
  }

  const rows = (data?.data || []).filter((r) => {
    if (archived) return true; // архіву якраз потрібні термінальні/старі записи — не фільтруємо
    const isRecent = new Date(r.DateTime || r.EWDateCreated) >= recentCutoff;
    return isRecent || !isTerminalState(r.StateName);
  });

  const ttns = rows.map((r) => r.IntDocNumber);
  const [linkedOrders, dismissed] = await Promise.all([
    prisma.order.findMany({ where: { businessId, ttn: { in: ttns } }, select: { ttn: true, id: true } }),
    prisma.npDismissedShipment.findMany({ where: { businessId, ttn: { in: ttns } }, select: { ttn: true } }),
  ]);
  const linkedByTtn = new Map(linkedOrders.map((o) => [o.ttn, o.id]));
  const dismissedTtns = new Set(dismissed.map((d) => d.ttn));

  const shipments = rows
    // Активний режим: лише те, чого нема серед замовлень у CRM і що не прибрали кнопкою
    // "✕" (інакше та сама посилка дублюється і тут, і у верхній таблиці "Замовлення").
    // Архівний режим: навпаки — тільки те, що прибрали (і так само не з CRM, бо ті архівуються
    // окремо через Order.archived, а не через npDismissedShipment).
    .filter((r) =>
      archived
        ? dismissedTtns.has(r.IntDocNumber) && !linkedByTtn.has(r.IntDocNumber)
        : !dismissedTtns.has(r.IntDocNumber) && !linkedByTtn.has(r.IntDocNumber)
    )
    .map((r) => ({
      ttn: r.IntDocNumber,
      description: r.Description || null,
      cityRecipient: r.CityRecipientDescription || null,
      recipientName: r.RecipientContactPerson || null,
      cost: Number(r.Cost) || 0,
      afterpaymentOnGoodsCost: r.AfterpaymentOnGoodsCost ? Number(r.AfterpaymentOnGoodsCost) : null,
      stateName: r.StateName || null,
      stateId: Number(r.StateId) || null,
      createdAt: r.EWDateCreated || r.DateTime || null,
      // Дата й час, коли одержувач фактично забрав посилку — NP заповнює це поле лише
      // після видачі, для решти статусів воно порожнє.
      receivedAt: r.RecipientDateTime || null,
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return { connected: true, shipments };
}

// Прибирає накладну зі списку "Посилки з кабінету" (не видаляє нічого в самій Новій
// Пошті — лише приховує в нашому UI, зазвичай коли вона вже отримана й далі не цікава).
async function dismissShipment(businessId, ttn) {
  await prisma.npDismissedShipment.upsert({
    where: { businessId_ttn: { businessId, ttn } },
    update: {},
    create: { businessId, ttn },
  });
}

// Повертає з архіву посилку кабінету НП, прибрану через dismissShipment.
async function restoreShipment(businessId, ttn) {
  await prisma.npDismissedShipment.deleteMany({ where: { businessId, ttn } });
}

// Обгортка над сирим викликом API Нової Пошти — кидає зрозумілу помилку, якщо success: false,
// щоб не розбирати data.errors в кожному місці окремо.
async function apiCall(apiKey, modelName, calledMethod, methodProperties = {}) {
  const { data } = await axios.post(
    NP_API_URL,
    { apiKey, modelName, calledMethod, methodProperties },
    { timeout: 20000 }
  );
  if (!data.success) {
    // data.errors не завжди масив рядків, як очікує документація НП — на деякі помилки
    // (напр. скасування вже неіснуючої ЕН) API повертає рядок, об'єкт чи навіть масив
    // об'єктів (кожен зі своїм полем message/description), і .join/String давали
    // незрозуміле "is not a function" чи "[object Object]" замість реальної причини.
    const toText = (v) => {
      if (v == null) return null;
      if (typeof v === "string") return v;
      if (typeof v === "object") return v.message || v.description || v.error || JSON.stringify(v);
      return String(v);
    };
    const rawList = Array.isArray(data.errors) ? data.errors : data.errors != null ? [data.errors] : [];
    const errors = rawList.map(toText).filter(Boolean);
    if (!errors.length) {
      console.error(`[novaposhta] ${modelName}.${calledMethod} success:false, сира відповідь:`, JSON.stringify(data));
    }
    throw new Error(errors.join("; ") || `Нова Пошта: помилка ${modelName}.${calledMethod}`);
  }
  return data.data;
}

// Пошук міста за назвою — для форми "Створити ТТН" (отримувач).
async function searchCities(apiKey, query) {
  if (!query) return [];
  const data = await apiCall(apiKey, "Address", "getCities", { FindByString: query, Limit: "10" });
  return data.map((c) => ({ ref: c.Ref, name: c.Description, area: c.AreaDescription }));
}

// Пошук відділень/поштоматів у місті — і для відправника (одноразове налаштування), і для
// отримувача. category: "Branch" (відділення) | "Postomat" (поштомат) — розділяємо на фронті.
// cityName — назва населеного пункту (не тільки CityRef), потрібна лише для запасного
// загальноукраїнського пошуку нижче, коли в самому місті відділень не знайшлось узагалі.
async function searchWarehouses(apiKey, cityRef, query, cityName) {
  if (!cityRef) return [];
  const fetchWarehouses = async (props, limit) => {
    const data = await apiCall(apiKey, "AddressGeneral", "getWarehouses", {
      ...props,
      Limit: String(limit),
    });
    return data.map((w) => ({
      ref: w.Ref,
      description: w.Description,
      number: w.Number,
      category: w.CategoryOfWarehouse,
      // Заповнено лише в результатах загальноукраїнського fallback-пошуку нижче (де відділення
      // фізично в ІНШОМУ місті) — щоб фронт міг підписати, де воно насправді знаходиться.
      cityDescription: w.CityDescription || null,
    }));
  };

  const results = await fetchWarehouses({ CityRef: cityRef, FindByString: query || "" }, 20);

  // НП шукає FindByString ПІДРЯДКОМ по Description — короткий числовий запит на кшталт "1"
  // не знайде відділення, чий Description узагалі не містить цифри "1" ніде (живий випадок:
  // партнерський "Пункт приймання-видачі: вул. Головна, 33б" — в тексті опису немає номера
  // "Відділення №N" зовсім, хоча в даних НП сам Number цього пункту дорівнює "1"). Тому для
  // числового запиту звіряємо не текст, а САМЕ ПОЛЕ Number — довантажуємо повний список цього
  // міста без фільтра й шукаємо точний збіг у ньому.
  //
  // try/catch тут критичний, не косметичний: цей другий запит до Нової Пошти йде одразу за
  // першим (за 20-хвилинну сесію тестування живого бага двічі впіймали "Too many requests" від
  // НП на такому здвоєному виклику) — без catch виняток тут валив ВЕСЬ пошук, а фронтенд
  // (searchNpWarehouses) ловить будь-яку помилку й тихо показує порожній список, невідмінний
  // від "відділень справді нема". Тепер тимчасовий збій НП лишає хоча б те, що вже знайшлось
  // по тексту, а не обнуляє все.
  if (query && /^\d+$/.test(query) && !results.some((w) => String(w.number) === query)) {
    try {
      const unfiltered = await fetchWarehouses({ CityRef: cityRef, FindByString: "" }, 500);
      const exact = unfiltered.find((w) => String(w.number) === query);
      if (exact) results.unshift(exact);
    } catch (e) {
      console.log(`[novaposhta] уточнення за точним номером "${query}" (CityRef=${cityRef}) не вдалось: ${e.message}`);
    }
  }

  // Малі населені пункти часто взагалі не мають ЖОДНОГО власного відділення в системі НП —
  // посилку туди приймає найближче більше місто, чиє відділення саме в описі перелічує, які
  // села воно обслуговує (напр. "Відділення №1: ... з обслуговуванням с. Молодія"). Якщо в
  // межах обраного міста не знайшлось узагалі нічого — пробуємо пошук БЕЗ прив'язки до міста,
  // за назвою самого населеного пункту (не за введеним номером — номер стосується іншого
  // міста й тут шукати його немає сенсу): якщо назва входить у перелік обслуговуваних сіл
  // якогось відділення, воно знайдеться. best-effort — якщо НП не дозволяє пошук без CityRef
  // або нічого не знайшлось, просто лишаємо порожній список, як і раніше.
  if (results.length === 0 && cityName && cityName.trim().length >= 2) {
    try {
      const nationwide = await fetchWarehouses({ FindByString: cityName.trim() }, 50);
      console.log(`[novaposhta] fallback-пошук по всій країні за cityName="${cityName.trim()}" -> ${nationwide.length} результатів`);
      if (nationwide.length) return nationwide;
    } catch (e) {
      console.log(`[novaposhta] fallback-пошук по всій країні за cityName="${cityName.trim()}" впав: ${e.message}`);
      // не критично — просто не показуємо fallback-варіанти
    }
  }

  return results;
}

// Пошук вулиць у місті — для адресної (кур'єрської) доставки. StreetRef звідси годиться саме
// для Address.save (на відміну від Address.searchSettlementStreets — той дає інший, несумісний
// SettlementStreetRef, перевірено живим запитом: Address.save з ним падає "Street doesn't exists").
async function searchStreets(apiKey, cityRef, query) {
  if (!cityRef || !query) return [];
  const data = await apiCall(apiKey, "Address", "getStreet", { CityRef: cityRef, FindByString: query, Limit: "10" });
  return data.map((s) => ({ ref: s.Ref, name: `${s.StreetsType} ${s.Description}` }));
}

// Дані реальної накладної за її номером — для автозаповнення суми/міста/отримувача, коли
// власник просто вписує вже існуючий ТТН у форму "Нове замовлення" замість створення нового
// через create_ttn. Повертає null, якщо накладну з таким номером не знайдено.
async function getShipmentInfo(apiKey, ttn) {
  if (!ttn) return null;
  const data = await apiCall(apiKey, "TrackingDocument", "getStatusDocuments", {
    Documents: [{ DocumentNumber: ttn, Phone: "" }],
  });
  const r = data?.[0];
  if (!r) return null;
  return {
    amount: Number(r.AfterpaymentOnGoodsCost) || Number(r.AnnouncedPrice) || null,
    cityRecipient: r.CityRecipient || null,
    recipientName: r.RecipientFullName || null,
    description: r.CargoDescriptionString || null,
  };
}

// Дані відправника (наш бізнес) — контрагент+контактна особа беруться напряму з апі-ключа,
// одноразово налаштоване відділення відправки зберігається в credentials (senderCityRef/
// senderWarehouseRef), бо саме по собі API не повертає "домашню" адресу відправника цього ключа.
async function getSenderInfo(integration) {
  const apiKey = integration.credentials?.apiKey;
  if (!apiKey) throw new Error("Нова Пошта не підключена");
  const { senderCityRef, senderWarehouseRef, senderCityName, senderWarehouseDescription } = integration.credentials || {};
  if (!senderCityRef || !senderWarehouseRef) {
    throw new Error("Спочатку вкажи відділення відправки в Інтеграціях → Нова Пошта");
  }

  const senders = await apiCall(apiKey, "Counterparty", "getCounterparties", { CounterpartyProperty: "Sender", Page: "1" });
  const sender = senders[0];
  if (!sender) throw new Error("Не вдалось визначити відправника за цим apiKey Нової Пошти");

  const contacts = await apiCall(apiKey, "Counterparty", "getCounterpartyContactPersons", { Ref: sender.Ref, Page: "1" });
  const contact = contacts[0];
  if (!contact) throw new Error("Не вдалось визначити контактну особу відправника");

  return {
    ref: sender.Ref,
    contactRef: contact.Ref,
    phone: contact.Phones,
    cityRef: senderCityRef,
    cityName: senderCityName,
    warehouseRef: senderWarehouseRef,
    warehouseDescription: senderWarehouseDescription,
  };
}

// Створює нову ЕН напряму через API — на відміну від ЕН, вибитої на відділенні, вона одразу
// "наша" для API і з'являється в "Посилках з кабінету" без жодної синхронізації.
// recipient: { firstName, lastName, phone, cityRef, warehouseRef } — відділення/поштомат
//         або { firstName, lastName, phone, cityRef, streetRef, buildingNumber, flat } — адресна
// shipment: { weight, cost, description, codAmount }
async function createInternetDocument(integration, recipient, shipment) {
  const apiKey = integration.credentials.apiKey;
  const sender = await getSenderInfo(integration);
  const isAddressDelivery = !recipient.warehouseRef && !!recipient.streetRef;

  const recipientCounterparty = await apiCall(apiKey, "Counterparty", "save", {
    CounterpartyType: "PrivatePerson",
    CounterpartyProperty: "Recipient",
    FirstName: recipient.firstName || "Клієнт",
    LastName: recipient.lastName || "",
    Phone: recipient.phone,
  });
  const recipientRef = recipientCounterparty[0].Ref;
  const recipientContactRef = recipientCounterparty[0].ContactPerson.data[0].Ref;

  // Адресна доставка: відділення отримувача нема — замість нього реєструємо конкретну адресу
  // (вулиця+будинок+квартира) на щойно створеного отримувача і використовуємо її Ref.
  const recipientAddressRef = isAddressDelivery
    ? (
        await apiCall(apiKey, "Address", "save", {
          CounterpartyRef: recipientRef,
          StreetRef: recipient.streetRef,
          BuildingNumber: recipient.buildingNumber,
          Flat: recipient.flat || "",
        })
      )[0].Ref
    : recipient.warehouseRef;

  // Поштомати (на відміну від звичайних відділень) вимагають OptionsSeat — габарити
  // посилки, інакше API падає з "OptionsSeat is empty" (перевірено живим запитом). Шлемо
  // консервативні "малі" габарити завжди (не лише для поштоматів) — для звичайного
  // відділення це поле просто зайве й ігнорується.
  const weightKg = shipment.weight || 0.5;
  const optionsSeat = [
    {
      volumetricVolume: "4000",
      volumetricWidth: "20",
      volumetricLength: "20",
      volumetricHeight: "10",
      weight: String(weightKg), // ті самі кг, що й у полі Weight вище — перевірено живим запитом: у грамах API читає це як кг і падає на ліміті "max allowed place Weight"
    },
  ];

  const doc = await apiCall(apiKey, "InternetDocument", "save", {
    PayerType: "Recipient",
    PaymentMethod: "Cash",
    CargoType: "Parcel",
    ServiceType: isAddressDelivery ? "WarehouseDoors" : "WarehouseWarehouse",
    SeatsAmount: "1",
    Weight: String(weightKg),
    OptionsSeat: optionsSeat,
    Description: shipment.description || "Товар",
    Cost: String(shipment.cost),
    // "shipment.codAmount ? ... : {}" тут раніше губило явний 0 (повна передоплата) — 0 falsy,
    // тож при повній передоплаті це поле НЕ йшло в НП взагалі, і Нова Пошта сама підставляла
    // AfterpaymentOnGoodsCost, вочевидь не 0 — а це, у свою чергу, на першій же синхронізації
    // (syncForIntegration) перезаписало б щойно збережений codAmount=0 неправильним ненульовим
    // значенням. Той самий клас бага, що вже фіксився в index.js/App.jsx для того ж поля.
    ...(shipment.codAmount != null ? { AfterpaymentOnGoodsCost: String(shipment.codAmount) } : {}),
    CitySender: sender.cityRef,
    Sender: sender.ref,
    SenderAddress: sender.warehouseRef,
    ContactSender: sender.contactRef,
    SendersPhone: sender.phone,
    CityRecipient: recipient.cityRef,
    Recipient: recipientRef,
    RecipientAddress: recipientAddressRef,
    ContactRecipient: recipientContactRef,
    RecipientsPhone: recipient.phone,
  });

  return { ttn: doc[0].IntDocNumber, ref: doc[0].Ref, cost: doc[0].CostOnSite };
}

// Реально скасовує ЕН на самій Новій Пошті (не просто ховає в нашому UI) — тільки для ЕН,
// створених напряму через createInternetDocument, бо для цього потрібен внутрішній Ref
// Нової Пошти (сам номер ЕН тут не підходить — перевірено живим запитом, delete по номеру
// падає "invalid DocumentRefs").
async function cancelInternetDocument(apiKey, npDocRef) {
  await apiCall(apiKey, "InternetDocument", "delete", { DocumentRefs: [npDocRef] });
}

// Скасовує реальну ЕН на Новій Пошті перед видаленням Order, якщо вона там є (order.ttn +
// npDocRef — тобто створена напряму через createInternetDocument, а не вибита на відділенні).
// Спільна для звичайного видалення замовлення (orders.js) і Jarvis (delete_order), щоб не
// дублювати логіку.
//
// Найкраще зусилля (best-effort), НЕ блокує видалення: API Нової Пошти повертає помилки
// "документ не знайдено" у стількох різних формулюваннях і навіть мовах (перевірено на
// практиці — від "не знайдено" до сирого англ. "No document changed DeletionMark"/"Error
// getting payment info"), що надійно розпізнати їх усі регулярками нереально. Раніше
// нерозпізнана помилка блокувала видалення замовлення НАЗАВЖДИ без жодного виходу для
// власника. Тепер: спроба скасувати — best-effort, будь-яка невдача лише логується на
// сервері, а видалення замовлення в CRM все одно відбувається, бо власник явно попросив.
async function cancelOrderShipment(businessId, order) {
  if (!order.ttn || !order.npDocRef) return;
  const integration = await prisma.integration.findFirst({ where: { businessId, type: "novaposhta", connected: true } });
  if (!integration?.credentials?.apiKey) return;
  try {
    await cancelInternetDocument(integration.credentials.apiKey, order.npDocRef);
  } catch (err) {
    console.warn(`[novaposhta] Не вдалось скасувати ЕН ${order.ttn} (${order.npDocRef}), видаляємо замовлення все одно: ${err.message}`);
  }
}

// Тег чату одразу переходить у "Оформлено" (клієнт) чи "Не відправлено" (партнер), щойно
// з'явилась накладна (ttn) — раніше це покладалось на власника (тегувати вручну) або на
// syncForIntegration, де це насправді недосяжна гілка: order.status уже "new" до створення
// ТТН і лишається "new" одразу після (StatusCode 1 — "створено, ще не здано перевізнику"),
// тож diff newStatus !== order.status там ніколи не спрацьовує для цього переходу.
async function tagChatOrdered(chatId) {
  if (!chatId) return;
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { category: true, tag: true } });
  if (!chat) return;
  // Партнер: те саме "ніколи не відкочувати" правило, що й у syncForIntegration — цей дропер
  // міг уже мати іншу, старішу накладну на просунутішій стадії (напр. "Очікує виплати"), і
  // щойно створена ТУТ нова накладна не повинна тихо скидати тег назад у "Не відправлено",
  // ховаючи прострочену виплату за попереднім замовленням.
  // mostAdvancedPartnerTag приймає ОДИН масив тегів (не (a, b)) — виклик з двома окремими
  // аргументами передавав chat.tag (рядок або null) як impliedTags, і .filter(Boolean) всередині
  // валив 500-ку на будь-якому створенні ТТН для дроп-чату (impliedTags.filter is not a
  // function), щойно тег чату вже був не null. Живий випадок: власник створював ТТН для
  // партнерського чату з уже виставленим тегом — "Внутрішня помилка сервера" на сабміті.
  const nextTag = chat.category === "partner" ? mostAdvancedPartnerTag([chat.tag, "Не відправлено"]) : "Оформлено";
  if (nextTag && chat.tag !== nextTag) {
    await prisma.chat.update({ where: { id: chatId }, data: { tag: nextTag, aiNote: null, aiMismatch: false } });
  }
}

module.exports = {
  syncNovaPoshtaStatuses,
  mapStatus,
  tagChatOrdered,
  extractRedeliverySum,
  extractCodAmount,
  listShipments,
  dismissShipment,
  restoreShipment,
  searchCities,
  searchWarehouses,
  searchStreets,
  getShipmentInfo,
  createInternetDocument,
  cancelInternetDocument,
  cancelOrderShipment,
  PARTNER_TAG_BY_STATUS,
  partnerTagForStatus,
  CLIENT_TAG_BY_STATUS,
  PARTNER_TAG_RANK,
};
