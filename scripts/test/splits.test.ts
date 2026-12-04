import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * T24 划分校验：`data/golden/splits.json`
 * ① 四集合计数 28 / 10 / 16 / 8；
 * ② 两两无交集，且各自并集恰好等于源金标全集（不重不漏）；
 * ③ 分层覆盖：三个 docType、四个 category 在 dev 与 held-out/test 两侧都有样本；
 * ④ 口径与 T06 快照一致（topK=5、按 sourceDocId 去重）。
 */

const REPO = path.resolve(__dirname, '../..');
const GOLDEN = path.join(REPO, 'data/golden');

interface Splits {
  schemaVersion: string;
  rule: string;
  stratification: { golden: Record<string, number>; qa: Record<string, number> };
  counts: Record<string, number>;
  sets: Record<string, string[]>;
  protocol: { topK: number; dedupBy: string; heldOutPolicy: string; forbidden: string[] };
}

const splits = JSON.parse(fs.readFileSync(path.join(GOLDEN, 'splits.json'), 'utf-8')) as Splits;
const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, 'golden.json'), 'utf-8')) as {
  id: string;
  docTypes?: string[];
}[];
const qa = JSON.parse(fs.readFileSync(path.join(GOLDEN, 'qa.json'), 'utf-8')) as {
  items: { id: string; category: string }[];
};

const SET_NAMES = ['golden-dev', 'golden-heldout', 'qa-dev', 'qa-test'] as const;
const set = (n: string): string[] => splits.sets[n] ?? [];
const overlap = (a: string[], b: string[]): string[] => a.filter((x) => b.includes(x));

describe('T24·splits.json 结构', () => {
  it('四个集合齐全且计数为 28/10/16/8', () => {
    for (const n of SET_NAMES) expect(Array.isArray(splits.sets[n])).toBe(true);
    expect(set('golden-dev')).toHaveLength(28);
    expect(set('golden-heldout')).toHaveLength(10);
    expect(set('qa-dev')).toHaveLength(16);
    expect(set('qa-test')).toHaveLength(8);
    expect(splits.counts).toEqual({
      'golden-dev': 28,
      'golden-heldout': 10,
      'qa-dev': 16,
      'qa-test': 8,
    });
  });

  it('每个集合内 id 唯一且有序', () => {
    for (const n of SET_NAMES) {
      const ids = set(n);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual([...ids].sort());
    }
  });
});

describe('T24·四集合两两无交集', () => {
  it('任意两个集合的交集为空（验收①）', () => {
    for (let i = 0; i < SET_NAMES.length; i++) {
      for (let j = i + 1; j < SET_NAMES.length; j++) {
        const dup = overlap(set(SET_NAMES[i]), set(SET_NAMES[j]));
        expect({ pair: `${SET_NAMES[i]}×${SET_NAMES[j]}`, dup }).toEqual({
          pair: `${SET_NAMES[i]}×${SET_NAMES[j]}`,
          dup: [],
        });
      }
    }
  });

  it('golden 两集合的并集 = 38 条金标全集（不重不漏）', () => {
    const union = [...set('golden-dev'), ...set('golden-heldout')].sort();
    expect(union).toEqual(golden.map((c) => c.id).sort());
    expect(union).toHaveLength(38);
  });

  it('qa 两集合的并集 = 24 条金标全集（不重不漏）', () => {
    const union = [...set('qa-dev'), ...set('qa-test')].sort();
    expect(union).toEqual(qa.items.map((i) => i.id).sort());
    expect(union).toHaveLength(24);
  });
});

describe('T24·分层覆盖', () => {
  it('三个 docType 在 dev 与 held-out 两侧都有样本', () => {
    const typeOf = new Map(golden.map((c) => [c.id, c.docTypes?.[0] ?? 'unknown']));
    const types = ['knowledge', 'standard', 'literature'];
    for (const t of types) {
      const inDev = set('golden-dev').some((id) => typeOf.get(id) === t);
      const inHeld = set('golden-heldout').some((id) => typeOf.get(id) === t);
      expect({ type: t, inDev, inHeld }).toEqual({ type: t, inDev: true, inHeld: true });
    }
  });

  it('四个 category 在 dev 与 test 两侧都有样本', () => {
    const catOf = new Map(qa.items.map((i) => [i.id, i.category]));
    for (const c of ['positive', 'out_of_domain', 'no_coverage', 'need_info']) {
      const inDev = set('qa-dev').some((id) => catOf.get(id) === c);
      const inTest = set('qa-test').some((id) => catOf.get(id) === c);
      expect({ cat: c, inDev, inTest }).toEqual({ cat: c, inDev: true, inTest: true });
    }
  });

  it('分层计数与实际金标文件一致', () => {
    const goldCount: Record<string, number> = {};
    for (const c of golden) {
      const t = c.docTypes?.[0] ?? 'unknown';
      goldCount[t] = (goldCount[t] ?? 0) + 1;
    }
    expect(splits.stratification.golden).toEqual(goldCount);

    const qaCount: Record<string, number> = {};
    for (const i of qa.items) qaCount[i.category] = (qaCount[i.category] ?? 0) + 1;
    expect(splits.stratification.qa).toEqual(qaCount);
  });
});

describe('T24·口径与文档', () => {
  it('与 T06 快照口径一致：topK=5、按 sourceDocId 去重', () => {
    expect(splits.protocol.topK).toBe(5);
    expect(splits.protocol.dedupBy).toBe('sourceDocId');
  });

  it('显式声明 held-out 只报告不调参，并禁止「38/38 = 100%」', () => {
    expect(splits.protocol.heldOutPolicy).toContain('不调参');
    expect(splits.protocol.forbidden).toContain('38/38 = 100%');
  });

  it('划分文档与评审记录存在，且写明关键约定', () => {
    const dir = path.join(REPO, 'docs/data');
    const splitDoc = fs.readFileSync(path.join(dir, '评测集划分.md'), 'utf-8');
    const reviewDoc = fs.readFileSync(path.join(dir, 'qa金标评审记录.md'), 'utf-8');
    expect(splitDoc).toContain('dev 28');
    expect(splitDoc).toContain('held-out 10');
    expect(splitDoc).toContain('不训练模型');
    expect(reviewDoc).toContain('改前');
    expect(reviewDoc).toContain('改后');
  });
});
