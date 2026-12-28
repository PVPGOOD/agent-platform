# Memory v2 + Compact v2 + JSONL（落地过程留念）

> 历史留念：记录从 v1 演进到 Memory v2 的总体思路。现行说明见 [`docs/02-上下文与记忆.md`](../02-上下文与记忆.md)。

```text
PR1 底座契约 (contract.ts / jsonl.ts / chat-sanitize.ts / steering.ts)
 └─ PR2 存储索引 (002_memory_v2: session_digests + memory_fts / sqlite-vec / graphology)
     └─ PR3 规则归纳 (memory-organizer / playbook-distiller / activeMemoryHits)
         └─ PR4 分层 UI (MemoryFilterBar / MemoryCard / SessionDigestsSection)
```

主干能力已在 `v0.18.0–v0.18.1` 落地；剩余可选增强项留在 [`docs/roadmap/TODO.md`](../roadmap/TODO.md)。
