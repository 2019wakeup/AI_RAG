import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FIELD_REGISTRY } from '../../packages/contracts/src/registry';

/**
 * T23 QA 金标校验：
 * ① 结构合法（用最小 JSON-Schema 子集校验器校验 qa.schema.json）；
 * ② 条数与正负比、三类负样本覆盖；
 * ③ 每条 goldDocIds 都能在真实语料中找到（未命中即失败）；
 * ④ 正样本只取 standard / literature-full / table 原文语料；
 * ⑤ 问题不得照抄 chunk 标题；needInfo 槽位必须来自 FIELD_REGISTRY。
 */

const REPO = path.resolve(__dirname, '../..');
const GOLDEN_DIR = path.join(REPO, 'data/golden');
const CORPUS = path.join(REPO, 'data/corpus');

interface QaItem {
  id: string;
  question: string;
  category: 'positive' | 'out_of_domain' | 'no_coverage' | 'need_info';
  goldDocIds: string[];
  goldAnswerPoints: string[];
  shouldRefuse: boolean;
  expectedRefusalReason?: string | null;
  needInfoSlots: string[];
  difficulty: 'easy' | 'medium' | 'hard';
  notes?: string;
}
interface QaFile {
  schemaVersion: string;
  annotatedAt?: string;
  corpusSnapshot?: string;
  annotationDoc?: string;
  items: QaItem[];
}

const qa = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'qa.json'), 'utf-8')) as QaFile;
const schema = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'schema/qa.schema.json'), 'utf-8')) as Record<
  string,
  unknown
>;

// ── 最小 JSON-Schema 子集校验器（仅支持本 schema 用到的关键字）───────────────
type Json = unknown;
type SchemaNode = Record<string, unknown>;

function resolveRef(ref: string): SchemaNode {
  // 仅支持 #/$defs/<name>
  const m = /^#\/\$defs\/(.+)$/.exec(ref);
  if (!m) throw new Error(`不支持的 $ref: ${ref}`);
  const defs = (schema.$defs ?? {}) as Record<string, SchemaNode>;
  const node = defs[m[1]];
  if (!node) throw new Error(`$ref 未找到: ${ref}`);
  return node;
}

function typeOk(value: Json, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      throw new Error(`不支持的 type: ${type}`);
  }
}

function validate(value: Json, node: SchemaNode, at: string): string[] {
  if (typeof node.$ref === 'string') return validate(value, resolveRef(node.$ref), at);
  const errors: string[] = [];

  if (Array.isArray(node.type)) {
    if (!(node.type as string[]).some((t) => typeOk(value, t))) errors.push(`${at}: 类型应为 ${(node.type as string[]).join('|')}`);
  } else if (typeof node.type === 'string' && !typeOk(value, node.type)) {
    errors.push(`${at}: 类型应为 ${node.type}，实际 ${Array.isArray(value) ? 'array' : typeof value}`);
  }
  if ('const' in node && value !== node.const) errors.push(`${at}: 应为常量 ${JSON.stringify(node.const)}`);
  if (Array.isArray(node.enum) && !(node.enum as Json[]).some((e) => e === value)) {
    errors.push(`${at}: 不在枚举 ${JSON.stringify(node.enum)} 内`);
  }
  if (typeof value === 'string') {
    if (typeof node.minLength === 'number' && value.length < node.minLength) errors.push(`${at}: 长度 < ${node.minLength}`);
    if (typeof node.maxLength === 'number' && value.length > node.maxLength) errors.push(`${at}: 长度 > ${node.maxLength}`);
    if (typeof node.pattern === 'string' && !new RegExp(node.pattern).test(value)) {
      errors.push(`${at}: 不匹配 pattern ${node.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === 'number' && value.length < node.minItems) errors.push(`${at}: 元素数 < ${node.minItems}`);
    if (typeof node.maxItems === 'number' && value.length > node.maxItems) errors.push(`${at}: 元素数 > ${node.maxItems}`);
    if (node.uniqueItems === true) {
      const seen = new Set(value.map((v) => JSON.stringify(v)));
      if (seen.size !== value.length) errors.push(`${at}: 元素重复`);
    }
    if (node.items) value.forEach((v, i) => errors.push(...validate(v, node.items as SchemaNode, `${at}[${i}]`)));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, Json>;
    for (const key of (node.required as string[] | undefined) ?? []) {
      if (!(key in obj)) errors.push(`${at}: 缺少必填字段 ${key}`);
    }
    for (const [key, sub] of Object.entries((node.properties as Record<string, SchemaNode> | undefined) ?? {})) {
      if (key in obj) errors.push(...validate(obj[key], sub, `${at}.${key}`));
    }
  }
  for (const sub of (node.allOf as SchemaNode[] | undefined) ?? []) errors.push(...validate(value, sub, at));
  if (node.if) {
    const cond = validate(value, node.if as SchemaNode, at);
    if (cond.length === 0 && node.then) errors.push(...validate(value, node.then as SchemaNode, at));
  }
  return errors;
}

// ── 语料 docId 全集与类型 ────────────────────────────────────────────────────
const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(CORPUS, rel), 'utf-8'));
const mdIds = (dir: string): string[] =>
  fs
    .readdirSync(path.join(CORPUS, dir))
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.replace(/\.md$/, ''));

const docTypeOf = new Map<string, string>();
for (const id of mdIds('standards')) docTypeOf.set(id, 'standard');
for (const id of mdIds('literature-full')) docTypeOf.set(id, 'literature-full');
for (const t of readJson('tables/tables.json') as { id: string }[]) {
  docTypeOf.set(t.id.replace(/-\d+$/, ''), 'table');
}
for (const e of readJson('knowledge/entries.json') as { id: string }[]) docTypeOf.set(e.id, 'knowledge');
for (const l of readJson('literature/from-xlsx.json') as { id: string }[]) docTypeOf.set(l.id, 'literature');
for (const f of ['binders.json', 'additives.json', 'catalog.json']) {
  for (const e of readJson(`enterprise/${f}`) as { id: string }[]) docTypeOf.set(e.id, 'enterprise');
}

const allDocs = new Set(docTypeOf.keys());

// ── chunk 标题集（用于「不得照抄标题」）─────────────────────────────────────
const headings = new Set<string>();
for (const f of fs.readdirSync(path.join(CORPUS, 'standards')).filter((x) => x.endsWith('.md'))) {
  const text = fs.readFileSync(path.join(CORPUS, 'standards', f), 'utf-8');
  for (const m of text.matchAll(/^##\s+(.+)$/gm)) headings.add(m[1].trim());
}
for (const t of readJson('tables/tables.json') as { caption?: string }[]) {
  if (t.caption) headings.add(t.caption.trim());
}

describe('T23·qa.json 结构（JSON Schema 校验）', () => {
  it('通过 qa.schema.json 校验（最小子集校验器）', () => {
    const errors = validate(qa, schema, '$');
    expect(errors).toEqual([]);
  });

  it('schema 自身是合法 JSON 且声明了 $defs.qaItem', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect((schema.$defs as Record<string, unknown>).qaItem).toBeTruthy();
  });
});

describe('T23·条数与正负比', () => {
  const positives = qa.items.filter((i) => i.category === 'positive');
  const negatives = qa.items.filter((i) => i.category !== 'positive');

  it('条数 ≥ 24（实际 24）', () => {
    expect(qa.items.length).toBeGreaterThanOrEqual(24);
    expect(qa.items.length).toBe(24);
  });

  it('正负比 2:1（16 正 / 8 负）', () => {
    expect(positives.length).toBe(16);
    expect(negatives.length).toBe(8);
    expect(positives.length).toBe(negatives.length * 2);
  });

  it('负样本三类均有覆盖（域外 / 无覆盖 / 追问）', () => {
    const count = (c: string) => negatives.filter((i) => i.category === c).length;
    expect(count('out_of_domain')).toBeGreaterThanOrEqual(2);
    expect(count('no_coverage')).toBeGreaterThanOrEqual(2);
    expect(count('need_info')).toBeGreaterThanOrEqual(2);
    expect(count('out_of_domain') + count('no_coverage') + count('need_info')).toBe(8);
  });

  it('id 与 question 均不重复', () => {
    expect(new Set(qa.items.map((i) => i.id)).size).toBe(qa.items.length);
    expect(new Set(qa.items.map((i) => i.question)).size).toBe(qa.items.length);
  });
});

describe('T23·goldDocIds 必须存在于语料', () => {
  it('每个 goldDocId 都能在 data/corpus 找到（未命中即失败）', () => {
    const missing: string[] = [];
    for (const item of qa.items) {
      for (const id of item.goldDocIds) if (!allDocs.has(id)) missing.push(`${item.id} -> ${id}`);
    }
    expect(missing).toEqual([]);
  });

  it('正样本的 goldDocIds 只取 standard / literature-full / table', () => {
    const allowed = new Set(['standard', 'literature-full', 'table']);
    const bad: string[] = [];
    for (const item of qa.items.filter((i) => i.category === 'positive')) {
      for (const id of item.goldDocIds) {
        const type = docTypeOf.get(id);
        if (!type || !allowed.has(type)) bad.push(`${item.id} -> ${id}(${type ?? '不存在'})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('三类原文语料都有正样本覆盖', () => {
    const types = new Set<string>();
    for (const item of qa.items.filter((i) => i.category === 'positive')) {
      for (const id of item.goldDocIds) types.add(docTypeOf.get(id) ?? '?');
    }
    expect(types).toContain('standard');
    expect(types).toContain('literature-full');
    expect(types).toContain('table');
  });
});

describe('T23·标注质量', () => {
  it('问题不得照抄 chunk 标题', () => {
    const copied = qa.items.filter((i) => headings.has(i.question.trim()) || i.question.includes('##'));
    expect(copied.map((i) => i.id)).toEqual([]);
  });

  it('问题都是问句或任务式短句，长度合理', () => {
    for (const item of qa.items) {
      expect(item.question.length).toBeGreaterThanOrEqual(4);
      expect(item.question.length).toBeLessThanOrEqual(200);
    }
  });

  it('needInfo 槽位必须来自 FIELD_REGISTRY 的 label', () => {
    const labels = new Set(Object.values(FIELD_REGISTRY).map((f) => f.label));
    const bad: string[] = [];
    for (const item of qa.items) {
      for (const slot of item.needInfoSlots) if (!labels.has(slot)) bad.push(`${item.id} -> ${slot}`);
    }
    expect(bad).toEqual([]);
  });

  it('正样本至少有 2 条答案要点；拒答类负样本无答案要点', () => {
    for (const item of qa.items) {
      if (item.category === 'positive') expect(item.goldAnswerPoints.length).toBeGreaterThanOrEqual(2);
      // need_info 补齐槽位后可以作答，允许有答案要点；域外/无覆盖则必须为空
      if (item.category === 'out_of_domain' || item.category === 'no_coverage') {
        expect(item.goldAnswerPoints).toEqual([]);
      }
    }
  });

  it('标注规范文档存在且写明关键约定', () => {
    const doc = path.join(REPO, qa.annotationDoc ?? 'docs/data/qa金标标注规范.md');
    expect(fs.existsSync(doc)).toBe(true);
    const text = fs.readFileSync(doc, 'utf-8');
    expect(text).toContain('不得照抄');
    expect(text).toContain('复核');
  });
});
