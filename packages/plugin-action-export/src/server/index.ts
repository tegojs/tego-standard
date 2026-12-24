import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { InstallOptions, Plugin, Repository, type PluginOptions } from '@tego/server';

import dayjs from 'dayjs';
import xlsx from 'node-xlsx';

import { createExportXlsx, exportXlsx, type ExportXlsxResolver } from './actions';
import { EXPORT_WORKER_PAGESIZE } from './constants';
import render from './renders';
import {
  buildWorkerExportFileName,
  buildWorkerExportRelativePath,
  buildWorkerExportSavePath,
  filterExportColumnsByCollection,
  getExportTenantId,
  normalizeExportColumns,
} from './utils';
import { findExportRows } from './utils/export-query-execution';
import { restoreExportQueryOptions } from './utils/export-query-options';
import { cleanupPrivateExports, privateExportRoot, writeExportDigest } from './utils/private-export';

export {
  captureExportXlsxRequest,
  createExportXlsx,
  renderExportXlsx,
  renderExportXlsxRows,
  ExportXlsxRequestError,
} from './actions';
export type {
  ExportXlsxExecutor,
  ExportXlsxResolver,
  ExportXlsxRenderInput,
  ExportXlsxRenderContext,
  ExportXlsxRowsInput,
  ExportXlsxColumn,
  ExportXlsxRequest,
} from './actions';
export { columns2Appends, ExportColumnsError, filterExportColumnsByCollection, normalizeExportColumns } from './utils';

type ExportTenantContext = {
  currentTenant?: any;
  currentTenantId?: string | number;
  currentTenantDescendantIds?: Array<string | number>;
  currentTenancyMode?: string;
  currentLegacyDataTenantIds?: Array<string | number>;
};

function isEmptyObject(value: any) {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function isPlainObject(value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cleanFilter(filter: any, stripTenant: boolean): any {
  if (!filter || typeof filter !== 'object') {
    return filter;
  }

  if (Array.isArray(filter)) {
    return filter.map((item) => cleanFilter(item, stripTenant)).filter((item) => !isEmptyObject(item));
  }

  if (!isPlainObject(filter)) {
    return filter;
  }

  const next = Object.fromEntries(
    Object.entries(filter)
      .filter(([key]) => !stripTenant || (key !== 'tenantId' && !key.startsWith('tenantId.')))
      .map(([key, value]) => [key, cleanFilter(value, stripTenant)]),
  );

  for (const key of ['$and', '$or']) {
    if (Array.isArray(next[key])) {
      next[key] = next[key].filter((item: any) => !isEmptyObject(item));
      if (next[key].length === 0) {
        delete next[key];
      }
    }
  }

  return next;
}

function stripTenantFilter(filter: any): any {
  return cleanFilter(filter, true);
}

function canReadLegacyData(tenantId: string | number, legacyDataTenantIds?: Array<string | number>) {
  return (legacyDataTenantIds || []).some((item) => `${item}` === `${tenantId}`);
}

function getLegacyDataTenantIds(tenantContext: ExportTenantContext, collection: any) {
  if (
    tenantContext &&
    Object.prototype.hasOwnProperty.call(tenantContext, 'currentLegacyDataTenantIds') &&
    Array.isArray(tenantContext.currentLegacyDataTenantIds)
  ) {
    return Array.from(new Set(tenantContext.currentLegacyDataTenantIds));
  }

  return collection?.options?.legacyDataTenantIds || [];
}

function appendTenantFilter(original: any, tenantFilter: any) {
  const sanitizedOriginal = cleanFilter(original, false);

  if (!sanitizedOriginal || Object.keys(sanitizedOriginal).length === 0) {
    return tenantFilter;
  }

  return {
    $and: [sanitizedOriginal, tenantFilter],
  };
}

function buildTenantFilter(tenantId: string | number, includeLegacyData = false) {
  if (!includeLegacyData) {
    return { tenantId };
  }

  return {
    $or: [{ tenantId }, { tenantId: null }],
  };
}

function buildInheritedTenantFilter(tenantIds: Array<string | number>, includeLegacyData = false) {
  const tenantFilter = { tenantId: { $in: tenantIds } };

  if (!includeLegacyData) {
    return tenantFilter;
  }

  return {
    $or: [tenantFilter, { tenantId: null }],
  };
}

function buildWorkerTenantState(currentTenantId?: string | number, tenantContext?: ExportTenantContext) {
  const tenantId = getExportTenantId({
    state: tenantContext,
    currentTenantId,
  });

  if (tenantId === null || tenantId === undefined) {
    return;
  }

  const hasLegacyDataTenantIds =
    tenantContext && Object.prototype.hasOwnProperty.call(tenantContext, 'currentLegacyDataTenantIds');

  return {
    ...tenantContext,
    currentTenant: tenantContext?.currentTenant || { id: tenantId },
    currentTenantId: tenantId,
    currentTenantDescendantIds: Array.from(new Set(tenantContext?.currentTenantDescendantIds || [])),
    ...(hasLegacyDataTenantIds
      ? {
          currentLegacyDataTenantIds: Array.from(new Set(tenantContext?.currentLegacyDataTenantIds || [])),
        }
      : {}),
  };
}

function applyTenantScopeToWorkerFindOptions(options: any, collection: any, tenantContext?: ExportTenantContext) {
  const tenancyMode = collection?.options?.tenancy;

  if (tenancyMode !== 'tenantScoped' && tenancyMode !== 'tenantInherited') {
    return options;
  }

  const tenantId = tenantContext?.currentTenant?.id ?? tenantContext?.currentTenantId;

  if (tenantId === null || tenantId === undefined) {
    throw new Error('Tenant context is required for tenant-scoped export worker');
  }

  const includeLegacyData = canReadLegacyData(tenantId, getLegacyDataTenantIds(tenantContext, collection));
  const tenantFilter =
    tenancyMode === 'tenantInherited'
      ? buildInheritedTenantFilter([tenantId, ...(tenantContext.currentTenantDescendantIds || [])], includeLegacyData)
      : buildTenantFilter(tenantId, includeLegacyData);

  return {
    ...options,
    filter: appendTenantFilter(options.filter, tenantFilter),
  };
}

export interface ExportPluginOptions extends PluginOptions {
  /** Server bootstrap only; selected executors own authorization, data and the response. */
  exportResolver?: ExportXlsxResolver;
}

/** Provides the export plugin helper for this module. */
export class ExportPlugin extends Plugin {
  declare options: ExportPluginOptions;

  beforeLoad() {}

  async load() {
    // Capture at registration: later option mutations must not replace this authorization entry.
    const resolve = this.options.exportResolver;
    if (resolve !== undefined && typeof resolve !== 'function')
      throw new TypeError('Export resolver must be a server function');
    this.app.resourcer.registerActionHandler('export', resolve === undefined ? exportXlsx : createExportXlsx(resolve));
    this.app.acl.setAvailableAction('export', {
      displayName: '{{t("Export")}}',
      allowConfigureFields: true,
    });
    const cleanup = () => cleanupPrivateExports(this.xlsxStorageDir()).catch((error) => this.app.logger.error(error));
    this.app.on('afterStart', async () => {
      await cleanup();
      this.exportCleanupTimer = setInterval(cleanup, 60_000);
      this.exportCleanupTimer.unref();
    });
    this.app.on('beforeStop', () => clearInterval(this.exportCleanupTimer));
  }

  private exportCleanupTimer?: ReturnType<typeof setInterval>;

  async install(options: InstallOptions) {}

  public static defaultSavePath = 'storage/private-exports';

  xlsxStorageDir() {
    return privateExportRoot(process.env.TEGO_RUNTIME_HOME || process.cwd(), this.app.name);
  }

  async workerExportXlsx(params) {
    const {
      title,
      filter,
      sort,
      fields,
      except,
      appends,
      resourceName,
      resourceOf,
      dataSource = 'main',
      timezone,
      currentTenantId,
      tenantContext: rawTenantContext,
      repositoryQueryOptions: rawRepositoryQueryOptions,
    } = params;
    let columns = normalizeExportColumns(params?.columns);
    const db =
      dataSource === 'main' ? this.db : this.app.dataSourceManager.dataSources.get(dataSource)?.collectionManager?.db;
    if (!db) throw new Error(`Export data source ${dataSource} is unavailable or does not support database exports`);
    const repository = db.getRepository(resourceName, resourceOf) as Repository;
    const collection = repository.collection;
    const tenantState = buildWorkerTenantState(currentTenantId, rawTenantContext);
    const tenantId = getExportTenantId({ state: tenantState });
    const tenantContext = tenantState
      ? {
          state: tenantState,
        }
      : undefined;
    const repositoryQueryOptions = restoreExportQueryOptions(rawRepositoryQueryOptions);
    const findOptions = applyTenantScopeToWorkerFindOptions(
      {
        filter,
        fields,
        appends,
        except,
        sort,
        ...repositoryQueryOptions,
      },
      collection,
      tenantState,
    );
    columns = filterExportColumnsByCollection(columns, collection);
    // 分页处理
    let page = 1;
    const pageSize = EXPORT_WORKER_PAGESIZE;
    let data = [];
    let hasMore = true;

    while (hasMore) {
      const pageData = await findExportRows(repository, {
        ...findOptions,
        offset: (page - 1) * pageSize,
        limit: pageSize,
        context: tenantContext as any,
      });

      data = data.concat(pageData);
      hasMore = pageData.length === pageSize;
      page++;
    }
    const collectionFields = columns.map((col) => collection.fields.get(col.dataIndex[0]));
    const { rows, ranges } = await render({ columns, fields: collectionFields, data, utcOffset: timezone }, db);
    // TODO: 合并到render中处理
    if (timezone) {
      for (const data of rows) {
        for (const key in data) {
          if (data[key] instanceof Date) {
            data[key] = dayjs(data[key]).utcOffset(timezone).format('YYYY-MM-DD HH:mm:ss');
          }
        }
      }
    }
    const stream = xlsx.build([
      {
        name: 'Sheet 1',
        data: rows,
        options: {
          '!merges': ranges,
        },
      },
    ]);
    const savePath = buildWorkerExportSavePath(this.xlsxStorageDir(), tenantId);
    if (!existsSync(savePath)) {
      mkdirSync(savePath, { recursive: true, mode: 0o700 });
    }
    const fileName = buildWorkerExportFileName(resourceName, title, tenantId);
    const rawFile = `${savePath}/${fileName}`;
    writeFileSync(rawFile, Buffer.from(stream), { mode: 0o600, flag: 'wx' });
    await writeExportDigest(rawFile, data);
    return buildWorkerExportRelativePath(fileName, tenantId, ExportPlugin.defaultSavePath);
  }
}

export default ExportPlugin;
