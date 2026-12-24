import path from 'node:path';
import { Application, Context, Next, Repository } from '@tego/server';

import ExportPlugin from '..';
import { BULK_EXPORT_THRESHOLD, EXPORT_LENGTH_MAX } from '../constants';
import {
  columns2Appends,
  emitSecurityViolation,
  ExportColumnsError,
  filterExportColumnsByCollection,
  getExportTenantId,
  normalizeExportColumns,
} from '../utils';
import { countExportRows, findExportRows } from '../utils/export-query-execution';
import { copyExportQueryOptions, serializeExportQueryOptions } from '../utils/export-query-options';
import { createPrivateExport, downloadPrivateExport } from '../utils/private-export';
import { renderExportXlsx } from './render-xlsx';

function uniqueTenantIds(ids?: Array<string | number>) {
  return Array.from(new Set(ids || []));
}

function getExportTenantContext(ctx: Context) {
  const currentTenantId = getExportTenantId(ctx);

  if (currentTenantId === null || currentTenantId === undefined) {
    return;
  }

  return {
    currentTenant: ctx.state.currentTenant || { id: currentTenantId },
    currentTenantId,
    currentTenantDescendantIds: uniqueTenantIds(ctx.state.currentTenantDescendantIds),
    currentTenancyMode: ctx.state.currentTenancyMode,
    currentLegacyDataTenantIds: uniqueTenantIds(ctx.state.currentLegacyDataTenantIds),
  };
}

/**
 * Handles the export xlsx resource action.
 */
export async function exportXlsx(ctx: Context, next: Next) {
  if (ctx.action.params.values && Object.hasOwn(ctx.action.params.values, 'downloadId')) ctx.throw(400);
  const { filter, sort, fields, except } = ctx.action.params;
  const title = ctx.action.params.title ?? ctx.action.params.values?.title;
  const { resourceName, resourceOf } = ctx.action;
  const currentTenantId = getExportTenantId(ctx);
  const tenantContext = getExportTenantContext(ctx);
  let columns;
  try {
    columns = normalizeExportColumns(ctx.action.params.values?.columns ?? ctx.action.params?.columns);
  } catch (error) {
    if (error instanceof ExportColumnsError) {
      ctx.throw(400, error.message);
      return;
    }
    throw error;
  }
  const dataSource = ctx.dataSource?.name || 'main';
  const repository = (
    ctx.dataSource
      ? ctx.dataSource.collectionManager.getRepository(resourceName, resourceOf)
      : ctx.db.getRepository<any>(resourceName, resourceOf)
  ) as Repository;
  const collection = repository.collection;
  const repositoryQueryOptions = copyExportQueryOptions(ctx.state.repositoryQueryOptions);
  columns = filterExportColumnsByCollection(columns, collection);
  const appends = columns2Appends(columns, ctx, collection);
  const findOptions = { filter, fields, appends, except, sort, ...repositoryQueryOptions, context: ctx };
  if (ctx.action.params.downloadId !== undefined) {
    const plugin = (ctx.tego as Application).pm.get('action-export') as ExportPlugin;
    await downloadPrivateExport(
      ctx,
      plugin.xlsxStorageDir(),
      ctx.action.params.downloadId,
      repository,
      findOptions,
      columns,
    );
    return next();
  }
  const count = await countExportRows(repository, {
    filter,
    ...repositoryQueryOptions,
    context: ctx,
  });

  // Emit tenant security alert when export count reaches threshold
  if (count >= BULK_EXPORT_THRESHOLD && ctx.state.currentTenancyMode) {
    emitSecurityViolation(ctx, {
      type: 'tenant_bulk_export_alert',
      userId: ctx.state.currentUser?.id,
      actorUserId: ctx.state.actorUserId,
      tenantId: currentTenantId,
      collectionName: resourceName,
      action: 'export',
      details: { rowCount: count, threshold: BULK_EXPORT_THRESHOLD },
    });
  }

  if (count > EXPORT_LENGTH_MAX) {
    if (ctx.state.currentUser?.id == null) ctx.throw(401);
    // ctx.throw(400, `Too many records to export: ${count}`);
    const app = ctx.tego as Application;
    if (!app.worker?.available) {
      ctx.throw(400, `Too many records to export: ${count} > ${EXPORT_LENGTH_MAX}`);
    }
    let fileWithPath;
    try {
      // 调用工作线程返回文件路径
      fileWithPath = await app.worker.callPluginMethod({
        plugin: ExportPlugin,
        method: 'workerExportXlsx', // TODO: 这样不够优雅
        concurrency: 1,
        globalConcurrency: 1,
        params: {
          title,
          filter,
          sort,
          fields,
          except,
          columns,
          resourceName,
          resourceOf,
          dataSource,
          appends,
          currentTenantId,
          tenantContext,
          repositoryQueryOptions: serializeExportQueryOptions(repositoryQueryOptions),
          timezone: ctx.get('X-Timezone'),
        },
      });
    } catch (error) {
      ctx.throw(500, ctx.t(error.message, { ns: 'worker-thread' }));
    }
    if (!fileWithPath) {
      ctx.throw(500, 'Export failed');
    }
    const plugin = app.pm.get('action-export') as ExportPlugin;
    ctx.body = await createPrivateExport(
      ctx,
      plugin.xlsxStorageDir(),
      path.posix.basename(String(fileWithPath).replace(/\\/g, '/')),
      findOptions,
      columns,
      title,
    );
    return next();
  }
  const data = await findExportRows(repository, {
    filter,
    fields,
    appends,
    except,
    sort,
    ...repositoryQueryOptions,
    context: ctx,
  });
  await renderExportXlsx(
    {
      db: collection.db || ctx.db,
      get: ctx.get.bind(ctx),
      set: ctx.set.bind(ctx),
      set body(value) {
        ctx.body = value;
      },
    },
    { collection, columns, data, title, tenantId: currentTenantId },
  );

  await next();
}
