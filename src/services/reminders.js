const prisma = require("../lib/prisma");
const { createNotification } = require("../lib/notifications");
const { sendOwnerTelegramAlert } = require("../lib/notifyImportant");

// Нагадування по нотатках (Note.remindAt) — окрема функція від самих нотаток: власник (сам
// вручну через "Нотатки", або попросивши Jarvis create_note з remindAt) ставить конкретний
// момент, коли CRM має нагадати. Викликається за розкладом (cron, index.js) щохвилини —
// нагадування за задумом точкові ("нагадай о 9:00"), тож 15-хвилинний крок, як в інших
// синхронізацій цього файлу, був би завеликим запізненням.
async function checkDueReminders() {
  const due = await prisma.note.findMany({
    where: { remindAt: { lte: new Date() }, remindedAt: null },
    include: { business: { select: { id: true, ownerTelegramChatId: true } } },
  });
  if (due.length === 0) return { sent: 0 };

  let sent = 0;
  for (const note of due) {
    // Ставимо remindedAt ДО спроби відправки (умовно — лише якщо він досі null), щоб той
    // самий рядок не підхопив паралельний тик крону і не надіслав нагадування вдруге.
    const claimed = await prisma.note.updateMany({
      where: { id: note.id, remindedAt: null },
      data: { remindedAt: new Date() },
    });
    if (claimed.count === 0) continue; // хтось інший (інший тик) уже забрав це нагадування

    const title = `⏰ ${note.title || "Нагадування"}`;
    try {
      // Власник обирає ОДИН канал (routes/notes.js validateRemindVia гарантує, що "telegram"
      // тут можливий лише коли Telegram реально підключений) — на відміну від notifyImportant,
      // де дзвіночок і Telegram дублюються завжди, тут це свідомий вибір власника саме для
      // ЦІЄЇ нотатки, тож шлемо лише туди, куди він просив.
      if (note.remindVia === "telegram" && note.business?.ownerTelegramChatId) {
        await sendOwnerTelegramAlert(note.businessId, note.business.ownerTelegramChatId, `${title}\n${note.text}`);
      } else {
        // "crm", або "telegram" обраний раніше, але Telegram відʼєднано вже ПІСЛЯ того, як
        // нагадування поставили — не губимо його мовчки, падаємо назад на дзвіночок.
        await createNotification(note.businessId, {
          type: "note_reminder",
          title,
          body: note.text,
          meta: { noteId: note.id },
        });
      }
      sent += 1;
    } catch (err) {
      console.warn(`[reminders] не вдалось надіслати нагадування (нотатка ${note.id}):`, err.message);
    }
  }
  return { sent };
}

module.exports = { checkDueReminders };
