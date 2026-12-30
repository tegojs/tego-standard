import { mockServer, type MockServer } from '@tachybase/test';

import heraPackage from '../../../../module-hera/package.json';
import workerPackage from '../../../../module-worker-thread/package.json';
import workflowPackage from '../../../../module-workflow/package.json';
import webPackage from '../../../package.json';
import { ModuleWeb } from '../server';

vi.mock('../plugin-static-files', () => ({ registerPluginStaticFiles: vi.fn() }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (file) => String(file).endsWith('.version.json') || fs.existsSync(file),
    readFileSync: (file, options) =>
      String(file).endsWith('.version.json')
        ? JSON.stringify({ version: '1.6.69-beta.2+build.7-abcdef0@release/test' })
        : fs.readFileSync(file, options),
  };
});

const encodedVersion = '1.6.69-beta.2%2Bbuild.7-abcdef0%40release%2Ftest';

describe('plugin asset versions over HTTP', () => {
  let app: MockServer;
  let items: Record<string, unknown>[];
  let pluginOptions: Map<string, Record<string, unknown>>;

  beforeEach(async () => {
    app = mockServer({
      acl: false,
      database: { dialect: 'sqlite', storage: ':memory:' },
      resourcer: { prefix: '/api' },
    });
    const packages = [webPackage, workerPackage, workflowPackage, heraPackage];
    const plugins = packages.map((packageJson) => ({
      name: packageJson.name.replace('@tachybase/module-', ''),
      packageName: packageJson.name,
      packageJson,
    }));
    pluginOptions = new Map(plugins.map((options) => [options.name, options]));
    const getPlugin = app.pm.get.bind(app.pm);
    vi.spyOn(app.pm, 'get').mockImplementation((name) => {
      const options = pluginOptions.get(name as string);
      return options ? ({ options } as never) : getPlugin(name);
    });
    items = plugins.map(({ name, packageName, packageJson }) => ({
      name,
      packageName,
      version: packageJson.version,
      url: `/static/plugins/${packageName}/dist/client/index.js?version=${packageJson.version}`,
    }));
    await new ModuleWeb(app, { packageJson: webPackage }).load();
    app.resourcer.define({
      name: 'pm',
      actions: {
        async listEnabled(ctx, next) {
          ctx.body = items;
          await next();
        },
        async list(ctx, next) {
          ctx.body = items;
          await next();
        },
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.destroy();
  });

  it('uses the complete backend app version for shipped plugins, retaining package version metadata', async () => {
    vi.stubEnv('FRONTEND_VERSION', '1.0.0-stale@old-frontend');
    try {
      const response = await app.agent().resource('pm').listEnabled();

      expect(response.status).toBe(200);
      expect(response.body.data).toEqual(
        items.map((item) => ({
          ...item,
          url: `/static/plugins/${item.packageName}/dist/client/index.js?version=${encodedVersion}`,
        })),
      );
      expect(response.body.data.find((item) => item.name === 'hera').version).toBe(heraPackage.version);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves external plugins and independently installed packages', async () => {
    pluginOptions.set('third-party', {
      packageJson: {
        name: '@tachybase/plugin-third-party',
        repository: { url: 'https://github.com/acme/plugin-third-party' },
      },
    });
    items.push(
      {
        name: 'third-party',
        packageName: '@tachybase/plugin-third-party',
        version: '3.0.0',
        url: 'https://cdn.example.com/plugin-third-party/index.js?token=a%20b&version=3.0.0#entry',
      },
      { ...items[0], type: 'upload' },
      { ...items[1], type: 'npm' },
    );
    const response = await app.agent().resource('pm').listEnabled();

    expect(response.status).toBe(200);
    expect(response.body.data.slice(-3)).toEqual(items.slice(-3));
  });

  it('replaces version alone, preserving other query bytes and fragments', async () => {
    items[0].url =
      '/static/plugins/@tachybase/module-web/dist/client/index.js?token=a%20b&version=old&locale=zh-CN#entry';
    const response = await app.agent().resource('pm').listEnabled();

    expect(response.body.data[0].url).toBe(
      `/static/plugins/@tachybase/module-web/dist/client/index.js?token=a%20b&version=${encodedVersion}&locale=zh-CN#entry`,
    );
  });

  it('keeps one version parameter when an existing URL repeats it', async () => {
    items[0].url =
      '/static/plugins/@tachybase/module-web/dist/client/index.js?version=old&locale=en-US&version=older#entry';
    const response = await app.agent().resource('pm').listEnabled();

    expect(response.body.data[0].url).toBe(
      `/static/plugins/@tachybase/module-web/dist/client/index.js?version=${encodedVersion}&locale=en-US#entry`,
    );
  });

  it('keeps the implicit RequireJS .js extension when adding the version query', async () => {
    items[0].url = '/static/plugins/@tachybase/module-web/dist/client/index';
    const response = await app.agent().resource('pm').listEnabled();

    expect(response.body.data[0].url).toBe(
      `/static/plugins/@tachybase/module-web/dist/client/index.js?version=${encodedVersion}`,
    );
  });

  it('does not change plugin management metadata responses', async () => {
    const response = await app.agent().resource('pm').list();

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(items);
  });
});
