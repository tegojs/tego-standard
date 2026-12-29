import { describe, expect, it } from 'vitest';

import { getFilterSourceDefaultFilter, mergeIncomingFiltersFromSourceBlocks } from '../incomingFilterFromSources';

describe('connected source data scopes', () => {
  const settlementScope = { $and: [{ add: { name: { $notEmpty: true } } }] };
  const messageScope = { $and: [{ user: { id: { $eq: 7 } } }] };
  const recordMessageScope = { $and: [{ system_message: { user: { id: { $eq: 7 } } } }] };

  const crossCollectionCases = [
    {
      name: 'foreign key connection',
      collection: 'settlements',
      targetCollection: 'settlement_add_items',
      field: 'add_id',
      sourceFilter: settlementScope,
      ownFilter: {},
      associatedFields: [{ name: 'settlement', target: 'settlement_add_items', foreignKey: 'add_id' }],
    },
    {
      name: 'association connection',
      collection: 'system_message',
      targetCollection: 'record_message',
      field: 'system_message.id',
      sourceFilter: messageScope,
      ownFilter: recordMessageScope,
      associatedFields: [{ name: 'system_message', target: 'system_message', targetKey: 'id' }],
    },
  ];

  it.each(crossCollectionCases)('keeps source conditions out of the target request on initial load: $name', (item) => {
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
        defaultFilter: item.ownFilter,
      },
    ];

    expect(mergeIncomingFiltersFromSourceBlocks(item.ownFilter, 'target', blocks)).toEqual(item.ownFilter);
  });

  it.each(crossCollectionCases)('keeps source conditions out of interaction and reset requests: $name', (item) => {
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
        defaultFilter: item.ownFilter,
      },
    ];

    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual({});
  });

  it('preserves the source and target scopes for the same collection', () => {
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
    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual(messageScope);
  });

  it('does not treat matching collection names in different data sources as the same collection', () => {
    const blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'external' },
        defaultFilter: messageScope,
        filterTargetUids: ['target'],
      },
      { uid: 'target', collection: { name: 'system_message', dataSource: 'main' } },
    ];

    expect(mergeIncomingFiltersFromSourceBlocks({}, 'target', blocks)).toEqual({});
    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual({});
  });

  it('does not copy an unregistered source or target scope', () => {
    const blocks = [{ uid: 'source', defaultFilter: messageScope, filterTargetUids: ['target'] }];

    expect(mergeIncomingFiltersFromSourceBlocks({}, 'target', blocks)).toEqual({});
    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual({});
    expect(getFilterSourceDefaultFilter(blocks, undefined, 'target')).toEqual({});
  });

  it('maps the source scope under the selected target association while preserving logical groups', () => {
    const sourceFilter = { $or: [{ user: { id: { $eq: 7 } } }, { title: { $includes: 'reminder' } }] };
    const blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'main' },
        defaultFilter: sourceFilter,
        filterTargets: [{ uid: 'target', field: 'system_message.id' }],
      },
      {
        uid: 'target',
        collection: { name: 'record_message', dataSource: 'main' },
        associatedFields: [{ name: 'system_message', target: 'system_message', targetKey: 'id' }],
      },
    ];
    const expected = {
      $or: [{ system_message: { user: { id: { $eq: 7 } } } }, { system_message: { title: { $includes: 'reminder' } } }],
    };

    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual(expected);
    expect(mergeIncomingFiltersFromSourceBlocks({}, 'target', blocks)).toEqual(expected);
  });

  it.each([
    { field: 'message.code', expected: { message: { title: { $eq: 'reminder' } } } },
    { field: 'message_code', expected: { message: { title: { $eq: 'reminder' } } } },
    { field: 'message.id', expected: {} },
    { field: undefined, expected: {} },
  ])(
    'uses only the configured association or foreign key with the correct target key: $field',
    ({ field, expected }) => {
      const blocks = [
        {
          uid: 'source',
          collection: { name: 'messages', dataSource: 'main' },
          defaultFilter: { title: { $eq: 'reminder' } },
          filterTargets: [{ uid: 'target', field }],
        },
        {
          uid: 'target',
          collection: { name: 'records', dataSource: 'main' },
          associatedFields: [
            { name: 'message', type: 'belongsTo', target: 'messages', targetKey: 'code', foreignKey: 'message_code' },
          ],
        },
      ];

      expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual(expected);
    },
  );

  it.each([
    { field: undefined, expected: messageScope },
    { field: 'id', expected: messageScope },
    { field: 'parent.id', expected: { $and: [{ parent: { user: { id: { $eq: 7 } } } }] } },
  ])('preserves explicit self-association and same-table direct selection semantics: $field', ({ field, expected }) => {
    const blocks = [
      {
        uid: 'source',
        collection: { name: 'system_message', dataSource: 'main' },
        defaultFilter: messageScope,
        filterTargets: [{ uid: 'target', field }],
      },
      {
        uid: 'target',
        collection: { name: 'system_message', dataSource: 'main' },
        associatedFields: [{ name: 'parent', target: 'system_message', targetKey: 'id' }],
      },
    ];

    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual(expected);
  });

  it('keeps the legacy two-argument source-scope API', () => {
    expect(getFilterSourceDefaultFilter([{ uid: 'source', defaultFilter: messageScope }], 'source')).toEqual(
      messageScope,
    );
  });

  it('does not mistake a hasMany foreign key on the related table for a reverse association', () => {
    const blocks = [
      {
        uid: 'source',
        collection: { name: 'messages', dataSource: 'main' },
        defaultFilter: messageScope,
        filterTargets: [{ uid: 'target', field: 'record_id' }],
      },
      {
        uid: 'target',
        collection: { name: 'records', dataSource: 'main' },
        associatedFields: [{ name: 'messages', type: 'hasMany', target: 'messages', foreignKey: 'record_id' }],
      },
    ];

    expect(getFilterSourceDefaultFilter(blocks, 'source', 'target')).toEqual({});
  });

  it('propagates original scopes without recursively growing effective scopes in bidirectional connections', () => {
    const firstScope = { user: { id: { $eq: 7 } } };
    const secondScope = { read: { $eq: false } };
    const blocks = [
      {
        uid: 'first',
        collection: { name: 'messages', dataSource: 'main' },
        sourceFilter: firstScope,
        defaultFilter: { $and: [secondScope, firstScope] },
        filterTargets: [{ uid: 'second' }],
      },
      {
        uid: 'second',
        collection: { name: 'messages', dataSource: 'main' },
        sourceFilter: secondScope,
        defaultFilter: { $and: [firstScope, secondScope] },
        filterTargets: [{ uid: 'first' }],
      },
    ];

    expect(mergeIncomingFiltersFromSourceBlocks(firstScope, 'first', blocks)).toEqual({
      $and: [secondScope, firstScope],
    });
    expect(mergeIncomingFiltersFromSourceBlocks(secondScope, 'second', blocks)).toEqual({
      $and: [firstScope, secondScope],
    });
    expect(getFilterSourceDefaultFilter(blocks, 'first')).toEqual({ $and: [secondScope, firstScope] });
  });
});
