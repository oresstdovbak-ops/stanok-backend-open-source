const prisma = require("./prisma");

// Спільна перевірка каналу нагадування нотатки (Note.remindVia) — використовується і з
// routes/notes.js (ручне керування нотатками з UI), і з services/jarvis.js (create_note тул),
// щоб обидва шляхи гарантували одне й те саме правило: "telegram" можна обрати лише коли
// Telegram-інтеграція реально підключена, інакше нагадування нікуди не долетить і мовчки
// "зникне". findFirst (не findUnique) свідомо, щоб не залежати від точної назви складеного
// унікального ключа Integration, яка могла змінитись окремою міграцією.
async function validateRemindVia(businessId, remindVia) {
  if (remindVia !== "crm" && remindVia !== "telegram") {
    return "remindVia має бути \"crm\" або \"telegram\"";
  }
  if (remindVia === "telegram") {
    const integration = await prisma.integration.findFirst({ where: { businessId, type: "telegram", connected: true } });
    if (!integration) return "Telegram не підключено — обери канал «CRM» або спершу підключи Telegram в Інтеграціях";
  }
  return null;
}

module.exports = { validateRemindVia };
