import { getApp } from '@tachybase/plugin-workflow-test';

import { vi } from 'vitest';

import SQLInstruction from '../SQLInstruction';

describe('workflow SQL physical tenant boundary', () => {
  let app;
  let db;
  let instruction;

  beforeAll(async () => {
    app = await getApp();
    db = app.db;
    for (const [name, tenancy] of [
      ['sql_shared', 'shared'],
      ['sql_scoped', 'tenantScoped'],
      ['sql_inherited', 'tenantInherited'],
    ]) {
      db.collection({
        name,
        tenancy,
        timestamps: false,
        fields: [
          { name: 'label', type: 'string' },
          { name: 'tenantId', type: 'string' },
        ],
      });
    }
    await db.sync();
    db.collection({
      name: 'sql_quoted_shared',
      tableName: 'sql_sco`ped',
      tenancy: 'shared',
      timestamps: false,
      fields: [{ name: 'label', type: 'string' }],
    });
    await db.sequelize.query('CREATE TABLE "sql_sco`ped" (id INTEGER PRIMARY KEY, label TEXT)');
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = app.pm.get('workflow');
  });

  beforeEach(async () => {
    await db.sequelize.query('DROP TRIGGER IF EXISTS sql_shared_side_effect');
    await db.sequelize.query('DROP VIEW IF EXISTS sql_shared_view');
    for (const name of ['sql_shared', 'sql_scoped', 'sql_inherited']) {
      await db.getRepository(name).destroy({ filter: {} });
    }
    await db.getRepository('sql_shared').create({ values: { id: 1, label: 'public' } });
    await db.getRepository('sql_scoped').create({ values: { id: 1, label: 'private', tenantId: 'B' } });
    await db.sequelize.query('DELETE FROM "sql_sco`ped"');
    await db.sequelize.query('INSERT INTO "sql_sco`ped" VALUES (1, \'quoted public\')');
  });

  afterAll(() => app.destroy());

  async function run(sql: string, options = {}) {
    return instruction.run(
      { id: 1, config: { sql } },
      {},
      {
        execution: { get: () => null },
        options,
        getRepositoryContext: () => ({ state: { currentTenantId: 'A' } }),
        getParsedValue: (value) => value,
      },
    );
  }

  it('preserves shared SELECT/aggregate/join/CTE and DML in a mixed data source', async () => {
    await run("INSERT INTO sql_shared (id, label) VALUES (2, 'created')");
    await run("UPDATE sql_shared SET label = 'updated' WHERE id = 2");
    const result = await run(
      'WITH visible AS (SELECT * FROM sql_shared) SELECT count(v.id) AS total FROM visible v JOIN sql_shared s ON v.id = s.id',
    );
    expect(result.result[0]).toEqual([{ total: 2 }]);
    await run('DELETE FROM sql_shared WHERE id = 2');
    expect(await db.getRepository('sql_shared').count()).toBe(1);
  });

  it.each(['sql_scoped', 'sql_inherited'])(
    'rejects %s through direct, subquery and CTE paths even with an author supplied tenant predicate',
    async (table) => {
      for (const sql of [
        `SELECT * FROM ${table} WHERE tenantId = 'A'`,
        `SELECT * FROM sql_shared WHERE id IN (SELECT id FROM ${table})`,
        `WITH visible AS (SELECT * FROM ${table}) SELECT * FROM visible`,
      ]) {
        await expect(run(sql)).rejects.toThrow(/tenant-aware/);
      }
    },
  );

  it.each([
    'SELECT leak_tenants()',
    "SELECT load_extension('tenant_leak')",
    "SELECT * FROM json_each('[]')",
    'CALL leak_tenants()',
    "PREPARE p FROM 'SELECT * FROM sql_scoped'",
    "ATTACH DATABASE ':memory:' AS other",
    'PRAGMA writable_schema = 1',
    'SELECT 1; DELETE FROM sql_scoped',
  ])('rejects opaque or compound SQL before execution: %s', async (sql) => {
    await expect(run(sql)).rejects.toThrow(/SQL workflow/);
    expect(await db.getRepository('sql_scoped').count()).toBe(1);
  });

  it.each([
    "SELECT COUNT(*), lower(label), 2, 1 + 2, 'label' FROM sql_shared",
    'SELECT label, COUNT(*) AS total FROM sql_shared GROUP BY 1 ORDER BY 2 DESC',
    'SELECT label, id FROM sql_shared ORDER BY 2 DESC',
    'WITH x AS (SELECT lower(label) FROM sql_shared) SELECT * FROM x',
  ])('preserves native output names and positional grouping/ordering: %s', async (sql) => {
    const [expected] = await db.sequelize.query(sql);
    expect((await run(sql)).result[0]).toEqual(expected);
  });

  it.each(['SELECT label FROM sql_shared ORDER BY 2', 'SELECT label FROM sql_shared GROUP BY 0'])(
    'rejects invalid projection ordinal: %s',
    async (sql) => {
      await expect(run(sql)).rejects.toThrow(/ordinal.*range/);
    },
  );

  it('does not resolve a same-named table from another schema as shared', async () => {
    await expect(run('SELECT * FROM other.sql_shared')).rejects.toThrow(/SQL workflow/);
  });

  it('rejects a physical view even when runtime metadata labels it shared', async () => {
    db.collection({ name: 'sql_shared_view', tenancy: 'shared', fields: [{ name: 'label', type: 'string' }] });
    await db.sequelize.query('CREATE VIEW sql_shared_view AS SELECT id, label FROM sql_scoped');
    await expect(run('SELECT * FROM sql_shared_view')).rejects.toThrow(/SQL workflow/);
  });

  it('rejects shared writes with a trigger that can mutate tenant data', async () => {
    await db.sequelize.query(
      'CREATE TRIGGER sql_shared_side_effect AFTER UPDATE ON sql_shared BEGIN DELETE FROM sql_scoped; END',
    );
    await expect(run("UPDATE sql_shared SET label = 'unsafe'")).rejects.toThrow(/SQL workflow/);
    expect(await db.getRepository('sql_scoped').count()).toBe(1);
    // Read-only shared SQL remains usable even if the table has write triggers.
    expect((await run('SELECT label FROM sql_shared')).result[0]).toEqual([{ label: 'public' }]);
  });

  it('does not let trusted internal origin bypass the data boundary', async () => {
    await expect(run('SELECT * FROM sql_scoped', { executionOrigin: 'event-source' })).rejects.toThrow(/tenant-aware/);
  });

  it('keeps quoted identifiers and apostrophes as data rather than SQL syntax', async () => {
    await run("UPDATE `sql_shared` SET `label` = 'O''Reilly; -- text' WHERE `id` = 1");
    expect((await run('SELECT `label` FROM `sql_shared`')).result[0]).toEqual([{ label: "O'Reilly; -- text" }]);
  });

  it('permits foreign keys between shared tables', async () => {
    db.collection({ name: 'sql_shared_child', tenancy: 'shared', fields: [{ name: 'parentId', type: 'integer' }] });
    await db.sequelize.query(
      'CREATE TABLE IF NOT EXISTS sql_shared_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES sql_shared(id) ON DELETE CASCADE)',
    );
    await db.sequelize.query('INSERT INTO sql_shared_child (id, parentId) VALUES (1, 1)');
    await run('DELETE FROM sql_shared WHERE id = 1');
    expect(await db.getRepository('sql_shared_child').count()).toBe(0);
  });

  it('rejects cascades into a tenant table before modifying the shared parent', async () => {
    db.collection({
      name: 'sql_tenant_child',
      tenancy: 'tenantScoped',
      fields: [{ name: 'parentId', type: 'integer' }],
    });
    await db.sequelize.query(
      'CREATE TABLE sql_tenant_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES sql_shared(id) ON DELETE CASCADE)',
    );
    try {
      await db.sequelize.query('INSERT INTO sql_tenant_child VALUES (1, 1)');
      await expect(run('DELETE FROM sql_shared WHERE id = 1')).rejects.toThrow(/tenant-aware/);
      expect(await db.getRepository('sql_tenant_child').count()).toBe(1);
    } finally {
      await db.sequelize.query('DROP TABLE sql_tenant_child');
    }
  });

  it('rechecks runtime tenancy after asynchronous verification', async () => {
    const collection = db.getCollection('sql_shared');
    const query = db.sequelize.query.bind(db.sequelize);
    const spy = vi.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options) => {
      const result = await query(sql, options);
      if (/sqlite_(master|schema)/i.test(String(sql))) collection.options.tenancy = 'tenantScoped';
      return result;
    });
    try {
      await expect(run('SELECT * FROM sql_shared')).rejects.toThrow(/SQL workflow/);
    } finally {
      spy.mockRestore();
      collection.options.tenancy = 'shared';
    }
  });

  it('preserves embedded identifier quotes when reading a shared table', async () => {
    expect((await run('SELECT label FROM "sql_sco`ped"')).result[0]).toEqual([{ label: 'quoted public' }]);
    expect((await run('SELECT "q`uoted".label AS "l`abel" FROM "sql_sco`ped" AS "q`uoted"')).result[0]).toEqual([
      { 'l`abel': 'quoted public' },
    ]);
  });

  it.each(['UPDATE "sql_sco`ped" SET label = \'updated\' WHERE id = 1', 'DELETE FROM "sql_sco`ped" WHERE id = 1'])(
    'writes to the verified quoted table without touching its tenant lookalike: %s',
    async (sql) => {
      await run(sql);
      expect((await db.getRepository('sql_scoped').findOne())?.get('label')).toBe('private');
    },
  );

  it.each([
    ['CASCADE', 'NO ACTION', 'DELETE FROM sql_shared WHERE id = 1'],
    ['SET NULL', 'NO ACTION', 'DELETE FROM sql_shared WHERE id = 1'],
    ['NO ACTION', 'CASCADE', 'UPDATE sql_shared SET id = 9 WHERE id = 1'],
    ['NO ACTION', 'SET NULL', 'UPDATE sql_shared SET id = 9 WHERE id = 1'],
  ])('rejects tenant foreign-key effects despite parent-name casing (%s / %s)', async (onDelete, onUpdate, sql) => {
    db.collection({ name: 'sql_case_child', tenancy: 'tenantScoped', timestamps: false });
    await db.sequelize.query(
      `CREATE TABLE sql_case_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES SQL_SHARED(id) ON DELETE ${onDelete} ON UPDATE ${onUpdate})`,
    );
    try {
      await db.sequelize.query('INSERT INTO sql_case_child VALUES (1, 1)');
      await expect(run(sql)).rejects.toThrow(/tenant-aware/);
      expect(await db.getRepository('sql_shared').count({ filter: { id: 1 } })).toBe(1);
      const [children] = await db.sequelize.query('SELECT parentId FROM sql_case_child');
      expect(children).toEqual([{ parentId: 1 }]);
    } finally {
      await db.sequelize.query('DROP TABLE sql_case_child');
      db.removeCollection('sql_case_child');
    }
  });

  it('inspects foreign keys on a child whose name contains a quote', async () => {
    db.collection({
      name: 'sql_quoted_child',
      tableName: 'sql_ten`ant_child',
      tenancy: 'tenantScoped',
      timestamps: false,
    });
    await db.sequelize.query(
      'CREATE TABLE "sql_ten`ant_child" (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES sql_shared(id) ON DELETE CASCADE)',
    );
    try {
      await db.sequelize.query('INSERT INTO "sql_ten`ant_child" VALUES (1, 1)');
      await expect(run('DELETE FROM sql_shared WHERE id = 1')).rejects.toThrow(/tenant-aware/);
      const [children] = await db.sequelize.query('SELECT parentId FROM "sql_ten`ant_child"');
      expect(children).toEqual([{ parentId: 1 }]);
    } finally {
      await db.sequelize.query('DROP TABLE "sql_ten`ant_child"');
    }
  });

  it('keeps case-insensitive foreign keys usable between shared tables', async () => {
    db.collection({ name: 'sql_case_shared_child', tenancy: 'shared', timestamps: false });
    await db.sequelize.query(
      'CREATE TABLE sql_case_shared_child (id INTEGER PRIMARY KEY, parentId INTEGER REFERENCES SQL_SHARED(id) ON DELETE CASCADE)',
    );
    try {
      await db.sequelize.query('INSERT INTO sql_case_shared_child VALUES (1, 1)');
      await run('DELETE FROM sql_shared WHERE id = 1');
      const [children] = await db.sequelize.query('SELECT * FROM sql_case_shared_child');
      expect(children).toEqual([]);
    } finally {
      await db.sequelize.query('DROP TABLE sql_case_shared_child');
    }
  });
});
