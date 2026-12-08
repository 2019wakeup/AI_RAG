# 语料 Chunk 质量报告（T22）
> 脚本：[`scripts/chunk-quality-report.ts`](../../scripts/chunk-quality-report.ts)｜JSON：[`docs/experiments/chunk-quality.json`](../experiments/chunk-quality.json)｜只读 `data/corpus/`（**365 文档 / 8,890 块**，切块与 `contentHash` 复用 `packages/retrieval/src/build.ts`）；分位数 `nearest-rank`（`ceil(p * n) - 1`）；重复数 `count - uniqueHashes`。

## 1. 六类语料块长分布与去重总表
| `docType` | 文档 | `count` | `min` | `p50` | `p95` | `max` | `<30` 字数（占比） | `contentHash` 重复数（组） | 核心 OCR 噪声（占比） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `knowledge` | 42 | 94 | 84 | 135 | 173 | 186 | 0 (0.00%) | 0 (0) | 0 (0.00%) |
| `standard` | 8 | 57 | 132 | 257 | 389 | 398 | 0 (0.00%) | 0 (0) | 0 (0.00%) |
| `literature` | 142 | 142 | 99 | 267 | 373 | 422 | 0 (0.00%) | 0 (0) | 0 (0.00%) |
| `literature-full` | 34 | 7,607 | 30 | 424 | 651 | 774 | 0 (0.00%) | 21 (12) | 771 (10.14%) |
| `table` | 83 | 934 | 88 | 742 | 1,421 | 1,547 | 0 (0.00%) | 13 (13) | 186 (19.91%) |
| `enterprise` | 56 | 56 | 35 | 37 | 212 | 243 | 0 (0.00%) | 0 (0) | 0 (0.00%) |
| **合计** | **365** | **8,890** | **30** | — | — | **1,547** | **0 (0.00%)** | **34 (25)** | **957 (10.76%)** |

> 说明：① T15 `minChunkChars = 30` 已在切块阶段丢弃 **21 个 `[10, 30)` 碎块**，故线上 `<30` 字占比 `0.00%`；但 `[30, 50)` 极短块仍有 **133 块**（`literature-full` 89 + `enterprise` 44）。② 全局唯一哈希 **8,856**，跨类零重复，总重复率 `0.38%`。

## 2. 重复 Hash 与 OCR 噪声抽样
- **重复成因（34 块 / 25 组）**：`literature-full`（21 块 / 12 组）为 MDPI/Elsevier 固定声明与续表占位（MDPI 免责声明 6 次 `litfull-005:157` 等、利益冲突 4 次 `litfull-008:135` 等、`Table 3. Cont.` 4 次 `litfull-026:118/125/131/138`）；`table`（13 块 / 13 组）为同论文重复入库（`table-001-*` vs `table-069-*` 4 张、`table-005-*` vs `table-038-*` 9 张）。
- **核心 OCR 噪声（957 块 / 10.76%）**：规则计数 `broken_latex` **413**、`empty_table_cells` **284**、`spaced_letters` **182**、`broken_hyphen` **110**、`docvortex_tag` **27**、`control_char` **18**、`replacement_char` **1**。确定性抽样（`score desc, chunkId asc`、单文档上限 2 条共 15 条，完整见 JSON）典型样例：

| `chunkId` | `docType` | 命中规则 | 片段预览（节选） |
|---|---|---|---|
| `litfull-008:3` | `literature-full` | `control_char`, `spaced_letters`, `broken_hyphen` | `## h i g h l i g h t s \x01 Two types of high-viscosity modified asphalt...` |
| `litfull-035:46` | `literature-full` | `replacement_char`, `broken_latex` | `## 7.4 路面技术状况（PQI）评定 ...`（正文含 Unicode 替换符与断裂公式） |
| `table-067-8` | `table` | `spaced_letters`, `broken_hyphen`, `empty_table_cells` | `Ta ble 9. S u m m a ry of As p h a-m i n effects o n th e pe rfo rm a n ce...` |
| `litfull-129:12` | `literature-full` | `docvortex_tag`, `spaced_letters` | `## a b s t r a c t <small><span class="docvortex-page-footnote"...` |
| `litfull-011:49` | `literature-full` | `spaced_letters`, `broken_latex` | `## 4.1. Bitumen chemistry $$ I c = \frac{\%Arn a t i c s + \%R e s i n s}...` |

## 3. 语料 × 金标覆盖矩阵
| `docType` | 语料文档 / 块 | 检索金标文档 / 查询（38 条） | 检索文档覆盖率 | QA 正样本文档 / 查询（16 条） | QA 文档覆盖率 |
|---|---:|---:|---:|---:|---:|
| `knowledge` | 42 / 94 | 26 / 13 | 61.90% | 0 / 0 | 0.00% |
| `standard` | 8 / 57 | 6 / 10 | 75.00% | 6 / 9 | 75.00% |
| `literature` | 142 / 142 | 24 / 15 | 16.90% | 0 / 0 | 0.00% |
| `literature-full` | 34 / 7,607 | 0 / 0 | 0.00% | 3 / 3 | 8.82% |
| `table` | 83 / 934 | 0 / 0 | 0.00% | 4 / 4 | 4.82% |
| `enterprise` | 56 / 56 | 0 / 0 | 0.00% | 0 / 0 | 0.00% |

> 检索金标 38 条（`dev 28 + held-out 10`，混合 `mean recall@5 = 0.9187`）未覆盖 `literature-full`/`table`；QA 金标 16 条正样本仅取原文三类，满足 H2。

## 4. 识别的 5 条块质量问题与修复建议（报告第 5 章素材）
| 编号 | 级别 | 问题与量化影响 | 典型 `chunkId` | 修复建议 |
|---|---|---|---|---|
| **Q1** | 高 | **`literature-full` 600 字无 overlap 硬切断词起头**：1,143 / 7,607 块（**15.03%**）小写残词起头 | `litfull-003:11`, `litfull-008:6` | `build.ts` `packParagraphs` 改为句末/空格边界回退并加 50–80 字 overlap（由 A 按冻结窗重建） |
| **Q2** | 高 | **参考文献与声明尾注占比高**：1,889 / 7,607 块（**24.83%**，占全库 21.25%） | `litfull-003:143`, `litfull-005:157` | 切块前过滤 `References`/`Acknowledgements`/`Competing Interest` 章节，稳住 BM25 IDF |
| **Q3** | 高 | **MinerU OCR 拆字、控制符与脚注残留**：957 / 8,890 块（**10.76%**） | `litfull-008:3`, `table-067-8`, `litfull-129:12` | 清洗控制符/替换符、剥离 `docvortex-page-footnote`、合并断行连字符、保护 `$$` 公式 |
| **Q4** | 中 | **定量表格 1,200 字硬截断**：240 / 934 张表（**25.70%**，最长 12,479 字） | `table-000-1`, `table-002-3`, `table-003-1` | 超长表按行组拆分为多块并复用表题与表头，避免尾行缺失与 HTML 未闭合 |
| **Q5** | 中 | **跨文档 `contentHash` 重复**：34 / 8,890 块（**0.38%**，25 组） | `table-001-0`/`table-069-0`, `table-005-0`/`table-038-0` | `tables.json` 按内容哈希去重，入库前剔除期刊固定声明模板 |
> 实施边界：本任务只给质量诊断与修复建议，**不实施**上述切块、语料或索引改动（受语料/索引冻结窗约束，当前线上口径仍为 8,890 块；实际实施需由 A 统筹重建索引并重跑金标）。

## 5. T23 优质 Chunk 区间反向核验（验收 ④）
**优质区间标准**：原文三类（`standard`/`literature-full`/`table`）、长度 `150–1,200` 字、唯一哈希、核心 OCR 噪声分 = `0`、非断词起头且非尾注章节。全库命中 **3,941 / 8,890（44.33%）**，占原文三类 **45.84%**。因 T23 已先于 T22 合入并冻结，本报告不修改 E 文件，而对 T23 现有 16 条正样本做反向核验（关联文档优质块占比 `optimalRate ≥ 80%` 视为达标）：实测 **11 / 16 题**达标（`qa-001`–`qa-010`、`qa-012`，远超 ≥ 5 题要求），代表样本如下（全量见 JSON）：

| T23 题号 | `goldDocIds` | `docType` | 总块 / 优质块 (`optimalRate`) | 块长中位数 | 判定 |
|---|---|---|---:|---:|---|
| `qa-001` | `jtg-d50-2017` | `standard` | 9 / 8 (88.89%) | 257 | ✅ 优质区间 |
| `qa-004` | `jtg-f40-2004` | `standard` | 7 / 7 (100.00%) | 274 | ✅ 优质区间 |
| `qa-006` | `jtg-5142-2019` | `standard` | 7 / 7 (100.00%) | 306 | ✅ 优质区间 |
| `qa-008` | `jtg-5210-2018` | `standard` | 5 / 5 (100.00%) | 317 | ✅ 优质区间 |
| `qa-010` | `table-042` | `table` | 1 / 1 (100.00%) | 406 | ✅ 优质区间 |
| `qa-012` | `table-044` | `table` | 10 / 9 (90.00%) | 546 | ✅ 优质区间 |

## 6. 复跑与稳定性校验
```bash
pnpm exec tsx scripts/chunk-quality-report.ts --out=docs/experiments/chunk-quality.json
pnpm exec tsx scripts/chunk-quality-report.ts --out=docs/experiments/chunk-quality.json --check
pnpm exec vitest run --root scripts chunk-quality-report
```
