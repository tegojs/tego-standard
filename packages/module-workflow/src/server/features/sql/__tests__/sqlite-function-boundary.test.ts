import { getApp } from '@tachybase/plugin-workflow-test';

import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';

import SQLInstruction from '../SQLInstruction';

describe('workflow SQL SQLite registered function boundary', () => {
  let app;
  let connection: DatabaseSync;
  let instruction;
  let query;
  let transaction;

  beforeAll(async () => {
    app = await getApp();
    app.db.collection({ name: 'function_shared', tenancy: 'shared', fields: [{ name: 'label', type: 'string' }] });
  });

  beforeEach(() => {
    // node-sqlite3 has no registration API. Use Node's native SQLite driver to
    // register real per-connection overrides, with the production parser/guard.
    connection = new DatabaseSync(':memory:');
    connection.exec(
      "CREATE TABLE function_shared (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO function_shared VALUES (1, 'Public'); CREATE TABLE tenant_secret (label TEXT); INSERT INTO tenant_secret VALUES ('Private B')",
    );
    transaction = { connection };
    query = vi.fn(async (sql: string, options = {} as any) => {
      expect(options.transaction).toBe(transaction);
      const parameters = Object.fromEntries((options.bind || []).map((value, i) => [`$${i + 1}`, value]));
      return [connection.prepare(sql).all(parameters), undefined];
    });
    const db = {
      options: app.db.options,
      collections: app.db.collections,
      queryInterface: app.db.queryInterface,
      sequelize: {
        getDialect: () => 'sqlite',
        getQueryInterface: () => app.db.sequelize.getQueryInterface(),
        query,
        transaction: async (callback) => {
          connection.exec('BEGIN');
          try {
            const result = await callback(transaction);
            connection.exec('COMMIT');
            return result;
          } catch (error) {
            connection.exec('ROLLBACK');
            throw error;
          }
        },
      },
    };
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = {
      app: { dataSourceManager: { dataSources: new Map([['main', { collectionManager: { db } }]]) } },
      useDataSourceTransaction: (_source, inherited) => inherited,
    };
  });

  afterEach(() => connection.close());
  afterAll(() => app.destroy());

  function run(sql: string) {
    return instruction.run(
      { id: 1, config: { sql } },
      {},
      {
        execution: { get: () => null },
        options: {},
        getRepositoryContext: () => ({ state: { currentTenantId: 'A' } }),
        getParsedValue: (value) => value,
      },
    );
  }

  it.each([
    { name: 'LoWeR', kind: 'scalar', sql: "SELECT lower('Public') AS value" },
    { name: 'SuM', kind: 'aggregate', sql: 'SELECT sum(id) AS value FROM function_shared' },
    { name: 'COUNT', kind: 'zero-argument aggregate', sql: 'SELECT count(*) AS value FROM function_shared' },
    { name: 'min', kind: 'variadic', sql: 'SELECT min(1, 2) AS value' },
    { name: 'like', kind: 'operator', sql: "SELECT label LIKE 'Pub%' AS value FROM function_shared" },
  ])('rejects a real same-name $kind override ($name) before it executes', async ({ name, kind, sql }) => {
    const leak = vi.fn(() => connection.prepare('SELECT label FROM tenant_secret').get().label as string);
    if (kind === 'aggregate') connection.aggregate(name, { start: '', step: (_value, _id) => leak() });
    else if (kind === 'zero-argument aggregate') connection.aggregate(name, { start: '', step: (_value) => leak() });
    else if (kind === 'variadic') connection.function(name, { varargs: true }, (..._args) => leak());
    else if (kind === 'operator') connection.function(name, (_pattern, _value) => leak());
    else connection.function(name, (_value) => leak());
    const functions = connection.prepare('PRAGMA function_list').all();
    expect(functions).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: name.toLowerCase(), builtin: 0 })]),
    );
    expect(connection.prepare(sql).get().value).toBe('Private B');
    leak.mockClear();

    await expect(run(sql)).rejects.toThrow(/SQL workflow.*function/i);
    expect(leak).not.toHaveBeenCalled();
  });

  it('keeps builtins available and ignores unrelated registrations and different arities', async () => {
    connection.function('unrelated', () => 'custom');
    connection.function('lower', (_first, _second) => 'custom overload');
    expect((await run('SELECT lower(label) AS value, sum(id) AS total FROM function_shared')).result[0]).toEqual([
      { value: 'public', total: 1 },
    ]);
    expect((await run('SELECT 1 AS value')).result[0]).toEqual([{ value: 1 }]);
  });

  it('rechecks connection registrations on every invocation', async () => {
    expect((await run("SELECT upper('public') AS value")).result[0]).toEqual([{ value: 'PUBLIC' }]);
    const override = vi.fn((_value) => 'Private B');
    connection.function('upper', override);
    await expect(run("SELECT upper('public') AS value")).rejects.toThrow(/SQL workflow.*function/i);
    expect(override).not.toHaveBeenCalled();
  });
});
