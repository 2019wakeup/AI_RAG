import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildIndex, SqliteVectorStore } from '@ai-rag/retrieval';
import { QaResponseSchema, validateCitationNumbering } from '@ai-rag/contracts';
import type { QaResponse } from '@ai-rag/contracts';
import { createApp } from '../src/app';
import { isOutOfDomain } from '../src/qa/index';
import type { LlmCall } from '../src/llm/client';
import { initRelationDb } from '../src/relation/db';
import type { RelationDb } from '../src/relation/db';

/**
 * T19 拒答/追问接入流水线：真实索引（fixtures 语料临时重建）+ 真实 `decideRefusal()` / `collectNeedInfo()`。
 * 验收口径：①域外 → out_of_domain；②选型缺槽 → 追问而非硬拒；③空库 → no_hit 且 HTTP 200；④端到端 4 例。
 * 接缝边界：本文件只断言**编排行为**，判据本身由 T17/T18 的单测守着（不改 refusal.ts / clarify.ts）。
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
  relationDb = initRelationDb(join(dir, 'relation.db'));
}, 60000);

afterAll(() => {
  store.close();
  relationDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeApp(opts: { store?: SqliteVectorStore; llm?: LlmCall } = {}) {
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
  opts: { store?: SqliteVectorStore; llm?: LlmCall } = {},
): Promise<QaResponse> {
  const res = await makeApp(opts).request('/api/v1/qa', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
  });
  expect(res.status).toBe(200);
  return QaResponseSchema.parse(await res.json());
}

describe('T19 端到端 4 例（验收④：2 拒 / 1 追问 / 1 正常）', () => {
  it('①「今天天气怎么样」→ refused + out_of_domain（零命中也不被 no_hit 掩盖）', async () => {
    const res = await ask('今天天气怎么样');
    expect(res.refused).toBe(true);
    expect(res.refusalReason).toBe('out_of_domain');
    expect(res.answer).toBe('');
    expect(res.citations).toEqual([]);
    expect(res.needInfo).toEqual([]); // 域外不追问
    expect(res.trace?.hitCount).toBe(0);
    expect(res.trace?.llmUsed).toBe(false); // 拒答不进生成
  });

  it('②「该用什么沥青」→ 追问而非硬拒：refused=false 且 needInfo ≥ 2 条中文提示', async () => {
    const res = await ask('该用什么沥青');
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
      const res = await ask(q);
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

  it('流式同口径：域外时只有 meta + done，无 delta，done.refused=true', async () => {
    const res = await makeApp().request('/api/v1/qa/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '今天天气怎么样' }),
    });
    expect(res.status).toBe(200);
    const frames = (await res.text()).split(/\r?\n\r?\n/).filter((b) => b.trim());
    const events = frames.map((b) => /^event: (.+)$/m.exec(b)?.[1]?.trim());
    expect(events).toEqual(['meta', 'done']);
    const body = QaResponseSchema.parse(JSON.parse(/data: ([\s\S]*)/.exec(frames.at(-1) ?? '')?.[1] ?? 'null'));
    expect(body.refused).toBe(true);
    expect(body.refusalReason).toBe('out_of_domain');
    expect(body.answer).toBe('');
  });

  it('isOutOfDomain：无领域词但检索有命中不算域外（避免误拒「软化点」这类省略主语的问句）', () => {
    expect(isOutOfDomain('今天天气怎么样', 0)).toBe(true);
    expect(isOutOfDomain('今天天气怎么样', 3)).toBe(false);
    expect(isOutOfDomain('软化点', 2)).toBe(false);
    expect(isOutOfDomain('SBS 改性沥青', 0)).toBe(false); // 有领域词 → 交给 no_hit 判据
  });
});
