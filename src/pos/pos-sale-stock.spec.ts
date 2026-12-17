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
  const sell = (quantity: number, batch: string) =>
    service.createSale(user, { clientSaleId: 'sale-1' }, {
      total: quantity * 274000,
      lines: [{ product, name: 'Panla', quantity, saleUnit: 'Kg', stockQuantity: quantity, batchNumber: batch,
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
});
