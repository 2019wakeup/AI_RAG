# 实验结果与复现

## [qa-eval-cd3890e.json](qa-eval-cd3890e.json)（T26）

用同一份 8,890 块 LanceDB 索引，对照抽取式和真实 DeepSeek 的 24 道问答题。真实 LLM 用到的引用更少，符合金标来源的引用仍是 11 条。有引用的应答题从 15 道降到 11 道，误拒从 1 道增到 6 道。

| 方案 | 答案完全正确 | 引用来源正确 | 有引用的应答题 | 应拒且拒答 | 误拒 | 无引用支撑的答案片段 | 平均每题响应 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 抽取式 | 未评 | 11/77 | 15/16 | 3/3 | 1/18 | 未评 | 335 ms |
| 真实 LLM | 6/16 | 11/32 | 11/16 | 6/6 | 6/18 | 0/36 | 1,237 ms |

抽取式有 3 道题需要 LLM 判断是否应拒，这 3 道单独记为跳过。两种方案在各自纳入拒答评估的题目中都没有漏拒。

裁判最初把 3 个答案中没写出的金标要点计为幻觉。脚本修正后，用同一索引恢复引用原文，对原来实际作答的 12 题重评。12 题的引用编号和来源文档均对应原记录，另有 3 题保存了完整的引用快照，逐条核对一致。裁判在这批 36 个片段中未标出无引用支撑的片段。留出的 5 道应答题只有 1 道完全正确。指标定义见[统一口径](../实验口径.md)。

按[复现指南](../复现指南.md#75-问答评测t26)启动同索引的两个后端。在测试端加载已有的 LLM 环境配置后执行：

```sh
pnpm exec tsx scripts/qa-eval.ts --base=http://127.0.0.1:3311 --llm-base=http://127.0.0.1:3312 --manifest=data/index/manifest.json --calibrate --out=json --output=data/index/qa-eval-local.json
```

官方 JSON 记录实际使用的索引哈希和 `qa-dev`、`qa-test` 分项。两种方案都只有 2 条追问样本，低于独立判断追问稳定性所用的最低样本数 3。生成和裁判都用 DeepSeek，报告保留五道 dev 校准题及其原文，供人工抽查。

## [baseline-a8e8944.json](baseline-a8e8944.json)

这份 T06 快照记录提交 `a8e8944528a2610f2315f3d83ae613968043c24b` 上的检索结果。使用 T04 的 LanceDB 索引（8,890 块）和 `Xenova/multilingual-e5-small`（384 维），并记录索引 `manifest.json` 的 SHA-256。测试与检索均在 `LLM_OFF=1` 下运行。

| 方案 | 达标题数 | 平均 Recall@5 |
| --- | ---: | ---: |
| 纯 BM25 | 35/38 | 0.8574 |
| BM25 + 向量（RRF，权重 `1,1`） | 38/38 | 0.9187 |

评测使用 `data/golden/golden.json` 的 38 条查询。每条查询检索前 15 个语料块，按 `sourceDocId` 去重后评估前 5 篇文档。达标数按每题的 `minRecallAt5` 判定。平均 Recall@5 对评估器给出的逐题两位小数值取宏平均，再保留四位小数。快照会记录各方案的未达标题目。

测试数来自与 `pnpm test` 相同的工作区和 `scripts` 测试集。脚本读取 Vitest 的 JSON 报告，按默认配置运行，3 项按需启用的 LanceDB 原生测试计为跳过。

### 生成与验证

按[索引构建说明](../索引构建与发布.md)准备本地索引和模型缓存。仓库根目录下运行以下命令，环境需能调用 Git、Node 24 和仓库锁定版本的 pnpm。

```sh
pnpm exec tsx scripts/experiments/snapshot-baseline.ts
pnpm exec tsx scripts/experiments/snapshot-baseline.ts --check
```

第一条命令写入 `docs/experiments/baseline-<HEAD 的前 7 位>.json`，并在 JSON 内记录完整的 `gitCommit`。本份快照在上述基线提交上运行 T06 脚本生成。第二条命令在同一提交、环境和索引上重新运行测试与检索，断言除了 `generatedAt` 之外的字段与已保存快照一致。

索引重建后，manifest 的哈希可能变化。复验本份快照时，使用快照记录的索引指纹。换用新索引、提交或机器时，运行生成命令记录该次实验。

## [retrieval-compare-f56f6ad.json](retrieval-compare-f56f6ad.json)

T25 在同一 LanceDB 索引上比较检索方案。先按 [复现指南](../复现指南.md#72-检索方案比较t25) 准备 384 维索引，再从仓库根目录运行：

```sh
pnpm exec tsx scripts/golden-eval.ts lancedb --compare --output=docs/experiments/retrieval-compare-local.json
```

文件名和 `gitCommit` 记录实验工作区的基线提交。JSON 另含索引、检索金标及划分文件的 SHA-256，可核对实验输入。历史 T06 的索引是另一次构建，T25 单独记录本次索引哈希。

| 方案 | 全量达标 | 全量均值 Recall@5 | dev 达标 | dev 均值 | held-out 达标 | held-out 均值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| BM25 | 35/38 | 0.8574 | 25/28 | 0.8432 | 10/10 | 0.8970 |
| 纯向量 | 34/38 | 0.8424 | 27/28 | 0.8907 | 7/10 | 0.7070 |
| 混合 RRF | 38/38 | 0.9187 | 28/28 | 0.9264 | 10/10 | 0.8970 |
| 混合 + LLM 重排 | 38/38 | 0.8968 | 28/28 | 0.8850 | 10/10 | 0.9300 |

BM25 与混合 RRF 的全量召回均值和 T06 一致。held-out 的混合与 BM25 召回均值相同，混合的 nDCG@10 为 0.9575，BM25 为 0.9368。

### 真实 LLM 重排补测

在原 8,890 块 LanceDB 索引和原金标划分上，用 `--rerank` 补跑 38 条。请求模型为 `deepseek-chat`，补测前的 DeepSeek 探活响应返回 `deepseek-flash`。候选池为混合排序的前 20 个块，温度为 0，离线单题重排超时为 30 秒。补跑命令、环境、索引及金标指纹、分集差值见 JSON 的 `rerankRun`。

| 全量指标 | 混合 RRF | 混合 + LLM 重排 | 重排变化 |
| --- | ---: | ---: | ---: |
| 达标 | 38/38 | 38/38 | 0 |
| 平均 Recall@5 | 0.9187 | 0.8968 | −0.0219 |
| MRR@10 | 0.9561 | 0.8838 | −0.0723 |
| nDCG@10 | 0.9238 | 0.8755 | −0.0483 |
| 平均检索时延 | 565.5 ms | 1,411.7 ms | +846.2 ms |

重排在 held-out 上的平均 Recall@5 从 0.8970 升到 0.9300，MRR@10 从 1.0000 降到 0.8083，nDCG@10 从 0.9575 降到 0.8329。结合全量排序指标和本轮时延，保留混合 RRF 作为推荐配置。时延含查询嵌入、检索和重排，排除索引和模型的一次性初始化。前三档与第四档分两次运行，时延差仅为本机两次观测差值。

## 消融实验（T27）

[ablation-f56f6ad.json](ablation-f56f6ad.json) 保存逐题或逐场景结果、对照差值和索引哈希。按[复现指南](../复现指南.md#73-消融实验t27)依次执行三个入口，指向同一份输出文件。

| 干预 | 关键观测 | 结论 |
| --- | --- | --- |
| 中文 bigram | 达标 35/38 → 35/38，平均 Recall@5 为 0.857 → 0.863 | 小幅均值改善，达标数持平 |
| 同义词扩展 | 达标 35/38 → 19/38，平均 Recall@5 为 0.857 → 0.529 | 召回退化，保留原始查询 |
| MMR 开启，λ = 0.7，候选池 6 | 证据槽 75 → 75，按场景去重后合计 67 → 37 个块、57 → 35 篇文档，含文献或规范的候选 25 → 24 | 当前五个案例保留默认关闭 |
| e5-small → e5-base | 达标 38/38 → 37/38，平均 Recall@5 为 0.9187 → 0.9047，held-out 达标 10/10 → 9/10 | `c01-knowledge` 退化，保留 384 维 |

两份嵌入索引的逐块内容哈希一致。在线查询均值在本轮接近，376.8 ms 与 376.4 ms，耗时差不足以支撑速度结论。本次变体索引预先在独立工作区用 `pnpm exec tsx scripts/build-index.ts --rebuild --backend=lancedb --model=multilingual-e5-base` 构建，输出 `added=8890 skipped=0 total=8890`，耗时 2,546,733 ms。比较 JSON 的 `buildMs` 留空。若由消融脚本首次构建，该字段会记录建库耗时。

## [refusal-cf116b8.json](refusal-cf116b8.json)

T20 在同一 8,890 块 LanceDB 索引与 `LLM_OFF=1` 降级服务上，只读调用 `/api/v1/qa` 评测 24 条 QA 金标（指标定义见 [实验口径](../实验口径.md)）。先在 3011 端口启动后端（`PORT=3011 LLM_OFF=1 EMBEDDING_MODEL=multilingual-e5-small pnpm -C apps/server run dev`），再从仓库根目录运行：

```sh
pnpm exec tsx scripts/refusal-eval.ts --out=json --output=docs/experiments/refusal-cf116b8.json
```

| 划分 | 有效/总计 | 应拒(TP) | 误拒(FP) | 漏拒(FN) | 正常(TN) | 拒答准确率 | 误拒率 | 追问成功率 | 无 LLM 跳过 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 全量（24） | 21/24 | 3 | 1 | 0 | 17 | 1.0000 | 0.0556 | 0.5000（样本不足 2/3） | 3（`llm_insufficient: n/a`） |
| `qa-dev`（16） | 14/16 | 2 | 0 | 0 | 12 | 1.0000 | 0.0000 | 0.0000（样本不足 1/3） | 2 |
| `qa-test`（8） | 7/8 | 1 | 1 | 0 | 5 | 1.0000 | 0.1667 | 1.0000（样本不足 1/3） | 1 |

无 LLM 时 `llm: null`、`criteria.llm_insufficient: "n/a"`，3 条 `no_coverage`（`qa-020/021/022`）在有效混淆矩阵中单列跳过并在 `rawConfusion` 留痕；唯一误拒为 `qa-007`（灌缝密封胶未命中当前 `isOutOfDomain` 领域词表），追问未命中为 `qa-024`（未命中 `clarify.ts` 选型词）。分项平均时延：retrieval `485 ms`、generate `0.4167 ms`、total `488.8713 ms`（降级模式）。

## [chunk-quality.json](chunk-quality.json)

T22 只读复用 `packages/retrieval/src/build.ts` 切块与 `contentHash` 逻辑，对冻结语料（**365 文档 / 8,890 块**，无需索引与 LLM）产出 6 类块长分布、重复哈希、OCR 噪声抽样、金标覆盖矩阵、5 条块质量问题与 T23 优质区间核验（详见 [chunk 质量报告](../data/chunk质量报告.md)）：

```sh
pnpm exec tsx scripts/chunk-quality-report.ts --out=docs/experiments/chunk-quality.json
pnpm exec tsx scripts/chunk-quality-report.ts --out=docs/experiments/chunk-quality.json --check
```

| 语料规模 | `<30` 字块 | `contentHash` 重复 | 核心 OCR 噪声 | 表格 1,200 截断 | T23 优质区间达标 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 8,890 块 / 365 文档 | 0 (0.00%，已滤 21) | 34 (0.38%，25 组) | 957 (10.76%) | 240 / 934 (25.70%) | 11 / 16 题 |
