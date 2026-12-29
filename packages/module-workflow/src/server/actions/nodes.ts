import {
  Context,
  Inject,
  InjectLog,
  Logger,
  MultipleRelationRepository,
  Next,
  Op,
  Repository,
  utils,
} from '@tego/server';

import type { WorkflowModel } from '../types';
import { getRemoteCodeFetcher } from '../utils/get-remote-code-fetcher';

/**
 * Check if the current user has permission to create/update SQL instruction nodes.
 * SQL nodes bypass the repository layer and execute raw SQL directly, so they
 * require the pm.workflow.sql snippet (covered by pm.* for root/admin).
 *
 * The canonical runtime check lives in utils/sql-permission.ts (checkSqlExecutionPermission).
 * This API-level guard mirrors the same logic with HTTP-specific error handling.
 */
export function assertSqlNodePermission(ctx: Context, nodeType: string) {
  if (nodeType !== 'sql') {
    return;
  }
  const roleName = ctx.state.currentRole;
  if (!roleName) {
    ctx.throw(403, 'SQL instruction nodes require a valid role');
    return;
  }
  if (roleName === 'root') {
    return;
  }
  // Access ACL via dataSourceManager (app.acl is a shortcut for mainDataSource.acl)
  const acl = ctx.app?.acl || ctx.tego?.acl || ctx.app?.dataSourceManager?.dataSources?.get('main')?.acl;
  if (!acl) {
    ctx.throw(403, 'SQL instruction nodes require the pm.workflow.sql permission');
    return;
  }
  const aclRole = acl.getRole(roleName);
  if (!aclRole) {
    ctx.throw(403, 'SQL instruction nodes require the pm.workflow.sql permission');
  }
  const { allowed } = aclRole.effectiveSnippets();
  if (!allowed.includes('pm.workflow.sql')) {
    ctx.throw(403, 'SQL instruction nodes require the pm.workflow.sql permission');
  }
}

/** Apply the SQL authoring grant to nodes created through association payloads. */
export function assertSqlNodeTreePermission(ctx: Context, value: any) {
  if (Array.isArray(value)) {
    value.forEach((node) => assertSqlNodeTreePermission(ctx, node));
  } else if (value && typeof value === 'object') {
    assertSqlNodePermission(ctx, value.type);
    for (const association of ['nodes', 'branches', 'upstream', 'downstream']) {
      assertSqlNodeTreePermission(ctx, value[association]);
    }
  }
}

/**
 * Handles the create resource action.
 */
export async function create(ctx: Context, next) {
  const { db } = ctx;
  const repository = utils.getRepositoryFromParams(ctx) as MultipleRelationRepository;
  const { whitelist, blacklist, updateAssociationValues, values, associatedIndex: workflowId } = ctx.action.params;

  assertSqlNodeTreePermission(ctx, values);

  ctx.body = await db.sequelize.transaction(async (transaction) => {
    const workflow = (await repository.getSourceModel(transaction)) as WorkflowModel;
    if (workflow.executed) {
      ctx.throw(400, 'Node could not be created in executed workflow');
    }

    const instance = await repository.create({
      values,
      whitelist,
      blacklist,
      updateAssociationValues,
      context: ctx,
      transaction,
    });

    if (!instance.upstreamId) {
      const previousHead = await repository.findOne({
        filter: {
          id: {
            $ne: instance.id,
          },
          upstreamId: null,
        },
        transaction,
      });
      if (previousHead) {
        await previousHead.setUpstream(instance, { transaction });
        await instance.setDownstream(previousHead, { transaction });
        instance.set('downstream', previousHead);
      }
      return instance;
    }

    const upstream = await instance.getUpstream({ transaction });

    if (instance.branchIndex == null) {
      const downstream = await upstream.getDownstream({ transaction });

      if (downstream) {
        await downstream.setUpstream(instance, { transaction });
        await instance.setDownstream(downstream, { transaction });
        instance.set('downstream', downstream);
      }

      await upstream.update(
        {
          downstreamId: instance.id,
        },
        { transaction },
      );

      upstream.set('downstream', instance);
    } else {
      const [downstream] = await upstream.getBranches({
        where: {
          id: {
            [Op.ne]: instance.id,
          },
          branchIndex: instance.branchIndex,
        },
        transaction,
      });

      if (downstream) {
        await downstream.update(
          {
            upstreamId: instance.id,
            branchIndex: null,
          },
          { transaction },
        );
        await instance.setDownstream(downstream, { transaction });
        instance.set('downstream', downstream);
      }
    }

    instance.set('upstream', upstream);

    return instance;
  });

  await next();
}

function searchBranchNodes(nodes, from): any[] {
  const branchHeads = nodes.filter((item: any) => item.upstreamId === from.id && item.branchIndex != null);
  return branchHeads.reduce(
    (flatten: any[], head) => flatten.concat(searchBranchDownstreams(nodes, head)),
    [],
  ) as any[];
}

function searchBranchDownstreams(nodes, from) {
  let result = [];
  for (let search = from; search; search = search.downstream) {
    result = [...result, search, ...searchBranchNodes(nodes, search)];
  }
  return result;
}

/**
 * Handles the destroy resource action.
 */
export async function destroy(ctx: Context, next) {
  const { db } = ctx;
  const repository = utils.getRepositoryFromParams(ctx) as Repository;
  const { filterByTk } = ctx.action.params;

  const fields = ['id', 'upstreamId', 'downstreamId', 'branchIndex'];
  const instance = await repository.findOne({
    filterByTk,
    fields: [...fields, 'workflowId'],
    appends: ['upstream', 'downstream', 'workflow'],
  });
  if (instance.workflow.executed) {
    ctx.throw(400, 'Nodes in executed workflow could not be deleted');
  }

  await db.sequelize.transaction(async (transaction) => {
    const { upstream, downstream } = instance.get();

    if (upstream && upstream.downstreamId === instance.id) {
      await upstream.update(
        {
          downstreamId: instance.downstreamId,
        },
        { transaction },
      );
    }

    if (downstream) {
      await downstream.update(
        {
          upstreamId: instance.upstreamId,
          branchIndex: instance.branchIndex,
        },
        { transaction },
      );
    }

    const nodes = await repository.find({
      filter: {
        workflowId: instance.workflowId,
      },
      fields,
      transaction,
    });
    const nodesMap = new Map();
    // make map
    nodes.forEach((item) => {
      nodesMap.set(item.id, item);
    });
    // overwrite
    // nodesMap.set(instance.id, instance);
    // make linked list
    nodes.forEach((item) => {
      if (item.upstreamId) {
        item.upstream = nodesMap.get(item.upstreamId);
      }
      if (item.downstreamId) {
        item.downstream = nodesMap.get(item.downstreamId);
      }
    });

    const branchNodes = searchBranchNodes(nodes, nodesMap.get(instance.id));

    await repository.destroy({
      filterByTk: [instance.id, ...branchNodes.map((item) => item.id)],
      transaction,
    });
  });

  ctx.body = instance;

  await next();
}

/**
 * Handles the update resource action.
 */
export async function update(ctx: Context, next) {
  const { db } = ctx;
  const repository = utils.getRepositoryFromParams(ctx);
  const { filterByTk, values, whitelist, blacklist, filter, updateAssociationValues } = ctx.action.params;

  assertSqlNodeTreePermission(ctx, values);

  ctx.body = await db.sequelize.transaction(async (transaction) => {
    let nodeWithWorkflow: any;

    // Check SQL node permission inside the same transaction used for the update.
    const nodeType = values?.type;
    if (nodeType === 'sql') {
      assertSqlNodePermission(ctx, 'sql');
    }

    if (filterByTk) {
      nodeWithWorkflow = await repository.findOne({
        filterByTk,
        fields: ['type'],
        appends: ['workflow.executed'],
        context: ctx,
        transaction,
      });

      if (nodeType !== 'sql' && nodeWithWorkflow?.get('type') === 'sql') {
        assertSqlNodePermission(ctx, 'sql');
      }
    } else if (filter) {
      const existingNodes = await repository.find({
        filter,
        fields: ['type', 'workflowId'],
        context: ctx,
        transaction,
      });
      if (existingNodes.some((node) => node?.get('type') === 'sql')) {
        assertSqlNodePermission(ctx, 'sql');
      }

      const workflowIds = new Set(
        existingNodes.map((node) => node?.get('workflowId')).filter((workflowId) => workflowId != null),
      );
      if (workflowIds.size > 1) {
        ctx.throw(400, 'flow node update filter must not span multiple workflows');
      }
    }

    nodeWithWorkflow =
      nodeWithWorkflow ||
      (await repository.findOne({
        ...(filterByTk ? { filterByTk } : { filter }),
        appends: ['workflow.executed'],
        context: ctx,
        transaction,
      }));
    if (!nodeWithWorkflow) {
      ctx.throw(404, 'Node not found');
    }
    const { workflow } = nodeWithWorkflow;
    if (workflow.executed) {
      ctx.throw(400, 'Nodes in executed workflow could not be reconfigured');
    }

    return repository.update({
      filterByTk,
      values,
      whitelist,
      blacklist,
      filter,
      updateAssociationValues,
      context: ctx,
      transaction,
    });
  });

  await next();
}

/**
 * Handles the move up resource action.
 */
export async function moveUp(ctx: Context, next) {
  const { db } = ctx;
  const repository = utils.getRepositoryFromParams(ctx) as Repository;
  const { filterByTk } = ctx.action.params;

  const fields = ['id', 'upstreamId', 'downstreamId', 'branchIndex', 'key'];
  const instance = await repository.findOne({
    filterByTk,
    fields: [...fields, 'workflowId'],
    appends: ['upstream', 'downstream', 'workflow'],
  });
  if (instance.workflow.executed) {
    ctx.throw(400, 'Nodes in executed workflow could not be deleted');
  }

  await db.sequelize.transaction(async (transaction) => {
    const { upstream, downstream } = instance.get();

    if (!upstream) {
      ctx.throw(400, 'First node could not be moved up');
    }

    const upUpStreamId = upstream.upstreamId;
    const upStreamId = upstream.id;

    if (upUpStreamId) {
      await repository.update({
        filterByTk: upUpStreamId,
        values: {
          downstreamId: instance.id,
        },
        transaction,
      });
    }

    await upstream.update(
      {
        downstreamId: instance.downstreamId,
        upstreamId: instance.id,
      },
      { transaction },
    );

    await instance.update(
      {
        downstreamId: instance.upstreamId,
        upstreamId: upUpStreamId,
      },
      {
        transaction,
      },
    );

    if (downstream) {
      await downstream.update(
        {
          upstreamId: upStreamId,
        },
        {
          transaction,
        },
      );
    }
  });

  ctx.body = instance;

  await next();
}

/**
 * Handles the move down resource action.
 */
export async function moveDown(ctx: Context, next) {
  const { db } = ctx;
  const repository = utils.getRepositoryFromParams(ctx) as Repository;
  const { filterByTk } = ctx.action.params;

  const fields = ['id', 'upstreamId', 'downstreamId', 'branchIndex', 'key'];
  const instance = await repository.findOne({
    filterByTk,
    fields: [...fields, 'workflowId'],
    appends: ['upstream', 'downstream', 'workflow'],
  });
  if (instance.workflow.executed) {
    ctx.throw(400, 'Nodes in executed workflow could not be deleted');
  }

  await db.sequelize.transaction(async (transaction) => {
    const { upstream, downstream } = instance.get();

    const downDownstreamId = downstream.downstreamId;

    if (!downstream) {
      ctx.throw(400, 'Last node could not be moved up');
    }

    if (upstream) {
      await upstream.update(
        {
          downstreamId: instance.downstreamId,
        },
        {
          transaction,
        },
      );
    }

    await downstream.update(
      {
        upstreamId: instance.upstreamId,
        downstreamId: instance.id,
      },
      {
        transaction,
      },
    );

    await instance.update(
      {
        downstreamId: downDownstreamId,
        upstreamId: downstream.id,
      },
      {
        transaction,
      },
    );

    if (downDownstreamId) {
      await repository.update({
        filterByTk: downDownstreamId,
        values: {
          upstreamId: instance.id,
        },
        transaction,
      });
    }
  });

  ctx.body = instance;

  await next();
}

/**
 * 同步远程代码
 * 从远程地址获取代码并返回
 * 注意：此函数用于手动同步，总是获取最新代码并更新缓存
 * 缓存机制在 script.instruction.ts 中的节点执行时使用（直接使用数据库中的缓存，不检查时间戳）
 */
export async function syncRemoteCode(ctx: Context, next: Next) {
  const params = ctx.action.params.values || ctx.action.params || {};
  const { codeUrl, codeType, codeBranch = 'main', codeAuthType, codeAuthToken, codeAuthUsername, nodeId } = params;

  if (!codeUrl || !codeType) {
    ctx.throw(400, 'codeUrl and codeType are required');
  }

  try {
    // 获取 workflow 模块的 RemoteCodeFetcher 服务
    const remoteCodeFetcher = getRemoteCodeFetcher(ctx.app);

    // Git 类型必须使用 WorkflowRemoteCodeFetcher 服务
    if (codeType === 'git' && !remoteCodeFetcher) {
      ctx.throw(500, 'WorkflowRemoteCodeFetcher service is required for Git type.');
      return;
    }

    // 手动同步总是获取最新代码，不检查缓存
    ctx.logger.info(
      `Syncing remote code (force refresh): ${codeUrl} (type: ${codeType}, branch: ${codeBranch || 'main'})`,
    );

    if (!remoteCodeFetcher) {
      // 如果无法获取服务且是 CDN 类型，使用简单的 HTTP 请求实现
      if (codeType === 'cdn') {
        const http = require('node:http');
        const https = require('node:https');
        const { URL } = require('node:url');

        const urlObj = new URL(codeUrl);
        const client = urlObj.protocol === 'https:' ? https : http;

        const code = await new Promise<string>((resolve, reject) => {
          const headers: Record<string, string> = {
            'User-Agent': 'TegoWorkflow/1.0',
          };

          if (codeAuthType === 'token' && codeAuthToken) {
            headers['Authorization'] = `Bearer ${codeAuthToken}`;
          } else if (codeAuthType === 'basic' && codeAuthUsername && codeAuthToken) {
            const credentials = Buffer.from(`${codeAuthUsername}:${codeAuthToken}`).toString('base64');
            headers['Authorization'] = `Basic ${credentials}`;
          }

          const request = client.get(
            {
              hostname: urlObj.hostname,
              port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
              path: urlObj.pathname + urlObj.search,
              headers,
              timeout: 10000,
            },
            (res) => {
              if (res.statusCode !== 200) {
                reject(new Error(`Failed to fetch: HTTP ${res.statusCode}`));
                return;
              }

              let data = '';
              res.on('data', (chunk) => {
                data += chunk;
              });

              res.on('end', () => {
                resolve(data);
              });
            },
          );

          request.on('error', reject);
          request.on('timeout', () => {
            request.destroy();
            reject(new Error('Request timeout'));
          });
        });

        ctx.body = {
          code,
        };
      } else {
        ctx.throw(500, `Unsupported code type: ${codeType}. RemoteCodeFetcher service is required.`);
        return;
      }
    } else {
      // 使用 RemoteCodeFetcher 服务（使用配置的分支和路径）
      const code = await remoteCodeFetcher.fetchCode(
        codeUrl,
        codeType,
        codeBranch || 'main', // 使用配置的分支，默认为 'main'
        undefined, // codePath - 使用默认值
        codeAuthType,
        codeAuthToken,
        codeAuthUsername,
      );
      ctx.body = {
        code,
      };
    }

    // 如果提供了节点 ID 且同步成功，更新节点的代码缓存和最后同步时间
    if (nodeId && ctx.body?.code) {
      try {
        const repository = ctx.db.getRepository('flow_nodes');
        const node = await repository.findOne({
          filterByTk: nodeId,
        });
        if (node) {
          const currentConfig = node.get('config') || {};
          // 深拷贝配置对象，避免直接修改原始对象
          const config = JSON.parse(JSON.stringify(currentConfig));
          const syncTime = new Date().toISOString();
          // 更新最后同步时间（和 codeUrl、code 等字段在同一层级）
          config.lastSyncTime = syncTime;
          // 同时更新代码缓存（timestamp 用于记录，不用于验证）
          config.codeCache = {
            content: ctx.body.code,
            timestamp: Date.now(),
          };
          await repository.update({
            filterByTk: nodeId,
            values: {
              config,
            },
          });
        }
      } catch (error) {
        // 记录错误但不影响同步结果
        ctx.logger.warn('Failed to update lastSyncTime and codeCache', {
          error: error instanceof Error ? error.message : String(error),
          nodeId,
        });
      }
    }

    await next();
  } catch (error) {
    ctx.logger.error('Failed to sync remote code', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      params,
    });

    ctx.throw(500, `Failed to fetch remote code: ${error instanceof Error ? error.message : String(error)}`);
  }
}
