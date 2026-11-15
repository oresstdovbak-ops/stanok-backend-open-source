const prisma = require("../lib/prisma");
const { sendWinbackEmail, winbackTelegramText } = require("./email");
const { sendMessage: sendPlatformBotMessage } = require("../lib/platformAuthBot");
const { sendOwnerTelegramAlert } = require("../lib/notifyImportant");

// Win-back нагадування неактивним клієнтам CRM (не по кожному сервісу/інтеграції окремо —
// немає трекінгу "останній раз заходив у конкретну Instagram/Telegram/Prom-інтеграцію",
// тільки загальне Business.lastLoginAt, як і на /platform-admin в GET /stats). Пороги —
// кількість днів без заходу в саму CRM. Легко підкрутити тут, більше нічого міняти не треба.
// Стадії зростаючі й ідуть по порядку — checkWinbackReminders() бере "найвищий поріг, який
// уже пройдено" і шле лише коли він БІЛЬШИЙ за Business.winbackStage (тобто саме цю стадію
// цього циклу неактивності ще не надсилали).
const STAGES = [
  { stage: 1, days: 7 }, // м'яке нагадування: "ще тут, каталог/чати на місці"
  { stage: 2, days: 14 }, // прямо питаємо "усе гаразд?", м'яко пропонуємо дзвінок
  { stage: 3, days: 30 }, // пряма пропозиція особистого дзвінка від засновника
];
const MIN_DAYS = STAGES[0].days;

function highestStageFor(daysInactive) {
  let result = 0;
  for (const s of STAGES) {
    if (daysInactive >= s.days) result = s.stage;
  }
  return result;
}

// Одна перевірка (крон, index.js) — раз/добу, точність до дня достатня, на відміну від
// нагадувань по нотатках (reminders.js), де власник сам ставить конкретну хвилину.
async function checkWinbackReminders() {
  const businesses = await prisma.business.findMany({
    // isTest виключено — те саме правило, що й у GET /platform-admin/stats: власні тестові
    // реєстрації розробника не повинні отримувати "де ти був" листи.
    where: { isTest: false },
    select: {
      id: true,
      name: true,
      email: true,
      telegramChatId: true,
      ownerTelegramChatId: true,
      lastLoginAt: true,
      createdAt: true,
      winbackStage: true,
    },
  });

  const now = Date.now();
  let sent = 0;
  let flagged = 0;
  let reset = 0;

  for (const b of businesses) {
    // Якщо ще ЖОДНОГО разу не заходив — відлік від дати реєстрації (це теж "неактивність",
    // навіть сильніша: не просто забув зайти, а взагалі не повернувся після реєстрації).
    const reference = b.lastLoginAt || b.createdAt;
    const daysInactive = Math.floor((now - reference.getTime()) / 86400000);

    if (daysInactive < MIN_DAYS) {
      // Заходив нещодавно — якщо на ньому висіла стадія з минулого циклу неактивності,
      // скидаємо, щоб наступного разу цикл знову почався з м'якого нагадування (стадія 1),
      // а не одразу з "давай на дзвінок". Так само закриваємо будь-яку відкриту "зателефонуй
      // сам" позначку — клієнт сам повернувся, дзвонити вже не треба.
      if (b.winbackStage !== 0) {
        await prisma.business.update({ where: { id: b.id }, data: { winbackStage: 0 } });
        await prisma.winbackFlag.updateMany({
          where: { businessId: b.id, resolvedAt: null },
          data: { resolvedAt: new Date() },
        });
        reset += 1;
      }
      continue;
    }

    const targetStage = highestStageFor(daysInactive);
    if (targetStage <= b.winbackStage) continue; // цю стадію вже надсилали цього циклу

    // Telegram — лише туди, куди клієнт уже сам дав дозвіл писати: telegramChatId
    // (підтвердив Start у боті платформи при реєстрації/у Налаштуваннях) або
    // ownerTelegramChatId (підтвердив командою "/сповіщення" власному підключеному боту).
    // Жодного "пошуку акаунту за номером телефону" — Telegram/Viber цього не дозволяють
    // ботам без того, щоб отримувач сам написав першим.
    const hasEmail = Boolean(b.email);
    const hasTelegram = Boolean(b.telegramChatId || b.ownerTelegramChatId);

    try {
      if (hasEmail) {
        await sendWinbackEmail(b.email, targetStage, b.name).catch((err) =>
          console.warn(`[winback] email не надіслано (бізнес ${b.id}):`, err.message)
        );
      }
      if (hasTelegram) {
        const text = winbackTelegramText(targetStage, b.name);
        if (b.telegramChatId) {
          await sendPlatformBotMessage(b.telegramChatId, text).catch((err) =>
            console.warn(`[winback] telegram (бот платформи) не надіслано (бізнес ${b.id}):`, err.message)
          );
        } else {
          await sendOwnerTelegramAlert(b.id, b.ownerTelegramChatId, text).catch((err) =>
            console.warn(`[winback] telegram (власний бот) не надіслано (бізнес ${b.id}):`, err.message)
          );
        }
      }

      if (hasEmail || hasTelegram) {
        sent += 1;
      } else {
        // Немає жодного каналу для автоматики (лише телефон) — не спамимо "в нікуди", а
        // лишаємо власнику платформи завдання "зателефонуй сам". Один відкритий запис на
        // бізнес: якщо вже висить незакритий — просто оновлюємо стадію/дні, а не плодимо дублі.
        const openFlag = await prisma.winbackFlag.findFirst({ where: { businessId: b.id, resolvedAt: null } });
        if (openFlag) {
          await prisma.winbackFlag.update({ where: { id: openFlag.id }, data: { stage: targetStage, daysInactive } });
        } else {
          await prisma.winbackFlag.create({ data: { businessId: b.id, stage: targetStage, daysInactive } });
        }
        flagged += 1;
      }

      await prisma.business.update({
        where: { id: b.id },
        data: { winbackStage: targetStage, winbackLastSentAt: new Date() },
      });
    } catch (err) {
      console.warn(`[winback] обробка бізнесу ${b.id} провалилась:`, err.message);
    }
  }

  return { sent, flagged, reset };
}

module.exports = { checkWinbackReminders };
