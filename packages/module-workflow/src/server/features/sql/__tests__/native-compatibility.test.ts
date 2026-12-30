import { getApp } from '@tachybase/plugin-workflow-test';

import { JOB_STATUS } from '../../../constants';
import Processor from '../../../Processor';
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
      timestamps: false,
      fields: [
        { name: 'label', type: 'string' },
        { name: 'tenant', type: 'string' },
      ],
    });
    await db.sync();
    plugin = app.pm.get('workflow');
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = plugin;
  });

  beforeEach(async () => {
    await db.sequelize.query('DELETE FROM sql_native_records');
    await db.sequelize.query("INSERT INTO sql_native_records (id, label, tenant) VALUES (1, 'public', 'A')");
    await db.sequelize.query("INSERT INTO sql_native_records (id, label, tenant) VALUES (2, 'private', 'B')");
  });

  afterAll(() => app.destroy());

  function run(sql: string, transaction?) {
    const node = { id: 1, branchIndex: null, config: { sql } };
    const processor = new Processor(
      { workflowId: 0, context: { data: {} }, tenantContext: { currentTenantId: 'A' } } as any,
      { plugin, transaction },
    );
    processor.nodesMap.set(node.id, node as any);
    return instruction.run(node as any, {}, processor);
  }

  it('preserves native comments, expressions, unions and result shape for configured SQL', async () => {
    const result = await run(`SELECT CASE WHEN id = 1 THEN 'first' ELSE label END AS value
      FROM sql_native_records WHERE tenant = 'A'
      -- approved report
      UNION ALL SELECT 'summary' /* native SQL remains intact */`);
    expect(result.status).toBe(JOB_STATUS.RESOLVED);
    expect(result.result).toHaveLength(2);
    expect(result.result[0]).toHaveLength(2);
    expect(result.result[0]).toEqual(expect.arrayContaining([{ value: 'first' }, { value: 'summary' }]));
  });

  it('retains the caller transaction for native writes', async () => {
    await expect(
      db.sequelize.transaction(async (transaction) => {
        await run("UPDATE sql_native_records SET label = 'changed' WHERE id = 1", transaction);
        expect((await run('SELECT label FROM sql_native_records WHERE id = 1', transaction)).result[0]).toEqual([
          { label: 'changed' },
        ]);
        throw new Error('rollback native write');
      }),
    ).rejects.toThrow('rollback native write');
    expect((await run('SELECT label FROM sql_native_records WHERE id = 1')).result[0]).toEqual([{ label: 'public' }]);
  });
});
