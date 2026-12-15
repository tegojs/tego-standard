import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MockServer } from '@tachybase/test';

import xlsx from 'node-xlsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTenantApp } from '../../../../module-tenant/src/server/__tests__/utils';
import { EXPORT_LENGTH_MAX } from '../constants';
import ExportPlugin from '../index';

const SOURCE_COLLECTION = 'exportTrustedIncludeSources';
const TARGET_COLLECTION = 'exportTrustedIncludeTargets';
const FOREIGN_TITLE = 'Tenant B private target';
const LEGACY_TITLE = 'Readable tenant A legacy target';

describe('export tenant trusted query options', () => {
  let app: MockServer;
  let tempDir: string;
  let exportPlugin: ExportPlugin;
  let exportTenantAgent: () => ReturnType<MockServer['agent']>;

  beforeEach(async () => {
    app = await createTenantApp({
      extraPlugins: [[ExportPlugin, { name: 'action-export' }]],
    });
    tempDir = mkdtempSync(path.join(tmpdir(), 'tego-export-tenant-options-'));
    exportPlugin = app.pm.get('action-export') as ExportPlugin;

    await app.db.getRepository('tenants').create({
      values: [
        { id: 'tenant-a', name: 'tenant-a', enabled: true },
        { id: 'tenant-b', name: 'tenant-b', enabled: true },
      ],
    });
    await app.db.getRepository('roles').update({
      filterByTk: 'admin',
      values: { strategy: { actions: ['create', 'view', 'update', 'destroy', 'export'] } },
    });

    const user = await app.db.getRepository('users').create({
      values: {
        username: 'export-tenant-options-user',
        email: 'export-tenant-options@example.com',
        phone: '10000010191',
        password: 'export-tenant-options-password',
        roles: ['admin'],
        tenants: ['tenant-a'],
        defaultTenantId: 'tenant-a',
      },
    });

    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: TARGET_COLLECTION,
        tenancy: 'tenantScoped',
        legacyDataTenantIds: ['tenant-a'],
        fields: [{ name: 'title', type: 'string' }],
      },
    });
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: SOURCE_COLLECTION,
        tenancy: 'tenantScoped',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'target', type: 'belongsTo', target: TARGET_COLLECTION, foreignKey: 'targetId' },
        ],
      },
    });
    await app.db.sync();

    const target = await app.db.getRepository(TARGET_COLLECTION).create({
      values: { title: FOREIGN_TITLE, tenantId: 'tenant-b' },
      hooks: false,
    });
    const legacyTarget = await app.db.getRepository(TARGET_COLLECTION).create({
      values: { title: LEGACY_TITLE, tenantId: null },
      hooks: false,
    });
    const source = await app.db.getRepository(SOURCE_COLLECTION).create({
      values: {
        title: 'Tenant A source',
        tenantId: 'tenant-a',
        targetId: target.get('id'),
      },
      hooks: false,
    });
    expect(source.get('tenantId')).toBe('tenant-a');
    expect(source.get('targetId')).toBe(target.get('id'));
    await app.db.getRepository(SOURCE_COLLECTION).create({
      values: {
        title: 'Tenant A legacy source',
        tenantId: 'tenant-a',
        targetId: legacyTarget.get('id'),
      },
      hooks: false,
    });

    exportTenantAgent = () => app.agent().login(user).set('X-Tenant-Id', 'tenant-a');
    vi.spyOn(exportPlugin, 'xlsxStorageDir').mockReturnValue(tempDir);
  });

  afterEach(async () => {
    await app?.destroy();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const exportRequest = (agent, extraParams = {}) =>
    agent.resource(SOURCE_COLLECTION).export({
      ...extraParams,
      appends: ['target'],
      values: {
        title: 'Tenant scoped export',
        columns: [
          { dataIndex: ['title'], title: 'Source title' },
          { dataIndex: ['target', 'title'], title: 'Target title' },
        ],
      },
    });

  async function readExportRows(response, workerRelativePath?: string) {
    expect(response.status).toBe(200);
    if (workerRelativePath) {
      const relativePath = workerRelativePath.replace(/^storage[\\/]uploads[\\/]/, '');
      const filePath = path.join(tempDir, relativePath);
      expect(existsSync(filePath)).toBe(true);
      return xlsx.parse(readFileSync(filePath))[0]?.data ?? [];
    }
    return xlsx.parse(response.body)[0]?.data ?? [];
  }

  it('does not export a foreign associated field on the synchronous path', async () => {
    const response = await exportRequest(exportTenantAgent());
    const rows = await readExportRows(response);

    expect(rows).toHaveLength(3);
    expect(rows.flat()).not.toContain(FOREIGN_TITLE);
    expect(rows).toContainEqual(['Tenant A legacy source', LEGACY_TITLE]);
    expect(rows.some((row) => row[0] === 'Tenant A source')).toBe(true);
  });

  it('does not export a foreign associated field on the worker path', async () => {
    const repository = app.db.getRepository(SOURCE_COLLECTION);
    vi.spyOn(repository, 'count').mockResolvedValue(EXPORT_LENGTH_MAX + 1);
    let workerRelativePath: string;
    app.worker = {
      available: true,
      callPluginMethod: async ({ params }) => {
        workerRelativePath = await exportPlugin.workerExportXlsx(structuredClone(params));
        return workerRelativePath;
      },
    } as any;

    const response = await exportRequest(exportTenantAgent());
    const rows = await readExportRows(response, workerRelativePath);

    expect(repository.count).toHaveBeenCalledTimes(1);
    expect(workerRelativePath).toEqual(expect.any(String));
    expect(rows).toHaveLength(3);
    expect(rows.flat()).not.toContain(FOREIGN_TITLE);
    expect(rows).toContainEqual(['Tenant A legacy source', LEGACY_TITLE]);
    expect(rows.some((row) => row[0] === 'Tenant A source')).toBe(true);
  });
});
