import React from 'react';
import {
  APIClientProvider,
  Application,
  CollectionTemplate,
  CurrentNavigationMenuProvider,
  i18n,
  Plugin,
  useCurrentNavigationMenu,
} from '@tachybase/client';
import { fireEvent, render, waitFor } from '@tachybase/test/client';

import { App as AntdApp } from 'antd';
import { vi } from 'vitest';

import PluginTenantClient from '..';
import enUS from '../../locale/en-US.json';
import zhCN from '../../locale/zh-CN.json';
import CurrentTenantProvider, { CurrentTenantContext } from '../CurrentTenantProvider';
import { loadLegacyDataTenantOptions } from '../LegacyDataTenantSelect';
import { NAMESPACE, useTenantTranslation } from '../locale';
import {
  buildTenantCandidateFilter,
  buildTenantMemberFilter,
  buildUserSearchFilter,
  getTenantCandidateOptions,
  getTenantConfigurableCollections,
  getTenantMembers,
  loadTenantCollectionRecords,
  loadTenantRecords,
  mergeSelectedUserRecords,
  resolveSelectedUserRecords,
  TenantEditor,
  TenantManagement,
} from '../TenantManagement';
import TenantMenuProvider from '../TenantMenuProvider';

vi.setConfig({ testTimeout: 60000 });

/** Stub templates for testing injection logic. */
class StubGeneralTemplate extends CollectionTemplate {
  name = 'general';
  configurableProperties = {} as any;
}
class StubExpressionTemplate extends CollectionTemplate {
  name = 'expression';
  configurableProperties = {} as any;
}
class StubTreeTemplate extends CollectionTemplate {
  name = 'tree';
  configurableProperties = {} as any;
}
class StubSqlTemplate extends CollectionTemplate {
  name = 'sql';
  configurableProperties = {
    config: {
      properties: {
        sql: {},
      },
    },
  } as any;
}
class StubViewTemplate extends CollectionTemplate {
  name = 'view';
  configurableProperties = {
    databaseView: {},
  } as any;
}
class StubWorkflowPlugin extends Plugin {
  sqlInstruction = {
    fieldset: {
      sql: {},
    },
  };
  instructions = {
    get: (type: string) => (type === 'sql' ? this.sqlInstruction : undefined),
  };
}

function createAppWithTemplates() {
  return new Application({
    plugins: [[PluginTenantClient, { name: 'tenant' }]],
    dataSourceManager: {
      collectionTemplates: [
        StubGeneralTemplate,
        StubExpressionTemplate,
        StubTreeTemplate,
        StubSqlTemplate,
        StubViewTemplate,
      ],
    },
  });
}

describe('PluginTenantClient', () => {
  it('should render tenant switcher in the navigation extension area', async () => {
    const NavigationItems = () => {
      const { getItems } = useCurrentNavigationMenu();
      return <>{getItems().map((item) => React.cloneElement(item, { key: item.key }))}</>;
    };

    const { container } = render(
      <CurrentTenantContext.Provider
        value={{
          data: {
            data: [
              { id: 'tenant_a', name: 'Tenant A', current: true },
              { id: 'tenant_b', name: 'Tenant B' },
            ],
          },
        }}
      >
        <CurrentNavigationMenuProvider>
          <TenantMenuProvider>
            <NavigationItems />
          </TenantMenuProvider>
        </CurrentNavigationMenuProvider>
      </CurrentTenantContext.Provider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.tenant-nav-switcher')).toBeInTheDocument();
      expect(container.querySelector('.tenant-nav-switcher .ant-select')).toHaveStyle({ minWidth: 'auto' });
    });
  });

  it('should remove tenant switcher when available tenants shrink to one', async () => {
    const NavigationItems = () => {
      const { getItems } = useCurrentNavigationMenu();
      return <>{getItems().map((item) => React.cloneElement(item, { key: item.key }))}</>;
    };

    const { container, rerender } = render(
      <CurrentTenantContext.Provider
        value={{
          data: {
            data: [
              { id: 'tenant_a', name: 'Tenant A', current: true },
              { id: 'tenant_b', name: 'Tenant B' },
            ],
          },
        }}
      >
        <CurrentNavigationMenuProvider>
          <TenantMenuProvider>
            <NavigationItems />
          </TenantMenuProvider>
        </CurrentNavigationMenuProvider>
      </CurrentTenantContext.Provider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.tenant-nav-switcher')).toBeInTheDocument();
    });

    rerender(
      <CurrentTenantContext.Provider
        value={{
          data: {
            data: [{ id: 'tenant_a', name: 'Tenant A', current: true }],
          },
        }}
      >
        <CurrentNavigationMenuProvider>
          <TenantMenuProvider>
            <NavigationItems />
          </TenantMenuProvider>
        </CurrentNavigationMenuProvider>
      </CurrentTenantContext.Provider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.tenant-nav-switcher')).not.toBeInTheDocument();
    });
  });

  it('should keep tenant switcher when tenant data refreshes with multiple tenants', async () => {
    const NavigationItems = () => {
      const { getItems } = useCurrentNavigationMenu();
      return <>{getItems().map((item) => React.cloneElement(item, { key: item.key }))}</>;
    };

    const renderTree = (name: string) => (
      <CurrentTenantContext.Provider
        value={{
          data: {
            data: [
              { id: 'tenant_a', name, current: true },
              { id: 'tenant_b', name: 'Tenant B' },
            ],
          },
        }}
      >
        <CurrentNavigationMenuProvider>
          <TenantMenuProvider>
            <NavigationItems />
          </TenantMenuProvider>
        </CurrentNavigationMenuProvider>
      </CurrentTenantContext.Provider>
    );

    const { container, rerender } = render(renderTree('Tenant A'));

    await waitFor(() => {
      expect(container.querySelector('.tenant-nav-switcher')).toBeInTheDocument();
    });

    rerender(renderTree('Tenant A refreshed'));

    await waitFor(() => {
      expect(container.querySelector('.tenant-nav-switcher')).toBeInTheDocument();
    });
  });

  it('should not register tenant switcher in the user settings menu', async () => {
    const app = new Application({
      plugins: [[PluginTenantClient, { name: 'tenant' }]],
    });

    await app.load();

    expect(app.providers).toEqual(
      expect.arrayContaining([
        [CurrentTenantProvider, undefined],
        [TenantMenuProvider, undefined],
      ]),
    );
  });

  it('should keep current tenant provider hook order when currentUser prop changes', async () => {
    const currentUser = { data: { data: {} } };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { rerender } = render(
        <CurrentTenantProvider currentUser={currentUser}>
          <span>tenant-provider</span>
        </CurrentTenantProvider>,
      );

      rerender(
        <CurrentTenantProvider>
          <span>tenant-provider</span>
        </CurrentTenantProvider>,
      );

      const hookOrderWarnings = consoleError.mock.calls.filter(([message]) =>
        String(message).includes('change in the order of Hooks'),
      );
      expect(hookOrderWarnings).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('should build broad user search filter for tenant member picker', () => {
    expect(buildUserSearchFilter('tom')).toEqual({
      $or: [
        { 'username.$includes': 'tom' },
        { 'nickname.$includes': 'tom' },
        { 'email.$includes': 'tom' },
        { 'phone.$includes': 'tom' },
      ],
    });

    expect(buildUserSearchFilter('42')).toEqual({
      $or: [
        { 'username.$includes': '42' },
        { 'nickname.$includes': '42' },
        { 'email.$includes': '42' },
        { 'phone.$includes': '42' },
        { id: 42 },
      ],
    });
  });

  it('should build server-side tenant member and candidate filters', () => {
    expect(buildTenantMemberFilter('tenant-a', 'tom')).toEqual({
      $and: [
        { 'tenants.id': 'tenant-a' },
        {
          $or: [
            { 'username.$includes': 'tom' },
            { 'nickname.$includes': 'tom' },
            { 'email.$includes': 'tom' },
            { 'phone.$includes': 'tom' },
          ],
        },
      ],
    });

    expect(buildTenantCandidateFilter('tenant-a', '42')).toEqual({
      $and: [
        { 'tenants.id.$notIn': ['tenant-a'] },
        {
          $or: [
            { 'username.$includes': '42' },
            { 'nickname.$includes': '42' },
            { 'email.$includes': '42' },
            { 'phone.$includes': '42' },
            { id: 42 },
          ],
        },
      ],
    });
  });

  it('should load all tenant option pages for legacy data tenant selector', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          data: Array.from({ length: 2 }, (_, index) => ({ id: `tenant-${index + 1}` })),
        },
      })
      .mockResolvedValueOnce({
        data: {
          data: [{ id: 'tenant-3', name: 'Tenant 3' }],
        },
      });
    const api = {
      resource: vi.fn(() => ({ list })),
    };

    const options = await loadLegacyDataTenantOptions(api, () => false, 2);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, { page: 1, pageSize: 2 });
    expect(list).toHaveBeenNthCalledWith(2, { page: 2, pageSize: 2 });
    expect(options).toEqual([
      { label: 'tenant-1', value: 'tenant-1' },
      { label: 'tenant-2', value: 'tenant-2' },
      { label: 'Tenant 3', value: 'tenant-3' },
    ]);
  });

  it('should load all tenant pages for tenant management', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          data: Array.from({ length: 2 }, (_, index) => ({ id: `tenant-${index + 1}` })),
        },
      })
      .mockResolvedValueOnce({
        data: {
          data: [{ id: 'tenant-3' }],
        },
      });
    const api = {
      resource: vi.fn(() => ({ list })),
    };

    const tenants = await loadTenantRecords(api, () => false, 2);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, { page: 1, pageSize: 2 });
    expect(list).toHaveBeenNthCalledWith(2, { page: 2, pageSize: 2 });
    expect(tenants).toEqual([{ id: 'tenant-1' }, { id: 'tenant-2' }, { id: 'tenant-3' }]);
  });

  it('should include code-defined tenant collections such as approvals in tenant configuration', async () => {
    const collections = getTenantConfigurableCollections([
      {
        name: 'approvals',
        title: 'Approvals',
        tenancy: 'tenantScoped',
        from: 'db2cm',
        options: { allowEditingLegacyData: true },
      },
      { name: 'approvalRecords', tenancy: 'tenantScoped', from: 'db2cm' },
      { name: 'posts', template: 'general' },
      { name: 'sqlReports', template: 'sql' },
      { name: 'viewReports', template: 'view' },
    ]);

    expect(collections.map((item) => item.name)).toEqual(['approvalRecords', 'approvals', 'posts']);
    expect(collections.find((item) => item.name === 'approvals')).toMatchObject({
      title: 'Approvals',
      tenancy: 'tenantScoped',
      allowEditingLegacyData: true,
    });
    expect(collections.find((item) => item.name === 'posts')).toMatchObject({
      tenancy: 'shared',
    });
  });

  it('should load all tenant-configurable collection pages', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          data: [
            { name: 'approvals', tenancy: 'tenantScoped' },
            { name: 'approvalRecords', tenancy: 'tenantScoped' },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          data: [{ name: 'posts', template: 'general' }],
        },
      });
    const api = {
      resource: vi.fn(() => ({ list })),
    };

    const collections = await loadTenantCollectionRecords(api, () => false, 2);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, {
      page: 1,
      pageSize: 2,
      filter: {
        $or: [
          { 'options.template': { $in: ['general', 'expression', 'tree'] } },
          { 'options.tenancy': { $in: ['shared', 'tenantScoped', 'tenantInherited'] } },
        ],
      },
    });
    expect(collections.map((item) => item.name)).toEqual(['approvalRecords', 'approvals', 'posts']);
  });

  it('should render tenant collection isolation configuration in tenant management', async () => {
    const listTenants = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 'tenant-a', name: 'Tenant A' }],
      },
    });
    const listCollections = vi.fn().mockResolvedValue({
      data: {
        data: [{ name: 'approvals', title: 'Approvals', tenancy: 'tenantScoped', from: 'db2cm' }],
      },
    });
    const api = {
      resource: vi.fn((name: string) => {
        if (name === 'tenants') {
          return { list: listTenants };
        }

        if (name === 'collections') {
          return { list: listCollections, update: vi.fn() };
        }

        return { list: vi.fn() };
      }),
    };

    const { getByText, queryByText } = render(
      <APIClientProvider apiClient={api as any}>
        <TenantManagement />
      </APIClientProvider>,
    );

    await waitFor(() => {
      expect(getByText('Tenant ID')).toBeInTheDocument();
      expect(getByText('tenant-a')).toBeInTheDocument();
      expect(getByText('Tenant A')).toBeInTheDocument();
      expect(queryByText('Tenant key')).not.toBeInTheDocument();
      expect(getByText('Collection tenant isolation')).toBeInTheDocument();
      expect(getByText('Approvals')).toBeInTheDocument();
      expect(getByText('Allow editing legacy data')).toBeInTheDocument();
      expect(
        getByText(
          "Configure data visibility for built-in and custom tenant-aware collections here. Data visibility controls viewing, editing, deleting, and referencing records. When Allow editing legacy data is enabled, legacy data is assigned to the first editor's tenant.",
        ),
      ).toBeInTheDocument();
    });
  });

  it('should persist the legacy data editing switch for a tenant-isolated collection', async () => {
    const listTenants = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 'tenant-a', name: 'tenant_a', title: 'Tenant A' }],
      },
    });
    const listCollections = vi.fn().mockResolvedValue({
      data: {
        data: [
          {
            name: 'approvals',
            title: 'Approvals',
            tenancy: 'tenantScoped',
            legacyDataTenantIds: ['tenant-a'],
          },
        ],
      },
    });
    const updateCollection = vi.fn().mockResolvedValue({ data: {} });
    const api = {
      resource: vi.fn((name: string) => {
        if (name === 'tenants') {
          return { list: listTenants };
        }

        if (name === 'collections') {
          return { list: listCollections, update: updateCollection };
        }

        return { list: vi.fn() };
      }),
    };

    const { getByText } = render(
      <AntdApp>
        <APIClientProvider apiClient={api as any}>
          <TenantManagement />
        </APIClientProvider>
      </AntdApp>,
    );

    const collectionRow = await waitFor(() => getByText('Approvals').closest('tr'));
    const legacyEditingSwitch = collectionRow?.querySelector('button[role="switch"]');
    expect(legacyEditingSwitch).toBeTruthy();

    fireEvent.click(legacyEditingSwitch!);

    await waitFor(() => {
      expect(updateCollection).toHaveBeenCalledWith({
        filterByTk: 'approvals',
        values: {
          tenancy: 'tenantScoped',
          legacyDataTenantIds: ['tenant-a'],
          allowEditingLegacyData: true,
        },
      });
    });
  });

  it('should open a read-only migration preview for a collection row', async () => {
    const request = vi.fn().mockResolvedValue({
      data: {
        data: {
          identity: { dataSourceKey: 'main', collectionName: 'approvals', collectionKey: 'approval-key' },
          legacy: { tenancy: 'tenantScoped', legacyDataTenantIds: [], allowEditingLegacyData: false },
          draft: { ownership: { enabled: true }, rules: [{ category: 'ownership', enabled: true }] },
          roleScopes: [],
        },
      },
    });
    const update = vi.fn();
    const api = {
      auth: { role: 'developer' },
      request,
      resource: (name: string) => ({
        list: async () => ({
          data: {
            data:
              name === 'tenants'
                ? []
                : [{ key: 'approval-key', name: 'approvals', title: 'Approvals', tenancy: 'tenantScoped' }],
          },
        }),
        update,
      }),
    };
    const { getByText, findByRole } = render(
      <AntdApp>
        <APIClientProvider apiClient={api as any}>
          <TenantManagement />
        </APIClientProvider>
      </AntdApp>,
    );
    fireEvent.click(await findByRole('button', { name: 'Preview migration' }));
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(request.mock.calls[0][0]).toMatchObject({
      url: 'tenants:previewAccessMigration',
      method: 'post',
      headers: { 'X-Data-Source': 'main' },
      data: { dataSourceKey: 'main', collectionName: 'approvals' },
    });
    await waitFor(() => expect(getByText('Ownership rules')).toBeInTheDocument());
    expect(update).not.toHaveBeenCalled();
  });

  it('should open saved rules separately from migration drafts without updating settings', async () => {
    const request = vi.fn().mockResolvedValue({
      data: {
        data: {
          identity: { dataSourceKey: 'main', collectionName: 'approvals', collectionKey: 'approval-key' },
          config: null,
        },
      },
    });
    const update = vi.fn();
    const api = {
      auth: { role: 'developer' },
      request,
      resource: (name: string) => ({
        list: async () => ({
          data: {
            data:
              name === 'tenants'
                ? []
                : [{ key: 'approval-key', name: 'approvals', title: 'Approvals', tenancy: 'tenantScoped' }],
          },
        }),
        update,
      }),
    };
    const { findByRole, findByText, queryByText } = render(
      <AntdApp>
        <APIClientProvider apiClient={api as never}>
          <TenantManagement />
        </APIClientProvider>
      </AntdApp>,
    );
    fireEvent.click(await findByRole('button', { name: 'View saved rules' }));
    await findByText('No access rules have been saved for this collection.');
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toMatchObject({
      url: 'tenants:readAccessConfig',
      method: 'post',
      headers: { 'X-Data-Source': 'main' },
      data: { dataSourceKey: 'main', collectionName: 'approvals' },
    });
    expect(queryByText('This is a migration draft. No new rules have been saved or enabled.')).not.toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it('should disable all collection settings controls while the row is saving', async () => {
    const listTenants = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 'tenant-a', name: 'tenant_a', title: 'Tenant A' }],
      },
    });
    const listCollections = vi.fn().mockResolvedValue({
      data: {
        data: [
          {
            name: 'approvals',
            title: 'Approvals',
            tenancy: 'tenantScoped',
            legacyDataTenantIds: ['tenant-a'],
          },
        ],
      },
    });
    let resolveUpdate = () => {};
    const updateCollection = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const api = {
      resource: vi.fn((name: string) => {
        if (name === 'tenants') {
          return { list: listTenants };
        }

        if (name === 'collections') {
          return { list: listCollections, update: updateCollection };
        }

        return { list: vi.fn() };
      }),
    };

    const { getByText } = render(
      <AntdApp>
        <APIClientProvider apiClient={api as any}>
          <TenantManagement />
        </APIClientProvider>
      </AntdApp>,
    );

    const collectionRow = await waitFor(() => getByText('Approvals').closest('tr'));
    const legacyEditingSwitch = collectionRow?.querySelector('button[role="switch"]');
    expect(legacyEditingSwitch).toBeTruthy();

    fireEvent.click(legacyEditingSwitch!);
    await waitFor(() => expect(updateCollection).toHaveBeenCalledTimes(1));

    await waitFor(() => {
      const savingRow = getByText('Approvals').closest('tr');
      const selectors = savingRow?.querySelectorAll('[role="combobox"]');
      const editingSwitch = savingRow?.querySelector('button[role="switch"]');

      expect(selectors).toHaveLength(2);
      expect(selectors?.[0]).toBeDisabled();
      expect(selectors?.[1]).toBeDisabled();
      expect(editingSwitch).toBeDisabled();
      expect(savingRow?.querySelector('button[data-tenant-migration-preview]')).toBeDisabled();
      expect(savingRow?.querySelector('button[data-tenant-saved-rules]')).toBeDisabled();
    });

    resolveUpdate();
    await waitFor(() => {
      const savedRow = getByText('Approvals').closest('tr');
      const selectors = savedRow?.querySelectorAll('[role="combobox"]');
      const editingSwitch = savedRow?.querySelector('button[role="switch"]');

      expect(selectors?.[0]).not.toBeDisabled();
      expect(selectors?.[1]).not.toBeDisabled();
      expect(editingSwitch).not.toBeDisabled();
    });
  });

  it('should clear legacy data settings when a collection becomes shared', async () => {
    const listTenants = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 'tenant-a', name: 'tenant_a', title: 'Tenant A' }],
      },
    });
    const listCollections = vi.fn().mockResolvedValue({
      data: {
        data: [
          {
            name: 'approvals',
            title: 'Approvals',
            tenancy: 'tenantScoped',
            legacyDataTenantIds: ['tenant-a'],
            allowEditingLegacyData: true,
          },
        ],
      },
    });
    const updateCollection = vi.fn().mockResolvedValue({ data: {} });
    const api = {
      resource: vi.fn((name: string) => {
        if (name === 'tenants') {
          return { list: listTenants };
        }

        if (name === 'collections') {
          return { list: listCollections, update: updateCollection };
        }

        return { list: vi.fn() };
      }),
    };

    const { getByText } = render(
      <AntdApp>
        <APIClientProvider apiClient={api as any}>
          <TenantManagement />
        </APIClientProvider>
      </AntdApp>,
    );

    const collectionRow = await waitFor(() => getByText('Approvals').closest('tr'));
    const visibilitySelect = collectionRow?.querySelectorAll('[role="combobox"]')[0];
    expect(visibilitySelect).toBeTruthy();

    fireEvent.mouseDown(visibilitySelect!);
    fireEvent.click(await waitFor(() => getByText('Visible to all tenants')));

    await waitFor(() => {
      expect(updateCollection).toHaveBeenCalledWith({
        filterByTk: 'approvals',
        values: {
          tenancy: 'shared',
          legacyDataTenantIds: [],
          allowEditingLegacyData: false,
        },
      });
    });
  });

  it('should paginate and search tenant collection isolation configuration', async () => {
    const listTenants = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 'tenant-a', name: 'Tenant A' }],
      },
    });
    const collectionRecords = [
      { name: 'approvals', title: 'Approvals', tenancy: 'tenantScoped', from: 'db2cm' },
      ...Array.from({ length: 11 }, (_, index) => ({
        name: `custom_${String(index + 1).padStart(2, '0')}`,
        title: `Collection ${index + 1}`,
        template: 'general',
      })),
    ];
    const listCollections = vi.fn().mockResolvedValue({
      data: {
        data: collectionRecords,
      },
    });
    const api = {
      resource: vi.fn((name: string) => {
        if (name === 'tenants') {
          return { list: listTenants };
        }

        if (name === 'collections') {
          return { list: listCollections, update: vi.fn() };
        }

        return { list: vi.fn() };
      }),
    };

    const { getByPlaceholderText, getByText, queryByText } = render(
      <APIClientProvider apiClient={api as any}>
        <TenantManagement />
      </APIClientProvider>,
    );

    await waitFor(() => {
      expect(getByText('Collection 1')).toBeInTheDocument();
      expect(queryByText('Collection 10')).not.toBeInTheDocument();
    });

    fireEvent.change(getByPlaceholderText('Search collections'), { target: { value: 'approval' } });

    await waitFor(() => {
      expect(getByText('Approvals')).toBeInTheDocument();
      expect(queryByText('Collection 1')).not.toBeInTheDocument();
    });
  });

  it('should separate current tenant members from add-member candidates', () => {
    const users = [
      {
        id: 1,
        username: 'current_user',
        email: 'current@example.com',
        tenants: [{ id: 'tenant-a', name: 'Tenant A' }],
      },
      {
        id: 2,
        username: 'candidate_user',
        email: 'candidate@example.com',
        tenants: [{ id: 'tenant-b', name: 'Tenant B' }],
      },
    ];

    expect(getTenantMembers(users, 'tenant-a')).toEqual([users[0]]);
    expect(getTenantCandidateOptions(users, 'tenant-a')).toEqual([
      {
        label: 'candidate_user · candidate@example.com',
        value: 2,
      },
    ]);
  });

  it('should preserve selected candidate records across user searches', () => {
    const alice = {
      id: 1,
      username: 'alice',
      tenants: [],
    };
    const bob = {
      id: 2,
      username: 'bob',
      tenants: [],
    };

    const afterAliceSearch = mergeSelectedUserRecords({}, [alice], [alice.id]);
    const afterBobSearch = mergeSelectedUserRecords(afterAliceSearch, [bob], [alice.id, bob.id]);

    expect(resolveSelectedUserRecords([alice.id, bob.id], afterBobSearch)).toEqual([alice, bob]);
  });

  it('should register tenant management entry in system settings', async () => {
    const app = new Application({
      plugins: [[PluginTenantClient, { name: 'tenant' }]],
    });

    await app.load();

    expect(app.systemSettingsManager.get('id-auth.tenants')).toMatchObject({
      aclSnippet: 'pm.tenant.manage',
      Component: TenantManagement,
    });
  });

  it('should register tenant impersonation as a separate permission entry', async () => {
    const app = new Application({
      plugins: [[PluginTenantClient, { name: 'tenant' }]],
    });

    await app.load();

    expect(app.systemSettingsManager.get('id-auth.tenants.impersonate', false)).toMatchObject({
      aclSnippet: 'pm.tenant.impersonate',
      aclMode: 'explicit',
      hideInMenu: true,
    });
  });

  it('should expose tenant translation hook with t function', async () => {
    i18n.addResources('zh-CN', NAMESPACE, zhCN);
    await i18n.changeLanguage('zh-CN');

    try {
      const TranslationProbe = () => {
        const { t } = useTenantTranslation();
        return <span data-testid="tenant-text">{t('Tenants')}</span>;
      };

      const { getByTestId } = render(<TranslationProbe />);

      expect(NAMESPACE).toBe('tenant');
      expect(zhCN.Tenants).toBe('租户');
      expect(getByTestId('tenant-text')).toHaveTextContent('租户');
    } finally {
      await i18n.changeLanguage('en-US');
    }
  });

  it('should provide clear tenant isolation labels in every locale', () => {
    expect(enUS).toMatchObject({
      'Tenant ID': 'Tenant ID',
      'Please enter tenant name': 'Please enter tenant name',
      'Data visibility': 'Data visibility',
      'Visible to all tenants': 'Visible to all tenants',
      'Visible only to current tenant': 'Visible only to current tenant',
      'Visible to current tenant and its parent tenants': 'Visible to current tenant and its parent tenants',
      'Allow editing legacy data': 'Allow editing legacy data',
      "Configure data visibility for built-in and custom tenant-aware collections here. Data visibility controls viewing, editing, deleting, and referencing records. When Allow editing legacy data is enabled, legacy data is assigned to the first editor's tenant.":
        "Configure data visibility for built-in and custom tenant-aware collections here. Data visibility controls viewing, editing, deleting, and referencing records. When Allow editing legacy data is enabled, legacy data is assigned to the first editor's tenant.",
      'Tenants with access to legacy data': 'Tenants with access to legacy data',
      'Selected tenants can access legacy records that have no tenant assignment.':
        'Selected tenants can access legacy records that have no tenant assignment.',
    });
    expect(zhCN).toMatchObject({
      'Tenant ID': '租户 ID',
      'Please enter tenant name': '请输入租户名称',
      'Data visibility': '数据可见性',
      'Visible to all tenants': '所有租户可见',
      'Visible only to current tenant': '仅当前租户可见',
      'Visible to current tenant and its parent tenants': '当前租户及其父级租户可见',
      'Allow editing legacy data': '允许编辑历史数据',
      "Configure data visibility for built-in and custom tenant-aware collections here. Data visibility controls viewing, editing, deleting, and referencing records. When Allow editing legacy data is enabled, legacy data is assigned to the first editor's tenant.":
        '在这里配置内置和自定义租户数据表的数据可见性。数据可见性同时控制记录的查看、编辑、删除和关联引用。开启 允许编辑历史数据 后，历史数据将被挂到首次编辑者租户下。',
      'Tenants with access to legacy data': '可见历史数据的租户',
      'Selected tenants can access legacy records that have no tenant assignment.':
        '所选租户可访问尚未标记租户归属的历史数据',
    });
    expect(enUS).not.toHaveProperty('Tenant key');
    expect(zhCN).not.toHaveProperty('Tenant key');
  });

  it('should inject tenancy fields into standard collection templates on load', async () => {
    const app = createAppWithTemplates();

    await app.load();

    const ctm = app.dataSourceManager.collectionTemplateManager;
    for (const name of ['general', 'expression', 'tree']) {
      const tpl = ctm.getCollectionTemplate(name);
      expect(tpl.configurableProperties.tenancy).toMatchObject({
        title: '{{t("Data visibility")}}',
        type: 'string',
        'x-component': 'Select',
        description: '{{t("Controls which tenants can view, edit, delete, and reference records.")}}',
      });
      expect(tpl.configurableProperties.tenancy.enum).toEqual([
        { label: '{{t("Visible to all tenants")}}', value: 'shared' },
        { label: '{{t("Visible only to current tenant")}}', value: 'tenantScoped' },
        {
          label: '{{t("Visible to current tenant and its parent tenants")}}',
          value: 'tenantInherited',
        },
      ]);
      expect(tpl.configurableProperties.legacyDataTenantIds).toMatchObject({
        title: '{{t("Tenants with access to legacy data")}}',
        type: 'array',
        name: 'legacyDataTenantIds',
        'x-component': 'LegacyDataTenantSelect',
        description: '{{t("Selected tenants can access legacy records that have no tenant assignment.")}}',
        'x-component-props': {
          mode: 'multiple',
        },
      });
      expect(tpl.configurableProperties.allowEditingLegacyData).toMatchObject({
        title: '{{t("Allow editing legacy data")}}',
        type: 'boolean',
        name: 'allowEditingLegacyData',
        default: false,
        'x-component': 'Checkbox',
      });
    }
  });

  it('should inject tenancy fields only into templates that can enforce tenant visibility', async () => {
    const app = createAppWithTemplates();

    await app.load();

    const ctm = app.dataSourceManager.collectionTemplateManager;
    const sqlTemplate = ctm.getCollectionTemplate('sql');
    expect(sqlTemplate.configurableProperties.tenancy).toBeUndefined();
    expect(sqlTemplate.configurableProperties.legacyDataTenantIds).toBeUndefined();
    expect(sqlTemplate.configurableProperties.allowEditingLegacyData).toBeUndefined();

    const viewTemplate = ctm.getCollectionTemplate('view');
    expect(viewTemplate.configurableProperties.tenancy.type).toBe('string');
    expect(viewTemplate.configurableProperties.tenancy.enum.map(({ value }) => value)).toEqual([
      'shared',
      'tenantScoped',
      'tenantInherited',
    ]);
    expect(viewTemplate.configurableProperties.legacyDataTenantIds).toBeDefined();
    expect(viewTemplate.configurableProperties.allowEditingLegacyData).toBeDefined();
  });

  it('should inject tenant warnings into SQL and view templates on load', async () => {
    const app = createAppWithTemplates();

    await app.load();

    const ctm = app.dataSourceManager.collectionTemplateManager;
    expect(ctm.getCollectionTemplate('sql').configurableProperties.config.properties.sql.description).toContain(
      'SQL collections do not support tenant isolation',
    );
    expect(ctm.getCollectionTemplate('view').configurableProperties.databaseView.description).toContain(
      'Tenant-scoped views must expose a real tenantId column. Unconfigured views and raw database-view queries are blocked while tenant isolation is enabled.',
    );
  });

  it('should inject tenant warning into workflow SQL instruction when workflow is enabled', async () => {
    const app = new Application({
      plugins: [
        [StubWorkflowPlugin, { name: 'workflow' }],
        [PluginTenantClient, { name: 'tenant' }],
      ],
    });

    await app.load();

    const workflow = app.pm.get('workflow') as StubWorkflowPlugin;
    expect(workflow.sqlInstruction.fieldset.sql.description).toContain('SQL_NODE_TENANT_ISOLATION_WARNING');
  });

  it('should sync tenant editor values when initial record changes', async () => {
    const noop = async () => {};
    const { rerender } = render(
      <TenantEditor
        initialValues={{
          name: 'Tenant A',
          enabled: true,
          parentId: 'root',
        }}
        parentOptions={[{ label: 'Root', value: 'root' }]}
        loading={false}
        open
        title="Edit tenant"
        onClose={() => {}}
        onSubmit={noop}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('input[id="name"]')).toHaveValue('Tenant A');
      expect(document.querySelector('input[id="title"]')).not.toBeInTheDocument();
    });

    rerender(
      <TenantEditor
        initialValues={{
          name: 'Tenant B',
          enabled: false,
          parentId: undefined,
        }}
        parentOptions={[{ label: 'Root', value: 'root' }]}
        loading={false}
        open
        title="Edit tenant"
        onClose={() => {}}
        onSubmit={noop}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('input[id="name"]')).toHaveValue('Tenant B');
      expect(document.querySelector('input[id="title"]')).not.toBeInTheDocument();
    });
  });
});
