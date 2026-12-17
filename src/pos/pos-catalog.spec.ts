jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { PosService } from './pos.service';

describe('POS catalog pagination', () => {
  const hub = new Types.ObjectId();
  const products = ['Chicken', 'Chicken', 'Turkey'].map(name => ({ _id: new Types.ObjectId(), name }));
  let service: PosService;
  let stockLogs: jest.Mock;
  let findProducts: jest.Mock;
  let findDevice: jest.Mock;

  beforeEach(() => {
    stockLogs = jest.fn(() => ({ sort: () => ({ lean: async () => [] }) }));
    findDevice = jest.fn(() => ({ lean: async () => ({ hub }) }));
    findProducts = jest.fn(filter => {
      const rows = filter.$or ? products.slice(2) : products;
      let size = rows.length;
      const query = {
        sort: () => query,
        limit: (limit: number) => { size = limit; return query; },
        lean: async () => rows.slice(0, size),
      };
      return query;
    });
    service = Object.assign(Object.create(PosService.prototype), {
      productModel: { db: { name: 'test' }, find: findProducts },
      stockLogModel: { find: stockLogs },
      deviceModel: { findOne: findDevice },
    });
  });

  it('uses one stock-log read per page and disambiguates equal names with the id', async () => {
    const first = await service.catalog(String(hub), 'till', '2');
    expect(first.data.map(row => row.id)).toEqual(products.slice(0, 2).map(row => String(row._id)));
    expect(stockLogs).toHaveBeenCalledTimes(1);
    expect(stockLogs).toHaveBeenCalledWith({ item: { $in: products.slice(0, 2).map(row => row._id) } });

    const second = await service.catalog(String(hub), 'till', '2', first.nextCursor!);
    expect(findProducts.mock.calls[1][0].$or).toEqual([
      { name: { $gt: 'Chicken' } },
      { name: 'Chicken', _id: { $gt: products[1]._id } },
    ]);
    expect(second.data.map(row => row.id)).toEqual([String(products[2]._id)]);
    expect(second.nextCursor).toBeNull();
  });

  it('preserves the unpaginated response shape', async () => {
    const result = await service.catalog(String(hub), 'till');
    expect(result.data).toHaveLength(3);
    expect(result).not.toHaveProperty('nextCursor');
  });

  it('uses a cached page and falls back to MongoDB if Redis fails', async () => {
    const page = { data: [{ id: String(products[0]._id) }], nextCursor: null };
    const get = jest.fn().mockResolvedValueOnce(JSON.stringify(page)).mockRejectedValueOnce(new Error('offline'));
    const set = jest.fn().mockResolvedValue('OK');
    Object.assign(service, { catalogRedis: { status: 'ready', get, set } });

    await expect(service.catalog(String(hub), 'till', '2')).resolves.toEqual(page);
    expect(findProducts).not.toHaveBeenCalled();
    await expect(service.catalog(String(hub), 'till', '2')).resolves.toMatchObject({
      data: [{ id: String(products[0]._id) }, { id: String(products[1]._id) }],
    });
    expect(set).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 5);
  });

  describe('batches offered for sale', () => {
    const log = (type: string, quantity: number, batch: string, date: string, remaining?: number) => ({
      item: products[0]._id, type, quantity, batch_number: batch, date: new Date(date),
      ...(remaining == null ? {} : { quantity_remaining: remaining }),
    });
    async function batchesFor(logs: unknown[]) {
      stockLogs.mockImplementation(() => ({ sort: () => ({ lean: async () => logs }) }));
      const { data } = await service.catalog(String(hub), 'till');
      return (data[0].batches as Array<{ batchNumber: string; quantityRemaining: number }>)
        .map(b => [b.batchNumber, b.quantityRemaining]);
    }

    it('never offers more of a batch than its saved balance', async () => {
      // Panla, Alade: two August sales mislabelled 007 make the log replay think 007 has 11.6 Kg left,
      // but its saved balance (what the CRM shows) is 0. Only batch 010 is really on the shelf.
      expect(await batchesFor([
        log('PURCHASE', 50, '001', '2026-08-21', 0),
        log('SALE', -38.4, '001', '2026-08-22'),
        log('SALE', -5.8, '007', '2026-08-26'),
        log('SALE', -5.8, '007', '2026-08-27'),
        log('PURCHASE', 62.35, '007', '2026-10-12', 0),
        log('SALE', -50.75, '007', '2026-10-13'),
        log('PURCHASE', 63.25, '010', '2026-11-26', 3.25),
        log('SALE', -60, '010', '2026-12-17'),
      ])).toEqual([['010', 3.25]]);
    });
  });

  it('validates binding before reading Redis and rejects invalid cursors', async () => {
    const get = jest.fn();
    Object.assign(service, { catalogRedis: { status: 'ready', get } });
    findDevice.mockReturnValueOnce({ lean: async () => ({ hub: new Types.ObjectId() }) });
    await expect(service.catalog(String(hub), 'till', '2')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.catalog(String(hub), 'till', '2', 'invalid')).rejects.toBeInstanceOf(BadRequestException);
    expect(get).not.toHaveBeenCalled();
  });
});
