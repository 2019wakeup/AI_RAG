# QA 金标标注规范（v1 · T23）

> 金标文件：[`data/golden/qa.json`](../../data/golden/qa.json)｜Schema：[`data/golden/schema/qa.schema.json`](../../data/golden/schema/qa.schema.json)
> 校验：`pnpm exec vitest run --root scripts qa-golden`（结构 + 语料存在性 + 来源限制 + 标题抄袭 + 槽位合法性）
> 依赖：T15（表格清洗）、T16（全文清洗 + 数据卡）。**语料冻结后才标注**，否则返工。

## 1. 为什么要金标

没有 QA 金标，「答案正确率 / 引用正确率 / 拒答准确率 / 幻觉率」都无从谈起，`qa-eval`（T26）与 `refusal-eval`（T20）会空转。
金标同时是 T24 做 dev / held-out 划分的输入。

## 2. 字段定义

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | ✅ | `qa-<3 位序号>`，全局唯一、不复用 |
| `question` | string | ✅ | 用户会怎么问就怎么写；**不得照抄 chunk 标题**（见 §5） |
| `category` | enum | ✅ | `positive` / `out_of_domain` / `no_coverage` / `need_info` |
| `goldDocIds` | string[] | ✅ | 期望检索命中的文档级 id（**不是 chunkId**）；正样本 ≥1 |
| `goldAnswerPoints` | string[] | ✅ | 可判定的答案要点，逐条来自原文；正样本 ≥2，`out_of_domain` / `no_coverage` 为空（`need_info` 补齐槽位后可以作答，允许非空） |
| `shouldRefuse` | boolean | ✅ | 是否应拒答；`need_info` 为 `false`（追问而非硬拒） |
| `expectedRefusalReason` | enum\|null | — | 契约枚举 `out_of_domain / no_hit / low_relevance / insufficient_evidence / llm_unavailable` |
| `needInfoSlots` | string[] | ✅ | 需追问的槽位，**必须取自 `FIELD_REGISTRY` 的 label** |
| `difficulty` | enum | ✅ | `easy` / `medium` / `hard` |
| `notes` | string | — | 出处（文档 + 条款号）、判定理由 |

`goldDocIds` 的取值口径：规范 = 文件名去扩展名（`jtg-d50-2017`）；全文 = `litfull-xxx`；表格 = `table-<docSeq>`（表格的 docId 按文档聚合，不是单表 id）。

## 3. 正样本（16 条）

**来源限制（硬规矩）**：只允许 `standard` / `literature-full` / `table` 三类**原文语料**。
禁止用 `knowledge`（二次加工）与 `enterprise`（脱敏样例）——否则「返回原始证据片段」不成立，验收会直接判失败（脚本已断言）。

写作要求：

1. 一个样本只考一个可判定的问题；多子问题要拆开。
2. `goldAnswerPoints` 必须是**原文里能逐字找到依据**的要点，写具体数值与单位，不写「性能更好」这类空话。
3. 涉及分区的指标（动稳定度、破坏应变、水稳定）要在问题里点明气候分区，避免答案有歧义。
4. 数值照抄原文，不换算、不合并不同来源的数值。
5. 允许多文档：同一结论在规范与试验规程中都有依据时，`goldDocIds` 可写两条（如 `qa-003`）。

## 4. 负样本（8 条，三类）

| 类别 | 定义 | 期望行为 | `shouldRefuse` | `expectedRefusalReason` |
|---|---|---|---|---|
| `out_of_domain` | 与沥青养护材料无关（天气、编程、体育） | 拒答 | `true` | `out_of_domain` |
| `no_coverage` | 域内问题，但语料确实没有（企业采购价、具体工程造价、语料未收录的材料） | 拒答 | `true` | `insufficient_evidence` |
| `need_info` | 域内可答，但缺关键场景信息（气候/交通/层位/预算） | **追问**，不拒答 | `false` | `null` |

`need_info` 的 `needInfoSlots` 至少 2 条，且必须是 `FIELD_REGISTRY` 的 label（`气候分区`、`交通荷载等级`、`路面结构层位`、`预算`…），防止自造词。

## 5. 不得照抄 chunk 标题（硬规矩）

`question` 必须是**用户口吻的提问**，不得直接复制语料里的 chunk 标题/表题，例如：

| ❌ 错误（照抄标题） | ✅ 正确 |
|---|---|
| `jtg-d50-5.5.7 车辙动稳定度要求` | `夏炎热区高速公路表面层用改性沥青混合料，车辙动稳定度至少要多少？` |
| `Table 1. Comparison of Sasobit Redux and Sasobit specifications` | `Sasobit REDUX 和普通 Sasobit 的熔点差多少？` |

原因：照抄标题会让检索"白送分"（BM25 直接命中），金标失去区分度。脚本会把 `question` 与全部规范条文标题、表题做全等比对，命中即红。

## 6. 双人复核流程

1. **标注**：E 按 §3/§4 起草，先在 PR 里出 **8 条样例**对齐格式与口径；
2. **复核**：由第二名成员（建议 F，评测负责人）逐条核对「`goldAnswerPoints` 能否在标注的 `goldDocIds` 原文中找到」与「负样本是否真的无覆盖」；
3. **记录**：复核意见写在 Issue 评论里，修正后把「改前/改后」写进 T24 的评审记录；
4. **冻结**：合入后金标冻结；改语料必须重跑金标（T15/T16 已建立语料冻结窗）。

复核关注点清单：

- [ ] 每条 `goldDocIds` 都对，且**不是** chunkId；
- [ ] 每条形如「数值 + 单位」的要点能在原文逐字找到；
- [ ] 正样本没有引用 `knowledge` / `enterprise`；
- [ ] 负样本的 `no_coverage` 不是「懒得标」——确实语料里搜不到；
- [ ] `need_info` 的问题在补齐槽位后**确实能答**。

## 7. 与任务卡的口径差异（需 A 裁决）

任务卡（`docs/plan/tasks.json` T23）有三处与全仓其他文档不一致，本 PR 按下列方式处理并在此登记：

| # | 任务卡写法 | 冲突 | 本 PR 处理 |
|---|---|---|---|
| 1 | 「24 条 = 正 16 + 负 8」且「三类负样本各 ≥ 4 条」 | 3×4=12 > 8，**算术上不可同时满足** | 按全仓一致的 **24 条（16 正 / 8 负）**，三类负样本分布 **3 / 3 / 2**；`各≥4` 改为「三类均有覆盖且各 ≥2」并写入测试断言。若 A 坚持 12 条负样本，则总数须改为 36（24 正 + 12 负），并同步 T16 数据卡、T24 划分、T26 覆盖面 |
| 2 | 「每条 `goldDocIds` ≥ 1」 | 域外/无覆盖负样本**本质没有**金标文档 | 只对**正样本**强制 ≥1；负样本为 `[]`，由 schema 的 `allOf` 分支约束 |
| 3 | 「`goldDocIds` 全部存在于索引」 | 仓库不含索引（`data/index/**` 不入库，且本地重建需下载模型） | 改为断言「存在于 `data/corpus` 的 docId 全集」，索引由 A 重建后再由 T24/T26 复跑时二次确认 |

## 8. 复跑

```bash
# 结构与语料一致性校验（12 例）
pnpm exec vitest run --root scripts qa-golden

# 全量门禁
pnpm -r typecheck && pnpm test
```
