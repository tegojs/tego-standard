import { getApp } from '@tachybase/plugin-workflow-test';

import { JOB_STATUS } from '../../../constants';
import Processor from '../../../Processor';
import { triggerWorkflowAndGetExecution } from '../../../utils';
import SQLInstruction from '../SQLInstruction';

describe('workflow SQL native compatibility', () => {
  let app;
  let db;
  let plugin;
  let instruction;

  beforeAll(async () => {
    app = await getApp();
    db = app.db;
    db.collection({
      name: 'sql_native_records',
      tenancy: 'tenantScoped',
      timestamps: false,
      fields: [
        { name: 'label', type: 'string' },
        { name: 'tenantId', type: 'string' },
      ],
    });
    await db.sync();
    plugin = app.pm.get('workflow');
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = plugin;
  });

  beforeEach(async () => {
    await db.sequelize.query('DROP VIEW IF EXISTS sql_native_report');
    await db.sequelize.query('DELETE FROM sql_native_records');
    await db.sequelize.query("INSERT INTO sql_native_records (id, label, tenantId) VALUES (1, 'public', 'A')");
    await db.sequelize.query("INSERT INTO sql_native_records (id, label, tenantId) VALUES (2, 'private', 'B')");
  });

  afterAll(() => app.destroy());

  function run(sql: string, data = {}, transaction?) {
    const node = { id: 1, branchIndex: null, config: { sql } };
    const processor = new Processor(
      { workflowId: 0, context: { data }, tenantContext: { currentTenantId: 'A' } } as any,
      { plugin, transaction },
    );
    processor.nodesMap.set(node.id, node as any);
    return instruction.run(node as any, {}, processor);
  }

  it('preserves native comments, expressions, unions and result shape for configured SQL', async () => {
    const result = await run(`SELECT CASE WHEN id = 1 THEN CAST(id AS TEXT) ELSE label END AS value
      FROM sql_native_records WHERE tenantId = 'A'
      -- approved report
      UNION ALL SELECT 'summary' /* native SQL remains intact */`);
    expect(result.status).toBe(JOB_STATUS.RESOLVED);
    expect(result.result).toHaveLength(2);
    expect(result.result[0]).toEqual([{ value: '1' }, { value: 'summary' }]);
  });

  it('creates and queries a native view with a quoted template value', async () => {
    await run(
      "CREATE VIEW sql_native_report AS SELECT label FROM sql_native_records WHERE tenantId = '{{$tenantContext.currentTenantId}}'",
    );
    expect((await run('SELECT label FROM sql_native_report')).result[0]).toEqual([{ label: 'public' }]);
  });

  it.each(["SELECT '{{$context.data.value}}' AS value", 'SELECT {{$context.data.value}} AS value'])(
    'keeps request-controlled apostrophes and SQL fragments as data: %s',
    async (sql) => {
      const value = "O'Reilly'; DELETE FROM sql_native_records; --";
      expect((await run(sql, { value })).result[0]).toEqual([{ value }]);
      expect((await run('SELECT COUNT(*) AS total FROM sql_native_records')).result[0]).toEqual([{ total: 2 }]);
    },
  );

  it('preserves quoted template prefixes, suffixes and list values', async () => {
    const result = await run(
      "SELECT label FROM sql_native_records WHERE label LIKE '%{{$context.data.text}}%' AND id IN ({{$context.data.ids}})",
      { text: 'ub', ids: [1, 2] },
    );
    expect(result.result[0]).toEqual([{ label: 'public' }]);
  });

  it('resolves persisted completed SQL node output through the real processor job scope', async () => {
    const workflow = await db.getCollection('workflows').model.create({
      enabled: false,
      sync: true,
      type: 'collection',
      config: { collection: 'posts', mode: 1 },
    });
    const source = await workflow.createNode({
      key: 'source',
      type: 'sql',
      config: { sql: "SELECT 'O''Reilly' AS label, 1 AS id" },
    });
    const downstream = await workflow.createNode({
      type: 'sql',
      upstreamId: source.id,
      config: {
        sql: "SELECT '{{$jobsMapByNodeKey.source.0.0.label}}' AS label, {{$jobsMapByNodeKey.source.0.0.id}} AS id",
      },
    });
    await source.setDownstream(downstream);
    const execution = await triggerWorkflowAndGetExecution(plugin, workflow, { data: {} }, {}, db);
    const jobs = await execution.getJobs({ order: [['id', 'ASC']] });
    expect(jobs.map((job) => job.status)).toEqual([JOB_STATUS.RESOLVED, JOB_STATUS.RESOLVED]);
    expect(jobs[1].result[0]).toEqual([{ label: "O'Reilly", id: 1 }]);
  });

  it('preserves the ISO representation of dates inside legacy quoted templates', async () => {
    const value = new Date('2026-01-02T03:04:05.000Z');
    expect((await run("SELECT '{{$context.data.value}}' AS value", { value })).result[0]).toEqual([
      { value: '2026-01-02T03:04:05.000Z' },
    ]);
  });

  it.each(['ORDER BY', 'GROUP BY'])('keeps ordinary value templates after FROM and %s usable', async (clause) => {
    const result = await run(
      `SELECT COUNT(*) AS total FROM sql_native_records ${clause} CASE WHEN {{$context.data.value}} = 1 THEN 1 ELSE id END`,
      { value: 1 },
    );
    expect(result.result[0]).toEqual([{ total: 2 }]);
  });

  it('retains the caller transaction for native writes', async () => {
    await expect(
      db.sequelize.transaction(async (transaction) => {
        await run("UPDATE sql_native_records SET label = 'changed' WHERE id = 1", {}, transaction);
        throw new Error('rollback native write');
      }),
    ).rejects.toThrow('rollback native write');
    expect((await run('SELECT label FROM sql_native_records WHERE id = 1')).result[0]).toEqual([{ label: 'public' }]);
  });

  it('does not evaluate templates in comments', async () => {
    const result = await run("SELECT 1 AS value -- '{{$context.data.attack}}'", {
      attack: '\nDELETE FROM sql_native_records; --',
    });
    expect(result.result[0]).toEqual([{ value: 1 }]);
    expect((await run('SELECT COUNT(*) AS total FROM sql_native_records')).result[0]).toEqual([{ total: 2 }]);
  });

  it('does not accept a request value as an entire SQL statement', async () => {
    await expect(run('{{$context.data.sql}}', { sql: 'DELETE FROM sql_native_records' })).rejects.toThrow();
    expect((await run('SELECT COUNT(*) AS total FROM sql_native_records')).result[0]).toEqual([{ total: 2 }]);
  });

  it.each([
    '"{{$context.data.table}}"',
    '{{$context.data.table}}',
    "'{{$context.data.table}}'",
    "(('{{$context.data.table}}'))",
  ])('rejects a request-controlled table identifier: %s', async (table) => {
    await expect(run(`SELECT * FROM ${table}`, { table: 'sql_native_records' })).rejects.toThrow(
      /template.*identifier/i,
    );
  });
});
