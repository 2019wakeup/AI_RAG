# 检索评测基线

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
| 混合 + 重排 | — | — | — | — | — | — |

全量两档的均值与 T06 一致。held-out 的混合与 BM25 召回均值相同，混合的 nDCG@10 为 0.9575，BM25 为 0.9368。重排未配置，记为 `rerank: null`。时延含查询嵌入、检索和可用的重排，排除一次性的索引和模型初始化，仅用于比较本次环境内的方案。

## 消融实验（T27）

[ablation-f56f6ad.json](ablation-f56f6ad.json) 保存逐题或逐场景结果、对照差值和索引哈希。按[复现指南](../复现指南.md#73-消融实验t27)依次执行三个入口，指向同一份输出文件。

| 干预 | 关键观测 | 结论 |
| --- | --- | --- |
| 中文 bigram | 达标 35/38 → 35/38，平均 Recall@5 为 0.857 → 0.863 | 小幅均值改善，达标数持平 |
| 同义词扩展 | 达标 35/38 → 19/38，平均 Recall@5 为 0.857 → 0.529 | 召回退化，保留原始查询 |
| MMR 开启，λ = 0.7，候选池 6 | 证据槽 75 → 75，按场景去重后合计 67 → 37 个块、57 → 35 篇文档，含文献或规范的候选 25 → 24 | 当前五个案例保留默认关闭 |
| e5-small → e5-base | 达标 38/38 → 37/38，平均 Recall@5 为 0.9187 → 0.9047，held-out 达标 10/10 → 9/10 | `c01-knowledge` 退化，保留 384 维 |

两份嵌入索引的逐块内容哈希一致。在线查询均值在本轮接近，376.8 ms 与 376.4 ms，耗时差不足以支撑速度结论。本次变体索引预先在独立工作区用 `pnpm exec tsx scripts/build-index.ts --rebuild --backend=lancedb --model=multilingual-e5-base` 构建，输出 `added=8890 skipped=0 total=8890`，耗时 2,546,733 ms。比较 JSON 的 `buildMs` 留空。若由消融脚本首次构建，该字段会记录建库耗时。
