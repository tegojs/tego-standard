import { createServer, Server, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import PluginWorkflow, { EXECUTION_STATUS, JOB_STATUS, Processor } from '@tachybase/plugin-workflow';
import { getApp, sleep } from '@tachybase/plugin-workflow-test';
import { MockServer } from '@tachybase/test';
import Database, { Gateway } from '@tego/server';

import jwt from 'jsonwebtoken';
import Koa from 'koa';
import bodyParser from 'koa-bodyparser';

import { waitForAssertion, waitForWorkflowIdle, waitForWorkflowJob } from '../../../__tests__/utils';
import { applyTenantContextHeader, RequestConfig } from '../RequestInstruction';

const HOST = '127.0.0.1';
const REQUEST_TIMEOUT_MS = 200;
const SLOW_RESPONSE_MS = 300;
const REQUEST_JOB_WAIT_OPTIONS = {
  executionOptions: { order: [['id', 'DESC']] },
  jobOptions: { order: [['id', 'ASC']] },
  timeout: 30000,
};

async function listen(server: Server) {
  return new Promise<number>((resolve) => {
    server.listen(0, HOST, () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
  });
}

async function close(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

class MockAPI {
  app: Koa;
  server: Server;
  port: number;
  sockets = new Set<Socket>();
  get URL_DATA() {
    return `http://${HOST}:${this.port}/api/data`;
  }
  get URL_400() {
    return `http://${HOST}:${this.port}/api/400`;
  }
  get URL_TIMEOUT() {
    return `http://${HOST}:${this.port}/api/timeout`;
  }
  constructor() {
    this.app = new Koa();
    this.app.use(bodyParser());

    this.app.use(async (ctx, next) => {
      if (ctx.path === '/api/400') {
        ctx.status = 400;
        ctx.body = { error: 'Bad Request' };
        return;
      }
      if (ctx.path === '/api/timeout') {
        await sleep(SLOW_RESPONSE_MS);
        ctx.status = 204;
        return;
      }
      if (ctx.path === '/api/data') {
        await sleep(100);
        ctx.body = {
          meta: { title: ctx.query.title },
          data: { title: ctx.request.body['title'] },
        };
      }
      await next();
    });
  }

  async start() {
    return new Promise((resolve) => {
      this.server = createServer(this.app.callback());
      this.server.on('connection', (socket) => {
        this.sockets.add(socket);
        socket.once('close', () => {
          this.sockets.delete(socket);
        });
      });
      this.server.listen(0, HOST, () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve(true);
      });
    });
  }

  async close() {
    return new Promise((resolve, reject) => {
      const forceCloseTimer = setTimeout(() => {
        for (const socket of this.sockets) {
          socket.destroy();
        }
      }, SLOW_RESPONSE_MS + 1000);
      forceCloseTimer.unref?.();

      this.server.close((error) => {
        clearTimeout(forceCloseTimer);
        if (error) {
          reject(error);
          return;
        }
        resolve(true);
      });
    });
  }
}

describe('workflow > instructions > request', () => {
  let app: MockServer;
  let db: Database;
  let PostRepo;
  let PostCollection;
  let ReplyRepo;
  let WorkflowModel;
  let workflow;
  let api: MockAPI;

  beforeAll(async () => {
    api = new MockAPI();
    await api.start();

    app = await getApp({
      resourcer: {
        prefix: '/api',
      },
      plugins: ['users', 'auth', 'workflow-request'],
    });

    db = app.db;
    WorkflowModel = db.getCollection('workflows').model;
    PostCollection = db.getCollection('posts');
    PostRepo = PostCollection.repository;
    ReplyRepo = db.getCollection('replies').repository;
  });

  beforeEach(async () => {
    await WorkflowModel.update({ enabled: false }, { where: { enabled: true } });
    await waitForWorkflowIdle(app);
    await db.getRepository('jobs').destroy({ filter: {} });
    await db.getRepository('executions').destroy({ filter: {} });
    await db.getRepository('workflows').destroy({ filter: {} });
    await db.getRepository('users').destroy({ filter: {} });
    await db.getRepository('categories').destroy({ filter: {} });
    await PostRepo.destroy({ filter: {} });
    await ReplyRepo.destroy({ filter: {} });

    workflow = await WorkflowModel.create({
      enabled: true,
      type: 'collection',
      config: {
        mode: 1,
        collection: 'posts',
      },
    });
  });

  afterEach(async () => {
    await WorkflowModel.update({ enabled: false }, { where: { enabled: true } });
    await waitForWorkflowIdle(app);
  });

  afterAll(async () => {
    await api.close();
    await app.destroy();
  });

  describe('request static app routes', () => {
    it('get data', async () => {
      await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_DATA,
          method: 'GET',
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(execution.status).toEqual(EXECUTION_STATUS.RESOLVED);
          expect(job.status).toEqual(JOB_STATUS.RESOLVED);
          expect(job.result).toMatchObject({ meta: {}, data: {} });
          expect(JSON.stringify(job.result)).not.toContain('Bearer ');
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it('timeout', async () => {
      await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_TIMEOUT,
          method: 'GET',
          timeout: REQUEST_TIMEOUT_MS,
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.FAILED);

          expect(job.result).toMatchObject({
            error: {
              code: 'ECONNABORTED',
              message: `timeout of ${REQUEST_TIMEOUT_MS}ms exceeded`,
            },
          });
          expect(JSON.stringify(job.result)).not.toContain('Bearer ');
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it('ignoreFail', async () => {
      await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_TIMEOUT,
          method: 'GET',
          timeout: REQUEST_TIMEOUT_MS,
          ignoreFail: true,
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.RESOLVED);
          expect(job.result).toMatchObject({
            error: {
              code: 'ECONNABORTED',
              message: `timeout of ${REQUEST_TIMEOUT_MS}ms exceeded`,
            },
          });
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it('response 400', async () => {
      await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_400,
          method: 'GET',
          ignoreFail: false,
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.FAILED);
          expect(job.result.error.status).toBe(400);
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it('response 400 ignoreFail', async () => {
      await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_400,
          method: 'GET',
          timeout: 1000,
          ignoreFail: true,
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.RESOLVED);
          expect(job.result.error.status).toBe(400);
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it('request with data', async () => {
      const n1 = await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_DATA,
          method: 'POST',
          data: { title: '{{$context.data.title}}' },
        } as RequestConfig,
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.RESOLVED);
          expect(job.result.data).toEqual({ title: 't1' });
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    // TODO(bug): should not use ejs
    it('request json data with multiple lines', async () => {
      const n1 = await workflow.createNode({
        type: 'request',
        config: {
          url: api.URL_DATA,
          method: 'POST',
          data: { title: '{{$context.data.title}}' },
        } as RequestConfig,
      });

      const title = 't1\n\nline 2';
      await PostRepo.create({
        values: { title },
      });

      await waitForWorkflowJob(
        workflow,
        (execution, [job]) => {
          expect(job.status).toEqual(JOB_STATUS.RESOLVED);
          expect(job.result.data).toEqual({ title });
        },
        REQUEST_JOB_WAIT_OPTIONS,
      );
    });

    it.skip('request inside loop', async () => {
      const n1 = await workflow.createNode({
        type: 'loop',
        config: {
          target: 2,
        },
      });

      const n2 = await workflow.createNode({
        type: 'request',
        upstreamId: n1.id,
        branchIndex: 0,
        config: {
          url: api.URL_DATA,
          method: 'GET',
        },
      });

      await PostRepo.create({ values: { title: 't1' } });

      await waitForWorkflowJob(
        workflow,
        (execution, jobs) => {
          expect(execution.status).toEqual(EXECUTION_STATUS.RESOLVED);
          expect(jobs.length).toBe(3);
          expect(jobs.map((item) => item.status)).toEqual(Array(3).fill(JOB_STATUS.RESOLVED));
          expect(jobs[0].result).toBe(2);
        },
        { jobOptions: { order: [['id', 'ASC']] } },
      );
    });
  });

  describe('request db resource', () => {
    it('request db resource', async () => {
      const user = await db.getRepository('users').create({});

      const token = jwt.sign(
        {
          userId: user.id,
        },
        process.env.APP_KEY,
        {
          expiresIn: '1d',
        },
      );

      const server = createServer(app.callback());
      const port = await listen(server);

      try {
        const n1 = await workflow.createNode({
          type: 'request',
          config: {
            url: `http://${HOST}:${port}/api/categories`,
            method: 'POST',
            headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          } as RequestConfig,
        });

        await PostRepo.create({ values: { title: 't1' } });

        await waitForAssertion(async () => {
          const category = await db.getRepository('categories').findOne({});
          expect(category).toBeTruthy();

          const [execution] = await workflow.getExecutions({ order: [['id', 'DESC']] });
          expect(execution.status).toBe(EXECUTION_STATUS.RESOLVED);
          const [job] = await execution.getJobs({ order: [['id', 'ASC']] });
          expect(job.status).toBe(JOB_STATUS.RESOLVED);
          expect(job.result.data).toMatchObject({});
          expect(JSON.stringify(job.result)).not.toContain(token);
        });
      } finally {
        await close(server);
      }
    });
  });

  describe.each([true, false])('request diagnostics over local HTTP (sync=%s)', (sync) => {
    it.each([
      { status: 200, customAuthorization: false },
      { status: 200, customAuthorization: true },
      { status: 400, customAuthorization: false },
      { status: 400, customAuthorization: true },
    ])(
      'protects persisted diagnostics for HTTP $status with customAuthorization=$customAuthorization',
      async ({ status, customAuthorization }) => {
        const receivedHeaders: IncomingHttpHeaders[] = [];
        const businessData = {
          authorization: 'business-authorization',
          cookie: 'business-cookie',
          headers: { 'X-Api-Key': 'business-api-key' },
        };
        const server = createServer((request, response) => {
          receivedHeaders.push(request.headers);
          request.resume();
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              data: businessData,
              requestParams: { url: 'response-controlled', headers: request.headers },
            }),
          );
        });
        const port = await listen(server);
        const origin = `http://${HOST}:${port}`;
        const gatewayOrigin = vi.spyOn(Gateway.getInstance(), 'runAtLoop', 'get').mockReturnValue(origin);
        const configuredHeaders = [
          { name: sync ? 'CoOkIe' : 'cookie', value: 'session=private-cookie' },
          { name: sync ? 'X-API-Key' : 'x-api-key', value: 'private-api-key' },
          { name: 'API_KEY', value: 'private-underscore-key' },
          { name: 'Proxy-Authorization', value: 'Basic private-proxy-auth' },
          { name: 'Set-Cookie', value: 'private-set-cookie' },
          { name: 'X-Access-Token', value: 'private-access-token' },
          { name: 'Auth_Token', value: 'private-auth-token' },
          { name: 'X-CSRF-Token', value: 'private-csrf-token' },
          { name: 'X-XSRF-Token', value: 'private-xsrf-token' },
          { name: 'X-Tenant-Id', value: 'tenant-diagnostics' },
          { name: 'X-Diagnostic-Trace', value: 'local-http-trace' },
        ];
        if (customAuthorization) {
          configuredHeaders.push({
            name: sync ? 'aUtHoRiZaTiOn' : 'authorization',
            value: 'Bearer private-custom-auth',
          });
        }

        try {
          const flow = await WorkflowModel.create({
            type: sync ? 'syncTrigger' : 'asyncTrigger',
            enabled: true,
            sync,
          });
          const node = await flow.createNode({
            type: 'request',
            config: {
              url: '/diagnostics',
              method: 'POST',
              headers: configuredHeaders,
              params: [{ name: 'trace', value: 'local-http' }],
              data: { title: 'request-body' },
            },
          });
          const workflowPlugin = app.pm.get('workflow') as PluginWorkflow;
          await workflowPlugin.trigger(
            flow,
            { data: {} },
            { context: { state: { currentTenantId: 'tenant-diagnostics' } } },
          );
          await waitForWorkflowIdle(app, { timeout: 30000 });
          const [execution] = await flow.getExecutions({ order: [['id', 'DESC']] });
          const [job] = await execution.getJobs({ order: [['id', 'ASC']] });

          expect(receivedHeaders).toHaveLength(1);
          const [sentHeaders] = receivedHeaders;
          expect(sentHeaders).toMatchObject({
            cookie: 'session=private-cookie',
            'x-api-key': 'private-api-key',
            api_key: 'private-underscore-key',
            'proxy-authorization': 'Basic private-proxy-auth',
            'set-cookie': ['private-set-cookie'],
            'x-access-token': 'private-access-token',
            auth_token: 'private-auth-token',
            'x-csrf-token': 'private-csrf-token',
            'x-xsrf-token': 'private-xsrf-token',
            'x-tenant-id': 'tenant-diagnostics',
            'x-diagnostic-trace': 'local-http-trace',
          });
          if (customAuthorization) {
            expect(sentHeaders.authorization).toBe('Bearer private-custom-auth');
          } else {
            expect(sentHeaders.authorization?.startsWith('Bearer ')).toBe(true);
            expect(jwt.verify(sentHeaders.authorization.slice(7), process.env.APP_KEY)).toMatchObject({
              userId: '',
            });
          }

          expect(job.status).toBe(status === 200 ? JOB_STATUS.RESOLVED : JOB_STATUS.FAILED);
          const serialized = JSON.stringify(job.result);
          expect(serialized.includes(sentHeaders.authorization.slice(7))).toBe(false);
          for (const header of configuredHeaders) {
            if (header.name !== 'X-Tenant-Id' && header.name !== 'X-Diagnostic-Trace') {
              expect(serialized).not.toContain(header.value);
            }
          }
          expect(job.result.requestParams).toMatchObject({
            url: '/diagnostics',
            method: 'POST',
            params: [{ name: 'trace', value: 'local-http' }],
            data: { title: 'request-body' },
            headers: { 'X-Tenant-Id': 'tenant-diagnostics', 'X-Diagnostic-Trace': 'local-http-trace' },
          });
          expect(node.config.headers).toEqual(configuredHeaders);
          if (status === 200) {
            expect(job.result.data).toEqual(businessData);
          } else {
            expect(job.result.error).toMatchObject({
              status: 400,
              code: 'ERR_BAD_REQUEST',
              config: {
                method: 'post',
                url: `${origin}/diagnostics`,
                headers: { 'X-Tenant-Id': 'tenant-diagnostics', 'X-Diagnostic-Trace': 'local-http-trace' },
              },
            });
          }
        } finally {
          await waitForWorkflowIdle(app);
          gatewayOrigin.mockRestore();
          server.closeAllConnections();
          await close(server);
        }
      },
    );
  });

  describe('sync request', () => {
    it('sync trigger', async () => {
      const syncFlow = await WorkflowModel.create({
        type: 'syncTrigger',
        enabled: true,
      });
      await syncFlow.createNode({
        type: 'request',
        config: {
          url: api.URL_DATA,
          method: 'GET',
        } as RequestConfig,
      });

      const workflowPlugin = app.pm.get('workflow') as PluginWorkflow;
      const processor = (await workflowPlugin.trigger(syncFlow, { data: { title: 't1' } })) as Processor;

      const [execution] = await syncFlow.getExecutions({ order: [['id', 'DESC']] });
      expect(processor.execution.id).toEqual(execution.id);
      expect(processor.execution.status).toEqual(execution.status);
      expect(execution.status).toEqual(EXECUTION_STATUS.RESOLVED);
      const [job] = await execution.getJobs({ order: [['id', 'ASC']] });
      expect(job.status).toEqual(JOB_STATUS.RESOLVED);
      expect(job.result).toMatchObject({ meta: {}, data: {} });
    });
  });
});

describe('workflow request tenant context header', () => {
  it('preserves an explicit matching tenant for same-origin requests', () => {
    expect(
      applyTenantContextHeader(
        [
          { name: 'x-tenant-id', value: 'tenant-a' },
          { name: 'Authorization', value: 'token' },
        ],
        '/api/settlements:calculate',
        'https://app.example.test',
        'tenant-a',
      ),
    ).toEqual([
      { name: 'Authorization', value: 'token' },
      { name: 'X-Tenant-Id', value: 'tenant-a' },
    ]);
  });

  it('rejects conflicting internal tenant headers before dispatch', () => {
    expect(() =>
      applyTenantContextHeader(
        [{ name: 'X-Tenant-Id', value: 'tenant-a' }],
        '/api/settlements:calculate',
        'https://app.example.test',
        'tenant-b',
      ),
    ).toThrow(/conflicts with the execution tenant/);
  });

  it('rejects an explicit internal tenant without an execution tenant context', () => {
    expect(() =>
      applyTenantContextHeader(
        [{ name: 'X-Tenant-Id', value: 'configured-tenant' }],
        '/api/settlements:calculate',
        'https://app.example.test',
      ),
    ).toThrow(/require an execution tenant context/);
    expect(applyTenantContextHeader([], '/api/shared:list', 'https://app.example.test')).toEqual([]);
  });

  it('does not forward tenant context to an external request', () => {
    const headers = [{ name: 'X-Tenant-Id', value: 'external-tenant' }];
    expect(
      applyTenantContextHeader(headers, 'https://sign.example.test/submit', 'https://app.example.test', 'tenant-a'),
    ).toBe(headers);
  });

  it('does not forward tenant context to a protocol-relative external request', () => {
    const headers = [{ name: 'X-Tenant-Id', value: 'external-tenant' }];
    expect(
      applyTenantContextHeader(headers, '//sign.example.test/submit', 'https://app.example.test', 'tenant-a'),
    ).toBe(headers);
  });
});
