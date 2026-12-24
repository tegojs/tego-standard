# Private worker export downloads / Worker 私有导出下载

Worker exports are stored at `TEGO_RUNTIME_HOME/storage/private-exports/<app-name-and-hash>/`, outside `storage/uploads`. Files and manifests use private filesystem modes where supported. Do not expose this directory through Nginx, a CDN, a public volume or an object-storage static website. Application middleware cannot protect a directory served directly by a reverse proxy.

Worker 导出文件位于 `TEGO_RUNTIME_HOME/storage/private-exports/<应用名及摘要>/`，与公开的 `storage/uploads` 分离。反代、CDN、公共卷与对象存储静态站点都不得映射私有目录；若反代直接读取文件，应用中间件无法提供保护。

The export response contains `{ downloadId, expiresAt }`. The client repeats the same authenticated `POST <resource>:export?downloadId=<id>` request, preserving the original query and body columns, with `responseType: 'blob'`. It uses the existing API resource and its authorization, tenant, role and data-source headers. There is no redirect or token-bearing URL. `downloadId` is accepted only as a query parameter; placing it in body `values` returns 400.

导出响应返回 `{ downloadId, expiresAt }`。客户端通过同一 API 资源重复原请求，附加查询参数 `downloadId`，保留原查询与列配置并以 Blob 接收文件。认证、租户、角色及数据源由原 APIClient 携带。响应不提供公开文件 URL；body 的 `values.downloadId` 会被拒绝。

Downloads rerun the original export authentication, ACL and tenant middleware. Artifacts are additionally bound to their creator, tenant, active role, resource/association source and data source. A peer in the same tenant cannot reuse another user's ID. Current fields, filters, trusted include/where and permission parameters must match the original request. A revoked or narrowed permission requires a new export.

下载重新经过原 export 的认证、ACL 与租户链，并绑定创建者、租户、当前角色、资源/关联来源及数据源。同租户其他用户不能复用下载 ID。权限撤销、字段/过滤范围变化后需重新导出。

The worker saves a digest of the rows it actually rendered. Before releasing bytes, the server rereads using the current authorized query and compares digests. This includes every returned field, including hidden and virtual fields. Root-row and association-list ordering is normalized; ordinary JSON array order is preserved. Changed records, associations, volatile virtual fields or differing request/worker query results can return 409 even for the creator. This deliberately fails closed; regenerate the export. This performs an additional business read and does not provide a transaction spanning generation and download.

Worker 保存实际导出数据的摘要，下载前按当前权限重读并比较。摘要覆盖所有查询返回字段（含未展示与虚拟字段），忽略根记录及关联集合的返回顺序，保留普通 JSON 数组顺序。记录、关联、动态虚拟字段或请求/Worker 查询结果变化时，合法创建者也可能收到 409，需重新导出。此设计增加一次业务查询，不承诺生成到下载的跨请求事务快照。

Manifests expire after 15 minutes. Startup and a one-minute interval remove expired artifacts and stale worker orphans. Creation and expired-download handling also clean the private store. Quarantined historical files below are retained separately for incident review, without a download manifest.

清单有效期为 15 分钟；启动、每分钟定时任务、创建与过期下载处理都会清理私有产物及中断 Worker 的遗留文件。历史隔离文件单独留存供事件核查，不生成下载清单。

## Deployment and historical public files / 发布与历史公开文件

Deploy the server and plugin client together. Old clients expecting `filename` need the new authenticated download flow. Retain only the existing uploads mapping and explicitly deny private storage if a broader storage mapping exists. For example, in the appropriate Nginx server block:

服务端与插件客户端需一起发布；旧客户端的 `filename` 跳转协议不兼容。保留 uploads 的必要静态映射；若已有更宽的 storage 映射，显式拒绝私有目录，例如：

```nginx
location ^~ /storage/private-exports/ { return 404; }
```

Updating the application does not revoke files already in public uploads or cached responses. Before reopening export traffic, an operator must review and quarantine historical exports on every uploads volume and purge their URLs from reverse-proxy/CDN caches. Review custom aliases too. These commands are provided for review and have not been executed against Dev or production:

升级应用不会撤销 uploads 中的历史文件或缓存响应。恢复导出流量前，发布操作者必须在每个 uploads 存储卷检查并隔离旧导出，同时清理相应 URL 的反代/CDN 缓存，并核查自定义别名。以下为可审查命令，未在 Dev 或生产执行：

```sh
# Preview only. Replace /absolute/runtime-home with the actual runtime directory.
node packages/plugin-action-export/scripts/quarantine-legacy-exports.mjs --runtime-home /absolute/runtime-home > reviewed-exports.json

# Review the JSON and remove every unapproved candidate; retain the source, target and sha256 of each selected export.
node packages/plugin-action-export/scripts/quarantine-legacy-exports.mjs --runtime-home /absolute/runtime-home --apply --selection reviewed-exports.json
```

The script visits only the uploads root and `uploads/tenants/<tenant>/`, skips symlinks, and matches historical worker names ending in `_YYYYMMDDHHmm[_8hex].xlsx`. It preserves ordinary attachment names and refuses overwriting quarantine files. The destination is `storage/private-exports/legacy-quarantine/`. Inspect the preview because a manually uploaded attachment can share this naming pattern. Custom historical layouts/names need an explicit incident-reviewed list; they are not silently removed. After quarantine and cache purging, independently verify that known old URLs fail anonymously and with tenant headers.

脚本仅检查 uploads 根目录和 `uploads/tenants/<tenant>/`，跳过软链接，匹配以 `_YYYYMMDDHHmm[_8hex].xlsx` 结尾的历史 Worker 文件名；保留普通附件并拒绝覆盖内容不同的隔离目标。目标为 `storage/private-exports/legacy-quarantine/`。手工上传附件也可能恰好同名，因此先审阅预览。自定义历史路径/文件名需另行明确清单，不会被静默删除。隔离与缓存清理后，独立验证已知旧 URL 在匿名和带租户头时均不可读。

Only candidates retained in the reviewed JSON with unchanged content are moved. Unselected attachments keep their original URLs. Across filesystems, the script copies exclusively, verifies both hashes, and removes the public source only after verification. If copying was interrupted after verification but before deleting the public source, retrying accepts an existing regular private file only when its hash matches the reviewed artifact, then removes the verified public copy and continues. A different or incomplete private file is never overwritten: keep the old URLs blocked and resolve it manually before retrying. An error can follow partial progress: keep the historical URLs blocked, inspect both directories, and preview the remaining files again before retrying.

只移动审阅 JSON 中保留且内容未变化的文件；未选择的附件地址保持有效。跨卷时先排他复制并校验两端摘要，再移除公开源文件。若复制完成后、删除公开源文件前中断，重试会核对已有私有普通文件与审阅工件的摘要；一致才移除已核验的公开副本，并继续处理其他选中文件。内容不同或未完成的私有副本不会被覆盖，须保持旧地址封锁并人工核对后重试。错误可能发生在部分文件已完成之后：保持旧地址不可访问，核对两端文件后重新预览剩余文件，不能把失败视为整卷隔离成功。
