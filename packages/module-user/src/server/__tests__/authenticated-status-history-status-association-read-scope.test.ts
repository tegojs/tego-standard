import { createMockServer, type MockServer } from '@tachybase/test';

describe('authenticated status history status association read scope', () => {
  let app: MockServer;

  afterEach(async () => {
    await app?.destroy();
  });

  it('does not expand from/to statuses outside the operator status-list scope', async () => {
    app = await createMockServer({
      acl: true,
      database: { dialect: 'sqlite', storage: ':memory:' },
      plugins: ['acl', 'auth', 'users', 'data-source-manager', 'error-handler'],
    });
    const role = 'status-history-status-association-operator';
    const password = 'status-history-status-association-password';
    await app.db.getRepository('roles').create({
      values: { name: role, strategy: { actions: [] }, snippets: ['pm.users.statuses'] },
    });
    const statuses = app.db.getRepository('userStatuses');
    await statuses.create({ values: { key: 'active', title: 'Active', allowLogin: true, isSystemDefined: true } });
    await statuses.create({ values: { key: 'disabled', title: 'Disabled', allowLogin: false, isSystemDefined: true } });
    const users = app.db.getRepository('users');
    const operator = await users.create({ values: { username: role, password, roles: [role] } });
    const target = await users.create({ values: { username: 'status-history-association-target', roles: [role] } });
    const scopes = app.db.getRepository('dataSourcesRolesResourcesScopes');
    const statusScope = await scopes.create({
      values: {
        dataSourceKey: 'main',
        name: 'Active status only',
        resourceName: 'userStatuses',
        scope: { key: 'active' },
      },
    });
    const historyScope = await scopes.create({
      values: {
        dataSourceKey: 'main',
        name: 'Target user histories',
        resourceName: 'userStatusHistories',
        scope: { userId: target.id },
      },
    });
    await app.db.getRepository('dataSourcesRolesResources').createMany({
      records: [
        {
          dataSourceKey: 'main',
          roleName: role,
          name: 'userStatuses',
          usingActionsConfig: true,
          actions: [{ name: 'list', fields: ['key'], scope: { id: statusScope.id } }],
        },
        {
          dataSourceKey: 'main',
          roleName: role,
          name: 'userStatusHistories',
          usingActionsConfig: true,
          actions: [
            {
              name: 'list',
              fields: ['id', 'userId', 'fromStatus', 'toStatus', 'fromStatusInfo', 'toStatusInfo'],
              scope: { id: historyScope.id },
            },
          ],
        },
        {
          dataSourceKey: 'main',
          roleName: role,
          name: 'users',
          usingActionsConfig: true,
          actions: [{ name: 'list', fields: ['id', 'statusHistories'] }],
        },
      ],
    });
    const histories = app.db.getRepository('userStatusHistories');
    const fromHidden = await histories.create({
      values: { userId: target.id, fromStatus: 'active', toStatus: 'disabled', reason: 'Hidden target status' },
    });
    const toHidden = await histories.create({
      values: { userId: target.id, fromStatus: 'disabled', toStatus: 'active', reason: 'Hidden source status' },
    });

    const signIn = await app.agent().post('/auth:signIn').set('X-Authenticator', 'basic').send({
      account: operator.username,
      password,
    });
    expect(signIn.status).toBe(200);
    const agent = app
      .agent()
      .set('Authorization', `Bearer ${signIn.body.data.token}`)
      .set('X-Authenticator', 'basic')
      .set('X-Role', role);
    const visibleStatuses = await agent.resource('userStatuses').list({ fields: ['key'], pagination: false });
    expect(visibleStatuses.status).toBe(200);
    expect(visibleStatuses.body.data.map(({ key }) => key)).toEqual(['active']);

    const historiesBefore = await histories.find({ raw: true, sort: ['id'] });
    const expectVisibleStatusFields = (status) => {
      expect.soft(status).toBeDefined();
      if (!status) {
        return;
      }
      expect.soft(Object.keys(status).sort()).toEqual(['createdAt', 'key', 'updatedAt']);
      expect.soft(status.key).toBe('active');
    };

    const associatedHistories = await agent.resource('users.statusHistories', target.id).list({
      fields: ['id', 'fromStatusInfo', 'toStatusInfo'],
      appends: ['fromStatusInfo', 'toStatusInfo'],
      pagination: false,
    });

    expect(associatedHistories.status).toBe(200);
    expect(associatedHistories.body.data).toHaveLength(2);
    const associatedRows = new Map(associatedHistories.body.data.map((row) => [row.id, row]));
    expect.soft(associatedRows.get(fromHidden.id)).not.toHaveProperty('toStatusInfo');
    expect.soft(associatedRows.get(toHidden.id)).not.toHaveProperty('fromStatusInfo');
    expectVisibleStatusFields(associatedRows.get(fromHidden.id)?.fromStatusInfo);
    expectVisibleStatusFields(associatedRows.get(toHidden.id)?.toStatusInfo);

    const usersList = await agent.resource('users').list({
      fields: ['id', 'statusHistories'],
      appends: ['statusHistories.fromStatusInfo', 'statusHistories.toStatusInfo'],
      filter: { id: target.id },
      pagination: false,
    });

    expect(usersList.status).toBe(200);
    expect(usersList.body.data).toHaveLength(1);
    const nestedHistories = usersList.body.data[0].statusHistories;
    expect(nestedHistories).toHaveLength(2);
    const nestedStatuses = nestedHistories.flatMap(({ fromStatusInfo, toStatusInfo }) =>
      [fromStatusInfo, toStatusInfo].filter(Boolean),
    );
    expect.soft(nestedStatuses).toHaveLength(2);
    expect.soft(nestedStatuses.some(({ key }) => key === 'disabled')).toBe(false);
    expect.soft(nestedStatuses.map(({ key }) => key)).toEqual(['active', 'active']);
    for (const status of nestedStatuses) {
      expectVisibleStatusFields(status);
    }

    expect(await histories.find({ raw: true, sort: ['id'] })).toEqual(historiesBefore);
  });
});
