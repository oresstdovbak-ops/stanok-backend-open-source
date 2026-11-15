// Створення ЕН (ТТН) Нової Пошти для замовлення — ЄДИНЕ місце з цією логікою. Нею користуються
// і кнопка «Створити ТТН» (POST /api/orders/:id/create-ttn, routes/novaposhta.js), і інструмент
// create_ttn у Jarvis/автопілоті (services/jarvis.js).
//
// До 2026-10-03 це були дві копії, які "дзеркалили" одна одну коментарями — і розійшлись:
// копія Jarvis брала оголошену вартість посилки з накладеного платежу (cost = codAmount), тож
// при повній передоплаті (codAmount = 0) у Нову Пошту йшла оголошена вартість 0, а при
// частковій — занижена; і не зараховувала повну передоплату в оборот одразу, як це робить кнопка.
//
// Залежності (база, API Нової Пошти, списання складу) приходять параметром, а не через require:
// так логіку можна перевірити тестом без бази й мережі (ttnCreation.test.js). Справжні
// залежності підставляє services/ttn.js.
const { RequestError, withLock } = require("./requestGuards");
const { normalizePhone } = require("./phone");

function makeCreateTtnForOrder({ prisma, createInternetDocument, deductSupplyItemsForOrder, deductProductStockForOrder, tagChatOrdered }) {
  // recipient: { firstName, lastName, phone, cityRef, cityName, warehouseRef, warehouseDescription }
  //            або адресна доставка: { ..., streetRef, buildingNumber, flat } замість warehouseRef
  // shipment:  { weight, cost, description, codAmount }
  async function run({ businessId, orderId, recipient = {}, shipment = {}, supplyPick, hasPrepay }) {
    // Без цієї перевірки undefined у where означав би "будь-яке замовлення бізнесу" (Prisma
    // ігнорує undefined-умови) — ТТН створилась би на випадкове замовлення.
    if (!orderId) throw new RequestError(400, "Не вказано замовлення");
    const order = await prisma.order.findFirst({
      where: { id: orderId, businessId },
      include: { product: { select: { name: true } } },
    });
    if (!order) throw new RequestError(404, "Замовлення не знайдено");
    if (order.ttn) throw new RequestError(400, "У замовлення вже є ТТН");

    const integration = await prisma.integration.findFirst({
      where: { businessId, type: "novaposhta", connected: true },
    });
    if (!integration) throw new RequestError(400, "Нова Пошта не підключена");

    const { firstName, lastName, cityRef, cityName, warehouseRef, warehouseDescription, streetRef, buildingNumber, flat } = recipient;
    // Ніколи не покладаємось на те, що телефон прийшов уже у правильному форматі (AI-екстракція,
    // ручний ввід власника чи сам Claude) — нормалізуємо детерміновано, а не довіряємо джерелу.
    const phone = normalizePhone(recipient.phone);
    if (!phone) throw new RequestError(400, "Не вдалось розпізнати номер телефону отримувача");
    if (!cityRef || (!warehouseRef && !(streetRef && buildingNumber))) {
      throw new RequestError(400, "Потрібні місто і відділення або вулиця з будинком");
    }

    // "!= null", а не "||": явний 0 (клієнт заплатив повністю наперед, накладеного платежу при
    // видачі нема) має лишатись нулем, а не підмінятись повною сумою замовлення. Не передали
    // поле взагалі — підставляємо суму замовлення.
    const codAmount = shipment.codAmount != null ? shipment.codAmount : order.amount;
    // Оголошена вартість — це вартість товару (сума замовлення), НЕ накладений платіж: при
    // передоплаті накладений платіж менший або нульовий, а посилка коштує стільки ж.
    const cost = shipment.cost != null ? shipment.cost : order.amount;

    let result;
    try {
      result = await createInternetDocument(
        integration,
        { firstName, lastName, phone, cityRef, warehouseRef, streetRef, buildingNumber, flat },
        { weight: shipment.weight, cost, description: shipment.description || order.product?.name, codAmount }
      );
    } catch (npErr) {
      // Помилки Нової Пошти (невірний телефон, невалідне відділення тощо) чи наша власна
      // "спочатку налаштуй відправку" — показуємо як є, а не ховаємо за загальним 500.
      throw new RequestError(400, npErr.message);
    }

    // Накладений платіж свідомо виставлено в 0, а оголошена вартість — не нуль (реальна
    // передоплата, а не порожнє/помилкове замовлення) — власник УЖЕ знає, що це повна
    // передоплата, ще до того, як Нова Пошта хоч раз підтвердить це синхронізацією (та сама
    // перевірка є в syncForIntegration/novaposhta.js як страховка для ТТН, прив'язаних іншими
    // шляхами). Тож рахуємо оборот/прибуток одразу тут, а не чекаємо першої синхронізації.
    const resolvedAt = codAmount === 0 && cost > 0 ? new Date() : undefined;

    // Автоповідомлення клієнту навмисно НЕ шлемо тут: ТТН щойно створено (StatusCode 1 у
    // Нової Пошти — "відправник створив накладну, але ще не надав до відправки"), тобто
    // фізично посилку ще нікуди не здано. Лист іде пізніше, з syncForIntegration, коли
    // статус реально переходить у "transit" (курʼєр забрав / здано на відділення).
    const updated = await prisma.order.update({
      where: { id: order.id },
      // codAmount — реальний накладений платіж (для "Накладений платіж" у таблиці НП),
      // ОКРЕМО від amount (сума продажу) — при повній передоплаті codAmount=0, а amount
      // лишається повною ціною товару.
      // hasPrepay — власник явно позначив "Була передоплата": codAmount тут МЕНШИЙ за amount
      // навмисно, а не помилка вводу — гейтить codMismatch у syncForIntegration. !== undefined,
      // а не просто truthy: false теж має явно записатись (зняли галочку).
      data: {
        ttn: result.ttn,
        npDocRef: result.ref,
        codAmount,
        ...(hasPrepay !== undefined ? { hasPrepay: !!hasPrepay } : {}),
        ...(resolvedAt ? { resolvedAt } : {}),
        // Для дубль-перевірки на фронті (форма "Створити ТТН" по тому ж чату) — пишеться
        // БЕЗУМОВНО (для будь-якої категорії чату): це поле цього конкретного Order, а не
        // спільний кеш чату, тож ризику підмішати дані ІНШОГО замовлення тут немає.
        recipientPhone: phone,
        recipientFirstName: firstName || null,
        recipientLastName: lastName || null,
      },
      // select, не голий "product: true" — Product.photo/photoMimeType (Bytes?) інакше
      // потрапляють у JSON-відповідь сирими байтами (той самий фікс, що в routes/orders.js).
      include: { product: { select: { id: true, name: true, cost: true, dropPrice: true, sourceListingId: true } }, chat: true },
    });

    // Гроші за товар щойно зараховані в оборот (resolvedAt вище) — товар мав піти зі складу
    // тим самим моментом, а не чекати фізичної доставки. Нове правило складу (stockOnCreate):
    // товар уже списано при створенні замовлення — тоді вдруге не списуємо.
    if (resolvedAt && !order.stockOnCreate) {
      await deductProductStockForOrder(order);
    }

    // Автосписання матеріалів/подарунків (SupplyItem) — момент, коли посилку беруть у руки й пакують.
    await deductSupplyItemsForOrder(businessId, updated, { supplyPick });

    // Зберігаємо дані отримувача в чаті — щоб наступне замовлення того ж клієнта не вимагало
    // заново вишукувати ПІБ/телефон/адресу в переписці (extractRecipientInfo і savedRecipient у
    // search_chats/get_chat_messages це підхоплюють).
    // НЕ для партнерських (дроп) чатів: один такий чат обслуговує БАГАТЬОХ різних кінцевих
    // клієнтів дропера, тож "того самого клієнта, який повторює замовлення" тут немає —
    // savedRecipient підставлявся б наступному, зовсім іншому клієнту того самого дропера
    // (живий випадок: AI повернув ім'я/місто клієнта з попереднього замовлення дропера).
    if (order.chatId && updated.chat?.category !== "partner") {
      await prisma.chat.update({
        where: { id: order.chatId },
        data: {
          savedRecipient: {
            firstName: firstName || null,
            lastName: lastName || null,
            phone,
            cityRef,
            cityName: cityName || null,
            warehouseRef: warehouseRef || null,
            warehouseDescription: warehouseDescription || null,
          },
        },
      });
    }
    // Тег чату ("Оформлено"/"Не відправлено") — ОКРЕМО й безумовно, для будь-якої категорії
    // чату, включно з партнерською: це не про savedRecipient.
    if (order.chatId) await tagChatOrdered(order.chatId);

    return { order: updated, np: result };
  }

  // Замок на замовлення: перевірка "у замовлення ще нема ТТН" і сам запит до Нової Пошти не
  // атомарні — два одночасні виклики (подвійний клік, Jarvis + кнопка) обидва бачили
  // order.ttn === null і створювали ДВІ реальні накладні, а матеріали списувались двічі.
  return function createTtnForOrder(args) {
    return withLock(`create-ttn:${args.orderId}`, () => run(args), "ТТН для цього замовлення вже створюється — зачекай кілька секунд");
  };
}

module.exports = { makeCreateTtnForOrder };
