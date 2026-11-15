const prisma = require("./prisma");

// Пише запис у журнал дій лише коли Business.activityLogEnabled увімкнено — за замовчуванням
// вимкнено (власник вмикає сам у Налаштуваннях → Безпека), тож для більшості бізнесів це
// взагалі no-op окрім одного SELECT. Ніколи не кидає — журнал не повинен ламати саму дію,
// яку логує.
async function logActivity(req, action, meta) {
  try {
    const businessId = req.businessId;
    if (!businessId) return;
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { activityLogEnabled: true },
    });
    if (!business?.activityLogEnabled) return;

    let actorLabel = "Власник";
    if (req.memberId) {
      const member = await prisma.member.findUnique({
        where: { id: req.memberId },
        select: { name: true, email: true },
      });
      actorLabel = member?.name || member?.email || "Менеджер";
    }

    await prisma.activityLog.create({
      data: {
        businessId,
        actorType: req.memberId ? "member" : "owner",
        actorLabel,
        action,
        meta: meta ?? undefined,
      },
    });
  } catch (err) {
    console.error("logActivity failed:", err.message);
  }
}

module.exports = { logActivity };
