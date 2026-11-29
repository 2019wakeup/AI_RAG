import { SCHEMA_VERSION } from '@ai-rag/contracts';
import type { QaCitation, QaRequest, QaResponse, RefusalDecision } from '@ai-rag/contracts';
import { getNumber } from '../config';
import type { LlmCall } from '../llm/client';
import { collectNeedInfo } from './clarify';
import { generateAnswer } from './generate';
import type { GenerateResult } from './generate';
import { decideRefusal, resolveRefusalThresholds } from './refusal';
import { retrieveCandidates } from './retrieve';
import type { QaRetrieveDeps, RetrieveResult } from './retrieve';
import { QA_MAX_CITATIONS, selectEvidence } from './select';

/**
 * 问答编排（T08 检索 + T09 生成 + T10 流式 + T19 拒答/追问接入）：`answerQuestion(deps, req) → QaResponse`。
 * `citations[].snippet` 逐字取自命中 `text`（不截断、不摘要）；答案由 `generate.ts` 生成，
 * 无 LLM / 402 / 不可溯源时回落抽取式答案并标 `status:"degraded"`。
 * 拒答/追问由 C 的 `refusal.ts`（T17）/ `clarify.ts`（T18）判定，本文件只做接入（不复制判据）：
 * 生成前闸门 → 域外/零命中/命中不足直接拒答且**不进入生成**；生成后 → `insufficient:true` 补 `insufficient_evidence` 裁决。
 * 流式（`stream.ts`）复用 `prepareEvidence` / `generateWithVerdict` / `toResponse`，两条路径的 status/trace 口径由此同源。
 */

export type QaDeps = QaRetrieveDeps & {
  /** 注入 fake LLM（测试/评测）；缺省走 env 配置 */
  llm?: LlmCall;
};

/** citation 的 n 由证据顺序（score 降序）决定：n = i+1；连续性由契约 `validateCitationNumbering()` 自检 */
export function toCitations(hits: ReturnType<typeof selectEvidence>): QaCitation[] {
  return hits.map((h, i) => ({
    n: i + 1,
    chunkId: h.chunkId,
    sourceDocId: h.provenance.sourceDocId,
    docType: h.docType,
    score: h.score,
    snippet: h.text,
  }));
}

export interface PreparedQa {
  retrieved: RetrieveResult;
  citations: QaCitation[];
}

/** 检索 + 证据选择（非流式与流式共用）：先拿到它，流式就能在生成前发出 meta 帧 */
export async function prepareEvidence(deps: QaRetrieveDeps, req: QaRequest): Promise<PreparedQa> {
  // 默认召回池来自 config/params.json 的 qa.topK（owner: B），请求体 topK 优先
  const topK = req.topK ?? getNumber('qa.topK');
  const retrieved = await retrieveCandidates(deps, {
    question: req.question,
    topK,
    ...(req.docTypes ? { docTypes: req.docTypes } : {}),
  });
  // citations 上限受 qa.topK 与验收上限 8 共同约束（topK 更小时不放大候选池）
  const evidence = selectEvidence(retrieved.hits, { maxCitations: Math.min(topK, QA_MAX_CITATIONS) });
  return { retrieved, citations: toCitations(evidence) };
}

/**
 * 域外问句识别（T19）：判据 = 问句**不含任何领域信号词**，与检索命中数无关。
 *
 * 上一版写成「不含领域词 **且** 检索零命中」，在真实索引上是死代码：`qa.topK=8` 且无最低分过滤，
 * 非空索引对任何问句都返满 topK（A review 实测 11,014 块索引下「今天天气怎么样」仍返 8 条）→ 判据永不成立。
 *
 * 只靠词表就必须铺到「属性词」：`软化点要求是多少`、`车辙试验怎么做` 这类省略主语的问句不含主词，
 * 只收主词会被误判域外（A 方案唯一风险点，已有满载检索用例锁住）。
 * 与 T18 `clarify.ts` 的 `DOMAIN_RE` 语义不同（那边判「是否领域**选型**问句」），本表是其超集、不共用。
 */
const DOMAIN_SIGNAL_RE =
  /沥青|混合料|路面|铺装|养护|改性剂|结合料|胶结料|级配|集料|面层|基层|路基|压实|sma|ogfc|ac-\d|sup-?\d|rap|sbs|sbr|软化点|针入度|延度|车辙|马歇尔|空隙率|矿料间隙率|油石比|沥青含量|稳定度|流值|冻融|劈裂|磨耗|粘附性|构造深度|抗滑值|弯沉|砂当量|针片状|压碎值|毛体积|最大理论密度|旋转压实|析漏|飞散|谢伦堡|配合比|拌和|摊铺|碾压|回弹模量|弯曲试验|\b(?:asphalt|bitumen|binder|pavement|mixture|mix|aggregate|overlay|maintenance|marshal{1,2}|softening|penetration|ductility|rutting|stability|voids?|vma|vfa)\b/i;

export function isOutOfDomain(question: string): boolean {
  return !DOMAIN_SIGNAL_RE.test(question);
}

export interface QaVerdict {
  /** 拒答裁决（T17 返回值）；undefined = 未拒答 —— 正常作答，或走追问（needInfo 非空时不跑拒答判据） */
  refusal?: RefusalDecision;
  /** 追问项；拒答时恒为空（拒答优先于追问的输出，前端 `v-if="refused"` 分支先命中） */
  needInfo: string[];
}

/** 生成前闸门：域外 / 零命中 / 命中不足 → 拒答且不生成（零命中不生成，验收③④） */
export function gateRefusal(question: string, retrieved: RetrieveResult): RefusalDecision {
  // 只传编排侧真能拿到的信号：`rawScores`（原始相似度）与 `coverage` 目前无提供方，
  // 缺省时 T17 按契约跳过 low_relevance / 覆盖率判据（见 qa/README.md §5）
  return decideRefusal({
    hits: retrieved.hits,
    outOfDomain: isOutOfDomain(question),
    thresholds: resolveRefusalThresholds(getNumber),
  });
}

/** 拒答时跳过的生成结果：answer 恒空、llmUsed=false、generateMs=0（可回放「没生成」） */
const SKIPPED_GENERATION: GenerateResult = {
  answer: '',
  insufficient: false,
  usedCitations: [],
  llmUsed: false,
  generateMs: 0,
};

/** 生成 + 裁决（非流式与流式共用）：追问优先 → 生成前闸门 → 生成后补 `insufficient` 裁决 */
export async function generateWithVerdict(
  deps: QaDeps,
  req: QaRequest,
  prepared: PreparedQa,
): Promise<{ generated: GenerateResult; verdict: QaVerdict }> {
  // 追问优先于拒答（验收②：「该用什么沥青」追问而非硬拒）。能问清就不硬拒——此时不跑拒答判据，
  // 否则「零命中」会把该追问的问句判成 no_hit；能不能追问由 T18 的领域词 + 选型意图双过滤把关。
  const needInfo = collectNeedInfo(req.question);
  const gate = needInfo.length === 0 ? gateRefusal(req.question, prepared.retrieved) : undefined;
  if (gate?.refused) return { generated: SKIPPED_GENERATION, verdict: { refusal: gate, needInfo: [] } };

  const generated = await generateAnswer(
    deps.llm ? { llm: deps.llm } : {},
    { question: req.question, citations: prepared.citations },
  );
  // LLM 明确判定证据不足 → 用同一判据重裁（insufficient_evidence），答案作废
  const refusal = generated.insufficient
    ? decideRefusal({
        hits: prepared.retrieved.hits,
        outOfDomain: false,
        llmInsufficient: true,
        thresholds: resolveRefusalThresholds(getNumber),
      })
    : gate;
  return {
    generated,
    verdict: { ...(refusal ? { refusal } : {}), needInfo: refusal?.refused ? [] : needInfo },
  };
}

/** 组装 QaResponse（HTTP 响应与流式 done 帧共用，避免两处各写一遍 status/trace 口径） */
export function toResponse(
  req: QaRequest,
  prepared: PreparedQa,
  generated: GenerateResult,
  verdict: QaVerdict,
): QaResponse {
  const { retrieved, citations } = prepared;
  const refusal = verdict.refusal;
  const refused = refusal?.refused === true;
  const topScore = retrieved.hits.length > 0 ? Math.max(...retrieved.hits.map((h) => h.score)) : undefined;
  return {
    schemaVersion: SCHEMA_VERSION,
    question: req.question,
    // 拒答必须清空答案（契约要求 + 验收③），citations 保留检索证据便于回放
    answer: refused ? '' : generated.answer,
    citations,
    refused,
    ...(refused && refusal.reason ? { refusalReason: refusal.reason } : {}),
    needInfo: verdict.needInfo,
    // 只有「LLM 真生成出非空、且每个断言都有有效角标」才算 ok；其余（含抽取式降级、拒答）都是 degraded
    status: !refused && generated.llmUsed && generated.answer.length > 0 ? 'ok' : 'degraded',
    trace: {
      retrievalMs: retrieved.retrievalMs,
      generateMs: generated.generateMs,
      hitCount: retrieved.hits.length,
      ...(topScore === undefined ? {} : { topScore }),
      vectorUsed: retrieved.vectorUsed,
      citationCount: citations.length,
      llmUsed: generated.llmUsed,
      // 追问路径不跑拒答判据，故不输出 confidence（不伪造未发生的判定）
      ...(refusal ? { refusalConfidence: refusal.confidence } : {}),
    },
  };
}

export async function answerQuestion(deps: QaDeps, req: QaRequest): Promise<QaResponse> {
  const prepared = await prepareEvidence(deps, req);
  const { generated, verdict } = await generateWithVerdict(deps, req, prepared);
  return toResponse(req, prepared, generated, verdict);
}
