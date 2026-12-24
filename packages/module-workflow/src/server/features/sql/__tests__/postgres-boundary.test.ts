import { Database } from '@tego/server';

import SQLInstruction from '../SQLInstruction';
import { quoteSqlIdentifier } from '../tenant-boundary';

const port = Number(process.env.SQL_BOUNDARY_PG_PORT);

describe('workflow SQL identifier quoting', () => {
  it.each([
    ['postgres', 'table"name', '"table""name"'],
    ['sqlite', 'table`name', '`table``name`'],
    ['mysql', 'table`name', '`table``name`'],
    ['mariadb', 'table`name', '`table``name`'],
  ])('escapes identifier delimiters for %s', (dialect, name, quoted) => {
    expect(quoteSqlIdentifier(dialect, name)).toBe(quoted);
  });

  it.each(['', 'table\0name'])('rejects invalid identifiers: %s', (name) => {
    expect(() => quoteSqlIdentifier('postgres', name)).toThrow(/invalid identifier/);
  });

  it('rejects unsupported SQL dialects', () => {
    expect(() => quoteSqlIdentifier('oracle', 'table')).toThrow(/unsupported database dialect/);
  });
});

describe.skipIf(!port)('workflow SQL PostgreSQL physical boundary', () => {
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
      schema: 'sql_boundary',
      logging: false,
    });
    await db.sequelize.query('CREATE SCHEMA sql_boundary');
    await db.sequelize.query('CREATE SCHEMA sql_boundary_other');
    for (const [name, tenancy] of [
      ['sql_shared', 'shared'],
      ['sql_scoped', 'tenantScoped'],
    ]) {
      db.collection({
        name,
        schema: 'sql_boundary',
        tenancy,
        timestamps: false,
        fields: [{ name: 'label', type: 'string' }],
      });
    }
    await db.sync();
    await db.sequelize.query("INSERT INTO sql_boundary.sql_shared (label) VALUES ('public')");
    await db.sequelize.query("INSERT INTO sql_boundary.sql_scoped (label) VALUES ('private')");
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = {
      app: { dataSourceManager: { dataSources: new Map([['main', { collectionManager: { db } }]]) } },
      useDataSourceTransaction: (_source, transaction) => transaction,
    };
  });

  afterAll(async () => {
    await db?.sequelize.query('DROP SCHEMA IF EXISTS sql_boundary CASCADE');
    await db?.sequelize.query('DROP SCHEMA IF EXISTS sql_boundary_other CASCADE');
    await db?.close();
  });

  function run(sql: string, transaction?) {
    return instruction.run(
      { id: 1, config: { sql } },
      {},
      {
        execution: { get: () => null },
        options: {},
        transaction,
        getRepositoryContext: () => ({ state: { currentTenantId: 'A' } }),
        getParsedValue: (value) => value,
      },
    );
  }

  it('allows shared CRUD/CTE/aggregates and parameterized apostrophes without touching the tenant table', async () => {
    await run("INSERT INTO sql_shared (label) VALUES ('O''Reilly; -- literal')");
    await run("UPDATE sql_shared SET label = 'updated' WHERE label = 'O''Reilly; -- literal'");
    const result = await run('WITH visible AS (SELECT id FROM sql_shared) SELECT count(id) AS total FROM visible');
    expect(Number(result.result[0][0].total)).toBe(2);
    await run("DELETE FROM sql_shared WHERE label = 'updated'");
    expect((await run('SELECT label FROM sql_shared')).result[0]).toEqual([{ label: 'public' }]);
  });

  it('rejects functions, dynamic SQL, multi-statements and tenant references', async () => {
    await db.sequelize.query(
      "CREATE FUNCTION sql_boundary.leak() RETURNS text LANGUAGE sql AS 'SELECT label FROM sql_boundary.sql_scoped LIMIT 1'",
    );
    for (const sql of [
      'SELECT sql_boundary.leak()',
      'SELECT leak()',
      'SELECT * FROM sql_scoped',
      'SELECT 1; SELECT * FROM sql_scoped',
      "DO 'BEGIN NULL; END'",
    ]) {
      await expect(run(sql)).rejects.toThrow(/SQL workflow/);
    }
  });

  it('preserves embedded quotes for the verified physical table and aliases', async () => {
    db.collection({
      name: 'sql_pg_quoted_shared',
      tableName: 'sql_sco"ped',
      schema: 'sql_boundary',
      tenancy: 'shared',
      timestamps: false,
      fields: [{ name: 'label', type: 'string' }],
    });
    await db.sequelize.query('CREATE TABLE sql_boundary."sql_sco""ped" (id integer PRIMARY KEY, label text)');
    await db.sequelize.query('INSERT INTO sql_boundary."sql_sco""ped" VALUES (1, \'quoted public\')');
    expect((await run('SELECT "q""uoted".label AS "l""abel" FROM "sql_sco""ped" AS "q""uoted"')).result[0]).toEqual([
      { 'l"abel': 'quoted public' },
    ]);
    await run('UPDATE "sql_sco""ped" SET label=\'updated\' WHERE id=1');
    expect((await run('SELECT label FROM "sql_sco""ped"')).result[0]).toEqual([{ label: 'updated' }]);
    await run('DELETE FROM "sql_sco""ped" WHERE id=1');
    const [tenantRows] = await db.sequelize.query('SELECT label FROM sql_boundary.sql_scoped');
    expect(tenantRows).toEqual([{ label: 'private' }]);
  });

  it('qualifies registered tables against search_path shadowing and rejects unregistered schemas', async () => {
    await db.sequelize.query('CREATE TABLE sql_boundary_other.sql_shared (id integer, label text)');
    await db.sequelize.query("INSERT INTO sql_boundary_other.sql_shared VALUES (1, 'private shadow')");
    await expect(run('SELECT * FROM sql_boundary_other.sql_shared')).rejects.toThrow(/SQL workflow/);
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query('SET LOCAL search_path TO sql_boundary_other, public', { transaction });
      expect((await run('SELECT label FROM sql_shared', transaction)).result[0]).toEqual([{ label: 'public' }]);
      const [paths] = await db.sequelize.query("SELECT current_setting('search_path') AS path", { transaction });
      expect(paths[0].path).toBe('sql_boundary_other, public');
    });
  });

  it('pins objects against replacement until the inherited transaction ends', async () => {
    const transaction = await db.sequelize.transaction();
    const competing = await db.sequelize.transaction();
    try {
      await run('SELECT label FROM sql_shared', transaction);
      await db.sequelize.query("SET LOCAL lock_timeout='150ms'", { transaction: competing });
      await expect(
        db.sequelize.query('ALTER TABLE sql_boundary.sql_shared RENAME TO replaced_shared', { transaction: competing }),
      ).rejects.toThrow(/lock timeout/);
    } finally {
      await competing.rollback();
      await transaction.rollback();
    }
  });

  it('restores an inherited transaction search_path after a JavaScript boundary rejection', async () => {
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query('SET LOCAL search_path TO sql_boundary_other, public', { transaction });
      db.getCollection('sql_scoped').options.tenancy = 'shared';
      await db.sequelize.query('ALTER TABLE sql_boundary.sql_scoped ENABLE ROW LEVEL SECURITY', { transaction });
      try {
        await expect(run('SELECT * FROM sql_scoped', transaction)).rejects.toThrow(/SQL workflow/);
        const [rows] = await db.sequelize.query("SELECT current_setting('search_path') AS path", { transaction });
        expect(rows[0].path).toBe('sql_boundary_other, public');
      } finally {
        db.getCollection('sql_scoped').options.tenancy = 'tenantScoped';
        await db.sequelize.query('ALTER TABLE sql_boundary.sql_scoped DISABLE ROW LEVEL SECURITY', { transaction });
      }
    });
  });

  it('allows shared foreign-key writes but blocks a cascade into tenant-aware data', async () => {
    db.collection({
      name: 'sql_shared_child',
      schema: 'sql_boundary',
      tenancy: 'shared',
      timestamps: false,
      fields: [{ name: 'parentId', type: 'integer' }],
    });
    await db.getCollection('sql_shared_child').model.sync();
    await db.sequelize.query(
      'ALTER TABLE sql_boundary.sql_shared_child ADD CONSTRAINT shared_parent FOREIGN KEY ("parentId") REFERENCES sql_boundary.sql_shared(id) ON DELETE CASCADE',
    );
    await run("INSERT INTO sql_shared (id, label) VALUES (98, 'parent')");
    await run('INSERT INTO sql_shared_child (id, "parentId") VALUES (1, 98)');
    await run('DELETE FROM sql_shared WHERE id=98');
    expect((await run('SELECT * FROM sql_shared_child')).result[0]).toEqual([]);
    await db.sequelize.query(
      'ALTER TABLE sql_boundary.sql_scoped ADD COLUMN parent_id integer REFERENCES sql_boundary.sql_shared(id) ON DELETE CASCADE',
    );
    try {
      await db.sequelize.query('UPDATE sql_boundary.sql_scoped SET parent_id=1');
      await expect(run('DELETE FROM sql_shared WHERE id=1')).rejects.toThrow(/tenant-aware/);
      expect((await run('SELECT label FROM sql_shared')).result[0]).toEqual([{ label: 'public' }]);
    } finally {
      await db.sequelize.query('ALTER TABLE sql_boundary.sql_scoped DROP COLUMN IF EXISTS parent_id');
    }
  });

  it.each([
    'SELECT COUNT(*), lower(label), 2 FROM sql_shared GROUP BY label',
    'SELECT label, COUNT(*) AS total FROM sql_shared GROUP BY 1 ORDER BY 2 DESC',
    "SELECT 'constant', lower(label) AS display FROM sql_shared ORDER BY 2",
  ])('preserves PostgreSQL output names and projection ordinals: %s', async (sql) => {
    const native = await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query('SET LOCAL search_path TO sql_boundary, public', { transaction });
      return db.sequelize.query(sql, { transaction });
    });
    const rows = (await run(sql)).result[0];
    expect(rows.map((row) => Object.keys(row))).toEqual(native[0].map((row) => Object.keys(row)));
    for (const [index, row] of rows.entries()) {
      for (const [name, value] of Object.entries(native[0][index])) {
        // PostgreSQL may infer unknown standalone bind values as text.
        expect(typeof value === 'number' ? Number(row[name]) : row[name]).toEqual(value);
      }
    }
  });

  it('rejects expression indexes that can execute user functions during shared writes', async () => {
    await db.sequelize.query(
      "CREATE FUNCTION sql_boundary.index_label(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1'",
    );
    await db.sequelize.query(
      'CREATE INDEX sql_expression ON sql_boundary.sql_shared (sql_boundary.index_label(label))',
    );
    try {
      await expect(run("UPDATE sql_shared SET label='unsafe'")).rejects.toThrow(/SQL workflow/);
    } finally {
      await db.sequelize.query('DROP INDEX sql_boundary.sql_expression');
    }
  });

  it('rejects physical views and confines inherited reads to the configured parent table', async () => {
    db.collection({ name: 'sql_view', schema: 'sql_boundary', tenancy: 'shared', fields: [] });
    await db.sequelize.query('CREATE VIEW sql_boundary.sql_view AS SELECT * FROM sql_boundary.sql_scoped');
    await expect(run('SELECT * FROM sql_view')).rejects.toThrow(/SQL workflow/);
    await db.sequelize.query('CREATE TABLE sql_boundary_other.child () INHERITS (sql_boundary.sql_shared)');
    await db.sequelize.query("INSERT INTO sql_boundary_other.child (label) VALUES ('inherited child')");
    try {
      expect((await run('SELECT label FROM sql_shared')).result[0]).toEqual([{ label: 'public' }]);
    } finally {
      await db.sequelize.query('DROP TABLE sql_boundary_other.child');
    }
  });

  it('rejects executable defaults and triggers on shared writes while retaining safe reads', async () => {
    await db.sequelize.query(
      "CREATE FUNCTION sql_boundary.side_effect() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN DELETE FROM sql_boundary.sql_scoped; RETURN NEW; END'",
    );
    await db.sequelize.query(
      'CREATE TRIGGER sql_side_effect BEFORE UPDATE ON sql_boundary.sql_shared FOR EACH ROW EXECUTE FUNCTION sql_boundary.side_effect()',
    );
    try {
      await expect(run("UPDATE sql_shared SET label = 'unsafe'")).rejects.toThrow(/SQL workflow/);
      expect((await run('SELECT label FROM sql_shared')).result[0]).toEqual([{ label: 'public' }]);
    } finally {
      await db.sequelize.query('DROP TRIGGER sql_side_effect ON sql_boundary.sql_shared');
    }
    await db.sequelize.query(
      "CREATE OR REPLACE FUNCTION sql_boundary.leak() RETURNS text LANGUAGE sql AS 'SELECT label FROM sql_boundary.sql_scoped LIMIT 1'",
    );
    await db.sequelize.query('ALTER TABLE sql_boundary.sql_shared ALTER COLUMN label SET DEFAULT sql_boundary.leak()');
    try {
      await expect(run('INSERT INTO sql_shared (id) VALUES (99)')).rejects.toThrow(/SQL workflow/);
    } finally {
      await db.sequelize.query('ALTER TABLE sql_boundary.sql_shared ALTER COLUMN label DROP DEFAULT');
    }
  });
});
