import { getApp } from '@tachybase/plugin-workflow-test';

import SQLInstruction, { assertSqlTenantBoundary } from '../SQLInstruction';

describe('workflow > instructions > sql > context', () => {
  let app;
  let instruction;

  beforeAll(async () => {
    app = await getApp();
    app.db.collection({ name: 'tenant_records', tenancy: 'tenantScoped', fields: [] });
    app.db.collection({ name: 'shared_lookups', tenancy: 'shared', fields: [] });
    await app.db.sync();
    instruction = Object.create(SQLInstruction.prototype);
    instruction.workflow = app.pm.get('workflow');
  });
  afterAll(() => app.destroy());

  it('should expose only tenant-safe repository context to SQL templates', async () => {
    let parsedScope: any;
    const repositoryContext = {
      app: { secret: true },
      db: { secret: true },
      state: {
        currentTenantId: 'tenant-a',
        currentTenant: { id: 'tenant-a' },
        currentTenantDescendantIds: ['tenant-b'],
        currentTenancyMode: 'tenantInherited',
        currentLegacyDataTenantIds: ['tenant-a'],
        token: 'secret-token',
      },
      stack: ['node-a'],
    };
    const result = await instruction.run(
      { id: 1, config: {} },
      {},
      {
        execution: { get: () => null },
        options: {},
        getRepositoryContext: () => repositoryContext,
        getParsedValue: (_value, _nodeId, scope) => {
          parsedScope = scope;
          return 'SELECT 1 AS value';
        },
      },
    );

    expect(parsedScope.$repositoryContext).not.toHaveProperty('app');
    expect(parsedScope.$repositoryContext).not.toHaveProperty('db');
    expect(parsedScope.$repositoryContext.state).toEqual({
      currentTenant: { id: 'tenant-a' },
      currentTenantId: 'tenant-a',
      currentTenantDescendantIds: ['tenant-b'],
      currentTenancyMode: 'tenantInherited',
      currentLegacyDataTenantIds: ['tenant-a'],
    });
    expect(parsedScope.$tenantContext).toEqual(parsedScope.$repositoryContext.state);
    expect(result.result[0]).toEqual([{ value: 1 }]);
  });

  it('blocks tenant-aware SQL before executing the statement', () => {
    expect(() => assertSqlTenantBoundary(app.db, 'SELECT * FROM tenant_records')).toThrow(/tenant-aware/);
  });

  it('allows configured shared collections in a mixed data source', () => {
    expect(() => assertSqlTenantBoundary(app.db, 'SELECT * FROM shared_lookups')).not.toThrow();
  });

  it('fails closed for unconfigured tables', () => {
    expect(() => assertSqlTenantBoundary(app.db, 'SELECT * FROM external_table')).toThrow(/unconfigured/);
  });
});
