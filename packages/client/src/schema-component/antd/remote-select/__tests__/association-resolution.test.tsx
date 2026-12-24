import React from 'react';
import {
  ActionContextProvider,
  APIClientProvider,
  FormProvider,
  RecordSimpleProvider,
  RemoteSelect,
  SchemaComponent,
} from '@tachybase/client';
import { createForm } from '@tachybase/schema';
import { act, render, screen, userEvent, waitFor } from '@tachybase/test/client';

import { mockAPIClient } from '../../../../testUtils';

function fixture(value: any = { id: 350, name: 'untrusted default' }, extra: any = {}, association = true) {
  const { apiClient, mockRequest } = mockAPIClient();
  const form = createForm({ initialValues: { project: value } });
  const schema = {
    type: 'object',
    properties: {
      project: {
        'x-component': 'RemoteSelect',
        ...(association ? { 'x-collection-field': 'records.bill_project' } : {}),
        ...extra.schema,
        'x-component-props': {
          objectValue: true,
          wait: 0,
          fieldNames: { label: 'name', value: 'id' },
          service: { resource: 'projects', params: { filter: { enabled: true }, pageSize: 1 } },
          ...extra.props,
        },
      },
    },
  };
  const view = () => (
    <APIClientProvider apiClient={apiClient}>
      <FormProvider form={form}>
        <SchemaComponent components={{ RemoteSelect }} schema={schema} />
      </FormProvider>
    </APIClientProvider>
  );
  return { apiClient, mockRequest, form, view };
}

describe('association identity resolution', () => {
  it('resolves selected IDs independently of candidate pagination and search without mutating the form', async () => {
    const f = fixture(350);
    f.mockRequest.onGet('/projects:list').reply((config) => {
      const filter = JSON.stringify(config.params?.filter);
      return [200, { data: filter.includes('$in') ? [{ id: 350, name: 'authorized selected' }] : [] }];
    });
    render(f.view());
    expect(await screen.findByText('authorized selected')).toBeInTheDocument();
    await userEvent.click(document.querySelector('.ant-select-selector'));
    await userEvent.type(document.querySelector('input[type="search"]'), 'not a match');
    await waitFor(() =>
      expect(f.mockRequest.history.get.some((req) => JSON.stringify(req.params).includes('not a match'))).toBe(true),
    );
    expect(document.querySelector('.ant-select-selection-item')?.textContent).toBe('authorized selected');
    const lookup = f.mockRequest.history.get.find((req) => JSON.stringify(req.params?.filter).includes('$in'));
    expect(lookup.params.paginate).toBe(false);
    expect(JSON.parse(lookup.params.filter)).toEqual({ id: { $in: [350] } });
    expect(f.form.values.project).toBe(350);
  });

  it('immediately hides resolved labels when tenant changes and ignores late responses from the old tenant', async () => {
    const f = fixture();
    f.apiClient.storage.setItem('current_tenant_id', 'A');
    let finishOld: (response: any) => void;
    f.mockRequest.onGet('/projects:list').reply((config) => {
      const tenant = config.headers.get('X-Tenant-Id');
      if (tenant === 'A') return new Promise((resolve) => (finishOld = resolve));
      return [200, { data: [] }];
    });
    const ui = render(f.view());
    await waitFor(() => expect(finishOld).toBeTypeOf('function'));
    f.apiClient.storage.setItem('current_tenant_id', 'B');
    ui.rerender(f.view());
    await act(async () => finishOld([200, { data: [{ id: 350, name: 'tenant A private' }] }]));
    await waitFor(() =>
      expect(f.mockRequest.history.get.some((req) => req.headers.get('X-Tenant-Id') === 'B')).toBe(true),
    );
    expect(screen.queryByText('tenant A private')).not.toBeInTheDocument();
    expect(screen.queryByText('untrusted default')).not.toBeInTheDocument();
  });

  it('replaces a verified label on tenant switch even when the same ID exists in both contexts', async () => {
    const f = fixture();
    f.apiClient.storage.setItem('current_tenant_id', 'A');
    f.mockRequest
      .onGet('/projects:list')
      .reply((config) => [200, { data: [{ id: 350, name: `project ${config.headers.get('X-Tenant-Id')}` }] }]);
    const ui = render(f.view());
    expect(await screen.findByText('project A')).toBeInTheDocument();
    f.apiClient.storage.setItem('current_tenant_id', 'B');
    ui.rerender(f.view());
    expect(screen.queryByText('project A')).not.toBeInTheDocument();
    expect(await screen.findByText('project B')).toBeInTheDocument();
  });

  it('keeps ordinary RemoteSelect object defaults compatible without association metadata', async () => {
    const f = fixture({ id: 7, name: 'ordinary default' }, {}, false);
    f.mockRequest.onGet('/projects:list').reply(200, { data: [] });
    render(f.view());
    expect(screen.getByText('ordinary default')).toBeInTheDocument();
    expect(f.mockRequest.history.get).toHaveLength(0);
  });

  it('keeps ordinary scalar RemoteSelect values mapped to their option label', () => {
    const f = fixture(7, { props: { objectValue: false } }, false);
    f.mockRequest.onGet('/projects:list').reply(200, { data: [] });
    render(f.view());
    expect(screen.getByText('N/A')).toBeInTheDocument();
    expect(f.mockRequest.history.get).toHaveLength(0);
  });

  it('retains automatic loading for non-manual RemoteSelect consumers', async () => {
    const f = fixture(undefined, { props: { manual: false } }, false);
    f.mockRequest.onGet('/projects:list').reply(200, { data: [{ id: 1, name: 'automatic option' }] });
    render(f.view());
    await waitFor(() => expect(f.mockRequest.history.get.length).toBeGreaterThan(0));
    expect(f.mockRequest.history.get[0].params.pageSize).toBe(1);
  });

  it('read-pretty ignores stale field dataSource and labels for inaccessible associations', async () => {
    const f = fixture(undefined, {
      schema: { 'x-read-pretty': true, enum: [{ id: 350, name: 'stale datasource label' }] },
    });
    f.form.setValues({ project: { id: 350, name: 'private object label' } });
    f.mockRequest.onGet('/projects:list').reply(200, { data: [] });
    render(f.view());
    await waitFor(() => expect(f.mockRequest.history.get.length).toBeGreaterThan(0));
    expect(screen.queryByText('stale datasource label')).not.toBeInTheDocument();
    expect(screen.queryByText('private object label')).not.toBeInTheDocument();
    expect(screen.queryByText('350')).not.toBeInTheDocument();
  });

  it('keeps multiple scalar and object identities, resolves zero and only emits full authorized objects on user input', async () => {
    const f = fixture([0, { id: 350, name: 'stale' }], { props: { multiple: true } });
    f.mockRequest.onGet('/projects:list').reply((config) => {
      const filter = JSON.parse(config.params.filter);
      return [
        200,
        {
          data: filter.id
            ? [
                { id: 0, name: 'zero' },
                { id: 350, name: 'authorized' },
              ]
            : [{ id: 351, name: 'new choice', extra: 'retained' }],
        },
      ];
    });
    render(f.view());
    expect(await screen.findByText('zero')).toBeInTheDocument();
    expect(screen.getByText('authorized')).toBeInTheDocument();
    await userEvent.click(document.querySelector('.ant-select-selector'));
    await userEvent.click(await screen.findByRole('option', { name: 'new choice' }));
    expect(f.form.values.project).toEqual([
      { id: 0, name: 'zero' },
      { id: 350, name: 'authorized' },
      { id: 351, name: 'new choice', extra: 'retained' },
    ]);
  });

  it('rechecks existing selections on opening, hiding revoked labels without clearing stored form values', async () => {
    const f = fixture();
    let allowed = true;
    f.mockRequest
      .onGet('/projects:list')
      .reply(() => [200, { data: allowed ? [{ id: 350, name: 'authorized' }] : [] }]);
    render(f.view());
    expect(await screen.findByText('authorized')).toBeInTheDocument();
    allowed = false;
    await userEvent.click(document.querySelector('.ant-select-selector'));
    await waitFor(() => expect(screen.queryByText('authorized')).not.toBeInTheDocument());
    expect(f.form.values.project).toEqual({ id: 350, name: 'untrusted default' });
  });

  it('preserves resourceOf and explicit external-source headers for identity reads', async () => {
    const f = fixture(
      { slug: 'p1', title: 'private' },
      {
        props: {
          fieldNames: { value: 'slug', label: 'title' },
          service: {
            resource: 'records.project',
            resourceOf: '_',
            headers: { 'x-data-source': 'external' },
            params: { page: 3, limit: 1, fields: ['slug', 'title'], filter: { enabled: true } },
          },
        },
      },
    );
    f.mockRequest.onGet().reply((config) => [
      200,
      {
        data: config.headers.get('x-data-source') === 'external' ? [{ slug: 'p1', title: 'external authorized' }] : [],
      },
    ]);
    render(f.view());
    expect(await screen.findByText('external authorized')).toBeInTheDocument();
    const lookup = f.mockRequest.history.get[0];
    expect(lookup.url).toBe('records/_/project:list');
    expect(lookup.params).not.toHaveProperty('page');
    expect(lookup.params).not.toHaveProperty('limit');
    expect(lookup.params.fields).toEqual(['slug', 'title']);
    expect(JSON.parse(lookup.params.filter)).toEqual({ slug: { $in: ['p1'] } });
  });

  it('refreshes read-pretty under a new role, keeps formulas and ignores previous role data', async () => {
    const f = fixture(350, {
      schema: { 'x-read-pretty': true },
      props: { fieldNames: { label: 'name', value: 'id', formula: '【{{project}}】' } },
    });
    f.apiClient.auth.setRole('reader-a');
    f.mockRequest
      .onGet('/projects:list')
      .reply((config) => [
        200,
        { data: config.headers.get('X-Role') === 'reader-a' ? [{ id: 350, name: 'authorized label' }] : [] },
      ]);
    const ui = render(f.view());
    expect(await screen.findByText('【authorized label】')).toBeInTheDocument();
    f.apiClient.auth.setRole('reader-b');
    ui.rerender(f.view());
    expect(screen.queryByText('【authorized label】')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(f.mockRequest.history.get.some((req) => req.headers.get('X-Role') === 'reader-b')).toBe(true),
    );
  });

  it('replaces scalar-mode selected labels after authorization and preserves null when cleared', async () => {
    const f = fixture(350, { props: { objectValue: false } });
    f.mockRequest.onGet('/projects:list').reply(200, { data: [{ id: 350, name: 'scalar choice' }] });
    render(f.view());
    expect(await screen.findByText('scalar choice')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('icon-close-select'));
    expect(f.form.values.project).toBeNull();
    expect(screen.queryByText('scalar choice')).not.toBeInTheDocument();
  });

  it('keeps authorized historical snapshot rendering independent from current selectable targets', () => {
    const f = fixture(350, { schema: { 'x-read-pretty': true } });
    render(
      <ActionContextProvider snapshot>
        <RecordSimpleProvider value={{ project: { id: 350, name: 'historical label' } }}>
          {f.view()}
        </RecordSimpleProvider>
      </ActionContextProvider>,
    );
    expect(screen.getByText('historical label')).toBeInTheDocument();
    expect(f.mockRequest.history.get).toHaveLength(0);
  });

  it.each([false, true])('renders expression-shaped labels as text in snapshot=%s', async (snapshot) => {
    const label = '{{ 21 * 2 }}';
    const f = fixture(350, { schema: { 'x-read-pretty': true } });
    f.mockRequest.onGet('/projects:list').reply(200, { data: [{ id: 350, name: label }] });
    render(
      snapshot ? (
        <ActionContextProvider snapshot>
          <RecordSimpleProvider value={{ project: { id: 350, name: label } }}>{f.view()}</RecordSimpleProvider>
        </ActionContextProvider>
      ) : (
        f.view()
      ),
    );
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText('42')).not.toBeInTheDocument();
  });

  it('keeps scalar historical association snapshots visible as their identity', () => {
    const f = fixture(350, { schema: { 'x-read-pretty': true } });
    render(
      <ActionContextProvider snapshot>
        <RecordSimpleProvider value={{ project: 350 }}>{f.view()}</RecordSimpleProvider>
      </ActionContextProvider>,
    );
    expect(screen.getByText('350')).toBeInTheDocument();
    expect(f.mockRequest.history.get).toHaveLength(0);
  });
});
