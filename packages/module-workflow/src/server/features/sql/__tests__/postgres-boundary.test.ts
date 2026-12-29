import { Database, parse } from '@tego/server';

import SQLInstruction from '../SQLInstruction';

const port = Number(process.env.SQL_BOUNDARY_PG_PORT);

describe.skipIf(!port)('workflow SQL PostgreSQL native compatibility', () => {
  let db;
  let instruction;

  beforeAll(async () => {
    db = new Database({
      dialect: 'postgres',
      host: '127.0.0.1',
      port,
      database: 'postgres',
      username: 'postgres',
      password: 'sql-boundary-test-only',
      schema: 'sql_native_boundary',
      logging: false,
    });
    await db.sequelize.query('CREATE SCHEMA sql_native_boundary');
    await db.sequelize.query(
      'CREATE TABLE sql_native_boundary.records (id INTEGER PRIMARY KEY, label TEXT, "tenantId" TEXT)',
    );
    await db.sequelize.query("INSERT INTO sql_native_boundary.records VALUES (1, 'public', 'A'), (2, 'private', 'B')");
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = {
      app: { dataSourceManager: { dataSources: new Map([['main', { collectionManager: { db } }]]) } },
      useDataSourceTransaction: (_source, transaction) => transaction,
    };
  });

  afterAll(async () => {
    await db?.sequelize.query('DROP SCHEMA IF EXISTS sql_native_boundary CASCADE');
    await db?.close();
  });

  function run(sql: string, data = {}, transaction?) {
    return instruction.run({ id: 1, config: { sql } } as any, {}, {
      execution: {},
      options: {},
      transaction,
      getRepositoryContext: () => ({ state: { currentTenantId: 'A' } }),
      getParsedValue: (value, _nodeId, scope) => parse(value)({ $context: { data }, ...scope }),
    } as any);
  }

  it('reads native PostgreSQL expressions after a leading comment without changing result shape', async () => {
    const result = await run(`-- approved PostgreSQL report
      SELECT '7'::integer AS value, ('{"name":"native"}'::jsonb ->> 'name') AS name,
        CASE WHEN id = 1 THEN label ELSE 'other' END AS label
      FROM sql_native_boundary.records WHERE "tenantId" = 'A'`);
    expect(result.result).toHaveLength(2);
    expect(result.result[0]).toEqual([{ value: 7, name: 'native', label: 'public' }]);
  });

  it('creates and queries a view after a leading comment with casts and a legacy quoted template', async () => {
    await run(`-- approved view definition
      CREATE VIEW sql_native_boundary.report AS
      SELECT id::text AS id, label FROM sql_native_boundary.records
      WHERE "tenantId" = '{{$tenantContext.currentTenantId}}'`);
    expect((await run('SELECT * FROM sql_native_boundary.report')).result[0]).toEqual([{ id: '1', label: 'public' }]);
  });

  it('preserves multi-statement scripts, custom functions and dollar-quoted static bodies', async () => {
    await run(`CREATE FUNCTION sql_native_boundary.amount(value integer) RETURNS integer LANGUAGE sql
      AS $body$ SELECT value + 1 $body$;
      CREATE TABLE sql_native_boundary.ledger (total INTEGER);
      INSERT INTO sql_native_boundary.ledger VALUES (sql_native_boundary.amount(2));`);
    expect((await run('SELECT total FROM sql_native_boundary.ledger')).result[0]).toEqual([{ total: 3 }]);
  });

  it('keeps PostgreSQL casts and list templates usable while treating SQL-looking values as data', async () => {
    const value = "O'Reilly'; DELETE FROM sql_native_boundary.records; --";
    expect((await run('SELECT {{$context.data.value}}::text AS value', { value })).result[0]).toEqual([{ value }]);
    const result = await run(
      'SELECT id FROM sql_native_boundary.records WHERE id IN ({{$context.data.ids}}) ORDER BY id',
      { ids: [1, 2] },
    );
    expect(result.result[0]).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('retains the inherited transaction and database search path', async () => {
    await expect(
      db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query('SET LOCAL search_path TO sql_native_boundary', { transaction });
        expect((await run('SELECT label FROM records WHERE id = 1', {}, transaction)).result[0]).toEqual([
          { label: 'public' },
        ]);
        await run("UPDATE records SET label = 'changed' WHERE id = 1", {}, transaction);
        throw new Error('rollback native PostgreSQL write');
      }),
    ).rejects.toThrow('rollback native PostgreSQL write');
    expect((await run('SELECT label FROM sql_native_boundary.records WHERE id = 1')).result[0]).toEqual([
      { label: 'public' },
    ]);
  });
});
