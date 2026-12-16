# 高危故障模式与验证命令速查

## 1. 连接池耗尽 / 请求超时雪崩
- **典型链条**：单条慢 SQL / 下游慢接口 → 连接长期不归还 → 池满排队 → 业务线程阻塞堆积 → CPU/GC 抖动 → 全站 502/504。
- **首查三件套**：
  1. 看连接池指标：`active / idle / pending / acquire_timeout` 是否打满；
  2. 看数据库活跃会话：MySQL `SHOW FULL PROCESSLIST` / PostgreSQL `SELECT pid, state, now()-query_start AS dur, query FROM pg_stat_activity WHERE state != 'idle' ORDER BY dur DESC;`；
  3. 核查事务里是否夹了外部 HTTP/RPC 调用，以及异常分支有没有漏归还连接。

## 2. CPU 飙高与容器限流
- `top` 先分 `%us`（业务代码/GC）、`%sy`（锁竞争/上下文切换/小包风暴）、`%wa`（磁盘/swap I/O）。
- 容器内必查 cgroup CPU 限流：`cat /sys/fs/cgroup/cpu.stat` 看 `nr_throttled` / `throttled_usec`，避免误把配额卡脖子当成机器算力不足。
- 定位热线程后抓火焰图或线程栈（Java `jstack` / Node `--cpu-prof` / Go `pprof`），先看 Top 3 热点栈再动代码。

## 3. OOM / 内存持续上涨
- 区分**瞬时尖峰**（大包反序列化、全量查表无分页）与**慢性泄漏**（无界 Map/缓存、未解绑事件监听、未消费/未取消的 HTTP 流）。
- 优先抓间隔 10–30 分钟的两份 Heap Snapshot 做 diff，比单份快照更快锁定持续增长的对象引用链。

## 4. 配置/权限变更引发的级联故障
- 重点核查：硬编码上限（数组/特征数/队列长度）、静默降级缺失、解析失败时 panic 还是保留上一份已知好配置（Last-Known-Good）。
- 护栏建设：配置发布加 Schema + 阈值边界校验、灰度放量 + 自动回滚、客户端保留旧版安全兜底。
