import { CustomActionTrigger } from '../../../../module-event-source/src/server/trigger/CustomctionTrigger';
import WorkflowPlugin, { EXECUTION_STATUS, JOB_STATUS } from '../../../../module-workflow/src/server';
import { waitForWorkflowIdle } from '../../../../module-workflow/src/server/__tests__/utils';
import workflowTestTriggers from '../../../../plugin-workflow-test/src/server/triggers';
import { createTenantApp } from './utils';

describe('workflow financial query context', () => {
  let app: Awaited<ReturnType<typeof createTenantApp>>;
  let plugin: WorkflowPlugin;
  let user;
  const collectionName = 'workflowFinancialEntries';
  const sources = 'workflowFinanceSources';
  const accounts = 'workflowFinanceAccounts';
  const bankAccounts = 'workflowFinanceBankAccounts';
  const items = 'workflowFinanceItems';
  const ledgers = 'workflowFinanceLedgers';

  beforeAll(async () => {
    app = await createTenantApp({
      database: { dialect: 'sqlite', storage: ':memory:' },
      extraPlugins: [
        [
          WorkflowPlugin,
          {
            name: 'workflow',
            packageName: '@tachybase/module-workflow',
            workspaceSource: true,
            triggers: workflowTestTriggers,
          },
        ],
      ],
    });
    plugin = app.pm.get('workflow') as WorkflowPlugin;
    await app.db.getRepository('tenants').create({
      values: [
        { id: 'A', name: 'A', enabled: true },
        { id: 'A1', name: 'A1', parentId: 'A', enabled: true },
      ],
    });
    user = await app.db.getRepository('users').create({
      values: { username: 'financial-reader', roles: ['admin'], tenants: ['A'], defaultTenantId: 'A' },
    });
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: collectionName,
        tenancy: 'tenantScoped',
        fields: [
          { name: 'category', type: 'string' },
          { name: 'amount', type: 'integer' },
          { name: 'weight_or_amount', type: 'integer' },
          { name: 'unit_price', type: 'integer' },
          { name: 'additional_cost', type: 'integer' },
        ],
      },
    });
    await app.db.getCollection(collectionName).model.bulkCreate(
      [
        { category: 'cash', amount: 10, weight_or_amount: 2, unit_price: 3, additional_cost: 1, tenantId: 'A' },
        { category: 'bank', amount: 20, weight_or_amount: null, unit_price: 5, additional_cost: 2, tenantId: 'A' },
        { category: 'cash', amount: 90, weight_or_amount: 90, unit_price: 10, additional_cost: 5, tenantId: 'B' },
      ],
      { hooks: false },
    );
    for (const [name, fields] of [
      [ledgers, [{ name: 'name', type: 'string' }]],
      [
        accounts,
        [
          { name: 'name', type: 'string' },
          { name: 'title', type: 'string' },
          { name: 'sort', type: 'integer' },
          { name: 'glAccountId', type: 'integer' },
        ],
      ],
      [
        items,
        [
          { name: 'money', type: 'integer' },
          { name: 'accounts', type: 'belongsTo', target: accounts },
        ],
      ],
      [
        sources,
        [
          { name: 'category', type: 'string' },
          { name: 'status', type: 'string' },
          { name: 'approve_status', type: 'string' },
          { name: 'settlement', type: 'belongsTo', target: accounts, foreignKey: 'settlementId' },
          { name: 'waybill_id', type: 'belongsTo', target: accounts, foreignKey: 'waybillId' },
          { name: 'receipt', type: 'belongsTo', target: sources, foreignKey: 'receiptId' },
          { name: 'account', type: 'belongsTo', target: bankAccounts, foreignKey: 'accountId' },
          { name: 'otherPartyAccount', type: 'belongsTo', target: bankAccounts, foreignKey: 'otherPartyAccountId' },
          {
            name: 'accountItemList',
            type: 'belongsToMany',
            target: items,
            through: 'workflowFinanceLinks',
            foreignKey: 'entryId',
            otherKey: 'itemId',
          },
        ],
      ],
    ] as const) {
      app.db.collection({
        name,
        tenancy: 'tenantInherited',
        legacyDataTenantIds: ['A'],
        timestamps: false,
        createdBy: false,
        updatedBy: false,
        fields: [...fields, { name: 'tenantId', type: 'string' }],
      });
    }
    app.db.collection({
      name: bankAccounts,
      tenancy: 'shared',
      timestamps: false,
      fields: [
        { name: 'name', type: 'string' },
        { name: 'title', type: 'string' },
      ],
    });
    const linkCollection = app.db.getCollection('workflowFinanceLinks');
    linkCollection.options.tenancy = 'tenantInherited';
    linkCollection.options.legacyDataTenantIds = ['A'];
    linkCollection.setField('tenantId', { type: 'string' });
    await app.db.sync();
    await app.db.getCollection(accounts).model.bulkCreate([
      { id: 1, name: 'Local', title: 'Local bank', glAccountId: 1, tenantId: 'A' },
      { id: 2, name: 'Child', title: 'Child bank', glAccountId: 2, tenantId: 'A1' },
      { id: 3, name: 'Foreign', title: 'Foreign bank', glAccountId: 3, tenantId: 'B' },
      { id: 4, name: 'Legacy', title: 'Legacy bank', glAccountId: 4, tenantId: null },
    ]);
    await app.db.getCollection(ledgers).model.bulkCreate([
      { id: 1, name: 'Local ledger', tenantId: 'A' },
      { id: 2, name: 'Child ledger', tenantId: 'A1' },
      { id: 3, name: 'Foreign ledger', tenantId: 'B' },
      { id: 4, name: 'Legacy ledger', tenantId: null },
    ]);
    await app.db.getCollection(bankAccounts).model.bulkCreate([
      { id: 1, name: 'Local', title: 'Local bank' },
      { id: 2, name: 'Child', title: 'Child bank' },
      { id: 3, name: 'Shared', title: 'Shared bank' },
      { id: 4, name: 'Legacy', title: 'Legacy bank' },
    ]);
    await app.db.getCollection(items).model.bulkCreate([
      { id: 1, money: 10, accountsId: 1, tenantId: 'A' },
      { id: 2, money: 20, accountsId: 2, tenantId: 'A1' },
      { id: 3, money: 90, accountsId: 3, tenantId: 'B' },
      { id: 4, money: 30, accountsId: 3, tenantId: 'A' },
      { id: 5, money: 40, accountsId: 4, tenantId: null },
      { id: 6, money: 1000, accountsId: 1, tenantId: 'A' },
    ]);
    await app.db.getCollection(sources).model.bulkCreate(
      [
        { id: 1, category: '3', accountId: 1, otherPartyAccountId: 2, tenantId: 'A', receiptId: 2 },
        { id: 2, category: '4', accountId: 2, otherPartyAccountId: 3, tenantId: 'A1', receiptId: 1, settlementId: 1 },
        { id: 3, category: '3', accountId: 3, otherPartyAccountId: 1, tenantId: 'B', receiptId: 1 },
        { id: 4, category: '3', accountId: 4, otherPartyAccountId: 1, tenantId: null, receiptId: 3, settlementId: 3 },
        { id: 5, category: '3', accountId: 3, otherPartyAccountId: 1, tenantId: 'A', receiptId: 3 },
      ].map((row) => ({ ...row, status: '0', approve_status: '4' })),
      { hooks: false },
    );
    const through = linkCollection.model;
    await through.bulkCreate(
      [1, 2, 3, 4, 5, 6].map((itemId) => ({
        entryId: 1,
        itemId,
        tenantId: itemId === 6 ? 'B' : itemId === 2 ? 'A1' : itemId === 5 ? null : 'A',
      })),
    );
  });

  afterAll(() => app?.destroy());

  async function execute(code: string, filter: object = {}, tenantId: string | null = 'A') {
    const flow = await app.db
      .getRepository('workflows')
      .create({ values: { enabled: true, type: 'syncTrigger', sync: true } });
    await flow.createNode({
      type: 'data-mapping',
      config: {
        type: 'ts',
        code: `import { FilterParser } from '@tachybase/database';
          export default async (_data, { httpContext: ctx }) => { ${code} }`,
      },
    });
    await plugin.trigger(
      flow,
      {},
      {
        httpContext: {
          db: app.db,
          action: { params: { filter } },
          request: { query: { filter } },
          state: {
            currentTenantId: tenantId,
            currentTenant: tenantId ? { id: tenantId } : undefined,
            currentTenantDescendantIds: tenantId === 'A' ? ['A1'] : [],
            currentUser: { id: user.id },
            currentRole: 'admin',
          },
        },
      },
    );
    await waitForWorkflowIdle(app);
    const [execution] = await flow.getExecutions();
    const [job] = await execution.getJobs();
    return { job, execution };
  }

  it('parses a financial request filter without exposing the raw collection or losing tenant visibility', async () => {
    const { job, execution } = await execute(
      `
      const collection = ctx.db.getCollection('${collectionName}');
      const parser = new FilterParser(ctx.action.params.filter, { collection });
      const rows = await ctx.db.getModel('${collectionName}').findAll({
        ...parser.toSequelizeParams(), attributes: ['category', 'amount'], raw: true,
      });
      return { rows, rawCollectionHidden: collection.context === undefined };
    `,
      { category: 'cash' },
    );
    expect(job.result).toEqual({ rows: [{ category: 'cash', amount: 10 }], rawCollectionHidden: true });
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
    expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);
  });

  it('executes column projections and grouped sums without including foreign tenant amounts', async () => {
    const { job } = await execute(`
      const { sequelize } = ctx.db;
      return ctx.db.getModel('${collectionName}').findAll({
        attributes: [
          [sequelize.col('${collectionName}.category'), 'category'],
          [sequelize.fn('sum', sequelize.col('${collectionName}.amount')), 'total'],
        ],
        group: [sequelize.col('${collectionName}.category')], raw: true,
      }).then(rows => rows.sort((a, b) => a.category.localeCompare(b.category)));
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual([
      { category: 'bank', total: 20 },
      { category: 'cash', total: 10 },
    ]);
  });

  it('executes the transport cost SUM CAST COALESCE expression on scoped rows', async () => {
    const { job } = await execute(`
      const { sequelize } = ctx.db;
      return ctx.db.getModel('${collectionName}').findAll({
        attributes: [[sequelize.fn('sum', sequelize.cast(
          sequelize.literal('COALESCE(weight_or_amount, 0) * COALESCE(unit_price, 0) + COALESCE(additional_cost, 0)'),
          'double precision'
        )), 'total']], raw: true,
      });
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual([{ total: 9 }]);
  });

  it('groups association column sums through independently scoped includes', async () => {
    const { job } = await execute(`
      const { sequelize } = ctx.db;
      return ctx.db.getModel('${sources}').findAll({
        where: { id: 1 },
        attributes: [
          [sequelize.col('accountItemList.accounts.name'), 'accountName'],
          [sequelize.fn('sum', sequelize.col('accountItemList.money')), 'total'],
        ],
        include: [{ association: 'accountItemList', attributes: [], through: { attributes: [] },
          include: [{ association: 'accounts', attributes: [] }] }],
        group: [sequelize.col('accountItemList.accounts.name')], subQuery: false, raw: true,
      }).then(rows => rows.sort((a, b) => String(a.accountName).localeCompare(String(b.accountName))));
    `);

    expect(job.status, JSON.stringify(job.result)).toBe(JOB_STATUS.RESOLVED);
    expect(job.result).toEqual([
      { accountName: 'Child', total: 20 },
      { accountName: 'Legacy', total: 40 },
      { accountName: 'Local', total: 10 },
      { accountName: null, total: 30 },
    ]);
  });

  it('keeps inherited nested receipt associations and repository reads scoped to each target', async () => {
    const { job } = await execute(
      `
      const collection = ctx.db.getCollection('${sources}');
      const { where, include } = new FilterParser(ctx.request.query.filter, { collection }).toSequelizeParams();
      const fields = collection.fields;
      include.forEach(item => {
        if (fields.get(item.association)?.type === 'belongsToMany') item.through = { attributes: [] };
      });
      const rows = await ctx.db.getModel('${sources}').findAll({
        where: { ...(where || {}) },
        include: [{ association: 'accountItemList', attributes: ['id', 'money'],
          include: [{ association: 'accounts', attributes: ['id', 'name', 'sort', 'glAccountId'] }],
          through: { attributes: [] } }, ...include],
        subQuery: false, raw: false,
      });
      const entries = rows.flatMap(row => row.accountItemList || []);
      const glIds = entries.flatMap(item => item.accounts ? [item.accounts.glAccountId] : []);
      const ledgerRows = await ctx.db.getRepository('${ledgers}').find({
        filter: { id: { $in: glIds } }, fields: ['id', 'name'], sort: ['id'],
      });
      return { relationType: fields.get('accountItemList')?.type,
        rawModelsHidden: entries.every(item => item.db === undefined && item.constructor?.database === undefined && item.accounts?.db === undefined),
        entries: entries.sort((a, b) => a.id - b.id).map(item => [item.id, item.money, item.accounts?.name || null]),
        ledgers: ledgerRows.map(row => [row.id, row.name]) };
    `,
      { $and: [{ id: 1 }, { category: { $in: ['3', '4'] } }] },
    );

    expect(job.result).toEqual({
      relationType: 'belongsToMany',
      rawModelsHidden: true,
      entries: [
        [1, 10, 'Local'],
        [2, 20, 'Child'],
        [4, 30, null],
        [5, 40, 'Legacy'],
      ],
      ledgers: [
        [1, 'Local ledger'],
        [2, 'Child ledger'],
        [4, 'Legacy ledger'],
      ],
    });
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
  });

  it('keeps raw bank-statement association keys flat and shared targets free of tenant predicates', async () => {
    const { job } = await execute(`
      const collection = ctx.db.getCollection('${sources}');
      const { where, include } = new FilterParser(ctx.action.params.filter, { collection }).toSequelizeParams();
      return ctx.db.getModel('${sources}').findAll({ where: where || {}, attributes: ['id'],
        include: [{ association: 'otherPartyAccount', attributes: ['id', 'name', 'title'] },
          { association: 'account', attributes: ['id', 'name', 'title'] }, ...include],
        order: [], subQuery: false, raw: true,
      }).then(rows => rows.sort((a, b) => a.id - b.id).map(row =>
        [row.id, row['account.title'], row['otherPartyAccount.title'], row.account === undefined]));
    `);

    expect(job.result).toEqual([
      [1, 'Local bank', 'Child bank', true],
      [2, 'Child bank', 'Shared bank', true],
      [4, 'Legacy bank', 'Local bank', true],
      [5, 'Shared bank', 'Local bank', true],
    ]);
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
  });

  it.each([['accountItemList.accounts.name', 'Foreign', 'accountItemList', ['id', 'money']]])(
    'does not match a hidden target through a parsed %s filter',
    async (field, value, association, attributes) => {
      const { job } = await execute(
        `
      const collection = ctx.db.getCollection('${sources}');
      const { where, include } = new FilterParser(ctx.action.params.filter, { collection }).toSequelizeParams();
      include.forEach(item => {
        if (collection.fields.get(item.association)?.type === 'belongsToMany') item.through = { attributes: [] };
      });
      return ctx.db.getModel('${sources}').findAll({ where, attributes: ['id'],
        include: [{ association: '${association}', attributes: ${JSON.stringify(attributes)},
          ${association === 'accountItemList' ? "include: [{ association: 'accounts', attributes: ['name'] }], through: { attributes: [] }," : ''}
        }, ...include], subQuery: false, raw: true,
      });
    `,
        { [field]: value },
      );

      expect(job.result).toEqual([]);
      expect(job.status).toBe(JOB_STATUS.RESOLVED);
    },
  );

  it('keeps parsed shared account filters on visible bank-statement sources', async () => {
    const { job } = await execute(
      `
      const collection = ctx.db.getCollection('${sources}');
      const { where, include } = new FilterParser(ctx.action.params.filter, { collection }).toSequelizeParams();
      return ctx.db.getModel('${sources}').findAll({ where, attributes: ['id'],
        include: [{ association: 'account', attributes: ['title'] }, ...include], subQuery: false, raw: true,
      }).then(rows => rows.map(row => [row.id, row['account.title']]));
    `,
      { 'account.title': 'Shared bank' },
    );

    expect(job.result).toEqual([[5, 'Shared bank']]);
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
  });

  it.each([
    {
      name: 'receipt absence filters',
      filter: {
        $and: [
          { 'settlement.id.$notExists': true },
          { 'waybill_id.id.$notExists': true },
          { status: { $ne: '1' } },
          { category: { $eq: '3' } },
          { approve_status: { $eq: '4' } },
        ],
      },
      expected: [1, 4, 5],
    },
    {
      name: 'bank receipt approval filters',
      filter: {
        $and: [
          { status: { $ne: '1' } },
          { receipt: { approve_status: { $eq: '4' } } },
          { receipt: { status: { $ne: '1' } } },
        ],
      },
      expected: [1, 2],
    },
  ])('preserves $name together with tenant and category conditions', async ({ filter, expected }) => {
    const { job } = await execute(
      `
      const collection = ctx.db.getCollection('${sources}');
      const filter = { $and: [ctx.action.params.filter, { category: { $in: ['3', '4'] } }] };
      const { where, include } = new FilterParser(filter, { collection }).toSequelizeParams();
      return ctx.db.getModel('${sources}').findAll({ where, attributes: ['id'],
        include: [{ association: 'account', attributes: ['title'] }, ...include], subQuery: false, raw: true,
      }).then(rows => rows.map(row => row.id).sort((a, b) => a - b));
    `,
      { $and: [filter, { $or: [{ tenantId: { $in: ['A', 'A1'] } }, { tenantId: null }] }] },
    );

    expect(job.result).toEqual(expected);
    expect(job.status).toBe(JOB_STATUS.RESOLVED);
  });

  it('refuses native include capabilities and missing tenant context', async () => {
    const unsafe = await execute(`
      return ctx.db.getModel('${sources}').findAll({ include: [{ all: true }] });
    `);
    expect(unsafe.job.status).toBe(JOB_STATUS.ERROR);
    expect(unsafe.job.result).toMatch(/available/);
    const missing = await execute(
      `
      return ctx.db.getModel('${sources}').findAll({ include: [{ association: 'account' }] });
    `,
      {},
      null,
    );
    expect(missing.job.status).toBe(JOB_STATUS.ERROR);
    expect(missing.job.result).toMatch(/tenant/i);
  });

  it('executes a custom financial action through the authenticated resource and workflow path', async () => {
    const flow = await app.db.getRepository('workflows').create({
      values: { enabled: true, type: 'syncTrigger', sync: true },
    });
    await flow.createNode({
      type: 'data-mapping',
      config: {
        type: 'ts',
        code: `import { FilterParser } from '@tachybase/database';
          export default async (_data, { httpContext: ctx }) => {
            const collection = ctx.db.getCollection('${sources}');
            const { where, include } = new FilterParser(ctx.action.params.values.filter, { collection }).toSequelizeParams();
            const rows = await ctx.db.getModel('${sources}').findAll({ where, attributes: ['id'],
              include: [{ association: 'account', attributes: ['title'] }, ...include], subQuery: false, raw: true,
            });
            ctx.body = rows.map(row => [row.id, row['account.title']]);
          }`,
      },
    });
    new CustomActionTrigger(app).load({
      id: 1002,
      code: '',
      workflowKey: flow.key,
      options: { resourceName: 'workflowFinancialApi', actionName: 'group', failurePolicy: 'block' },
    } as any);

    const response = await app
      .agent()
      .login(user)
      .post('/workflowFinancialApi:group')
      .send({
        filter: { 'account.title': 'Shared bank' },
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [[5, 'Shared bank']] });
    const [execution] = await flow.getExecutions();
    expect(execution.get('tenantId')).toBe('A');
    expect(execution.get('authContext')).toMatchObject({ currentUserId: user.id, currentRole: 'admin' });
    expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);
  });
});
