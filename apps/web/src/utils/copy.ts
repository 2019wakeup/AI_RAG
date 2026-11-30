import type { QaErrorKind } from '@/api/qa'
import type { QaRefusalReason } from '@ai-rag/contracts'

/**
 * 问答文案唯一来源（T21）：视图/组件不写死句子，测试直接断言本文件常量。
 * 拒答文案与契约枚举 `QaRefusalReason` 一一对应，不得新增后端不认识的 reason。
 */

export const BRAND = {
  name: '沥知问答',
  tagline: '带证据引用与可信拒答的领域知识库问答',
}

export const QA_EMPTY_GUIDE = '问一个沥青养护材料问题'

export const QA_EXAMPLE_QUESTIONS = [
  'SBS 改性沥青软化点要求',
  'OGFC 沥青混合料目标空隙率范围',
  '重载交通路面抗车辙混合料设计要点',
]

export const QA_LOADING_HINT = '正在检索领域语料并组织证据…'

export const QA_NEEDINFO_TITLE = '补充以下信息后，我会继续基于原文证据作答'
export const QA_NEEDINFO_SUBMIT = '提交补充并重新提问'

/** 拒答卡片：每种原因独立文案 = 标题 + 说明 + 可点的推荐问题（不含「出错了」类含糊话术） */
export const REFUSAL_COPY: Record<QaRefusalReason, { title: string; detail: string; suggestions: string[] }> = {
  no_hit: {
    title: '领域语料中没有直接依据',
    detail: '检索未命中相关原文，系统不会在没有证据的情况下作答。可以换一种材料或工艺说法再问。',
    suggestions: ['SBS 改性沥青软化点要求', 'OGFC 沥青混合料目标空隙率范围'],
  },
  low_relevance: {
    title: '检索结果与问题相关性不足',
    detail: '命中的语料与问题关联较弱，为避免误导本次不作答。建议把问题聚焦到具体材料、指标或工艺。',
    suggestions: ['重载交通路面抗车辙混合料设计要点', '橡胶改性沥青针入度技术要求'],
  },
  out_of_domain: {
    title: '这个问题不在沥青路面养护材料领域内',
    detail: '本系统只回答沥青路面养护材料相关问题（规范条文、论文、表格与材料知识条目），域外问题一律拒答。',
    suggestions: ['SBS 改性沥青软化点要求', '沥青混合料压实温度规定'],
  },
  insufficient_evidence: {
    title: '现有证据不足以支撑可靠结论',
    detail: '检索到的原文不能完整支撑一个负责任的回答，系统选择拒答而不是编造。可补充气候/荷载/病害等信息后重试。',
    suggestions: ['华南高温重载该用什么级配', '寒冷地区裂缝养护材料怎么选'],
  },
  llm_unavailable: {
    title: '生成服务当前不可用',
    detail: 'LLM 未配置或余额不足（HTTP 402），检索与证据不受影响；演示环境可开启 LLM_OFF=1 走抽取式答案。',
    suggestions: ['SBS 改性沥青软化点要求'],
  },
}

/** 置信度中文标签（拒答卡片角标） */
export const REFUSAL_CONFIDENCE_LABELS: Record<'high' | 'medium' | 'low', string> = {
  high: '判定置信度：高',
  medium: '判定置信度：中',
  low: '判定置信度：低',
}

/** 错误态归一文案：按 kind 给可操作提示；后端 message 作为补充展示 */
export const ERROR_COPY: Record<QaErrorKind, string> = {
  network: '连不上问答服务，请确认后端已启动（PORT=3011 pnpm -C apps/server run dev）后重试。',
  llm_unavailable: 'LLM 不可用（HTTP 402，余额不足或未配置）。检索与证据不受影响，可开启 LLM_OFF=1 走抽取式答案后重试。',
  http: '问答服务返回异常，请稍后重试；若持续失败请查看后端日志。',
  contract: '问答响应不符合契约，已按失败处理（不展示不可信内容），请重试或反馈接口编号。',
  timeout: '本次问答超时，可能是索引或模型仍在加载，请重试。',
  aborted: '已取消本次提问。',
}
