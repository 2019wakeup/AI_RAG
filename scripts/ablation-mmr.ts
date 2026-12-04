import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SceneInputSchema } from '../packages/contracts/src/index';
import { recommend, type RecommendDeps } from '../apps/server/src/orchestrator';
import { initRelationDb } from '../apps/server/src/relation/db';
import { seedFromCorpus } from '../apps/server/src/relation/seed';
import { sha256OfFile } from './build-index';
import { delta, printDeltas, writeAblation } from './experiments/ablation-report';
import { openEvaluationIndex, repoRoot } from './golden-eval';

const corpus = join(repoRoot, 'data/corpus');
const fixturePath = join(corpus, 'cases/cases.json');

async function measure(mode: 'off' | 'on', deps: RecommendDeps) {
  process.env.MMR = mode;
  const fixtures = JSON.parse(readFileSync(fixturePath, 'utf8')) as Array<{ id: string; scene: unknown }>;
  const cases = [];
  for (const fixture of fixtures) {
    const report = await recommend(SceneInputSchema.parse(fixture.scene), deps);
    const evidence = new Map(report.evidence.map((row) => [row.chunkId, row]));
    const ids = report.candidates.flatMap((row) => row.evidenceIds);
    const uniqueChunks = [...new Set(ids)];
    const uniqueDocIds = [...new Set(uniqueChunks.map((id) => evidence.get(id)!.provenance.sourceDocId))];
    const candidatesWithLiteratureOrStandard = report.candidates.filter((candidate) =>
      candidate.evidenceIds.some((id) => ['literature', 'literature-full', 'standard'].includes(evidence.get(id)!.docType)),
    ).length;
    cases.push({
      id: fixture.id, slots: ids.length, uniqueChunks: uniqueChunks.length, uniqueDocIds,
      candidates: report.candidates.length, candidatesWithLiteratureOrStandard,
    });
  }
  return {
    cases,
    slots: cases.reduce((total, item) => total + item.slots, 0),
    uniqueChunks: cases.reduce((total, item) => total + item.uniqueChunks, 0),
    uniqueDocs: cases.reduce((total, item) => total + item.uniqueDocIds.length, 0),
    candidates: cases.reduce((total, item) => total + item.candidates, 0),
    candidatesWithLiteratureOrStandard: cases.reduce((total, item) => total + item.candidatesWithLiteratureOrStandard, 0),
  };
}

async function main() {
  process.env.LLM_OFF = '1';
  process.env.HYBRID_WEIGHTS = '1,1';
  process.env.EMBEDDING_PREFIX_MODE = 'auto';
  process.env.MMR_LAMBDA = '0.7';
  process.env.MMR_POOL = '6';
  delete process.env.MODULE_A_ENDPOINT;
  delete process.env.MODULE_C_ENDPOINT;
  const output = process.argv.find((arg) => arg.startsWith('--out='))?.slice(6);
  const index = await openEvaluationIndex('lancedb', undefined, true, undefined, 'multilingual-e5-small');
  const temp = mkdtempSync(join(tmpdir(), 'ai-rag-mmr-'));
  try {
    const dbPath = join(temp, 'relation.db');
    await seedFromCorpus(corpus, dbPath);
    const relationDb = initRelationDb(dbPath);
    try {
      const deps = { store: index.store, embedder: index.embedder, relationDb };
      const off = await measure('off', deps);
      const on = await measure('on', deps);
      const changes = {
        slots: delta(off.slots, on.slots),
        uniqueChunks: delta(off.uniqueChunks, on.uniqueChunks),
        uniqueDocs: delta(off.uniqueDocs, on.uniqueDocs),
        candidatesWithLiteratureOrStandard: delta(off.candidatesWithLiteratureOrStandard, on.candidatesWithLiteratureOrStandard),
      };
      const conclusion = changes.uniqueChunks.change < 0 || changes.candidatesWithLiteratureOrStandard.change < 0
        ? '开启 MMR 损失证据多样性或文献/规范覆盖，保留默认关闭。'
        : '本轮未观察到上述覆盖退化，结论限于这五个推荐案例。';
      printDeltas(changes);
      console.log(conclusion);
      writeAblation(output, 'mmr', {
        command: 'pnpm exec tsx scripts/ablation-mmr.ts --out=<报告文件>',
        config: { llm: false, lambda: 0.7, pool: 6 }, index: index.index,
        indexManifestHash: index.indexManifestHash, casesHash: sha256OfFile(fixturePath),
        baseline: off, variant: on, delta: changes, conclusion,
      });
    } finally {
      relationDb.close();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('MMR 消融失败：', error);
  process.exitCode = 1;
});
