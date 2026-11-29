# 问答模块边界（apps/server/src/qa/）

> 本目录是课程设计**主线模块**：领域知识库问答（检索 → 证据选择 → 生成 → 引用绑定 → 拒答判定）。
> 当前实现进度：T08 检索 / T09 生成 / T10 流式 / **T19 拒答+追问接入** 已落地；判据本身由 C 的 T17（`refusal.ts`）/ T18（`clarify.ts`）提供。
> **改动前先读 `docs/plan/task-topology.md` 的 §3 写域与冲突规则**（本文件的任务编号与该文件保持一致）。

## 1. 职责与归属

| 文件（规划） | 职责 | 负责人 | 任务 |
|---|---|---|---|
| `retrieve.ts` | 问题 → 查询向量 → `VectorStore.search`，返回候选 chunk（含 `text` 与 `provenance`） | B | T08 |
| `select.ts` | 证据选择：相关度主序、同篇文献取 1 条、`target = min(unique, maxCitations)` | B | T08 |
| `generate.ts` | 构造 prompt（`prompts/qa.md`）→ 调 LLM → 解析 `[n]` 角标 → 回填 `QaCitation[]` | B | T09 |
| `stream.ts` | SSE 流式（meta → delta → citation → done）与无 LLM 降级 | B | T10 |
| `refusal.ts` | 拒答判据：命中数 / 原始相似度 / 覆盖率 / LLM `insufficient` → `refused + refusalReason` | C（判据 T17）→ B（接入 T19） | T17 / T19 |
| `clarify.ts` | 追问判定：识别缺失槽位（气候/交通/病害/层位…）→ `collectNeedInfo() → needInfo[]` | C | T18 |
| `index.ts` | 编排：`answerQuestion(deps, req) → QaResponse`；`gateRefusal` / `generateWithVerdict` / `toResponse` 与流式共用 | B | T08–T10 / T19 |

> 物理隔离：C **只写** `refusal.ts`、`clarify.ts` 及自己的测试；B 只写 `retrieve.ts` / `select.ts` / `generate.ts` / `stream.ts` / `index.ts` / `routes/qa.ts`。两边唯一的缝是 `packages/contracts` 里的 `RefusalDecision` / `NeedInfoSlot`（T07，由 A 维护）。

## 2. 硬约束（评测会用）

1. **答案可溯源**：`answer` 中每个事实性断言必须带 `[n]`，且 `citations[n-1].snippet` 必须来自该次检索的真实 chunk（禁止 LLM 编造证据 id）。
2. **原文兜底**：`QaCitation.snippet` 直接使用 chunk 的 `text` 字段，不截断到只剩标题/摘要。
3. **无 LLM 可降级**：LLM 不可用（未配置/402/超时）时返回**抽取式答案**（拼接证据原句 + 明确标注 `status=degraded`），不得返回空答案或崩溃；若证据本身不足则走拒答。
4. **拒答优先于编造**：`refused=true` 时 `answer` 必须为空字符串或仅含一句拒答说明，不得给出无证据结论。
5. **可测**：每条判据都要有单测；拒答阈值必须来自 `config/params.json`（T03），不得硬编码在函数里。

## 3. 当前实现（T08–T10 + T19）

- `apps/server/src/routes/qa.ts`：`POST /api/v1/qa`（检索 → 生成 → 契约响应）与 `POST /api/v1/qa/stream`（SSE：`meta → delta → citation → done`）。
- `apps/server/test/`：`qa.test.ts`（路由守卫）、`qa-retrieve.test.ts`（检索/证据）、`qa-generate.test.ts`（生成/降级）、`qa-stream.test.ts`（逐帧流式）、`qa-refusal-integration.test.ts`（T19 拒答/追问端到端）。
- `packages/contracts`：`QaRequest / QaCitation / QaResponse / QaStatus / QaRefusalReason`。
- `prompts/qa.md`：答案生成 prompt（R1–R6；逐句 `[n]`、证据不足置 `insufficient`）。

## 4. 拒答/追问的接入口径（T19）

- **追问优先于拒答**：`collectNeedInfo()` 返回非空 → 不跑拒答判据、`refused=false`（「该用什么沥青」追问而非硬拒）。此时 `trace` 不输出 `refusalConfidence`（不伪造未发生的判定）。
- **生成前闸门**：域外 / 零命中 / 命中数不足 `qa.minHits` → 直接拒答且**不进入生成**；拒答时 `answer=""`、`citations` 保留、`status="degraded"`、`trace.refusalConfidence` 透出。
- **生成后补裁**：LLM 返回 `insufficient:true` → 用同一判据重裁为 `insufficient_evidence`，答案作废。
- **域外口径**：`isOutOfDomain()` = 问句**不含任何领域信号词**（主词 + 属性词），**与检索命中数无关**——
  `qa.topK=8` 且无最低分过滤，非空索引对任何问句都返满 8 条，「命中数=0」永不成立。
  属性词（软化点 / 针入度 / 车辙 / 马歇尔 / 空隙率 / 油石比 / 冻融劈裂 …）是必需的，否则「软化点要求是多少」
  这类省略主语的问句会被误拒（已由满载检索用例锁住）。词表与 `clarify.ts` 的 `DOMAIN_RE` 语义不同（那边判选型意图），是它的超集、不共用。

## 5. 已知接缝缺口（后续任务）

- `rawScores`（原始相似度，非 RRF 分）：`SqliteVectorStore.search()` 内部 `rrf()` 后丢弃 → **`qa.minScore` / `low_relevance` 目前不生效**；`coverage` 全仓无计算方 → **`qa.minCoverage` 不生效**。T20 拒答矩阵不要按这两个阈值设计用例。
- `trace.refusalConfidence` 目前靠契约 `trace` 的 `.passthrough()` 透出、未声明类型；建议 T07 显式加 `refusalConfidence?: number`，便于 T21 前端消费。

## 6. 非目标（不要在本模块做）

- 不改推荐链路（`apps/server/src/orchestrator.ts`、`relation/`），推荐是遗留下游应用。
- 不做模型微调、不做多智能体、不做代码仓库检索。
- 不引入新的向量库后端。
