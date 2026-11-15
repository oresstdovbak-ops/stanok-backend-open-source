// Створення ТТН для замовлення зі справжніми залежностями (база, API Нової Пошти, склад).
// Сама логіка — у lib/ttnCreation.js (там же пояснення, чому вона одна на кнопку і Jarvis).
const prisma = require("../lib/prisma");
const { createInternetDocument, tagChatOrdered } = require("./novaposhta");
const { deductSupplyItemsForOrder } = require("../lib/supplyDeduction");
const { deductProductStockForOrder } = require("../lib/productStockDeduction");
const { makeCreateTtnForOrder } = require("../lib/ttnCreation");

const createTtnForOrder = makeCreateTtnForOrder({
  prisma,
  createInternetDocument,
  deductSupplyItemsForOrder,
  deductProductStockForOrder,
  tagChatOrdered,
});

module.exports = { createTtnForOrder };
