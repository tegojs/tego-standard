import { createMockServer, type MockServer } from '@tachybase/test';

import { waitForFastAssertion, waitForWorkflowIdle } from '../../utils';

describe('DateFieldScheduleTrigger tenant context', () => {
  let app: MockServer;

  afterEach(async () => {
    if (app) {
      await app.db.getRepository('workflows').update({ values: { enabled: false }, filter: {} });
      await waitForWorkflowIdle(app);
      await app.destroy();
    }
  });

  it.each(['plain', 'orm'])(
    'keeps saved tenant and actor snapshots from %s state when a delayed record runs',
    async (kind) => {
      app = await createMockServer({
        database: { dialect: 'sqlite', storage: ':memory:' },
        plugins: ['error-handler', 'collection', 'user', 'workflow'],
      });
      app.db.collection({
        name: 'tenants',
        autoGenId: false,
        fields: [
          { name: 'id', type: 'string', primaryKey: true },
          { name: 'enabled', type: 'boolean' },
        ],
      });
      app.db.collection({ name: 'sharedDateScheduleSources', fields: [{ name: 'scheduledAt', type: 'date' }] });
      app.db.collection({
        name: 'dateScheduleResults',
        tenancy: 'tenantScoped',
        fields: [
          { name: 'tenantId', type: 'string' },
          { name: 'label', type: 'string' },
        ],
      });
      await app.db.sync();

      await app.db.getCollection('tenants').model.bulkCreate([
        { id: 'tenant-a', enabled: true },
        { id: 'tenant-b', enabled: true },
      ]);
      const tenant = await app.db.getRepository('tenants').findOne({ filterByTk: 'tenant-a' });
      const actor = await app.db
        .getRepository('users')
        .create({ values: { username: 'schedule-actor', nickname: 'Saved actor' } });
      const actorId = actor.get('id');

      const workflow = await app.db.getRepository('workflows').create({
        values: {
          type: 'schedule',
          enabled: true,
          config: {
            mode: 1,
            collection: 'sharedDateScheduleSources',
            startsOn: { field: 'scheduledAt' },
          },
        },
      });
      await workflow.createNode({
        type: 'create',
        config: {
          collection: 'dateScheduleResults',
          params: { values: { label: 'scheduled from tenant-a' } },
        },
      });

      const due = new Date(Math.ceil((Date.now() + 2500) / 1000) * 1000);
      const saveContext = {
        state: {
          currentTenant: kind === 'orm' ? tenant : tenant.toJSON(),
          currentTenantId: 'tenant-a',
          currentTenantDescendantIds: [],
          currentLegacyDataTenantIds: [],
          currentTenancyMode: 'tenantScoped',
          currentUser: kind === 'orm' ? actor : actor.toJSON(),
          currentRole: 'admin',
          requestLabel: 'saved request',
        },
      };
      await app.db.getRepository('sharedDateScheduleSources').create({
        values: { scheduledAt: due },
        context: saveContext,
      });

      if (kind === 'orm') {
        tenant.setDataValue('id', 'tenant-b');
        actor.setDataValue('id', actorId + 1000);
        actor.setDataValue('nickname', 'Changed actor');
      } else {
        saveContext.state.currentTenant.id = 'tenant-b';
        saveContext.state.currentUser.id = actorId + 1000;
        saveContext.state.currentUser.nickname = 'Changed actor';
      }
      saveContext.state.currentTenantId = 'tenant-b';
      saveContext.state.currentRole = 'changed-role';
      saveContext.state.requestLabel = 'changed request';

      await waitForFastAssertion(async () => {
        const executions = await workflow.getExecutions();
        expect(executions.map((execution) => execution.tenantId)).toEqual(['tenant-a']);
        expect(executions[0].context.state.currentTenantId).toBe('tenant-a');
        expect(executions[0].get('authContext')).toMatchObject({ currentUserId: actorId, currentRole: 'admin' });
        expect(executions[0].context.state.currentTenant).toMatchObject({ id: 'tenant-a' });
        expect(executions[0].context.state.currentUser).toMatchObject({ id: actorId, nickname: 'Saved actor' });
        expect(executions[0].context.state.requestLabel).toBe('saved request');

        const results = await app.db.getRepository('dateScheduleResults').find();
        expect(results.map((result) => [result.tenantId, result.label])).toEqual([
          ['tenant-a', 'scheduled from tenant-a'],
        ]);
      }, 5000);
      await waitForWorkflowIdle(app);
    },
  );
});
