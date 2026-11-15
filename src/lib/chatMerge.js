const prisma = require("./prisma");

// Переносить усі повідомлення й замовлення з source в target, зберігає телефон,
// referral-атрибуцію (перший дотик — не перезаписуємо, якщо в target уже є) і
// найновіше останнє повідомлення, видаляє source. Спільна логіка для ручного
// об'єднання (POST /api/chats/:id/merge) і автоматичного злиття за номером телефону/юзернеймом.
async function mergeChats(source, target) {
  const mergedIsNewer = source.lastMessageAt && (!target.lastMessageAt || source.lastMessageAt > target.lastMessageAt);

  const result = await prisma.$transaction([
    prisma.message.updateMany({ where: { chatId: source.id }, data: { chatId: target.id } }),
    prisma.order.updateMany({ where: { chatId: source.id }, data: { chatId: target.id } }),
    prisma.chat.update({
      where: { id: target.id },
      data: {
        phone: target.phone || source.phone || null,
        igUsername: target.igUsername || source.igUsername || null,
        // Живий баг 2026-09-07: referralAdId/Ref (перший дотик до реклами, для
        // AdsAI-атрибуції) раніше взагалі не переносились — губились назавжди в момент
        // видалення source-рядка. Тепер "перший непорожній виграє" — той самий принцип,
        // що вже був у phone/igUsername. savedRecipient свідомо НЕ чіпаємо тут — та сама
        // обережність, що й у aiInsights.js (див. коментар там про cross-client leak,
        // 2026-08-26): нехай лишається лише власним полем target, без перенесення.
        referralAdId: target.referralAdId ?? source.referralAdId ?? null,
        referralRef: target.referralRef ?? source.referralRef ?? null,
        ...(mergedIsNewer ? { lastMessage: source.lastMessage, lastMessageAt: source.lastMessageAt } : {}),
      },
    }),
    prisma.chat.delete({ where: { id: source.id } }),
  ]);

  return result[2];
}

// Спільна логіка для будь-якого детермінованого ключа ідентичності клієнта (телефон,
// IG-юзернейм): якщо інший чат цього ж бізнесу вже має те саме значення поля — об'єднує
// їх автоматично, без підтвердження власника.
//
// Живий баг знайдено 2026-09-07 (скарга власника: "чати пропадають — читаю щойно
// прийшле, і воно геть зникає; деякі приходять як голі цифри замість ніка"). Раніше
// вцілілим ЗАВЖДИ лишався СТАРШИЙ чат (за createdAt), а `chatId` (той, що щойно отримав
// повідомлення в ЦЬОМУ ж запиті — instagram.js/telegram.js/website.js/orders.js) —
// видалявся, якщо виявлявся новішим. Meta інколи видає одному Instagram-акаунту РІЗНИЙ
// IGSID між повідомленнями (див. коментар у autoMergeByUsername нижче) — новий IGSID
// заводить НОВИЙ чат (name — поки що голі цифри зовнішнього ID, до резолву юзернейму),
// власник встигає його відкрити й прочитати, а за мілісекунди той самий запит-обробник
// зливає його в старий чат і ВИДАЛЯЄ рядок, який власник щойно дивиться — звідси й
// "прочитав, і воно зникло". Другий, тихіший наслідок цього самого бага: instagram.js
// одразу ПІСЛЯ autoMergeByUsername викликає runAutopilotForIncomingMessage(chat.id) і
// forwardIncomingMessageToOwnerTelegram зі СТАРИМ (уже видаленим) chat.id — обидва тихо
// падали (chat not found), проковтнуті .catch(console.error) — автопілот і сповіщення в
// Telegram просто не спрацьовували на повідомлення, що потрапили під це злиття.
//
// Фікс: вцілілим тепер ЗАВЖДИ лишається `current` (chatId, переданий викликачем) —
// саме той чат, з яким продовжує працювати решта поточного запиту-обробника. "duplicate"
// (інший, раніше знайдений чат з тим самим телефоном/юзернеймом) зливається В нього й
// видаляється. referral-атрибуція (mergeChats вище) переноситься окремо, тож "перший
// дотик" не губиться навіть якщо фізично вцілілий рядок — новіший.
async function autoMergeByField(businessId, chatId, field, value) {
  if (!value) return null;

  const duplicate = await prisma.chat.findFirst({
    where: { businessId, [field]: value, id: { not: chatId } },
  });
  if (!duplicate) return null;

  const current = await prisma.chat.findUnique({ where: { id: chatId } });
  if (!current) return null;

  const merged = await mergeChats(duplicate, current);
  console.log(
    `[chatMerge] Автозлиття за ${field}=${value}: чат ${duplicate.id} (${duplicate.name}) об'єднано з ${current.id} (${current.name})`
  );
  return merged;
}

// Номер телефону — надійний ідентифікатор клієнта: Instagram і Telegram інколи видають
// одній людині різні технічні ID чату, а телефон не переплутаєш. Викликається щоразу,
// коли в чату з'являється телефон (замовлення, Telegram-контакт).
async function autoMergeByPhone(businessId, chatId, phone) {
  return autoMergeByField(businessId, chatId, "phone", phone);
}

// IG-юзернейм — той самий принцип, але для Instagram-чатів ще ДО оформлення замовлення
// (коли телефону ще нема): Meta інколи видає одному акаунту різні IGSID, але юзернейм
// підтягується напряму з Graph API і не залежить від цього.
async function autoMergeByUsername(businessId, chatId, username) {
  return autoMergeByField(businessId, chatId, "igUsername", username);
}

module.exports = { mergeChats, autoMergeByPhone, autoMergeByUsername };
