# workflow

English | [中文](./README.zh-CN.md)

## 安装激活

内置插件无需手动安装激活。

## 使用方法

## SQL workflow instructions

SQL nodes execute database-native statements configured by an authorized SQL author, including comments, PostgreSQL casts, views and multi-statement scripts supported by the selected driver. Creating, editing or importing SQL requires `pm.workflow.sql`; existing request-actor checks and trusted internal/event-source execution rules still apply. Results retain the driver's original shape, and an existing transaction is reused only for its own data source.

SQL bypasses repository ACL and tenant filtering, so the authorized author must define the statement's data scope. Workflow templates such as `{{$context.data.id}}`, `{{$jobsMapByNodeKey.nodeKey.value}}` and legacy `'{{...}}'` values use Sequelize replacements. Scalars and arrays are data values; templates cannot submit SQL fragments or identifiers. Static SQL is passed through unchanged. Template-like text in comments is not evaluated; executable dollar-quoted bodies must remain static. Use repository instructions when automatic data permissions and tenant scoping are required.

## Static schedule occurrence accounting

All revisions with the same workflow key share a durable occurrence count. One scheduled time counts once, regardless of tenant fan-out. All tenant executions are queued in the database in the same transaction as the count and last scheduled time; dispatch starts after commit. Discovery or persistence failures roll back and retry that same occurrence while the schedule remains active. Disable/delete/stop cancels retries.

At the first trigger of a legacy schedule without occurrence metadata, retained executions are counted by distinct scheduled date. Missing history is preserved conservatively as the difference between lifetime allExecuted and retained execution rows. Deleted history has no recoverable tenant fan-out, so this one-time migration may exhaust a limit early; verify archived history before changing that limit. Subsequent accounting never counts individual tenant deliveries. The migrated state is written to every revision together with the next confirmed occurrence.

Current execution writes also advance the durable legacy-usage watermark in their own transaction. Cron tenant fan-out therefore does not become additional static occurrences, even if those execution records are later deleted. Any previously unaccounted older-scheduler increment is reconciled before advancing that watermark.
