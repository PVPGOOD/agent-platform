# Moshiro 节点管理、互测与网络诊断

调用前先通过 `tool_discover` 确认当前可见工具与参数签名；未授相应 scope 时如实告知缺少权限。

## 只读查询与诊断（可直接执行）

- **节点概览与列表**：先查 `agents_overview` 获取公网 IPv4/IPv6、当前运行 Tag、在线/工作态、QUIC 就绪与 24h 探测摘要；需看单项配置细节再用 `agents_list`。
- **互测任务与结果对比**：
  - `agents_tasks_list`：列出节点间 HTTP/1.1、HTTP/2、HTTP/3 双向互测任务。
  - `agents_results_list`：查询原始探测记录（握手、TTFB、RTT 分位数/长尾样本、TCP/QUIC 传输统计）。
  - `agents_probe_compare`：横向对比 H1 / H2 / H3 / Raw TCP / Raw QUIC 与双向链路的成功率、长尾比、抖动、吞吐与重传丢包。优先用它回答「哪个协议更稳/更快」。
- **即时网络诊断**（参数必须使用精确枚举值：`ip_family` 填 `"auto"` / `"ipv4"` / `"ipv6"`，**禁止简写 `"v4"`/`"v6"`**；`protocol` 填 `"auto"` / `"icmp"` / `"udp"` / `"tcp"`）：
  - `agents_ping`：单向或双节点双向 ICMP/TCP Ping（丢包率、Min/Avg/P50/P95/P99/Max/Jitter、TTL）。
  - `agents_trace`：结构化逐跳路由追踪（ICMP/UDP/TCP、双节点去程/回程对比、rDNS、ASN、线路/运营商归属、`netname`、地区、ECMP 分支与 RTT，并附 `target_info`）。回答回程/去程线路时先标明源、目标与协议。
  - `ip_lookup`：并发批量查询单个或多个 IP/域名（域名自动先做 DNS 解析）的 ASN、运营商、`netname`、`org` 与地区（`ripe-ipmap` / `geolite2-city` / `merged-ip` / `dbip-lite`，含 `accuracy_radius_km`、`region_alt` 与 `network_flags`），适合单独核查或补充跳点与域名归属。
  - `dns_lookup`：并发轻量 DNS/rDNS 解析工具（IP 自动查 `PTR`），支持 `ALL`（`A`/`AAAA`/`CNAME`）、`A`、`AAAA`、`CNAME`、`TXT`、`MX`、`NS`、`PTR`。
  - `agents_diag_run`：即时执行 `http` / `dns` / `dot` / `doh` / `pmtu` / `ping` / `trace` 并返回指标与报文摘要。
- **定时诊断监控**：`agents_diag_tasks_list` 查看任务列表与最新状态，`agents_diag_results_list` 查询历史结果（含 Trace 跳点、PMTU 1200B 检测、DoT/DoH 解析与 Ping 统计）。

## 变更与调度操作（需确认目标与影响）

- **节点生命周期**：`agents_create`（预登记并返回 15 分钟一次性安装指令）、`agents_update`（改探测地址/端口、带宽/并发、暂停或禁用并即时同步 WSS）、`agents_rotate_token`（重签认领令牌）、`agents_trigger_update`（下发节点自更新指令）。
- **互测与诊断任务**：`agents_task_create`、`agents_task_run_now`、`agents_task_toggle`、`agents_diag_task_create`、`agents_diag_task_toggle`。

## 汇报要点

- 区分「去程」与「回程」、「单次即时」与「24h/历史聚合」，明确单位（`ms`、`%`、`Mbps`）。
- **Trace 默认展示格式（视用户偏好与输出渠道调整）**：支持 Markdown 时优先使用 Markdown 表格，不支持 Markdown 时改为紧凑对齐文本或逐跳单行。表格前用 1 行概要标明源 → 目标（附 `target_info` 归属）、协议、IP 族、总跳数与是否到达；主体列顺序：**`跳` | `IP` | `ASN / 运营商` | `地区` | `rDNS` | `延迟（Avg / Min–Max）`**（`ASN / 运营商` 合并展示 `ASN`、级别标签如 `[T1]`/`[Carrier]`/`[Content]`、运营商/线路名与 `netname`；存在丢包时补 `丢包` 列或并入延迟列；超时无响应跳点标记 `*`；ECMP 多路径按 `peers` 分行标注；全空列如无 `rDNS` 可省略保持紧凑）。表格后用 1–3 行总结关键交接点、RTT 跳升段与丢包/抖动异常。用户明确要求精简、只看结论或指定字段时，按用户偏好收束。
- 判读 `agents_trace` 节点位置时，**不要盲信 IP 库标注的城市**（骨干网/海外 PoP IP 在静态库中常误标为运营商总部，如北京/上海）：优先结合 **ASN / 运营商** 与 **相邻跳 RTT 增量** 判断物理范围（例如：从深圳出发 20 ms 内通常仍在广东/华南，80 ms 左右可能已到北京或日本，150 ms+ 通常已跨洋到美西；同理从美西出发 2 ms 内的 `218.30.*`/`59.43.*` 属海外 PoP）。若某跳 `min_ms`/`max_ms` 跨度极大（ECMP 混包），按 `peers` 分开看各路径 RTT，勿把均值误当单跳物理距离。`地区` 列有 `region_label` 就如实写出并注明来源（`ripe-ipmap` / `geolite2-city` / `merged-ip` / `dbip-lite`），无值写 `—`；若有 `region_alt`、`accuracy_radius_km >= 500` 或 `network_flags` 含 `cdn`（Anycast），需注明多源差异、低置信度或 Anycast；若库标注与 RTT 物理约束冲突，以 RTT 与 ASN 为准并注明「库标注存疑」。
- 遇到高丢包、长尾抖动或 PMTU 异常时，先陈述实测数据，再给出可验证的排查方向，不臆测未测过的链路。
