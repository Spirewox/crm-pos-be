jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));

import { Types } from 'mongoose';
import { PosService } from './pos.service';
import type { PosJwtPayload } from './pos-auth';

describe('stock taken by a till sale', () => {
  const hub = '000000000000000000000001';
  const user: PosJwtPayload = { sub: '000000000000000000000002', role: 'cashier', hubId: hub, deviceId: 'till-A' };
  const product = { _id: new Types.ObjectId(), name: 'Panla', unit_of_measure: 'Kg', current_stock: 3, base_selling_price: 2740 };
  let service: PosService;
  let logs: any[];

  // In-memory stock logs and products, read the way the service queries them.
  const matches = (log: any, filter: any) =>
    String(log.item) === String(filter.item) &&
    (filter.batch_number == null || log.batch_number === filter.batch_number) &&
    (filter.quantity?.$gt == null || log.quantity > filter.quantity.$gt) &&
    (filter.type?.$in == null || filter.type.$in.includes(log.type));
  const query = (rows: () => any[]) => {
    const q: any = { sort: () => q, lean: async () => rows(), then: (ok: any, ko: any) => Promise.resolve(rows()).then(ok, ko) };
    return q;
  };

  beforeEach(() => {
    logs = [];
    service = Object.create(PosService.prototype);
    Object.assign(service as any, {
      inventoryTransaction: (work: () => unknown) => work(),
      lockPaymentProducts: async () => undefined,
      saleModel: { findOne: () => ({ lean: async () => null }), create: async (sale: unknown) => sale },
      productModel: {
        findById: async () => product,
        updateOne: async (_: unknown, update: any) => Object.assign(product, update.$set),
      },
      stockLogModel: {
        find: (filter: any) => query(() => logs.filter((l) => matches(l, filter))),
        create: async (row: any) => { logs.push({ _id: new Types.ObjectId(), ...row }); },
        updateOne: async (where: any, update: any) => {
          Object.assign(logs.find((l) => String(l._id) === String(where._id)), update.$set);
        },
      },
    });
  });

  const log = (type: string, quantity: number, batch: string, date: string, remaining?: number) => ({
    _id: new Types.ObjectId(), item: product._id, type, quantity, batch_number: batch, date: new Date(date),
    ...(remaining == null ? {} : { quantity_remaining: remaining }),
  });
  const sell = (quantity: number, batch: string, copied: unknown = product) =>
    service.createSale(user, { clientSaleId: 'sale-1' }, {
      total: quantity * 274000,
      lines: [{ product: copied, name: 'Panla', quantity, saleUnit: 'Kg', stockQuantity: quantity, batchNumber: batch,
        unitCostKobo: 241262, unitPriceKobo: 274000, discountKobo: 0 }],
    });

  it('lowers the batch by what was sold, not to what a mislabelled history replays to', async () => {
    // 17 Kg sold under a batch label that never arrived: the replay misses it and thinks 010 still has 20 Kg.
    logs.push(
      log('PURCHASE', 20, '010', '2026-11-26', 3),
      log('SALE', -17, '009', '2026-12-01'),
    );
    await sell(1, '010');
    expect(logs[0].quantity_remaining).toBe(2);
    expect(product.current_stock).toBe(2);
  });

  describe('a checkout approved later, with the product copied when it was made', () => {
    const key = Buffer.from('001').toString('hex');
    const copiedWith = (held: number) => ({ ...product, reserved_stock: held, reserved_batches: { [key]: held } });
    const now = (current_stock: number, held: number) =>
      Object.assign(product, { current_stock, reserved_stock: held, reserved_batches: { [key]: held } });

    it('ignores a hold that was released after the checkout was made', async () => {
      // Sale f3ffdcrp-mxxmj0wf-q8uz: 0.55 Kg was held for another sale, which has since completed.
      logs.push(log('PURCHASE', 0.75, '001', '2026-12-01', 0.75));
      now(12.8, 0);
      await sell(0.6, '001', copiedWith(0.55));
      expect(logs[0].quantity_remaining).toBe(0.15);
      expect(product.current_stock).toBe(12.2);
    });

    it('still refuses stock that is held for another sale now', async () => {
      logs.push(log('PURCHASE', 0.75, '001', '2026-12-01', 0.75));
      now(12.8, 0.55);
      await expect(sell(0.6, '001', copiedWith(0))).rejects.toThrow('Batch 001 does not have enough left for Panla');
      expect(product.current_stock).toBe(12.8);
    });

    it('sells the last of a batch when balances saved earlier carry decimal noise', async () => {
      logs.push(log('PURCHASE', 0.6, '001', '2026-12-01', 0.5999999999999994));
      now(0.5999999999999994, 4.440892098500626e-16);
      await sell(0.6000000000000006, '001', copiedWith(0));
      expect(logs.map((l) => l.quantity)).toEqual([0.6, -0.6]);
      expect(logs[0].quantity_remaining).toBe(0);
      expect(product.current_stock).toBe(0);
    });

    it('refuses a real shortage of one hundredth', async () => {
      logs.push(log('PURCHASE', 0.59, '001', '2026-12-01', 0.59));
      now(12.8, 0);
      await expect(sell(0.6, '001', copiedWith(0))).rejects.toThrow('does not have enough left');
    });
  });

  it('adds and releases holds in whole hundredths', async () => {
    const key = Buffer.from('001').toString('hex');
    // $inc and dotted $set, as MongoDB applies them.
    (service as any).productModel.updateOne = async (_: unknown, update: any) => {
      for (const [op, fields] of Object.entries<any>(update)) for (const [path, value] of Object.entries<any>(fields)) {
        const [field, sub] = path.split('.');
        const target: any = sub ? ((product as any)[field] ||= {}) : product;
        target[sub || field] = op === '$inc' ? (target[sub || field] || 0) + value : value;
      }
      return { modifiedCount: 1 };
    };
    logs.push(log('PURCHASE', 10, '001', '2026-12-01', 10));
    Object.assign(product, { hub, current_stock: 10, reserved_stock: 0, reserved_batches: {} });
    const hold = (qty: number) => service.reservePayment(user, { items: [{ productId: String(product._id), qty, saleUnit: 'Kg' }] });
    const held = () => [(product as any).reserved_stock, (product as any).reserved_batches[key]];

    const first = await hold(0.1);
    const second = await hold(0.2);
    expect(held()).toEqual([0.3, 0.3]); // raw decimals give 0.30000000000000004
    await service.releasePayment(first.allocations);
    expect(held()).toEqual([0.2, 0.2]);
    await service.releasePayment(second.allocations);
    expect(held()).toEqual([0, 0]);
    await expect(service.releasePayment(second.allocations)).rejects.toThrow('Reservation mismatch');
  });
});
