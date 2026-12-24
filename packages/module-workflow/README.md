# workflow

English | [中文](./README.zh-CN.md)

## 安装激活

内置插件无需手动安装激活。

## 使用方法

## Static schedule occurrence accounting

All revisions with the same workflow key share a durable occurrence count. One scheduled time counts once, regardless of tenant fan-out. All tenant executions are queued in the database in the same transaction as the count and last scheduled time; dispatch starts after commit. Discovery or persistence failures roll back and retry that same occurrence while the schedule remains active. Disable/delete/stop cancels retries.

At the first trigger of a legacy schedule without occurrence metadata, retained executions are counted by distinct scheduled date. Missing history is preserved conservatively as the difference between lifetime allExecuted and retained execution rows. Deleted history has no recoverable tenant fan-out, so this one-time migration may exhaust a limit early; verify archived history before changing that limit. Subsequent accounting never counts individual tenant deliveries. The migrated state is written to every revision together with the next confirmed occurrence.

Current execution writes also advance the durable legacy-usage watermark in their own transaction. Cron tenant fan-out therefore does not become additional static occurrences, even if those execution records are later deleted. Any previously unaccounted older-scheduler increment is reconciled before advancing that watermark.
