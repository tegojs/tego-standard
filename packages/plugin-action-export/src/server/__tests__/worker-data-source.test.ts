import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MockServer } from '@tachybase/test';
import { mockDatabase, SequelizeDataSource, type Database } from '@tego/server';

import xlsx from 'node-xlsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTenantApp } from '../../../../module-tenant/src/server/__tests__/utils';
import { exportXlsx } from '../actions/export-xlsx';
import { EXPORT_LENGTH_MAX } from '../constants';
import ExportPlugin from '../index';

describe('worker export data source routing', () => {
  let app: MockServer;
  let external: Database;
  let folder: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.destroy();
    await external?.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  it('exports and downloads the selected external SQLite source rather than a same-named main table', async () => {
    expect(typeof exportXlsx).toBe('function');
    app = await createTenantApp({ extraPlugins: [[ExportPlugin, { name: 'action-export' }]] });
    const plugin = app.pm.get('action-export') as ExportPlugin;
    folder = mkdtempSync(path.join(tmpdir(), 'tego-export-data-source-'));
    vi.spyOn(plugin, 'xlsxStorageDir').mockReturnValue(folder);
    await app.db.getRepository('tenants').create({ values: [{ id: 'tenant-a', name: 'tenant-a', enabled: true }] });
    const user = await app.db.getRepository('users').create({
      values: {
        username: 'external-export-owner',
        email: 'external-export-owner@example.com',
        password: 'test-password',
        roles: ['root'],
        tenants: ['tenant-a'],
        defaultTenantId: 'tenant-a',
      },
    });
    external = mockDatabase({ storage: ':memory:' });
    const collection = {
      name: 'sourceExportRecords',
      tenancy: 'tenantScoped',
      fields: [
        { name: 'title', type: 'string' },
        { name: 'tenantId', type: 'string' },
      ],
    };
    app.db.collection(collection);
    external.collection(collection);
    external.collection({ name: 'externalExportTargets', fields: [{ name: 'title', type: 'string' }] });
    external.getCollection(collection.name).setField('target', {
      type: 'belongsTo',
      target: 'externalExportTargets',
      foreignKey: 'targetId',
    });
    await app.db.sync();
    await external.sync();
    await app.db
      .getRepository(collection.name)
      .create({ values: { title: 'MAIN PRIVATE VALUE', tenantId: 'tenant-a' }, hooks: false });
    await external
      .getRepository(collection.name)
      .create({ values: { title: 'EXTERNAL AUTHORIZED VALUE', tenantId: 'tenant-a' }, hooks: false });
    await external
      .getRepository(collection.name)
      .create({ values: { title: 'EXTERNAL FOREIGN VALUE', tenantId: 'tenant-b' }, hooks: false });
    const target = await external
      .getRepository('externalExportTargets')
      .create({ values: { title: 'EXTERNAL ONLY ASSOCIATION' } });
    await external
      .getCollection(collection.name)
      .model.update({ targetId: target.get('id') }, { where: { tenantId: 'tenant-a' }, hooks: false });
    const source = new SequelizeDataSource({
      name: 'exportExternal',
      collectionManager: { database: external },
      resourceManager: {},
    });
    await app.dataSourceManager.add(source);
    source.resourceManager.registerActionHandler('export', exportXlsx);
    source.acl.allow('*', 'export', 'loggedIn');
    const count = vi
      .spyOn(external.getRepository(collection.name), 'count')
      .mockResolvedValueOnce(EXPORT_LENGTH_MAX + 1);
    vi.spyOn(app.db.getRepository(collection.name), 'count').mockResolvedValueOnce(EXPORT_LENGTH_MAX + 1);
    let workerPath: string;
    let workerParams: any;
    app.worker = {
      available: true,
      callPluginMethod: async ({ params }) => {
        workerParams = structuredClone(params);
        workerPath = await plugin.workerExportXlsx(workerParams);
        return workerPath;
      },
    } as any;
    const agent = () => app.agent().login(user).set('X-Tenant-Id', 'tenant-a').set('X-data-source', 'exportExternal');
    const params = {
      dataSource: 'main',
      values: {
        title: 'External records',
        columns: [
          { dataIndex: ['title'], title: 'Title' },
          { dataIndex: ['target', 'title'], title: 'Target' },
        ],
      },
    };
    const response = await agent().resource(`api/${collection.name}`).export(params);
    expect(response.status).toBe(200);
    const file = path.join(folder, workerPath.slice(ExportPlugin.defaultSavePath.length + 1));
    const rows = xlsx.parse(readFileSync(file))[0].data;
    expect(rows).toContainEqual(['EXTERNAL AUTHORIZED VALUE', 'EXTERNAL ONLY ASSOCIATION']);
    expect(rows.flat()).not.toContain('MAIN PRIVATE VALUE');
    expect(rows.flat()).not.toContain('EXTERNAL FOREIGN VALUE');
    expect(count).toHaveBeenCalled();
    expect(workerParams.dataSource).toBe('exportExternal');
    const downloadId = (response.body.data ?? response.body).downloadId;
    const downloaded = await agent()
      .resource(`api/${collection.name}`)
      .export({ ...params, downloadId });
    expect(downloaded.status).toBe(200);
    expect(xlsx.parse(downloaded.body)[0].data).toEqual(rows);

    const synchronous = await agent().resource(`api/${collection.name}`).export(params);
    expect(synchronous.status).toBe(200);
    expect(xlsx.parse(synchronous.body)[0].data).toEqual(rows);

    await expect(plugin.workerExportXlsx({ ...workerParams, dataSource: 'missing-source' })).rejects.toThrow(
      /data source/i,
    );
  });
});
