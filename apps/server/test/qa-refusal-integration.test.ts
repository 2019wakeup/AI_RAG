import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildIndex, SqliteVectorStore } from '@ai-rag/retrieval';
import type { VectorStore } from '@ai-rag/retrieval';
import { QaResponseSchema, validateCitationNumbering } from '@ai-rag/contracts';
import type { QaResponse, SearchHit } from '@ai-rag/contracts';
import { createApp } from '../src/app';
import { isOutOfDomain } from '../src/qa/index';
import type { LlmCall } from '../src/llm/client';
import { initRelationDb } from '../src/relation/db';
import type { RelationDb } from '../src/relation/db';

/**
 * T19 拒答/追问接入：真实索引（fixtures 临时重建）+ 真实 `decideRefusal()` / `collectNeedInfo()`。
 * 口径：①域外 → out_of_domain；②选型缺槽 → 追问；③空库 → no_hit + HTTP 200；④端到端；
 * ⑤ 物理隔离（不改 refusal.ts / clarify.ts）。
 *
 * 域外用例必须在**满载检索**下跑：真实 11,014 块索引对任何问句都返满 `qa.topK=8`，
 * 31 块 fixtures 召回稀疏（「今天天气怎么样」0 条），只测 0 命中会让域外分支假绿——
 * 上一版「不含领域词 且 零命中」在真实索引上永不成立。`highRecall` 用真实命中池补足到 topK。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures/qa-corpus');

const fakeEmbedder = {
  dim: 2,
  modelName: 'fake',
  modelVersion: 'v0',
  embed: async (texts: string[]) => texts.map(() => [0, 0]),
};

let dir: string;
let relationDb: RelationDb;
let store: SqliteVectorStore;
/** 满载检索视图（等价真实索引：任意问句都返满 topK 条） */
let highRecall: VectorStore;

/** 用真实命中池补足到 topK（补进来的都是索引里的真实 chunk，不是伪造文本）；问答链路只用 search */
function paddedStore(base: VectorStore, pool: SearchHit[]): VectorStore {
  return {
    search: async (q) => {
      const real = await base.search(q);
      const seen = new Set(real.map((h) => h.chunkId));
      const fill = pool
        .filter((h) => !seen.has(h.chunkId))
        .slice(0, Math.max(0, q.topK - real.length))
        .map((h, i) => ({ ...h, score: 0.001 * (i + 1) }));
      return [...real, ...fill].slice(0, q.topK);
    },
  } as VectorStore;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qa-t19-'));
  store = new SqliteVectorStore(join(dir, 'index.db'));
  await buildIndex({
    corpusDir: FIXTURES,
    store,
    embedder: fakeEmbedder,
    rebuild: true,
    manifestPath: join(dir, 'manifest.json'),
    pipelineRev: 't19',
  });
  const pool = await store.search({ text: '沥青 混合料 路面 养护 级配', topK: 40 });
  highRecall = paddedStore(store, pool);
  relationDb = initRelationDb(join(dir, 'relation.db'));
}, 60000);

afterAll(() => {
  store.close();
  relationDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeApp(opts: { store?: VectorStore; llm?: LlmCall } = {}) {
  return createApp({
    store: opts.store ?? store,
    embedder: null, // 纯 BM25：要确定性
    relationDb,
    backend: 'sqlite',
    corpusDir: FIXTURES,
    manifestPath: join(dir, 'manifest.json'),
    ...(opts.llm ? { llmCall: opts.llm } : {}),
  });
}

async function ask(
  question: string,
  opts: { store?: VectorStore; llm?: LlmCall } = {},
): Promise<QaResponse> {
  const res = await makeApp(opts).request('/api/v1/qa', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
  });
  expect(res.status).toBe(200);
  return QaResponseSchema.parse(await res.json());
}

describe('T19 端到端（验收①：域外必须在满载检索下拒答）', () => {
  it('①「今天天气怎么样」「该买什么型号的手机」→ out_of_domain（索引里有 8 条命中也要拒）', async () => {
    for (const q of ['今天天气怎么样', '该买什么型号的手机']) {
      const res = await ask(q, { store: highRecall });
      expect(res.refused, q).toBe(true);
      expect(res.refusalReason, q).toBe('out_of_domain');
      expect(res.answer, q).toBe('');
      expect(res.needInfo, q).toEqual([]); // 域外不追问
      // 关键：命中数为 8 也照拒——上一版把它当必要条件，在真实索引上永不成立（用例必失败）
      expect(res.trace?.hitCount, q).toBe(8);
      expect(res.trace?.llmUsed, q).toBe(false); // 拒答不进生成
    }
  });

  it('②「该用什么沥青」→ 追问而非硬拒：refused=false 且 needInfo ≥ 2 条中文提示', async () => {
    const res = await ask('该用什么沥青', { store: highRecall });
    expect(res.refused).toBe(false);
    expect(res.refusalReason).toBeUndefined();
    expect(res.needInfo.length).toBeGreaterThanOrEqual(2);
    for (const hint of res.needInfo) expect(hint).toMatch(/^请补充.+$/);
    // 追问路径不跑拒答判据，因此不输出 confidence（不伪造未发生的判定）
    expect(res.trace?.refusalConfidence).toBeUndefined();
  });

  it('③ 空库 → refused + no_hit，HTTP 仍 200', async () => {
    const empty = new SqliteVectorStore(':memory:');
    try {
      const res = await ask('SBS 改性沥青软化点要求', { store: empty });
      expect(res.refused).toBe(true);
      expect(res.refusalReason).toBe('no_hit');
      expect(res.answer).toBe('');
      expect(res.citations).toEqual([]);
      expect(res.status).toBe('degraded');
    } finally {
      empty.close();
    }
  });

  it('④ 正常域内问句 → 不拒答、有答案、角标全落在 citations 内', async () => {
    const res = await ask('SBS 改性沥青软化点要求');
    expect(res.refused).toBe(false);
    expect(res.refusalReason).toBeUndefined();
    expect(res.answer.length).toBeGreaterThan(0);
    expect(res.citations.length).toBeGreaterThanOrEqual(3);
    expect(validateCitationNumbering(res.citations)).toEqual({ ok: true, errors: [] });
    const valid = new Set(res.citations.map((c) => c.n));
    for (const m of res.answer.matchAll(/\[(\d+)\]/g)) expect(valid.has(Number(m[1]))).toBe(true);
    expect(res.trace?.refusalConfidence).toBeDefined();
  });

  // A review 点名「A 方案的唯一风险点」：扩词表后不能误拒省略主语的领域问句（8 条命中下必须作答）
  it('⑤ 属性词问句「软化点要求是多少」「车辙试验怎么做」→ 不拒答（词表覆盖属性词）', async () => {
    for (const q of ['软化点要求是多少', '车辙试验怎么做']) {
      const res = await ask(q, { store: highRecall });
      expect(res.refused, q).toBe(false);
      expect(res.refusalReason, q).toBeUndefined();
      expect(res.answer.length, q).toBeGreaterThan(0);
    }
  });
});

describe('T19 生成后补裁与口径一致性', () => {
  it('LLM 明确证据不足 → insufficient_evidence，答案作废、citations 保留', async () => {
    const llm: LlmCall = async () => JSON.stringify({ answer: '', insufficient: true });
    const res = await ask('SBS 改性沥青软化点要求', { llm });
    expect(res.refused).toBe(true);
    expect(res.refusalReason).toBe('insufficient_evidence');
    expect(res.trace?.llmUsed).toBe(true); // 生成确实跑过
    expect(res.answer).toBe('');
    expect(res.citations.length).toBeGreaterThanOrEqual(3); // 拒答仍保留检索证据
    expect(res.trace?.refusalConfidence).toBe('high');
  });

  it('拒答时 answer 恒空 + 契约通过（含 refusalReason）；追问时不带 refusalReason', async () => {
    for (const q of ['今天天气怎么样', '该用什么沥青']) {
      const res = await ask(q, { store: highRecall });
      expect(QaResponseSchema.safeParse(res).success).toBe(true);
      if (res.refused) {
        expect(res.answer).toBe('');
        expect(res.refusalReason).toBeDefined();
      } else {
        expect(res.refusalReason).toBeUndefined();
        expect(res.needInfo.length).toBeGreaterThan(0);
      }
    }
  });

  it('流式同口径：域外时不发 delta，done.refused=true（citation 帧仍与 done.citations 对齐）', async () => {
    const res = await makeApp({ store: highRecall }).request('/api/v1/qa/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '今天天气怎么样' }),
    });
    expect(res.status).toBe(200);
    const frames = (await res.text()).split(/\r?\n\r?\n/).filter((b) => b.trim());
    const events = frames.map((b) => /^event: (.+)$/m.exec(b)?.[1]?.trim());
    expect(events[0]).toBe('meta');
    expect(events.at(-1)).toBe('done');
    expect(events).not.toContain('delta'); // 拒答不进生成 → 无增量帧
    const body = QaResponseSchema.parse(JSON.parse(/data: ([\s\S]*)/.exec(frames.at(-1) ?? '')?.[1] ?? 'null'));
    expect(body.refused).toBe(true);
    expect(body.refusalReason).toBe('out_of_domain');
    expect(body.answer).toBe('');
    expect(body.trace?.hitCount).toBe(8); // 满载检索下同样是拒答
    // 拒答仍保留检索证据，citation 帧数必须等于 done.citations 条数（T10 定下的不变量）
    expect(events.filter((e) => e === 'citation')).toHaveLength(body.citations.length);
  });

  it('isOutOfDomain：只看领域信号词，与命中数无关（不再漏放满载检索下的域外问句）', () => {
    // 域外：不含任何领域主词/属性词
    expect(isOutOfDomain('今天天气怎么样')).toBe(true);
    expect(isOutOfDomain('该买什么型号的手机')).toBe(true);
    // 域内：主词
    expect(isOutOfDomain('SBS 改性沥青')).toBe(false);
    expect(isOutOfDomain('OGFC 排水路面')).toBe(false);
    // 域内：省略主语的属性词问句（扩词表要守住的部分）
    expect(isOutOfDomain('软化点要求是多少')).toBe(false);
    expect(isOutOfDomain('车辙试验怎么做')).toBe(false);
    expect(isOutOfDomain('马歇尔稳定度 空隙率 油石比')).toBe(false);
  });
});
