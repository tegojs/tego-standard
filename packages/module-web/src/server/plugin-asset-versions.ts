import type { Plugin } from '@tego/server';

import packageJson from '../../package.json';

function repositoryUrl(repository: string | { url?: string } | undefined) {
  const url = typeof repository === 'string' ? repository : repository?.url;
  return url
    ?.replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
}

function withAssetVersion(url: string, version: string) {
  const hashIndex = url.indexOf('#');
  const fragment = hashIndex < 0 ? '' : url.slice(hashIndex);
  const resource = hashIndex < 0 ? url : url.slice(0, hashIndex);
  const queryIndex = resource.indexOf('?');
  let pathname = queryIndex < 0 ? resource : resource.slice(0, queryIndex);
  const query = queryIndex < 0 ? '' : resource.slice(queryIndex + 1);
  const params = query ? query.split('&') : [];
  const versionParam = `version=${encodeURIComponent(version)}`;
  let replaced = false;
  const nextParams = params.flatMap((param) => {
    if (!/^version(?:=|$)/.test(param)) return [param];
    if (replaced) return [];
    replaced = true;
    return [versionParam];
  });
  if (!replaced) nextParams.push(versionParam);

  // RequireJS would append .js before a query is present. / 添加查询前保留 RequireJS 的 .js 补全行为。
  if (queryIndex < 0 && !pathname.endsWith('.js')) pathname += '.js';
  return `${pathname}?${nextParams.join('&')}${fragment}`;
}

export function registerPluginAssetVersions(plugin: Plugin, appVersion: string) {
  if (!appVersion || appVersion === 'Unknown') return;
  const standardRepository = repositoryUrl(packageJson.repository);

  plugin.app.resourcer.use(
    async (ctx, next) => {
      await next();
      if (ctx.action?.resourceName !== 'pm' || ctx.action.actionName !== 'listEnabled' || !Array.isArray(ctx.body)) {
        return;
      }

      ctx.body = ctx.body.map((item) => {
        if (!item || typeof item.url !== 'string' || !item.packageName) return item;
        const options = plugin.app.pm.get(item.name || item.packageName)?.options;
        const metadata = options?.packageJson;
        if (
          item.type === 'upload' ||
          item.type === 'npm' ||
          options?.type === 'upload' ||
          options?.type === 'npm' ||
          metadata?.name !== item.packageName ||
          repositoryUrl(metadata?.repository) !== standardRepository
        ) {
          return item;
        }

        // Use server build identity even for an older browser bundle. / 旧前端也应请求当前服务端构建的插件资源。
        return { ...item, url: withAssetVersion(item.url, appVersion) };
      });
    },
    { tag: 'standard-plugin-asset-versions' },
  );
}
