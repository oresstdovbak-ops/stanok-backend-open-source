// Усі фонові задачі за розкладом (cron). Модуль підключається з index.js заради побічного ефекту.
const cron = require("node-cron");
const { writeAllLocalReports } = require("../services/reportExport");
const { writeAllGoogleSheetsReports } = require("../services/googleSheets");
const { writeAllLocalLeadsReports } = require("../services/leadsReport");
const { writeAllGoogleSheetsLeadsReports } = require("../services/googleSheets");
const instagramWebhook = require("../webhooks/instagram");
const { backfillUsernames } = instagramWebhook;
const { syncNovaPoshtaStatuses } = require("../services/novaposhta");
const { runAutoPush } = require("../services/stockPush");
const { checkPartnerPayouts, backfillProductCorrectionsFromHistory } = require("../services/aiInsights");
const { syncPromOrders } = require("../services/prom");
const { syncRozetkaOrders } = require("../services/rozetka");
const { syncKastaOrders } = require("../services/kasta");
const { importPromChatMessages } = require("../services/promChat");
const { importOlxMessages } = require("../services/olx");
const { runNudgeSweep } = require("../services/aiNudge");
const { checkDueReminders } = require("../services/reminders");
const { checkWinbackReminders } = require("../services/winback");
const { evaluateSignupRisk, findRecheckCandidateIds } = require("../lib/signupRisk");
const { chargeWalletCard } = require("../lib/monobank");
const prismaClient = require("../lib/prisma");

// День/ніч для часто-опитувальних крон-задач нижче. Neon (безкоштовний тариф) рахує ЧАС, поки
// база не спить, а не кількість запитів, і засинає лише після ~5 хв тиші — тож опитування
// щохвилини/2 хв тримало її прокинутою цілодобово (~6 CU-год/добу проти ліміту ~3,3).
// Вдень (DAY_START_HOUR–DAY_END_HOUR за Києвом) задачі йдуть з тією самою частотою, що й раніше
// (база й так прокинута — це нічого не коштує); вночі — лише раз на годину (хвилина :00),
// щоб усі задачі будили базу ОДНИМ пробудженням, а не кожна окремо.
const DAY_START_HOUR = Number(process.env.DAY_START_HOUR ?? 9);
const DAY_END_HOUR = Number(process.env.DAY_END_HOUR ?? 18);
const NIGHT_STEP_HOURS = Number(process.env.NIGHT_STEP_HOURS ?? 1);
const kyivClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Kyiv",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});
function shouldPoll(dayStepMin) {
  const parts = kyivClock.formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);
  const isDay = hour >= DAY_START_HOUR && hour < DAY_END_HOUR;
  if (isDay) return minute % dayStepMin === 0;
  return minute === 0 && hour % NIGHT_STEP_HOURS === 0;
}

// Нагадування по нотатках (Note.remindAt) — щохвилини, точковіше за решту крон-задач тут:
// власник ставить конкретний час ("нагадай о 9:00"), 15-хвилинний крок дав би запізнення.
// Вночі — лише щогодини (див. shouldPoll вище).
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(1)) return;
  try {
    const result = await checkDueReminders();
    if (result.sent > 0) console.log("Note reminders sent:", result);
  } catch (err) {
    console.error("Note reminders check failed:", err.message);
  }
});

// Win-back нагадування неактивним клієнтам CRM (services/winback.js) — раз/добу зранку
// (09:00 серверного часу), денної точності достатньо — на відміну від нагадувань по
// нотатках вище, тут нема конкретної хвилини, яку ставив власник.
cron.schedule("0 9 * * *", async () => {
  try {
    const result = await checkWinbackReminders();
    if (result.sent > 0 || result.flagged > 0) console.log("Winback reminders:", result);
  } catch (err) {
    console.error("Winback reminders check failed:", err.message);
  }
});

// Автоматична синхронізація статусів Нової Пошти кожні 15 хвилин
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(15)) return;
  try {
    const result = await syncNovaPoshtaStatuses();
    console.log("Nova Poshta sync:", result);
  } catch (err) {
    console.error("Nova Poshta sync failed:", err.message);
  }
});

// Автопуш складу на платформи (services/stockPush.js) — лише для бізнесів, де власник його
// ввімкнув (Business.stockAutoPush), і лише товари, чий склад змінився з останнього пуша.
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(5)) return;
  try {
    const businesses = await prismaClient.business.findMany({
      where: { stockAutoPush: true },
      select: { id: true, stockAutoPush: true, stockAutoPushPlatforms: true },
    });
    for (const business of businesses) {
      try {
        const result = await runAutoPush(business);
        if (result?.pushedProducts) console.log(`Stock auto-push ${business.id}:`, result.pushedProducts);
      } catch (err) {
        console.error(`Stock auto-push failed for ${business.id}:`, err.message);
      }
    }
  } catch (err) {
    console.error("Stock auto-push sweep failed:", err.message);
  }
});

// Перерахунок антифрод-прапорців (lib/signupRisk.js) для ще неоплачених свіжих бізнесів —
// раз на 30 хв, а не за кожним підключенням товару/інтеграції (routes/products.js,
// routes/integrations.js лишаються без змін). Ловить сигнали, яких не було на момент
// реєстрації (товари завела пізніше, підключила інтеграцію) з невеликою затримкою — прийнятно
// для ручної перевірки на /platform-admin, не для гейту в реальному часі.
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(30)) return;
  try {
    const ids = await findRecheckCandidateIds();
    for (const id of ids) {
      await evaluateSignupRisk(id).catch((err) => console.error(`signupRisk recheck ${id} failed:`, err.message));
    }
  } catch (err) {
    console.error("signupRisk recheck sweep failed:", err.message);
  }
});

// Щомісячне повторне списання підписки (монобанк-еквайринг НЕ робить це сам — з'ясовано живою
// перевіркою 2026-09-06, lib/monobank.js) — раз на 6 годин перевіряємо, у кого підійшов
// subscriptionRenewsAt, і самі просимо монобанк списати зі збереженої картки (той самий вебхук
// webhooks/monobank.js підтвердить результат — тут лише ІНІЦІЮЄМО спробу, нічого не пишемо
// в БД синхронно).
cron.schedule("0 */6 * * *", async () => {
  try {
    const due = await prismaClient.business.findMany({
      where: {
        subscriptionActive: true,
        subscriptionRenewsAt: { lte: new Date() },
        monobankCardToken: { not: null },
      },
      select: { id: true, monobankCardToken: true },
    });
    for (const business of due) {
      try {
        await chargeWalletCard({
          cardToken: business.monobankCardToken,
          amountUah: Number(process.env.SUBSCRIPTION_PRICE_UAH) || 299,
          webHookUrl: `${process.env.BACKEND_URL || "http://localhost:4000"}/webhooks/monobank/invoice`,
        });
      } catch (err) {
        console.error(`monobank renewal charge failed for business ${business.id}:`, err.message);
      }
    }
    if (due.length > 0) console.log(`Monobank renewal sweep: ${due.length} businesses charged`);
  } catch (err) {
    console.error("monobank renewal sweep failed:", err.message);
  }
});

// Донавчання визначення товару з чату на ВСІЙ минулій історії замовлень (aiInsights.js/
// backfillProductCorrectionsFromHistory) — раз на старті (щоб не чекати до ночі на перше
// підключення) і потім раз на годину невеликими партіями (ідемпотентно, тож не страшно
// перетинатись зі свіжими замовленнями, які вже й так пишуться напряму через
// POST /api/chats/:id/confirm-product одразу при створенні ТТН).
async function runProductCorrectionBackfill() {
  try {
    const result = await backfillProductCorrectionsFromHistory();
    if (result.created > 0) console.log("Product correction backfill:", result);
  } catch (err) {
    console.error("Product correction backfill failed:", err.message);
  }
}
runProductCorrectionBackfill();
cron.schedule("0 * * * *", runProductCorrectionBackfill);

// Автоматична перевірка виплат дроперам раз на годину — рідше за трекінг Нової Пошти вище,
// бо це реальні AI-виклики (платні), а не просто опитування API, і підтвердження виплати в
// чаті не настільки термінове, як фізичний рух посилки.
cron.schedule("0 * * * *", async () => {
  try {
    const result = await checkPartnerPayouts();
    if (result.paidOut > 0) console.log("Partner payout check:", result);
  } catch (err) {
    console.error("Partner payout check failed:", err.message);
  }
});

// Автоматичний імпорт нових замовлень з Prom кожні 2 хвилини (той самий інтервал і той самий
// overlap-guard, що вже є нижче для OLX/Prom-чату) — для всіх бізнесів одразу (без
// businessId). Було */15 (власник 2026-09-15: "має бути автоматично кожні там пару хв" —
// кнопка "Синхронізувати з Prom" тепер лише пушить склад, routes/products.js POST
// /sync-stock, більше не підтягує замовлення й повідомлення вручну, тож без цього
// прискорення власник чекав би на нове замовлення до 15 хв замість пари).
let isPromOrdersSyncRunning = false;
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(2)) return;
  if (isPromOrdersSyncRunning) return;
  isPromOrdersSyncRunning = true;
  try {
    const result = await syncPromOrders();
    if (result.imported > 0) console.log("Prom orders sync:", result);
  } catch (err) {
    console.error("Prom orders sync failed:", err.message);
  } finally {
    isPromOrdersSyncRunning = false;
  }
});

// Той самий автоматичний імпорт замовлень (з підтягуванням ТТН, services/rozetka.js), що й
// вище для Prom, — Rozetka теж повертає номер ЕН прямо в даних замовлення (поле "ttn"), тепер
// не лишається невикористаним.
let isRozetkaOrdersSyncRunning = false;
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(2)) return;
  if (isRozetkaOrdersSyncRunning) return;
  isRozetkaOrdersSyncRunning = true;
  try {
    const result = await syncRozetkaOrders();
    if (result.imported > 0 || result.ttnBackfilled > 0) console.log("Rozetka orders sync:", result);
  } catch (err) {
    console.error("Rozetka orders sync failed:", err.message);
  } finally {
    isRozetkaOrdersSyncRunning = false;
  }
});

// Той самий автоматичний імпорт замовлень (services/kasta.js importOrdersFromKasta), що й вище
// для Prom/Rozetka — Kasta так само повертає номер ЕН у delivery_properties.declaration_number.
let isKastaOrdersSyncRunning = false;
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(2)) return;
  if (isKastaOrdersSyncRunning) return;
  isKastaOrdersSyncRunning = true;
  try {
    const result = await syncKastaOrders();
    if (result.imported > 0 || result.ttnBackfilled > 0) console.log("Kasta orders sync:", result);
  } catch (err) {
    console.error("Kasta orders sync failed:", err.message);
  } finally {
    isKastaOrdersSyncRunning = false;
  }
});

// Автоматичний імпорт нових повідомлень з тредів OLX кожні 2 хвилини — OLX не має вебхуків
// (лише REST на витягування), тож єдиний спосіб дізнатись про нове повідомлення — опитування.
// Було */15 — клієнт міг чекати відповіді до 15+ хв (а одного разу й до години, схоже через
// збіг повільного прогону з наступним тіком); isOlxSyncRunning — щоб наступний тік не стартував
// поверх ще не завершеного попереднього при короткому 2-хвилинному кроці.
let isOlxSyncRunning = false;
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(2)) return;
  if (isOlxSyncRunning) return;
  isOlxSyncRunning = true;
  try {
    const result = await importOlxMessages();
    if (result.importedMessages > 0) console.log("OLX messages sync:", result);
  } catch (err) {
    console.error("OLX messages sync failed:", err.message);
  } finally {
    isOlxSyncRunning = false;
  }
});

// Автоматичний імпорт нових повідомлень з чату Prom кожні 2 хвилини — Prom-чат теж без
// вебхука (services/promChat.js), лише REST-опитування /chat/messages_history. Той самий
// привід пришвидшення й overlap-guard, що й в OLX-синку вище.
let isPromChatSyncRunning = false;
cron.schedule("* * * * *", async () => {
  if (!shouldPoll(2)) return;
  if (isPromChatSyncRunning) return;
  isPromChatSyncRunning = true;
  try {
    const result = await importPromChatMessages();
    if (result.importedMessages > 0) console.log("Prom chat sync:", result);
  } catch (err) {
    console.error("Prom chat sync failed:", err.message);
  } finally {
    isPromChatSyncRunning = false;
  }
});

// Добиває резолв юзернеймів для Instagram-чатів, які мовчать із моменту підключення
// (нове повідомлення резолвить юзернейм одразу — це саме для "старих тихих" чатів).
// Раз при старті сервера + раз на 15 хв, щоб не чекати ручного втручання.
async function runUsernameBackfill() {
  try {
    const result = await backfillUsernames();
    if (result.resolved > 0 || result.removed > 0) console.log("IG username backfill:", result);
  } catch (err) {
    console.error("IG username backfill failed:", err.message);
  }
}
runUsernameBackfill();
cron.schedule("* * * * *", () => {
  if (shouldPoll(15)) runUsernameBackfill();
});

// Автоматизація → м'які AI-нагадування завислим лідам (Business.aiNudgeEnabled, вимкнено за
// замовчуванням). Раз на 6 годин навмисно, а не частіше — це "гентл", а не постійне
// бомбардування; лід так чи інакше має право на цілий день тиші після нагадування.
cron.schedule("0 */6 * * *", async () => {
  try {
    const result = await runNudgeSweep();
    if (result.totalSent > 0) console.log("AI nudge sweep:", result);
  } catch (err) {
    console.error("AI nudge sweep failed:", err.message);
  }
});

// Раз на добу перезаписує локальний .xlsx-звіт для бізнесів з увімкненим autoReportMode
// "local" — регенерує ввесь файл наново (не дописує), тож він завжди відображає повну
// й актуальну історію без ризику дублів при збоях.
cron.schedule("0 3 * * *", async () => {
  try {
    const result = await writeAllLocalReports();
    if (result.written > 0) console.log("Auto-report local write:", result);
  } catch (err) {
    console.error("Auto-report local write failed:", err.message);
  }
});

// Те саме, але в Google Sheets — для бізнесів з autoReportMode "sheets" (обов'язково вже
// підключеним через OAuth, див. routes/integrations.js google/callback).
cron.schedule("0 3 * * *", async () => {
  try {
    const result = await writeAllGoogleSheetsReports();
    if (result.written > 0) console.log("Auto-report Google Sheets write:", result);
  } catch (err) {
    console.error("Auto-report Google Sheets write failed:", err.message);
  }
});

// Автозвіт по ЛІДАХ (скільки написали/купили по платформах) — локальний .xlsx щоночі,
// для бізнесів з leadsReportEnabled && leadsReportMode "local". AI-аналіз покупок
// виконується всередині, тож цей прогон може бути повільнішим за фінзвіт.
cron.schedule("0 3 * * *", async () => {
  try {
    const result = await writeAllLocalLeadsReports();
    if (result.written > 0) console.log("Leads report local write:", result);
  } catch (err) {
    console.error("Leads report local write failed:", err.message);
  }
});

// Те саме для Google Sheets (лист "Ліди" у тій самій таблиці).
cron.schedule("0 3 * * *", async () => {
  try {
    const result = await writeAllGoogleSheetsLeadsReports();
    if (result.written > 0) console.log("Leads report Google Sheets write:", result);
  } catch (err) {
    console.error("Leads report Google Sheets write failed:", err.message);
  }
});

// Прибирає покинуті гостьові бізнеси (routes/auth.js POST /guest, реклама CRM 2026-09-13) —
// той, хто зайшов з реклами й нічого так і не "закріпив" реєстрацією (POST
// /complete-registration), інакше назавжди лишався б порожнім рядком у БД. 14 днів — з запасом
// проти "повернувся через тиждень доробити" (той самий localStorage-токен на тому ж пристрої
// й далі відкриває саме цей бізнес). onDelete: Cascade в schema.prisma сам чистить усі
// пов'язані товари/чати/замовлення цього businessId.
cron.schedule("0 4 * * *", async () => {
  try {
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const result = await prismaClient.business.deleteMany({
      where: { isGuest: true, createdAt: { lt: cutoff } },
    });
    if (result.count > 0) console.log("Abandoned guest businesses cleanup:", result.count);
  } catch (err) {
    console.error("Guest businesses cleanup failed:", err.message);
  }
});
