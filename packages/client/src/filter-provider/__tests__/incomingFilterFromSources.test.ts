import { describe, expect, it, vi } from 'vitest';

import { getFilterSourceDefaultFilter, mergeIncomingFiltersFromSourceBlocks } from '../incomingFilterFromSources';

// Scope composition uses the real mergeFilter; UI hooks are outside this unit.
vi.mock('../../block-provider/hooks', () => ({}));
vi.mock('../../collection-manager', () => ({}));
vi.mock('../../schema-component', () => ({}));
vi.mock('../../schema-component/antd/form-item/SchemaSettingOptions', () => ({}));
vi.mock('../FilterProvider', () => ({}));

describe('connected source data scopes', () => {
  it('preserves the source and target scopes for the same collection', () => {
    const messageScope = { $and: [{ user: { id: { $eq: 7 } } }] };
    const ownFilter = { read: { $eq: false } };
    const blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'main' },
        defaultFilter: messageScope,
        filterTargetUids: ['target'],
      },
      { uid: 'target', collection: { name: 'system_message', dataSource: 'main' } },
    ];

    expect(mergeIncomingFiltersFromSourceBlocks(ownFilter, 'target', blocks)).toEqual({
      $and: [messageScope, ownFilter],
    });
    expect(getFilterSourceDefaultFilter(blocks, 'source')).toEqual(messageScope);
  });
});
