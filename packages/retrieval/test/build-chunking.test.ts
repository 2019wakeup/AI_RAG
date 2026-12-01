import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from '../src/build';
import type { EmbedderLike } from '../src/build';
import { SqliteVectorStore } from '../src/sqlite';

/**
 * literature-full 切块对**换行符**的鲁棒性。
 *
 * 背景：`packParagraphs` 用 `/\n{2,}/` 分段。若语料是 CRLF（Windows 默认检出），
 * `\r\n\r\n` 不匹配该正则，整篇会退化成单段落、只能按 600 字硬切——
 * 块数比 LF 少 30%~50%，同一份语料在不同平台切出的索引不一致。
 * 这里用「同一内容 CRLF vs LF 切出的块数必须相等」把该行为钉死。
 */

const FAKE_EMBEDDER: EmbedderLike = {
  dim: 2,
  modelName: 'fake',
  modelVersion: 'v0',
  embed: async (texts: string[]) => texts.map(() => [0, 0]),
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 4 段各 300 字：LF 下按 500 字目标每段一块（4 块）；CRLF 未归一时会退化成 2 块（600 硬切） */
const PARAS = ['甲', '乙', '丙', '丁'].map((ch) => `${ch}${'混'.repeat(299)}`);
const BODY_LF = PARAS.join('\n\n');
const BODY_CRLF = PARAS.join('\r\n\r\n');

function makeCorpus(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'litfull-eol-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'literature-full'), { recursive: true });
  writeFileSync(join(dir, 'literature-full/litfull-test.md'), `## 试验方法\n\n${body}\n`, 'utf8');
  return dir;
}

async function buildTotal(corpusDir: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'litfull-idx-'));
  dirs.push(dir);
  const store = new SqliteVectorStore(join(dir, 'index.db'));
  try {
    const r = await buildIndex({
      corpusDir,
      store,
      embedder: FAKE_EMBEDDER,
      rebuild: true,
      manifestPath: join(dir, 'manifest.json'),
      pipelineRev: 'eoltest',
    });
    return r.total;
  } finally {
    store.close();
  }
}

describe('build.ts · literature-full 换行归一', () => {
  it('CRLF 语料与 LF 语料切出相同块数（均为 4 块）', async () => {
    const lf = await buildTotal(makeCorpus(BODY_LF));
    const crlf = await buildTotal(makeCorpus(BODY_CRLF));
    expect(lf).toBe(4);
    expect(crlf).toBe(lf);
  });

  it('CRLF 不会让整篇退化成按 600 字硬切（块长不含 600 的整段切分）', async () => {
    // 若未归一：1200 字单段落 → 2 块各 600 字；归一后 → 4 块各约 300 字
    const crlf = await buildTotal(makeCorpus(BODY_CRLF));
    expect(crlf).toBeGreaterThan(2);
  });
});
