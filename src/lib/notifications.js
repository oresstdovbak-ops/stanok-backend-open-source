const prisma = require("./prisma");

// Спільний хелпер для дзвіночка сповіщень у сайдбарі — будь-яка фіча (зміна ціни на Ринку,
// нове замовлення від AI-автопілота тощо) просто викликає це замість прямого prisma.notification.create,
// щоб форма запису лишалась однаковою скрізь.
async function createNotification(businessId, { type, title, body, meta }) {
  return prisma.notification.create({
    data: { businessId, type, title, body: body || null, meta: meta ?? undefined },
  });
}

module.exports = { createNotification };
