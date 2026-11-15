const { PrismaClient } = require("@prisma/client");

// Один спільний інстанс Prisma на весь застосунок (щоб не плодити з'єднання з БД).
const prisma = new PrismaClient();

module.exports = prisma;
