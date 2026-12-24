import React from 'react';
import { APIClientProvider, FormProvider, RemoteSelect, SchemaComponent } from '@tachybase/client';
import { render, screen, userEvent, waitFor } from '@tachybase/test/client';

import { mockAPIClient } from '../../../../testUtils';
import App1 from '../demos/demo1';

describe('RemoteSelect', () => {
  it('should render correctly', async () => {
    render(<App1 />);

    const selector = document.querySelector('.ant-select-selector');
    expect(selector).toBeInTheDocument();

    await userEvent.click(selector);

    expect(await screen.findByText('title1')).toBeInTheDocument();
    expect(await screen.findByText('title2')).toBeInTheDocument();
  });

  it('does not display an object default until the target record is returned by the authorized list request', async () => {
    const { apiClient, mockRequest } = mockAPIClient();
    mockRequest.onGet('/projects:list').reply(200, { data: [] });
    const schema = {
      type: 'object',
      properties: {
        project: {
          'x-component': 'RemoteSelect',
          'x-collection-field': 'records.bill_project',
          default: { id: 350, name: 'cross-tenant project' },
          'x-component-props': {
            objectValue: true,
            fieldNames: { label: 'name', value: 'id' },
            service: { resource: 'projects', action: 'list' },
          },
        },
      },
    };

    render(
      <APIClientProvider apiClient={apiClient}>
        <FormProvider>
          <SchemaComponent components={{ RemoteSelect }} schema={schema} />
        </FormProvider>
      </APIClientProvider>,
    );

    await waitFor(() => expect(mockRequest.history.get.length).toBeGreaterThan(0));
    expect(screen.queryByText('cross-tenant project')).not.toBeInTheDocument();
  });

  it('displays an object default after the authorized list request resolves it', async () => {
    const { apiClient, mockRequest } = mockAPIClient();
    mockRequest.onGet('/projects:list').reply(200, { data: [{ id: 350, name: 'visible project' }] });
    const schema = {
      type: 'object',
      properties: {
        project: {
          'x-component': 'RemoteSelect',
          'x-collection-field': 'records.bill_project',
          default: { id: 350, name: 'untrusted cached label' },
          'x-component-props': {
            objectValue: true,
            fieldNames: { label: 'name', value: 'id' },
            service: { resource: 'projects', action: 'list' },
          },
        },
      },
    };

    render(
      <APIClientProvider apiClient={apiClient}>
        <FormProvider>
          <SchemaComponent components={{ RemoteSelect }} schema={schema} />
        </FormProvider>
      </APIClientProvider>,
    );

    expect(await screen.findByText('visible project')).toBeInTheDocument();
    expect(screen.queryByText('untrusted cached label')).not.toBeInTheDocument();
  });
});
