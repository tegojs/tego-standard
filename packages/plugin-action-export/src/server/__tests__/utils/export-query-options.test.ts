import { Op } from '@tego/server';

import { describe, expect, it } from 'vitest';

import {
  copyExportQueryOptions,
  restoreExportQueryOptions,
  serializeExportQueryOptions,
} from '../../utils/export-query-options';

describe('trusted export query option transport', () => {
  it('preserves nested, through and required predicates across the worker message boundary', () => {
    const options = {
      where: { [Op.and]: [{ tenantId: { [Op.in]: ['tenant-a', 'tenant-a-child'] } }, { deletedAt: null }] },
      include: [
        {
          association: 'tags',
          required: true,
          attributes: ['title'],
          where: { [Op.or]: [{ tenantId: 'tenant-a' }, { tenantId: null }] },
          through: { attributes: [], where: { [Op.and]: [{ enabled: true }, { rank: { [Op.gte]: 0 } }] } },
          include: [
            {
              association: 'owner',
              required: false,
              where: { id: { [Op.notIn]: [3, 4] } },
              include: [{ association: 'profile', required: true, where: { archived: { [Op.not]: true } } }],
            },
          ],
        },
      ],
    };

    expect(Reflect.ownKeys(structuredClone(options).where)).toEqual([]);
    const restored = restoreExportQueryOptions(structuredClone(serializeExportQueryOptions(options)));

    expect(restored).toEqual(options);
    expect(Reflect.ownKeys(restored.where)).toEqual([Op.and]);
    expect(restored.include).not.toBe(options.include);
    expect(copyExportQueryOptions({ ...options, limit: 1, raw: true })).toEqual(options);
  });

  it('rejects an unsupported Symbol instead of dropping a predicate', () => {
    expect(() => serializeExportQueryOptions({ where: { [Symbol('unknown-operator')]: false } })).toThrow(
      'Unsupported export worker query operator',
    );
  });
});
