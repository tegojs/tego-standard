# @tachybase/module-cron


## Discovery retry recovery / 发现失败后的恢复

Cron stores an occurrence’s time, workflow key, and selected workflow version in the server-owned `cronJobOccurrences` collection before discovering workflow/tenant contexts. Discovery failures keep this handoff without consuming the occurrence limit. On startup and every five seconds, nodes recover pending handoffs from the primary database and compete for the original occurrence lock. Stopping the original node does not discard the handoff.

Each retry must still use the originally selected, enabled workflow version. Disabling that version cancels the old occurrence rather than sending it to a successor with the same key; a cancellation marker prevents stale timers from reinterpreting it. Changing the Cron schedule/binding or deleting the job clears its handoffs. This recovery covers discovery failures before dispatch; it does not replay historical occurrences that predate the handoff record or promise exactly-once downstream side effects.

Cron 在解析工作流及租户上下文前，将计划时间点、工作流 key 和当时选中的版本写入服务端内部的 `cronJobOccurrences` 集合。发现失败保留交接记录，不消耗次数。节点启动时及每五秒从主库恢复待处理记录，并竞争原时间点的锁；原节点停止不会丢弃交接记录。

重试仍须使用最初选中的启用版本。停用该版本会取消旧时间点，不会把它改派给同 key 的后继版本；取消标记防止旧计时器重新解释该时间点。修改 Cron 的计划或绑定、删除任务时会清除相应交接记录。此恢复针对派发前的发现失败，不补发尚未建立交接记录的历史时间点，也不承诺下游副作用恰好执行一次。
