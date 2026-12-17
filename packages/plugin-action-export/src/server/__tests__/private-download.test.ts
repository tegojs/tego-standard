import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MockServer } from '@tachybase/test';
import { Op, type Model } from '@tego/server';

import xlsx from 'node-xlsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTenantApp } from '../../../../module-tenant/src/server/__tests__/utils';
import { exportXlsx } from '../actions/export-xlsx';
import { EXPORT_LENGTH_MAX } from '../constants';
import ExportPlugin from '../index';

describe('private worker export downloads through the export authorization chain', () => {
  let app: MockServer;
  let folder: string;
  let owner: Model;
  let peer: Model;
  let plugin: ExportPlugin;
  const collectionName = 'privateExportRecords';
  const exportParams = { values: { title: 'Private export', columns: [{ dataIndex: ['title'], title: 'Title' }] } };
  const agent = (user = owner, tenantId = 'tenant-a') => app.agent().login(user).set('X-Tenant-Id', tenantId);

  beforeEach(async () => {
    expect(typeof exportXlsx).toBe('function');
    app = await createTenantApp({ extraPlugins: [[ExportPlugin, { name: 'action-export' }]] });
    folder = mkdtempSync(path.join(tmpdir(), 'tego-private-export-'));
    plugin = app.pm.get('action-export') as ExportPlugin;
    vi.spyOn(plugin, 'xlsxStorageDir').mockReturnValue(path.join(folder, 'private'));
    await app.db.getRepository('tenants').create({
      values: [
        { id: 'tenant-a', name: 'tenant-a', enabled: true },
        { id: 'tenant-b', name: 'tenant-b', enabled: true },
      ],
    });
    await app.db.getRepository('roles').update({
      filterByTk: 'admin',
      values: { strategy: { actions: ['view', 'export'] } },
    });
    for (const username of ['private-export-owner', 'private-export-peer']) {
      const user = await app.db.getRepository('users').create({
        values: {
          username,
          email: `${username}@example.com`,
          password: 'test-private-export',
          roles: ['admin'],
          tenants: ['tenant-a', 'tenant-b'],
          defaultTenantId: 'tenant-a',
        },
      });
      if (!owner) owner = user;
      else peer = user;
    }
    await app.db.getRepository('collections').create({
      context: {},
      values: { name: collectionName, tenancy: 'tenantScoped', fields: [{ name: 'title', type: 'string' }] },
    });
    await app.db.sync();
    await app.db
      .getRepository(collectionName)
      .create({ values: { title: 'Private tenant A value', tenantId: 'tenant-a' }, hooks: false });
    app.worker = {
      available: true,
      callPluginMethod: async ({ params }) => plugin.workerExportXlsx(structuredClone(params)),
    } as any;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.destroy();
    if (folder) rmSync(folder, { recursive: true, force: true });
    owner = peer = undefined;
  });

  async function createExport() {
    vi.spyOn(app.db.getRepository(collectionName), 'count').mockResolvedValueOnce(EXPORT_LENGTH_MAX + 1);
    const response = await agent().resource(collectionName).export(exportParams);
    expect(response.status).toBe(200);
    const result = response.body.data ?? response.body;
    expect(result.downloadId).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(result)).not.toContain('storage/uploads');
    return result.downloadId;
  }

  it('serves the owner a blob and denies anonymous, foreign tenant and same-tenant peer access', async () => {
    const downloadId = await createExport();
    const params = { ...exportParams, downloadId };
    const own = await agent().resource(collectionName).export(params);
    expect(own.status).toBe(200);
    expect(xlsx.parse(own.body)[0].data).toContainEqual(['Private tenant A value']);
    expect(own.headers['cache-control']).toContain('no-store');
    for (const client of [app.agent(), agent(owner, 'tenant-b'), agent(peer)]) {
      const denied = await client.resource(collectionName).export(params);
      expect([401, 403, 404]).toContain(denied.status);
    }
    expect(existsSync(path.join(folder, 'uploads'))).toBe(false);
    expect(readdirSync(path.join(folder, 'private')).length).toBeGreaterThan(0);
  });

  it('revalidates a large artifact with bounded queries while detecting a change on a later page', async () => {
    const collection = app.db.getCollection(collectionName);
    await collection.model.bulkCreate(
      Array.from({ length: 600 }, (_, index) => ({ title: `Bounded record ${index}`, tenantId: 'tenant-a' })),
      { hooks: false },
    );
    const downloadId = await createExport();
    const find = vi.spyOn(collection.repository, 'find');
    const downloaded = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect(downloaded.status).toBe(200);
    expect(find.mock.calls.length).toBeGreaterThan(1);
    for (const [options] of find.mock.calls) {
      expect(options.limit).toBeGreaterThan(0);
      expect(options.limit).toBeLessThanOrEqual(256);
    }
    await collection.model.update(
      { title: 'Changed on last page' },
      { where: { title: 'Bounded record 599' }, hooks: false },
    );
    const denied = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect(denied.status).toBe(409);
  });

  it('denies a prior artifact after export permission is revoked', async () => {
    const downloadId = await createExport();
    await app.db.getRepository('roles').update({ filterByTk: 'admin', values: { strategy: { actions: ['view'] } } });
    const denied = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect([401, 403, 404]).toContain(denied.status);
  });

  it('rechecks the same-role field scope before serving a prior artifact', async () => {
    const downloadId = await createExport();
    app.acl.addFixedParams(collectionName, 'export', () => ({ fields: ['id'] }));
    const denied = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect([403, 404, 409]).toContain(denied.status);
  });

  it('rejects a download ID placed in the export body instead of its query parameter', async () => {
    const downloadId = await createExport();
    const misplaced = await agent()
      .resource(collectionName)
      .export({ values: { ...exportParams.values, downloadId } });
    expect(misplaced.status).toBe(400);
  });

  it('denies a prior artifact after the authorized data or export fields change', async () => {
    const downloadId = await createExport();
    const changedRequest = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId, fields: ['id'] });
    expect([403, 404, 409]).toContain(changedRequest.status);
    await app.db
      .getCollection(collectionName)
      .model.update({ tenantId: 'tenant-b' }, { where: { tenantId: { [Op.eq]: 'tenant-a' } }, hooks: false });
    const changedData = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect([403, 404, 409]).toContain(changedData.status);
  });

  it('uses the worker snapshot digest when rows change before the manifest is created', async () => {
    app.worker.callPluginMethod = async ({ params }) => {
      const artifact = await plugin.workerExportXlsx(structuredClone(params));
      await app.db
        .getCollection(collectionName)
        .model.update({ title: 'Changed after worker' }, { where: {}, hooks: false });
      return artifact;
    };
    const downloadId = await createExport();
    const response = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect(response.status).toBe(409);
  });

  it('expires and removes an artifact without serving bytes', async () => {
    const downloadId = await createExport();
    const manifestFolder = path.join(folder, 'private', 'manifests');
    const manifestFile = path.join(manifestFolder, `${downloadId}.json`);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const artifactFile = path.join(folder, 'private', 'tenants', 'tenant-a', manifest.fileName);
    expect(existsSync(artifactFile)).toBe(true);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000);
    const response = await agent()
      .resource(collectionName)
      .export({ ...exportParams, downloadId });
    expect([404, 410]).toContain(response.status);
    expect(existsSync(manifestFile)).toBe(false);
    expect(existsSync(artifactFile)).toBe(false);
    expect(existsSync(`${artifactFile}.digest`)).toBe(false);
  });
});
