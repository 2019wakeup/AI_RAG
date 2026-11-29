import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * T16 数据卡校验：`data/corpus/datacard.json` 必须
 * ① 可被脚本解析（验收④）；
 * ② 内部自洽（文档/块数求和、划分加和）；
 * ③ 与真实语料、剔除规则交叉一致（防止数据卡悄悄漂移）。
 */

const CORPUS = path.resolve(__dirname, '../../data/corpus');
const RULES = path.join(CORPUS, 'cleaning-rules.json');

interface DocTypeRow {
  docType: string;
  documents: number;
  chunks: number;
  original: boolean;
  traceability: string;
}

interface DataCard {
  schemaVersion: string;
  name: string;
  version: string;
  maintainer: string;
  timeSpan: { from: number; to: number; coverage: { withYear: number; total: number } };
  domain: { name: string; inScope: string[]; outOfScope: string[]; boundaryRule: string };
  license: { code: string; corpus: string; noticeFile: string };
  size: {
    documents: number;
    chunks: number;
    byDocType: DocTypeRow[];
    sourceClasses: { original: string[]; derived: string[]; metadataOnly: string[] };
  };
  cleaning: {
    rulesFile: string;
    rulesVersion: number;
    minChunkChars: number;
    tables: { before: number; after: number; removed: number; ruleKey: string };
    fullTexts: { before: number; after: number; removed: number; ruleKey: string };
  };
  domainPurity: {
    contentResiduals: { tables: number; fullTexts: number; total: number };
    metadataResiduals: { docType: string; count: number; goldenBlocked: string[]; note: string };
  };
  splits: {
    retrieval: { total: number; dev: number; heldOut: number; heldOutPolicy: string };
    qa: { total: number; dev: number; test: number; positive: number; negative: number };
    e2e: { cases: number };
    overlap: string;
  };
  knownBiases: string[];
  reproduction: { validate: string; rebuild: string };
  docs: Record<string, string>;
  updatedAt: string;
}

const card = JSON.parse(fs.readFileSync(path.join(CORPUS, 'datacard.json'), 'utf-8')) as DataCard;
const rules = JSON.parse(fs.readFileSync(RULES, 'utf-8')) as {
  version: number;
  minChunkChars: number;
  excludedDocs: unknown[];
  excludedFullTexts: unknown[];
};

const readJsonArray = (rel: string): unknown[] =>
  JSON.parse(fs.readFileSync(path.join(CORPUS, rel), 'utf-8')) as unknown[];
// 表格的「行数」与「文档数（docId）」是两种口径：清洗记录说的是行数
const tableRows = readJsonArray('tables/tables.json').length;
const countMd = (rel: string): number =>
  fs.readdirSync(path.join(CORPUS, rel)).filter((f) => f.endsWith('.md')).length;

describe('T16·数据卡结构', () => {
  it('可被解析且必填段齐全', () => {
    expect(card.schemaVersion).toBe('1');
    expect(card.name).toBeTruthy();
    expect(card.version).toBeTruthy();
    expect(card.domain.name).toBe('沥青路面养护材料');
    expect(card.domain.inScope.length).toBeGreaterThan(0);
    expect(card.domain.outOfScope.length).toBeGreaterThan(0);
    expect(card.license.code).toBe('MIT');
    expect(card.knownBiases.length).toBeGreaterThan(0);
    expect(card.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('6 类语料齐全，且文档数/块数求和自洽', () => {
    expect(card.size.byDocType).toHaveLength(6);
    expect(new Set(card.size.byDocType.map((r) => r.docType)).size).toBe(6);
    const docs = card.size.byDocType.reduce((a, r) => a + r.documents, 0);
    const chunks = card.size.byDocType.reduce((a, r) => a + r.chunks, 0);
    expect(docs).toBe(card.size.documents);
    expect(chunks).toBe(card.size.chunks);
    expect(card.size.documents).toBe(365);
    expect(card.size.chunks).toBe(6798);
  });

  it('原文 / 二次加工 / 仅题录三类归属齐全且不重叠', () => {
    const { original, derived, metadataOnly } = card.size.sourceClasses;
    const all = [...original, ...derived, ...metadataOnly];
    expect(new Set(all).size).toBe(6);
    for (const t of original) {
      expect(card.size.byDocType.find((r) => r.docType === t)?.original).toBe(true);
    }
    for (const t of derived) {
      expect(card.size.byDocType.find((r) => r.docType === t)?.original).toBe(false);
    }
  });
});

describe('T16·数据卡与语料/规则交叉一致', () => {
  const actual: Record<string, number> = {
    knowledge: readJsonArray('knowledge/entries.json').length,
    standard: countMd('standards'),
    literature: readJsonArray('literature/from-xlsx.json').length,
    'literature-full': countMd('literature-full'),
    table: new Set(
      readJsonArray('tables/tables.json').map((t) => String((t as { id: string }).id).replace(/-\d+$/, '')),
    ).size,
    enterprise:
      readJsonArray('enterprise/binders.json').length +
      readJsonArray('enterprise/additives.json').length +
      readJsonArray('enterprise/catalog.json').length,
  };

  it('每类文档数与真实语料一致', () => {
    for (const row of card.size.byDocType) {
      expect({ docType: row.docType, documents: row.documents }).toEqual({
        docType: row.docType,
        documents: actual[row.docType],
      });
    }
  });

  it('清洗数字与 cleaning-rules.json 一致', () => {
    expect(card.cleaning.rulesVersion).toBe(rules.version);
    expect(card.cleaning.minChunkChars).toBe(rules.minChunkChars);
    expect(rules.excludedDocs.length).toBe(24);
    expect(rules.excludedFullTexts.length).toBe(6);
    expect(card.cleaning.tables.before - card.cleaning.tables.removed).toBe(card.cleaning.tables.after);
    expect(card.cleaning.tables.after).toBe(tableRows);
    expect(card.cleaning.fullTexts.before - card.cleaning.fullTexts.removed).toBe(card.cleaning.fullTexts.after);
    expect(card.cleaning.fullTexts.after).toBe(actual['literature-full']);
  });

  it('原文证据类域外残留为 0（验收②）', () => {
    expect(card.domainPurity.contentResiduals).toEqual({ tables: 0, fullTexts: 0, total: 0 });
  });

  it('题录类残留被如实登记且不超过 5 条金标阻塞项', () => {
    expect(card.domainPurity.metadataResiduals.docType).toBe('literature');
    expect(card.domainPurity.metadataResiduals.count).toBe(23);
    expect(card.domainPurity.metadataResiduals.goldenBlocked).toHaveLength(5);
    expect(card.domainPurity.metadataResiduals.note).toContain('金标准');
  });
});

describe('T16·评测集划分声明', () => {
  it('检索金标准 38 = dev 28 + held-out 10，且 held-out 只报告不调参', () => {
    const r = card.splits.retrieval;
    expect(r.total).toBe(38);
    expect(r.dev + r.heldOut).toBe(r.total);
    expect(r.dev).toBe(28);
    expect(r.heldOut).toBe(10);
    expect(r.heldOutPolicy).toContain('不调参');
  });

  it('QA 金标 24 = dev 16 + test 8 = 正 16 + 负 8', () => {
    const q = card.splits.qa;
    expect(q.total).toBe(24);
    expect(q.dev + q.test).toBe(q.total);
    expect(q.positive + q.negative).toBe(q.total);
    expect(q.dev).toBe(16);
    expect(q.test).toBe(8);
  });

  it('端到端 5 案例，且声明三集互不复用', () => {
    expect(card.splits.e2e.cases).toBe(5);
    expect(card.splits.overlap).toContain('互不复用');
    expect(card.splits.overlap).toContain('standard');
  });
});

describe('T16·数据卡与文档互链', () => {
  it('关联文档都存在', () => {
    const repoRoot = path.resolve(CORPUS, '../..');
    for (const rel of Object.values(card.docs)) {
      expect({ doc: rel, exists: fs.existsSync(path.join(repoRoot, rel)) }).toEqual({ doc: rel, exists: true });
    }
  });

  it('复跑命令齐全且不含绝对路径', () => {
    expect(card.reproduction.validate).toContain('validate-corpus.ts');
    expect(card.reproduction.rebuild).toContain('build:index');
    const raw = fs.readFileSync(path.join(CORPUS, 'datacard.json'), 'utf-8');
    expect(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(raw)).toBe(false);
  });
});
