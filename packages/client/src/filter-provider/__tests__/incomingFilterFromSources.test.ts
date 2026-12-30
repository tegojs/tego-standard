import { describe, expect, it, vi } from 'vitest';

import { getFilterSourceDefaultFilter, mergeIncomingFiltersFromSourceBlocks } from '../incomingFilterFromSources';

// Scope composition uses the real mergeFilter; UI hooks are outside this unit.
vi.mock('../../block-provider/hooks', () => ({}));
vi.mock('../../collection-manager', () => ({}));
vi.mock('../../schema-component', () => ({}));
vi.mock('../../schema-component/antd/form-item/SchemaSettingOptions', () => ({}));
vi.mock('../FilterProvider', () => ({}));

describe('connected source data scopes', () => {
  it.each([
    {
      collection: 'settlements',
      field: 'add_id',
      sourceFilter: { add: { name: { $notEmpty: true } } },
      targetCollection: 'settlement_add_items',
      associatedFields: [],
      ownFilter: { category: { $eq: 'manual' } },
      expected: { category: { $eq: 'manual' } },
    },
    {
      collection: 'system_message',
      field: 'system_message.id',
      sourceFilter: { user: { id: { $eq: 7 } } },
      targetCollection: 'record_message',
      associatedFields: [{ name: 'system_message', target: 'system_message', targetKey: 'id' }],
      ownFilter: { category: { $eq: 'manual' } },
      expected: {
        $and: [{ system_message: { user: { id: { $eq: 7 } } } }, { category: { $eq: 'manual' } }],
      },
    },
    {
      collection: 'system_message',
      field: 'system_message.id',
      sourceFilter: { $and: [{ user: { id: { $eq: 7 } } }] },
      targetCollection: 'record_message',
      associatedFields: [{ name: 'system_message', target: 'system_message', targetKey: 'id' }],
      ownFilter: { $and: [{ system_message: { user: { id: { $eq: 7 } } } }] },
      expected: { $and: [{ system_message: { user: { id: { $eq: 7 } } } }] },
    },
  ])('scopes the initial $targetCollection request to its collection', (item) => {
    const ownFilter = item.ownFilter;
    const blocks = [
      {
        uid: 'source',
        collection: { name: item.collection, dataSource: 'main' },
        defaultFilter: item.sourceFilter,
        filterTargetUids: ['target'],
        filterTargets: [{ uid: 'target', field: item.field }],
      },
      {
        uid: 'target',
        collection: { name: item.targetCollection, dataSource: 'main' },
        associatedFields: item.associatedFields,
        defaultFilter: ownFilter,
      },
    ];

    expect(mergeIncomingFiltersFromSourceBlocks(ownFilter, 'target', blocks)).toEqual(item.expected);
    expect(mergeIncomingFiltersFromSourceBlocks(ownFilter, 'target', [blocks[0]], blocks[1])).toEqual(item.expected);
  });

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
    expect(mergeIncomingFiltersFromSourceBlocks(ownFilter, 'target', [blocks[0]], blocks[1])).toEqual({
      $and: [messageScope, ownFilter],
    });
    expect(getFilterSourceDefaultFilter(blocks, 'source')).toEqual(messageScope);
  });
});
