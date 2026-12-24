import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MockServer } from '@tachybase/test';
import { Op } from '@tego/server';

import xlsx from 'node-xlsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTenantApp } from '../../../../module-tenant/src/server/__tests__/utils';
import { exportXlsx } from '../actions/export-xlsx';
import { EXPORT_LENGTH_MAX } from '../constants';
import ExportPlugin from '../index';

vi.mock('../constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../constants')>()),
  EXPORT_WORKER_PAGESIZE: 1,
}));

const SOURCE_COLLECTION = 'exportTrustedIncludeSources';
const TARGET_COLLECTION = 'exportTrustedIncludeTargets';
const FOREIGN_TITLE = 'Tenant B private target';
const LEGACY_TITLE = 'Readable tenant A legacy target';

describe('export tenant trusted query options', () => {
  let app: MockServer;
  let tempDir: string;
  let exportPlugin: ExportPlugin;
  let exportTenantAgent: () => ReturnType<MockServer['agent']>;
  let legacySourceId: number;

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
    const legacySource = await app.db.getRepository(SOURCE_COLLECTION).create({
      values: {
        title: 'Tenant A legacy source',
        tenantId: 'tenant-a',
        targetId: legacyTarget.get('id'),
      },
      hooks: false,
    });
    legacySourceId = legacySource.get('id');

    exportTenantAgent = () => app.agent().login(user).set('X-Tenant-Id', 'tenant-a');
    vi.spyOn(exportPlugin, 'xlsxStorageDir').mockReturnValue(tempDir);
  });

  afterEach(async () => {
    await app?.destroy();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const exportRequest = (agent, extraParams: Record<string, any> = {}) =>
    agent.resource(SOURCE_COLLECTION).export({
      ...extraParams,
      appends: extraParams.appends ?? ['target'],
      values: {
        title: 'Tenant scoped export',
        columns: [
          { dataIndex: ['title'], title: 'Source title' },
          { dataIndex: ['target', 'title'], title: 'Target title' },
        ],
        ...extraParams.values,
      },
    });

  async function readExportRows(response, workerRelativePath?: string) {
    expect(response.status).toBe(200);
    if (workerRelativePath) {
      const relativePath = workerRelativePath.slice(ExportPlugin.defaultSavePath.length + 1);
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
    const count = vi.spyOn(app.db.getCollection(SOURCE_COLLECTION).model, 'count');
    count.mockResolvedValueOnce(EXPORT_LENGTH_MAX + 1);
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

    expect(count).toHaveBeenCalledTimes(1);
    expect(workerRelativePath).toEqual(expect.any(String));
    expect(rows).toHaveLength(3);
    expect(rows.flat()).not.toContain(FOREIGN_TITLE);
    expect(rows).toContainEqual(['Tenant A legacy source', LEGACY_TITLE]);
    expect(rows.some((row) => row[0] === 'Tenant A source')).toBe(true);
  });

  it('counts and exports the intersection of trusted root where and the request tenant filter', async () => {
    app.resourcer.registerActionHandler('export', async (ctx, next) => {
      ctx.state.repositoryQueryOptions = {
        ...ctx.state.repositoryQueryOptions,
        where: { [Op.and]: [{ id: { [Op.in]: [legacySourceId] } }, { title: { [Op.ne]: 'excluded' } }] },
      };
      return exportXlsx(ctx, next);
    });
    const count = vi.spyOn(app.db.getCollection(SOURCE_COLLECTION).model, 'count');

    const response = await exportRequest(exportTenantAgent(), {
      repositoryQueryOptions: { where: { tenantId: 'tenant-b' }, include: [] },
    });
    const rows = await readExportRows(response);

    expect(count).toHaveBeenCalledTimes(1);
    expect(await count.mock.results[0].value).toBe(1);
    expect(rows).toEqual([
      ['Source title', 'Target title'],
      ['Tenant A legacy source', LEGACY_TITLE],
    ]);
  });

  it.each(['sync', 'worker'])('enforces nested, through and optional includes on the %s API path', async (mode) => {
    const owners = app.db.collection({
      name: 'exportTrustedOwners',
      tenancy: 'tenantScoped',
      fields: [{ name: 'title', type: 'string' }],
    });
    const tags = app.db.collection({
      name: 'exportTrustedTags',
      tenancy: 'tenantScoped',
      fields: [{ name: 'title', type: 'string' }],
    });
    const links = app.db.collection({
      name: 'exportTrustedLinks',
      tenancy: 'tenantScoped',
      fields: [
        { name: 'enabled', type: 'boolean' },
        { name: 'sourceId', type: 'bigInt' },
        { name: 'tagId', type: 'bigInt' },
      ],
    });
    const source = app.db.getCollection(SOURCE_COLLECTION);
    const target = app.db.getCollection(TARGET_COLLECTION);
    target.setField('owner', { type: 'belongsTo', target: owners.name, foreignKey: 'ownerId' });
    source.setField('tags', {
      type: 'belongsToMany',
      target: tags.name,
      through: links.name,
      foreignKey: 'sourceId',
      otherKey: 'tagId',
    });
    await app.db.sync();

    const owner = await owners.repository.create({
      values: { title: 'B private nested owner', tenantId: 'tenant-b' },
      hooks: false,
    });
    await target.model.update({ ownerId: owner.get('id') }, { where: { tenantId: null }, hooks: false });
    for (const [title, tagTenant, linkTenant, enabled] of [
      ['Allowed A tag', 'tenant-a', 'tenant-a', true],
      ['Second allowed A tag', 'tenant-a', 'tenant-a', true],
      ['B private tag', 'tenant-b', 'tenant-a', true],
      ['A tag on B private link', 'tenant-a', 'tenant-b', true],
      ['A tag on disabled link', 'tenant-a', 'tenant-a', false],
    ] as const) {
      const tag = await tags.repository.create({ values: { title, tenantId: tagTenant }, hooks: false });
      await links.repository.create({
        values: { sourceId: legacySourceId, tagId: tag.get('id'), tenantId: linkTenant, enabled },
        hooks: false,
      });
    }

    app.resourcer.registerActionHandler('export', async (ctx, next) => {
      const includes = ctx.state.repositoryQueryOptions.include;
      const tagsInclude = includes.find((include) => include.association === 'tags');
      tagsInclude.through = { where: { [Op.and]: [{ tenantId: 'tenant-a' }, { enabled: true }] } };
      return exportXlsx(ctx, next);
    });
    if (mode === 'worker') {
      vi.spyOn(source.model, 'count').mockResolvedValueOnce(EXPORT_LENGTH_MAX + 1);
    }
    let workerRelativePath: string;
    app.worker = {
      available: true,
      callPluginMethod: async ({ params }) => {
        workerRelativePath = await exportPlugin.workerExportXlsx(structuredClone(params));
        return workerRelativePath;
      },
    } as any;

    const response = await exportRequest(exportTenantAgent(), {
      appends: ['target.owner', 'tags'],
      values: {
        columns: [
          { dataIndex: ['title'], title: 'Source title' },
          { dataIndex: ['target', 'title'], title: 'Target title' },
          { dataIndex: ['target', 'owner', 'title'], title: 'Owner title' },
          { dataIndex: ['tags', 'title'], title: 'Tag title' },
        ],
      },
    });
    const rows = await readExportRows(response, workerRelativePath);

    expect(rows).toHaveLength(3);
    const cells = rows.flat().join('\n');
    expect(cells).toContain('Allowed A tag');
    expect(cells).toContain('Second allowed A tag');
    expect(cells).toContain(LEGACY_TITLE);
    expect(cells).not.toContain(FOREIGN_TITLE);
    expect(cells).not.toContain('B private nested owner');
    expect(cells).not.toContain('B private tag');
    expect(cells).not.toContain('A tag on B private link');
    expect(cells).not.toContain('A tag on disabled link');
    expect(Boolean(workerRelativePath)).toBe(mode === 'worker');
  });

  it('honors a required trusted include in both the count and exported root rows', async () => {
    app.resourcer.registerActionHandler('export', async (ctx, next) => {
      ctx.state.repositoryQueryOptions.include[0].required = true;
      return exportXlsx(ctx, next);
    });
    const count = vi.spyOn(app.db.getCollection(SOURCE_COLLECTION).model, 'count');

    const response = await exportRequest(exportTenantAgent());
    const rows = await readExportRows(response);

    expect(await count.mock.results[0].value).toBe(1);
    expect(rows).toEqual([
      ['Source title', 'Target title'],
      ['Tenant A legacy source', LEGACY_TITLE],
    ]);
  });

  it('keeps the source record boundary when exporting an association resource', async () => {
    const groups = app.db.collection({ name: 'exportTrustedGroups', fields: [{ name: 'title', type: 'string' }] });
    const sources = app.db.getCollection(SOURCE_COLLECTION);
    groups.setField('sources', { type: 'hasMany', target: sources.name, foreignKey: 'groupId' });
    await app.db.sync();
    const group = await groups.repository.create({ values: { title: 'Selected group' } });
    const otherGroup = await groups.repository.create({ values: { title: 'Other group' } });
    await sources.model.update({ groupId: otherGroup.get('id') }, { where: {}, hooks: false });
    await sources.model.update({ groupId: group.get('id') }, { where: { id: legacySourceId }, hooks: false });
    const response = await exportTenantAgent()
      .resource(`${groups.name}.sources`, group.get('id'))
      .export({
        appends: ['target'],
        values: {
          columns: [
            { dataIndex: ['title'], title: 'Source title' },
            { dataIndex: ['target', 'title'], title: 'Target title' },
          ],
        },
      });
    const rows = await readExportRows(response);

    expect(rows).toEqual([
      ['Source title', 'Target title'],
      ['Tenant A legacy source', LEGACY_TITLE],
    ]);
  });
});
