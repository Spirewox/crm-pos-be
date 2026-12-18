// Build first (`pnpm build`), then: node test/record-quote-fixtures.cjs [out.json]
// Records real POST /pos/sales/quote answers, with the catalogue the till downloads, for the Z92's offline
// pricing tests (crm-pos-mobile/test/fixtures/quote-results.json, offline mode phase 3). Rerun it when the
// server's pricing changes, and commit the new fixture in crm-pos-mobile.
require('reflect-metadata');
const fs = require('node:fs');
const path = require('node:path');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

const out = process.argv[2] || path.join(__dirname, '../../crm-pos-mobile/test/fixtures/quote-results.json');
const hub = new Types.ObjectId(), cashier = new Types.ObjectId();
const rice = new Types.ObjectId(), panla = new Types.ObjectId(), oil = new Types.ObjectId();

/** Carts the till prices offline: units, carton by weighed kg, carton product by kg, line and cart discounts, rounding. */
const carts = [
  { name: 'units, no discount', orderDiscount: 0, lines: [{ product: rice, saleUnit: 'Units', qty: 3, discount: 0 }] },
  { name: 'units with a line discount', orderDiscount: 0, lines: [{ product: rice, saleUnit: 'Units', qty: 2, discount: 1_999 }] },
  { name: 'cart discount after line discounts', orderDiscount: 5_000, lines: [{ product: rice, saleUnit: 'Units', qty: 4, discount: 1_000 }, { product: oil, saleUnit: 'Litre', qty: 1, discount: 0 }] },
  { name: 'carton with weighed kg', orderDiscount: 0, lines: [{ product: panla, saleUnit: 'Carton', qty: 1.5, discount: 0, saleWeightKg: 31.2 }] },
  { name: 'carton product sold by kg, with discounts', orderDiscount: 333, lines: [{ product: panla, saleUnit: 'Kg', qty: 2.5, discount: 777 }, { product: rice, saleUnit: 'Units', qty: 1, discount: 0 }] },
  { name: 'odd amounts that round the VAT', orderDiscount: 1, lines: [{ product: oil, saleUnit: 'Litre', qty: 3, discount: 7 }] },
];

(async () => {
  process.env.POS_PAYMENT_WORKER_ENABLED = 'false';
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('quote-fixtures'); process.env.JWT_SECRET = 'local-test-only';
  const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
  const { AppModule } = require('../dist/app.module');
  const app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
  try {
    const base = await app.getUrl(), db = app.get(getConnectionToken());
    await Promise.all(Object.values(db.models).map((model) => model.init()));
    const role = await db.model('Role').create({ name: 'cashier' });
    await db.model('Hub').create({ _id: hub, hub_name: 'Lagos', is_active: true });
    await db.model('User').create({ _id: cashier, full_name: 'Ada', email: 'ada@example.test', hub, role: role._id });
    await db.model('PosDevice').create({ device_id: 'till-a', hub });
    await db.model('Product').create([
      { _id: rice, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 50, base_selling_price: 123.45, hub },
      { _id: panla, name: 'Panla', sku: 'PANLA', unit_of_measure: 'Carton', current_stock: 10, base_selling_price: 1_499.99, carton_price: 29_999.5, carton_weight: 20, hub },
      { _id: oil, name: 'Oil', sku: 'OIL', unit_of_measure: 'Litre', current_stock: 30, base_selling_price: 2_333.33, hub },
    ]);
    for (const [item, quantity] of [[rice, 50], [panla, 10], [oil, 30]]) {
      await db.transaction(async () => { await db.model('StockLog').create({ item, type: 'PURCHASE', quantity, quantity_remaining: quantity, unit_cost: 1, batch_number: 'B1', date: new Date('2026-01-01') }); });
    }
    const token = app.get(JwtService).sign({ sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'till-a' });
    const catalog = await (await fetch(`${base}/pos/catalog?hubId=${hub}&deviceId=till-a`)).json();
    const results = [];
    for (const cart of carts) {
      const request = { hubId: String(hub), deviceId: 'till-a', orderDiscount: cart.orderDiscount,
        lines: cart.lines.map(({ product, ...line }) => ({ productId: String(product), ...line })) };
      const response = await fetch(`${base}/pos/sales/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(request) });
      const quote = await response.json();
      if (response.status !== 201) throw new Error(`${cart.name}: ${JSON.stringify(quote)}`);
      results.push({ name: cart.name, request, quote });
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString().slice(0, 10), source: 'crm-pos-be test/record-quote-fixtures.cjs', catalog: catalog.data, carts: results }, null, 2) + '\n');
    console.log(`Recorded ${results.length} quotes to ${out}`);
  } finally {
    await app.close(); await replica.stop();
  }
})().catch((error) => { console.error(error); process.exit(1); });
