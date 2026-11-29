import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { askStream, QaClientError } from '@/api/qa'
import NeedInfoForm from '@/components/NeedInfoForm.vue'
import RefusalNotice from '@/components/RefusalNotice.vue'
import QaView from '@/views/QaView.vue'
import {
  ERROR_COPY,
  QA_EMPTY_GUIDE,
  QA_EXAMPLE_QUESTIONS,
  REFUSAL_CONFIDENCE_LABELS,
  REFUSAL_COPY,
} from '@/utils/copy'
import type { QaResponse } from '@ai-rag/contracts'

vi.mock('@/api/qa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/qa')>()
  return { ...actual, askQuestion: vi.fn(), askStream: vi.fn() }
})

const askStreamMock = vi.mocked(askStream)

/** 与后端 T18/T19 投影一致的追问字符串（needInfoFromSlots 格式） */
const NEED_INFO = [
  '请补充气候分区（例如：华南高温区）',
  '请补充交通荷载等级（例如：重交通）',
  '请补充病害类型（例如：车辙）',
]

const responseFixture = (overrides: Partial<QaResponse> = {}): QaResponse => ({
  schemaVersion: '1',
  question: '该用什么沥青',
  answer: '',
  citations: [],
  refused: false,
  needInfo: [],
  status: 'degraded',
  trace: { retrievalMs: 10, hitCount: 0 },
  ...overrides,
})

beforeEach(() => {
  setActivePinia(createPinia())
  askStreamMock.mockReset()
})

describe('RefusalNotice（验收①：每种原因独立文案）', () => {
  it('out_of_domain：渲染专属标题/说明/推荐问题，无「出错了」类含糊文案', () => {
    const wrapper = mount(RefusalNotice, { props: { reason: 'out_of_domain' } })
    expect(wrapper.find('[data-testid="refusal-title"]').text()).toBe(REFUSAL_COPY.out_of_domain.title)
    expect(wrapper.text()).toContain(REFUSAL_COPY.out_of_domain.detail)
    expect(wrapper.text()).not.toContain('出错了')
    expect(wrapper.findAll('[data-testid="refusal-suggestion"]')).toHaveLength(
      REFUSAL_COPY.out_of_domain.suggestions.length,
    )
  })

  it('no_hit 与 insufficient_evidence 文案互不相同（三种以上原因独立口径）', () => {
    const noHit = mount(RefusalNotice, { props: { reason: 'no_hit' } })
    const insufficient = mount(RefusalNotice, { props: { reason: 'insufficient_evidence' } })
    expect(noHit.text()).toContain(REFUSAL_COPY.no_hit.title)
    expect(insufficient.text()).toContain(REFUSAL_COPY.insufficient_evidence.title)
    expect(noHit.find('[data-testid="refusal-title"]').text()).not.toBe(
      insufficient.find('[data-testid="refusal-title"]').text(),
    )
    // 原因枚举原样透出，便于与后端口径对账
    expect(insufficient.find('[data-testid="refusal-reason-tag"]').text()).toBe('insufficient_evidence')
  })

  it('confidence 透出中文标签；推荐问题点击 emit ask(question)', async () => {
    const wrapper = mount(RefusalNotice, { props: { reason: 'low_relevance', confidence: 'medium' } })
    expect(wrapper.text()).toContain(REFUSAL_CONFIDENCE_LABELS.medium)
    await wrapper.find('[data-testid="refusal-suggestion"]').trigger('click')
    expect(wrapper.emitted('ask')?.[0]).toEqual([REFUSAL_COPY.low_relevance.suggestions[0]])
  })
})

describe('NeedInfoForm（验收②：提交携带用户填写槽位）', () => {
  it('needInfo 字符串映射回 FIELD_REGISTRY 槽位渲染三行控件', () => {
    const wrapper = mount(NeedInfoForm, { props: { needInfo: NEED_INFO, question: '该用什么沥青' } })
    expect(wrapper.find('[data-testid="needinfo-row-climate.zone"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="needinfo-row-traffic.level"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="needinfo-row-distresses"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('气候分区')
    expect(wrapper.text()).toContain('交通荷载等级')
    // 未填齐前不可提交（el-button disabled 透传到原生 button[disabled]）
    expect(wrapper.find('[data-testid="needinfo-submit"]').attributes('disabled')).toBeDefined()
  })

  it('填齐后提交：payload.question 拼回中文槽位值，且携带结构化 needInfoAnswers', async () => {
    const wrapper = mount(NeedInfoForm, { props: { needInfo: NEED_INFO, question: '该用什么沥青' } })
    // 气候分区 / 交通荷载等级：select；病害类型：checkbox（车辙 value=rutting）
    const selects = wrapper.findAllComponents({ name: 'ElSelect' })
    selects[0]?.vm.$emit('update:model-value', '华南高温区')
    selects[1]?.vm.$emit('update:model-value', 'heavy')
    const checkbox = wrapper.findComponent({ name: 'ElCheckboxGroup' })
    checkbox.vm.$emit('update:model-value', ['rutting'])
    await flushPromises()

    expect(wrapper.find('[data-testid="needinfo-submit"]').attributes('disabled')).toBeUndefined()
    await wrapper.find('[data-testid="needinfo-submit"]').trigger('click')

    const payload = wrapper.emitted('submit')?.[0]?.[0] as { question: string; needInfoAnswers: Record<string, string> }
    expect(payload.question).toBe('该用什么沥青；气候分区：华南高温区；交通荷载等级：重交通；病害类型：车辙')
    expect(payload.needInfoAnswers).toEqual({ 'climate.zone': '华南高温区', 'traffic.level': '重交通', distresses: '车辙' })
  })
})

describe('QaView 四态接入（文案全部来自 copy.ts）', () => {
  async function answerWith(overrides: Partial<QaResponse>) {
    askStreamMock.mockImplementationOnce(async (_req, handlers) => {
      handlers?.onDone?.(responseFixture(overrides))
    })
    const wrapper = mount(QaView)
    await flushPromises()
    await wrapper.find('[data-testid="qa-input"]').setValue('该用什么沥青')
    await wrapper.find('[data-testid="qa-submit"]').trigger('click')
    await flushPromises()
    return wrapper
  }

  it('空态引导与示例问题按钮来自 copy.ts', async () => {
    const wrapper = mount(QaView)
    await flushPromises()
    expect(wrapper.find('[data-testid="qa-empty"]').text()).toContain(QA_EMPTY_GUIDE)
    const examples = wrapper.findAll('[data-testid="qa-example"]')
    expect(examples).toHaveLength(QA_EXAMPLE_QUESTIONS.length)
    expect(examples[0].text()).toBe(QA_EXAMPLE_QUESTIONS[0])
  })

  it('拒答态：RefusalNotice 按 refusalReason 出文案，答案区不显示编造内容', async () => {
    const wrapper = await answerWith({ refused: true, refusalReason: 'out_of_domain', status: 'degraded' })
    expect(wrapper.find('[data-testid="qa-refusal"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="refusal-title"]').text()).toBe(REFUSAL_COPY.out_of_domain.title)
    expect(wrapper.find('.qa-answer-text').exists()).toBe(false)
  })

  it('追问态：表单提交后以拼回槽位的请求体重新提问（payload 断言）', async () => {
    const wrapper = await answerWith({ needInfo: NEED_INFO })
    // 父级 testid 覆盖组件根节点属性（Vue fallthrough 语义），以视图侧 qa-needinfo 为准
    expect(wrapper.find('[data-testid="qa-needinfo"]').exists()).toBe(true)

    askStreamMock.mockImplementationOnce(async (_req, handlers) => {
      handlers?.onDone?.(responseFixture({ answer: '建议 I-D 级 SBS [1]。', citations: [{ n: 1, chunkId: 'c1', sourceDocId: 'd1', docType: 'standard', score: 0.9, snippet: '原文' }] }))
    })
    const selects = wrapper.findAllComponents({ name: 'ElSelect' })
    selects[0]?.vm.$emit('update:model-value', '华南高温区')
    selects[1]?.vm.$emit('update:model-value', 'heavy')
    wrapper.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:model-value', ['rutting'])
    await flushPromises()
    await wrapper.find('[data-testid="needinfo-submit"]').trigger('click')
    await flushPromises()

    const request = askStreamMock.mock.calls.at(-1)?.[0]
    expect(request?.question).toBe('该用什么沥青；气候分区：华南高温区；交通荷载等级：重交通；病害类型：车辙')
    expect(request?.needInfoAnswers).toEqual({ 'climate.zone': '华南高温区', 'traffic.level': '重交通', distresses: '车辙' })
  })

  it('错误态：network 失败显示 ERROR_COPY 可操作文案 + 后端原始 message', async () => {
    askStreamMock.mockImplementationOnce(async () => {
      throw new QaClientError('network', 'Failed to fetch')
    })
    const wrapper = mount(QaView)
    await flushPromises()
    await wrapper.find('[data-testid="qa-input"]').setValue('x')
    await wrapper.find('[data-testid="qa-submit"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="qa-error"]').text()).toContain(ERROR_COPY.network)
    expect(wrapper.find('.qa-error-detail').text()).toBe('Failed to fetch')
  })
})
