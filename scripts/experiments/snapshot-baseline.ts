import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbedder } from '../../packages/embedding/src/index';
import { LanceDBVectorStore } from '../../packages/retrieval/src/lancedb';
import { evaluateIndexCheck, readManifest, sha256OfFile } from '../build-index';
import { loadGoldenCases, runGoldenEval, type GoldenEvalResult } from '../golden-eval';

const root = fileURLToPath(new URL('../../', import.meta.url));
const model = 'multilingual-e5-small';
const backend = 'lancedb';
const topK = 5;
const snapshotCommand = 'pnpm exec tsx scripts/experiments/snapshot-baseline.ts';
const workspaceListCommand = 'pnpm -r list --depth=-1 --json';
const workspaceTestCommand = 'pnpm run test --reporter=json';
const scriptsTestCommand = 'pnpm exec vitest run --root scripts --reporter=json';

function run(command: string, cwd = root): string {
  // 命令为固定字符串，使用系统 shell 兼容 Windows 上的 pnpm.cmd。
  const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} 执行失败（${result.status ?? result.signal}，${path.relative(root, cwd) || '.'}）\n${result.stderr}\n${result.stdout.slice(-2000)}`);
  }
  return result.stdout;
}

interface VitestReport {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
}

function runTests() {
  const projects = JSON.parse(run(workspaceListCommand)) as Array<{ path: string }>;
  const testDirs = projects.map((project) => path.resolve(project.path)).filter((dir) => {
    if (dir === path.resolve(root)) return false;
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { scripts?: { test?: string } };
    return Boolean(manifest.scripts?.test);
  });
  const counts = { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0 };
  for (const [cwd, command] of [...testDirs.map((dir) => [dir, workspaceTestCommand]), [root, scriptsTestCommand]]) {
    console.log(`测试 ${path.relative(root, cwd) || 'scripts'}`);
    const reportLine = run(command, cwd).split(/\r?\n/).find((line) => line.startsWith('{"numTotalTestSuites":'));
    if (!reportLine) throw new Error(`${cwd} 未生成 Vitest JSON 报告`);
    const report = JSON.parse(reportLine) as VitestReport;
    assert.equal(report.numTotalTests,
      report.numPassedTests + report.numFailedTests + report.numPendingTests + report.numTodoTests,
      'Vitest 报告的测试计数不一致');
    counts.total += report.numTotalTests;
    counts.passed += report.numPassedTests;
    counts.failed += report.numFailedTests;
    counts.skipped += report.numPendingTests;
    counts.todo += report.numTodoTests;
  }
  return counts;
}

function summarize({ results, passedCount, failedCount }: GoldenEvalResult) {
  // 沿用审计口径，对 golden-eval 输出的两位小数逐题 recall 求宏平均。
  const meanRecallAt5 = results.reduce((sum, row) => sum + row.recallAt5, 0) / results.length;
  return {
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    meanRecallAt5: Number(meanRecallAt5.toFixed(4)),
    failedCases: results.filter((row) => !row.passed).map((row) => row.id),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.length === 1 && args[0] === '--check';
  if (args.length && !check) throw new Error(`用法：${snapshotCommand} [--check]`);

  // 固定两档检索与 CI 默认测试口径，避免继承终端里的实验参数。
  process.env.HYBRID_WEIGHTS = '1,1';
  process.env.EMBEDDING_PREFIX_MODE = 'auto';
  process.env.LLM_OFF = '1';
  process.env.CI = 'true';
  delete process.env.LANCEDB_TEST;

  const gitCommit = run('git rev-parse --verify HEAD').trim();
  const destination = path.join(root, 'docs/experiments', `baseline-${gitCommit.slice(0, 7)}.json`);
  const previous = check ? JSON.parse(readFileSync(destination, 'utf8')) : undefined;
  const indexDir = path.join(root, 'data/index');
  const manifestPath = path.join(indexDir, 'manifest.json');
  const dbPath = path.join(indexDir, backend);
  const manifest = readManifest(manifestPath);
  const indexManifestHash = sha256OfFile(manifestPath);
  if (!existsSync(path.join(dbPath, 'chunks.lance'))) throw new Error(`LanceDB 索引不存在：${dbPath}`);
  const store = new LanceDBVectorStore(dbPath, { dim: manifest.dim });
  const storeCount = (await store.stats()).count;
  const indexCheck = evaluateIndexCheck({ backend, dbPath, storeCount, manifest, model });
  if (!indexCheck.ok) throw new Error(indexCheck.problems.join('\n'));

  const cases = loadGoldenCases(path.join(root, 'data/golden/golden.json'));
  if (!cases.length) throw new Error('检索金标准为空');
  const pnpm = run('pnpm --version').trim();
  const tests = runTests();
  console.log(`测试通过 ${tests.passed} 项，跳过 ${tests.skipped} 项`);

  console.log(`评测 ${cases.length} 条金标准（BM25 / 混合）`);
  const bm25 = summarize(await runGoldenEval(store, cases, topK));
  const embedder = await createEmbedder({ model, cacheDir: path.join(indexDir, 'hf-cache') });
  assert.equal(embedder.modelName, manifest.embeddingModel);
  assert.equal(embedder.modelVersion, manifest.modelVersion);
  let embeddedQueries = 0;
  const hybrid = summarize(await runGoldenEval(store, cases, topK, {
    async embed(texts, options) {
      const vectors = await embedder.embed(texts, options);
      embeddedQueries += vectors.length;
      return vectors;
    },
  }));
  assert.equal(embeddedQueries, cases.length, '部分混合检索缺少查询向量，快照无效');
  assert.equal(sha256OfFile(manifestPath), indexManifestHash, '评测期间索引 manifest 已变化，请重新运行');

  const snapshot = {
    gitCommit,
    indexManifestHash,
    env: {
      node: process.version,
      pnpm,
      os: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? 'unknown',
      logicalCpus: cpus().length,
      retrievalBackend: backend,
      indexChunks: storeCount,
      embeddingModel: manifest.embeddingModel,
      embeddingModelVersion: manifest.modelVersion,
      embeddingDimension: manifest.dim,
      embeddingPrefixMode: process.env.EMBEDDING_PREFIX_MODE,
      hybridWeights: process.env.HYBRID_WEIGHTS,
      llmOff: true,
    },
    commands: {
      snapshot: snapshotCommand,
      verify: `${snapshotCommand} --check`,
      listWorkspacePackages: workspaceListCommand,
      testEachWorkspacePackage: workspaceTestCommand,
      testScripts: scriptsTestCommand,
    },
    metrics: { tests, retrieval: { topK, bm25, hybrid } },
  };

  if (check) {
    const { generatedAt, ...saved } = previous as typeof snapshot & { generatedAt: string };
    assert.ok(Number.isFinite(Date.parse(generatedAt)), '已有快照缺少有效时间戳');
    assert.deepStrictEqual(snapshot, saved, '两次快照除了时间戳还有差异');
    console.log(`复跑校验通过：${path.relative(root, destination)}（忽略 generatedAt）`);
    return;
  }

  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ ...snapshot, generatedAt: new Date().toISOString() }, null, 2)}\n`);
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
  console.log(`已生成 ${path.relative(root, destination)}`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((error: unknown) => {
    console.error('基线快照失败', error);
    process.exitCode = 1;
  });
}
