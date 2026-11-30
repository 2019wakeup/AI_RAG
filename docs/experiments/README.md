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
