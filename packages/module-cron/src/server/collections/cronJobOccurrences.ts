import type { CollectionOptions } from '@tego/server';

/** Server-owned handoff for occurrences waiting on workflow/tenant discovery. */
export default {
  name: 'cronJobOccurrences',
  shared: true,
  autoGenId: false,
  dumpRules: { group: 'required' },
  fields: [
    { name: 'id', type: 'string', primaryKey: true },
    { name: 'cronJobId', type: 'bigInt', index: true },
    { name: 'time', type: 'bigInt' },
    { name: 'workflowKey', type: 'string' },
    { name: 'workflowId', type: 'bigInt' },
    { name: 'cancelled', type: 'boolean', defaultValue: false },
  ],
} as CollectionOptions;
