import { Op } from '@tego/server';

import { cloneDeep, pick } from 'lodash';

const OPERATOR_KEY_PREFIX = '$exportSequelizeOperator:';
const operatorNames = new Map(Object.entries(Op).map(([name, symbol]) => [symbol, name]));
const operators = new Map(Object.entries(Op));

/** Only server-finalized constraints may cross the export query boundary. */
export function copyExportQueryOptions(options: Record<string, unknown> = {}) {
  return cloneDeep(pick(options, ['include', 'where']));
}

function transform(value: unknown, restore: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => transform(item, restore));
  if (!value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('Export worker query options must contain plain objects');
  }

  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!Object.hasOwn(descriptor, 'value'))
      throw new TypeError('Export worker query options cannot contain accessors');

    let targetKey: string | symbol = key;
    if (typeof key === 'symbol') {
      const name = operatorNames.get(key);
      if (restore || !name) throw new TypeError('Unsupported export worker query operator');
      targetKey = `${OPERATOR_KEY_PREFIX}${name}`;
    } else if (key.startsWith(OPERATOR_KEY_PREFIX)) {
      const operator = operators.get(key.slice(OPERATOR_KEY_PREFIX.length));
      if (!restore || !operator) throw new TypeError('Invalid serialized export worker query operator');
      targetKey = operator as symbol;
    }

    Object.defineProperty(result, targetKey, {
      value: transform(descriptor.value, restore),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

/** Worker.postMessage drops symbol keys, including Sequelize Op.and/or/in predicates. */
export function serializeExportQueryOptions(options: Record<string, unknown> = {}) {
  return transform(copyExportQueryOptions(options), false) as Record<string, unknown>;
}

export function restoreExportQueryOptions(options: Record<string, unknown> = {}) {
  return transform(options, true) as Record<string, unknown>;
}
