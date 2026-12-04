/**
 * 金标准检索回归集评估器（T5，spec §4 防线 4）
 *
 * 用法：
 *   tsx scripts/golden-eval.ts <lancedb|sqlite> [--bm25|--vector|--hybrid|--rerank|--compare]
 *   --out=json 输出结构化报告，--output=文件 持久化同一份比较结果。
 *
 * 评估口径：默认混合检索（text + query 向量）；`--bm25` 可显式使用纯关键词模式。
 * 期望为 doc 级：取 topK×3 命中按 sourceDocId 去重后截前 5 个文档，按 ∈ expectedDocIds 计算 recall@5；
 * 默认命令和旧 --json 保留回归门禁；显式实验模式记录未达标用例。
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createEmbedder } from '../packages/embedding/src/index';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteVectorStore } from '../packages/retrieval/src/sqlite';
import type { VectorStore } from '../packages/retrieval/src/types';
import type { SearchHit } from '../packages/contracts/src/index';
import { MODEL_REGISTRY, type Embedder as PipelineEmbedder, type EmbedderModel } from '../packages/embedding/src/embedder';
import { readManifest, sha256OfFile } from './build-index';

export type RetrievalMode = 'bm25' | 'vector' | 'hybrid' | 'hybrid+rerank';
type Embedder = Pick<PipelineEmbedder, 'embed'>;
export type Reranker = (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;

export interface GoldenCase {
  id: string;
  query: string;
  expectedDocIds: string[];
  minRecallAt5: number;
  /** 可选 docTypes 过滤（与主流程证据检索同口径：按语料类型检索） */
  docTypes?: string[];
}

export interface CaseResult {
  id: string;
  query: string;
  expectedDocIds: string[];
  hitDocIds: string[];
  recallAt5: number;
  minRecallAt5: number;
  passed: boolean;
  reciprocalRankAt10: number;
  ndcgAt10: number;
  retrievalMs: number;
}

function uniqueDocs(hits: SearchHit[]): string[] {
  return [...new Set(hits.map((hit) => hit.provenance.sourceDocId))];
}

export function summarizeRetrieval(results: CaseResult[]) {
  const mean = (metric: 'recallAt5' | 'reciprocalRankAt10' | 'ndcgAt10' | 'retrievalMs') =>
    results.length ? Number((results.reduce((sum, row) => sum + row[metric], 0) / results.length).toFixed(4)) : null;
  return {
    total: results.length, passed: results.filter((row) => row.passed).length,
    meanRecallAt5: mean('recallAt5'), mrrAt10: mean('reciprocalRankAt10'),
    ndcgAt10: mean('ndcgAt10'), meanRetrievalMs: mean('retrievalMs'),
  };
}

export interface GoldenEvalResult {
  results: CaseResult[];
  passedCount: number;
  failedCount: number;
}

export function loadGoldenCases(file: string): GoldenCase[] {
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as GoldenCase[];
}

export async function runGoldenEval(
  store: VectorStore,
  cases: GoldenCase[],
  k = 5,
  embedder?: Embedder | null,
  mode?: RetrievalMode,
  rerank?: Reranker,
): Promise<GoldenEvalResult> {
  if (mode && mode !== 'bm25' && !embedder) throw new Error(`${mode} 需要嵌入模型`);
  if (mode === 'hybrid+rerank' && !rerank) throw new Error('hybrid+rerank 需要可用的重排器');
  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = performance.now();
    let vector: number[] | undefined;
    if (embedder && mode !== 'bm25') {
      try {
        vector = (await embedder.embed([c.query], { mode: 'query' }))[0];
        if (mode && !vector?.length) throw new Error(`嵌入结果为空：${c.id}`);
      } catch (error) {
        if (mode) throw error;
      }
    }
    let hits = await store.search({
      text: mode === 'vector' ? '' : c.query,
      vector,
      topK: mode ? Math.max(30, k * 3) : k * 3,
      filter: c.docTypes ? { docTypes: c.docTypes } : undefined,
    });
    if (mode === 'hybrid+rerank' && rerank && hits.length) {
      hits = [...await rerank(c.query, hits.slice(0, 20)), ...hits.slice(20)];
    }
    const retrievalMs = performance.now() - started;
    const hitDocIds = uniqueDocs(hits.slice(0, k * 3)).slice(0, k);
    const expected = new Set(c.expectedDocIds);
    const relevance = uniqueDocs(hits).slice(0, 10).map((id) => Number(expected.has(id)));
    const first = relevance.indexOf(1);
    const dcg = (labels: number[]) => labels.reduce((sum, rel, i) => sum + rel / Math.log2(i + 2), 0);
    const ideal = dcg(Array<number>(Math.min(expected.size, 10)).fill(1));
    const matched = c.expectedDocIds.filter((e) => hitDocIds.includes(e)).length;
    const recallAt5 = c.expectedDocIds.length === 0 ? 1 : matched / c.expectedDocIds.length;
    results.push({
      id: c.id,
      query: c.query,
      expectedDocIds: c.expectedDocIds,
      hitDocIds,
      recallAt5: Number(recallAt5.toFixed(2)),
      minRecallAt5: c.minRecallAt5,
      passed: recallAt5 >= c.minRecallAt5 - 1e-9,
      reciprocalRankAt10: first === -1 ? 0 : 1 / (first + 1),
      ndcgAt10: ideal ? dcg(relevance) / ideal : 0,
      retrievalMs,
    });
  }
  const passedCount = results.filter((r) => r.passed).length;
  return { results, passedCount, failedCount: results.length - passedCount };
}

export function renderReport(result: GoldenEvalResult, opts: { json?: boolean } = {}): string {
  if (opts.json) {
    return JSON.stringify(
      {
        passed: result.passedCount,
        failed: result.failedCount,
        total: result.results.length,
        cases: result.results.map((r) => ({
          ...r,
        })),
      },
      null,
      2,
    );
  }
  const lines: string[] = [];
  lines.push('金标准检索回归（Recall@5）');
  lines.push('─'.repeat(84));
  for (const r of result.results) {
    const mark = r.passed ? '✓' : '✗';
    lines.push(
      `${mark} ${r.id.padEnd(16)} recall=${r.recallAt5.toFixed(2)} (min ${r.minRecallAt5})  ` +
        `命中: [${r.hitDocIds.join(', ')}]`,
    );
    if (!r.passed) {
      lines.push(`   期望: [${r.expectedDocIds.join(', ')}]`);
    }
  }
  lines.push('─'.repeat(84));
  lines.push(`通过 ${result.passedCount}/${result.results.length}（不达标 ${result.failedCount}）`);
  return lines.join('\n');
}

export const repoRoot = fileURLToPath(new URL('../', import.meta.url));
export const goldenPath = path.join(repoRoot, 'data/golden/golden.json');
export const splitsPath = path.join(repoRoot, 'data/golden/splits.json');

export function summarizeSplits(result: GoldenEvalResult) {
  const { sets } = JSON.parse(fs.readFileSync(splitsPath, 'utf8')) as { sets: Record<string, string[]> };
  const select = (name: string) => {
    const ids = new Set(sets[name]);
    return summarizeRetrieval(result.results.filter((row) => ids.has(row.id)));
  };
  return {
    overall: summarizeRetrieval(result.results),
    dev: select('golden-dev'),
    heldOut: select('golden-heldout'),
  };
}

export async function openEvaluationIndex(
  backend: string,
  dbPath?: string,
  loadModel = true,
  indexDir = process.env.INDEX_DIR ?? path.join(repoRoot, 'data/index'),
  model = (process.env.EMBEDDING_MODEL ?? 'multilingual-e5-small') as EmbedderModel,
) {
  if (backend !== 'sqlite' && backend !== 'lancedb') throw new Error(`不支持的 backend: ${backend}`);
  if (!Object.hasOwn(MODEL_REGISTRY, model)) throw new Error(`不支持的嵌入模型：${model}`);
  const modelInfo = MODEL_REGISTRY[model];
  const database = dbPath ?? path.join(indexDir, backend === 'sqlite' ? 'app.db' : 'lancedb');
  const tablePath = backend === 'lancedb' ? path.join(database, 'chunks.lance') : database;
  if (!fs.existsSync(tablePath)) throw new Error(`索引不存在：${tablePath}`);
  const manifestPath = path.join(indexDir, 'manifest.json');
  const manifest = readManifest(manifestPath);
  if (loadModel && (manifest.embeddingModel !== modelInfo.name || manifest.dim !== modelInfo.dim)) {
    throw new Error(`索引与 ${modelInfo.name} 不匹配：${manifestPath}`);
  }
  const store = backend === 'sqlite' ? new SqliteVectorStore(database)
    : new (await import('../packages/retrieval/src/lancedb')).LanceDBVectorStore(database, { dim: manifest.dim });
  const stats = await store.stats();
  if (!stats.count || stats.count !== manifest.chunks) {
    throw new Error(`索引与 manifest 条数不一致：${stats.count} / ${manifest.chunks}`);
  }
  const embedder = loadModel ? await createEmbedder({
    model, cacheDir: process.env.EMBEDDING_CACHE_DIR ?? path.join(indexDir, 'hf-cache'),
  }) : null;
  if (embedder && embedder.modelVersion !== manifest.modelVersion) throw new Error('嵌入库版本与索引不匹配');
  return {
    store, embedder, indexManifestHash: sha256OfFile(manifestPath),
    index: { backend, count: stats.count, model: manifest.embeddingModel, dim: manifest.dim },
  };
}

export function experimentCommit(): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

async function main(): Promise<void> {
  const [backend, ...args] = process.argv.slice(2);
  const modeFlags = ['--bm25', '--vector', '--hybrid', '--rerank', '--compare'];
  const flags = args.filter((arg) => modeFlags.includes(arg));
  if (args.includes('--json') && (args.includes('--out=json') || flags[0] === '--compare')) {
    throw new Error('比较模式请使用 --out=json；两种 JSON 输出开关不能同时使用');
  }
  if (!backend || flags.length > 1 || args.some((arg) => ![...modeFlags, '--json', '--out=json'].includes(arg) && !/^--(?:db-path|output)=.+/.test(arg))) {
    throw new Error('用法：tsx scripts/golden-eval.ts <lancedb|sqlite> [--bm25|--vector|--hybrid|--rerank|--compare] [--out=json] [--output=文件] [--db-path=目录]');
  }
  const modes: RetrievalMode[] = flags[0] === '--compare' ? ['bm25', 'vector', 'hybrid', 'hybrid+rerank']
    : [flags[0] === '--bm25' ? 'bm25' : flags[0] === '--vector' ? 'vector' : flags[0] === '--rerank' ? 'hybrid+rerank' : 'hybrid'];
  const wantsRerank = modes.includes('hybrid+rerank');
  const reranking = wantsRerank ? await import('../apps/server/src/rag/rerank') : null;
  const rerankEnabled = reranking?.rerankEnabled() ?? false;
  const reranker: Reranker | undefined = reranking && rerankEnabled ? async (query, hits) => {
    const result = (await reranking.rerankHits([{ query, hits }])).get(0);
    if (!result?.length || result.every((item) => item.score === 0 && !item.reason)) {
      throw new Error('重排不可用（服务失败、超时或余额不足）');
    }
    return result.map((item) => item.hit);
  } : undefined;
  // 单路检索只向存储层传一个排名列表，第一路权重不能为零。
  if (modes.length === 1 && (modes[0] === 'bm25' || modes[0] === 'vector')) {
    process.env.HYBRID_WEIGHTS = '1,1';
  }
  // 比较实验固定使用 T06 的等权与 e5 前缀设置。
  if (flags[0] === '--compare') {
    process.env.HYBRID_WEIGHTS = '1,1';
    process.env.EMBEDDING_PREFIX_MODE = 'auto';
  }
  const setup = !rerankEnabled && modes.length === 1 && wantsRerank ? null : await openEvaluationIndex(
    backend, args.find((arg) => arg.startsWith('--db-path='))?.slice(10),
    modes.some((mode) => mode !== 'bm25' && (mode !== 'hybrid+rerank' || rerankEnabled)),
  );
  const cases = loadGoldenCases(goldenPath);
  const json = args.includes('--out=json');
  const rows: Partial<Record<'bm25' | 'vector' | 'hybrid' | 'rerank', ReturnType<typeof summarizeSplits> & { cases: CaseResult[] } | null>> = {};
  const lines = [];
  for (const mode of modes) {
    const key = mode === 'hybrid+rerank' ? 'rerank' : mode;
    try {
      if (key === 'rerank' && !reranker) throw new Error('未配置 LLM 或重排已关闭');
      if (!setup) throw new Error('未初始化索引');
      const result = await runGoldenEval(setup.store, cases, 5, setup.embedder, mode, reranker);
      const summary = summarizeSplits(result);
      rows[key] = { ...summary, cases: result.results };
      const m = summary.overall;
      lines.push(`${mode}: ${m.passed}/${m.total} | Recall@5 ${m.meanRecallAt5} | MRR@10 ${m.mrrAt10} | nDCG@10 ${m.ndcgAt10} | ${m.meanRetrievalMs} ms`);
      if (!flags.length || args.includes('--json')) {
        if (args.includes('--json')) console.log(renderReport(result, { json: true }));
        else if (!json) lines.push(renderReport(result));
        if (result.failedCount) process.exitCode = 1;
      }
    } catch (error) {
      if (key !== 'rerank') throw error;
      rows[key] = null;
      lines.push(`${mode}: ${(error as Error).message}`);
    }
  }
  const report = {
    gitCommit: experimentCommit(), generatedAt: new Date().toISOString(),
    command: `pnpm exec tsx scripts/golden-eval.ts ${backend} ${args.filter((arg) => !arg.startsWith('--db-path=')).join(' ')}`.trim(),
    indexManifestHash: setup?.indexManifestHash ?? null, index: setup?.index ?? null,
    env: { node: process.version, platform: process.platform, hybridWeights: process.env.HYBRID_WEIGHTS ?? '1,1',
      embeddingPrefixMode: process.env.EMBEDDING_PREFIX_MODE ?? 'auto' },
    goldenHash: sha256OfFile(goldenPath), splitsHash: sha256OfFile(splitsPath), ...rows,
  };
  const output = args.find((arg) => arg.startsWith('--output='))?.slice(9);
  const serialized = JSON.stringify(report, null, 2);
  if (output) fs.writeFileSync(output, `${serialized}\n`);
  if (json) {
    console.error(lines.join('\n'));
    console.log(serialized);
  } else if (!args.includes('--json')) {
    console.log(lines.join('\n'));
  }
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('golden-eval 失败:', err);
    process.exitCode = 1;
  });
}
