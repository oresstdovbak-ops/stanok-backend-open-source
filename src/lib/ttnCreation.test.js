const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeCreateTtnForOrder } = require("./ttnCreation");

// Підроблені база й Нова Пошта: записують, що в них просили, і нічого нікуди не шлють.
function setup({ order = {}, chat = { category: "client" }, integration = { id: "int1", credentials: {} }, npFails = null } = {}) {
  const calls = { np: [], orderUpdate: [], chatUpdate: [], supply: [], stock: [], tag: [] };
  const stored = { id: "o1", businessId: "b1", amount: 500, ttn: null, chatId: "c1", stockOnCreate: false, product: { name: "Кепка" }, ...order };
  const deps = {
    prisma: {
      order: {
        findFirst: async ({ where }) => (where.id === stored.id && where.businessId === stored.businessId ? stored : null),
        update: async ({ data }) => {
          calls.orderUpdate.push(data);
          return { ...stored, ...data, chat };
        },
      },
      integration: { findFirst: async () => integration },
      chat: { update: async (args) => calls.chatUpdate.push(args) },
    },
    createInternetDocument: async (int, recipient, shipment) => {
      calls.np.push({ recipient, shipment });
      if (npFails) throw new Error(npFails);
      return { ttn: "20450000000001", ref: "ref-1", cost: 80 };
    },
    deductSupplyItemsForOrder: async (...a) => calls.supply.push(a),
    deductProductStockForOrder: async (o) => calls.stock.push(o.id),
    tagChatOrdered: async (id) => calls.tag.push(id),
  };
  return { create: makeCreateTtnForOrder(deps), calls };
}
const recipient = { firstName: "Олена", lastName: "Коваль", phone: "0500001234", cityRef: "city", cityName: "Київ", warehouseRef: "wh", warehouseDescription: "№25" };
const base = { businessId: "b1", orderId: "o1", recipient };

test("звичайне замовлення: накладений платіж і оголошена вартість = сума замовлення", async () => {
  const { create, calls } = setup();
  const out = await create(base);
  assert.equal(out.np.ttn, "20450000000001");
  assert.deepEqual(calls.np[0].shipment, { weight: undefined, cost: 500, description: "Кепка", codAmount: 500 });
  assert.equal(calls.np[0].recipient.phone, "380500001234");
  assert.equal(calls.orderUpdate[0].ttn, "20450000000001");
  assert.equal(calls.orderUpdate[0].codAmount, 500);
  assert.equal("resolvedAt" in calls.orderUpdate[0], false);
  assert.equal("hasPrepay" in calls.orderUpdate[0], false);
  assert.deepEqual(calls.stock, []);
  assert.equal(calls.supply.length, 1);
  assert.deepEqual(calls.tag, ["c1"]);
});

test("повна передоплата (codAmount 0): оголошена вартість лишається сумою замовлення, оборот і склад — одразу", async () => {
  const { create, calls } = setup();
  await create({ ...base, shipment: { codAmount: 0 }, hasPrepay: true });
  // Саме тут була розбіжність: копія Jarvis слала cost = codAmount = 0.
  assert.equal(calls.np[0].shipment.cost, 500);
  assert.equal(calls.np[0].shipment.codAmount, 0);
  assert.equal(calls.orderUpdate[0].codAmount, 0);
  assert.equal(calls.orderUpdate[0].hasPrepay, true);
  assert.ok(calls.orderUpdate[0].resolvedAt instanceof Date);
  assert.deepEqual(calls.stock, ["o1"]);
});

test("часткова передоплата: накладений платіж менший, оголошена вартість — повна", async () => {
  const { create, calls } = setup();
  await create({ ...base, shipment: { codAmount: 300 }, hasPrepay: true });
  assert.equal(calls.np[0].shipment.cost, 500);
  assert.equal(calls.np[0].shipment.codAmount, 300);
  assert.equal("resolvedAt" in calls.orderUpdate[0], false);
});

test("склад уже списано при створенні замовлення — вдруге не списуємо", async () => {
  const { create, calls } = setup({ order: { stockOnCreate: true } });
  await create({ ...base, shipment: { codAmount: 0 } });
  assert.deepEqual(calls.stock, []);
});

test("дані отримувача зберігаються в чаті клієнта, але не в чаті дропера; тег ставиться в обох", async () => {
  const client = setup();
  await client.create(base);
  assert.equal(client.calls.chatUpdate[0].data.savedRecipient.phone, "380500001234");
  assert.equal(client.calls.chatUpdate[0].data.savedRecipient.warehouseDescription, "№25");

  const partner = setup({ chat: { category: "partner" } });
  await partner.create(base);
  assert.deepEqual(partner.calls.chatUpdate, []);
  assert.deepEqual(partner.calls.tag, ["c1"]);
});

test("адресна доставка проходить без відділення; без адреси й відділення — відмова до запиту в НП", async () => {
  const ok = setup();
  await ok.create({ ...base, recipient: { ...recipient, warehouseRef: undefined, streetRef: "st", buildingNumber: "5" } });
  assert.equal(ok.calls.np[0].recipient.streetRef, "st");

  const bad = setup();
  await assert.rejects(bad.create({ ...base, recipient: { ...recipient, warehouseRef: undefined } }), (e) => e.status === 400);
  assert.deepEqual(bad.calls.np, []);
});

test("відмови з текстом для людини: нема замовлення, вже є ТТН, НП не підключена, поганий телефон, не вказано замовлення", async () => {
  await assert.rejects(setup().create({ ...base, orderId: "інше" }), (e) => e.status === 404 && e.expose);
  await assert.rejects(setup({ order: { ttn: "1" } }).create(base), /вже є ТТН/);
  await assert.rejects(setup({ integration: null }).create(base), /не підключена/);
  await assert.rejects(setup().create({ ...base, recipient: { ...recipient, phone: "абв" } }), /номер телефону/);
  await assert.rejects(setup().create({ ...base, orderId: undefined }), /Не вказано замовлення/);
});

test("помилка Нової Пошти віддається як є (400), замовлення не чіпається, замок знімається", async () => {
  const { create, calls } = setup({ npFails: "Phone invalid format" });
  await assert.rejects(create(base), (e) => e.status === 400 && e.message === "Phone invalid format");
  assert.deepEqual(calls.orderUpdate, []);
  assert.deepEqual(calls.supply, []);
  await assert.rejects(create(base), /Phone invalid format/); // не 409 — замок вільний
});

test("два одночасні виклики на одне замовлення: другий отримує 409, накладна одна", async () => {
  const { create, calls } = setup();
  const [a, b] = await Promise.allSettled([create(base), create(base)]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(b.reason.status, 409);
  assert.equal(calls.np.length, 1);
});
