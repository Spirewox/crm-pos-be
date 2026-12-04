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

  it('validates binding before reading Redis and rejects invalid cursors', async () => {
    const get = jest.fn();
    Object.assign(service, { catalogRedis: { status: 'ready', get } });
    findDevice.mockReturnValueOnce({ lean: async () => ({ hub: new Types.ObjectId() }) });
    await expect(service.catalog(String(hub), 'till', '2')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.catalog(String(hub), 'till', '2', 'invalid')).rejects.toBeInstanceOf(BadRequestException);
    expect(get).not.toHaveBeenCalled();
  });
});
