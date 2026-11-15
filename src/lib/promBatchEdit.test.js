const { test } = require("node:test");
const assert = require("node:assert/strict");
const { editInBatches, describePromItemError } = require("./promBatchEdit");

// Поводиться як справжній Prom (перевірено живими запитами 2026-10-08): у processed_ids — лише
// товари, де число змінилось; ті, де воно вже таке саме, не згадуються взагалі; відхилені й
// неіснуючі — в errors; відхилений товар не заважає решті пачки.
function fakeProm({ current, bad = new Set() }) {
  const calls = [];
  const post = async (items) => {
    calls.push(items.length);
    const processed_ids = [];
    const errors = {};
    for (const p of items) {
      if (bad.has(p.id)) errors[p.id] = { _schema: { minimum_order_quantity: ["Вы должны заполнить 'Минимальный заказ'."] } };
      else if (!(p.id in current)) errors[p.id] = { id: "Продукт не найден" };
      else if (current[p.id] !== p.quantity_in_stock) processed_ids.push(p.id);
    }
    return { processed_ids, errors, warnings: {} };
  };
  return { post, calls };
}

test("товар, у якого на Prom уже те саме число, — це успіх, а не помилка", async () => {
  const { post } = fakeProm({ current: { 1: 5, 2: 7 } });
  const r = await editInBatches([{ id: 1, quantity_in_stock: 5 }, { id: 2, quantity_in_stock: 9 }], post);
  assert.deepEqual(r.processedIds, ["2"]);
  assert.deepEqual(r.unchangedIds, ["1"]);
  assert.deepEqual(r.errors, {});
});

test("відхилений і неіснуючий товари — в errors, решта пачки проходить", async () => {
  const { post } = fakeProm({ current: { 1: 5, 2: 7, 3: 1 }, bad: new Set([3]) });
  const r = await editInBatches(
    [{ id: 1, quantity_in_stock: 6 }, { id: 2, quantity_in_stock: 7 }, { id: 3, quantity_in_stock: 4 }, { id: 99, quantity_in_stock: 1 }],
    post
  );
  assert.deepEqual(r.processedIds, ["1"]);
  assert.deepEqual(r.unchangedIds, ["2"]);
  assert.deepEqual(Object.keys(r.errors).sort(), ["3", "99"]);
});

test("пачки по 100, кожен товар потрапляє рівно в одну з трьох груп", async () => {
  const current = Object.fromEntries(Array.from({ length: 159 }, (_, i) => [i + 1, i % 2]));
  const { post, calls } = fakeProm({ current });
  const items = Array.from({ length: 159 }, (_, i) => ({ id: i + 1, quantity_in_stock: 0 }));
  const r = await editInBatches(items, post);
  assert.deepEqual(calls, [100, 59]);
  assert.equal(r.processedIds.length + r.unchangedIds.length + Object.keys(r.errors).length, 159);
  assert.equal(r.processedIds.length, 79);
});

test("відповідь без processed_ids — це збій запиту, а не «все збігається»", async () => {
  await assert.rejects(() => editInBatches([{ id: 1 }], async () => ({ error: "Incorrect format" })), /неочікувану відповідь/);
  await assert.rejects(() => editInBatches([{ id: 1 }], async () => "<html>403</html>"), /неочікувану відповідь/);
});

test("причини відмови пояснюються людською мовою", () => {
  assert.match(describePromItemError({ _schema: { minimum_order_quantity: ["Вы должны заполнить"] } }), /Мінімальне замовлення/);
  assert.match(describePromItemError({ id: "Продукт не найден" }), /не знайдено на Prom/);
  assert.equal(describePromItemError("Something else"), "Something else");
});
