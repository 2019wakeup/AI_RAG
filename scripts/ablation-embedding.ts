import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createEmbedder } from '../packages/embedding/src/index';
import { LanceDBVectorStore } from '../packages/retrieval/src/lancedb';
import { buildIndex } from '../packages/retrieval/src/build';
import { delta, printDeltas, writeAblation } from './experiments/ablation-report';
import { goldenPath, loadGoldenCases, openEvaluationIndex, repoRoot, runGoldenEval, summarizeSplits } from './golden-eval';

const command = 'pnpm exec tsx scripts/ablation-embedding.ts';
const baselineModel = 'multilingual-e5-small';
const variantModel = 'multilingual-e5-base';

function corpusEntries(manifestPath: string) {
  const { chunks } = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    chunks: Record<string, { contentHash: string }>;
  };
  return Object.fromEntries(Object.entries(chunks).map(([id, row]) => [id, row.contentHash]));
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => args.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
  const baselineDir = path.resolve(arg('small-index') ?? process.env.INDEX_DIR ?? path.join(repoRoot, 'data/index'));
  const variantDir = path.resolve(arg('base-index') ?? path.join(baselineDir, 'e5-base'));
  const cacheDir = path.resolve(process.env.EMBEDDING_CACHE_DIR ?? path.join(baselineDir, 'hf-cache'));
  const baselineDb = path.join(baselineDir, 'lancedb');
  const variantDb = path.resolve(arg('db-path') ?? path.join(variantDir, 'lancedb'));
  const manifestPath = path.join(variantDir, 'manifest.json');
  const output = arg('out');
  if (baselineDir === variantDir || (fs.existsSync(variantDb) && fs.realpathSync(variantDb) === fs.realpathSync(baselineDb))) {
    throw new Error('384 维与 768 维必须使用不同目录和数据库');
  }

  process.env.HYBRID_WEIGHTS = '1,1';
  process.env.EMBEDDING_PREFIX_MODE = 'auto';
  process.env.EMBEDDING_CACHE_DIR = cacheDir;
  let buildMs: number | null = null;
  if (!fs.existsSync(manifestPath) && fs.existsSync(variantDb)) {
    throw new Error('768 维数据库已存在但缺少 manifest，请指定空的 --base-index 和 --db-path');
  }
  if (!fs.existsSync(manifestPath)) {
    let embedder;
    try {
      embedder = await createEmbedder({ model: variantModel, cacheDir });
    } catch (error) {
      const conclusion = `模型不可用：${(error as Error).message}`;
      console.log(conclusion);
      writeAblation(output, 'embedding', { command, status: 'unavailable', baseline: null, variant: null, conclusion });
      return;
    }
    fs.mkdirSync(variantDir, { recursive: true });
    fs.mkdirSync(path.dirname(variantDb), { recursive: true });
    console.log('构建 768 维索引，第一次运行需要较长时间');
    const started = performance.now();
    await buildIndex({
      corpusDir: path.join(repoRoot, 'data/corpus'), store: new LanceDBVectorStore(variantDb, { dim: embedder.dim }),
      embedder, rebuild: true, manifestPath,
    });
    buildMs = Math.round(performance.now() - started);
  }
  const baseline = await openEvaluationIndex('lancedb', baselineDb, true, baselineDir, baselineModel);
  let variant;
  try {
    variant = await openEvaluationIndex('lancedb', variantDb, true, variantDir, variantModel);
  } catch (error) {
    if (fs.existsSync(path.join(cacheDir, 'Xenova', variantModel, 'onnx/model.onnx'))) throw error;
    const conclusion = `模型不可用：${(error as Error).message}`;
    console.log(conclusion);
    writeAblation(output, 'embedding', { command, status: 'unavailable', baseline: null, variant: null, conclusion });
    return;
  }
  assert.deepEqual(corpusEntries(path.join(baselineDir, 'manifest.json')), corpusEntries(manifestPath), '两份索引语料不一致');
  const cases = loadGoldenCases(goldenPath);
  const a = await runGoldenEval(baseline.store, cases, 5, baseline.embedder, 'hybrid');
  const b = await runGoldenEval(variant.store, cases, 5, variant.embedder, 'hybrid');
  const aStats = summarizeSplits(a);
  const bStats = summarizeSplits(b);
  const changes = {
    passed: delta(aStats.overall.passed, bStats.overall.passed),
    meanRecallAt5: delta(aStats.overall.meanRecallAt5!, bStats.overall.meanRecallAt5!),
    mrrAt10: delta(aStats.overall.mrrAt10!, bStats.overall.mrrAt10!),
    ndcgAt10: delta(aStats.overall.ndcgAt10!, bStats.overall.ndcgAt10!),
    meanRetrievalMs: delta(aStats.overall.meanRetrievalMs!, bStats.overall.meanRetrievalMs!),
  };
  const conclusion = changes.passed.change < 0 || changes.meanRecallAt5.change < 0
    ? '768 维存在召回退化，保留 384 维默认配置。'
    : '本次未观测到召回退化，结合时延和分集结果再判断是否升级。';
  printDeltas(changes);
  console.log(conclusion);
  writeAblation(output, 'embedding', {
    command: `${command} --out=<报告文件>`, node: process.version, buildMs,
    baseline: { index: baseline.index, indexManifestHash: baseline.indexManifestHash, ...aStats, cases: a.results },
    variant: { index: variant.index, indexManifestHash: variant.indexManifestHash, ...bStats, cases: b.results },
    delta: changes, conclusion,
  });
}

main().catch((error) => {
  console.error('嵌入消融失败：', error);
  process.exitCode = 1;
});
