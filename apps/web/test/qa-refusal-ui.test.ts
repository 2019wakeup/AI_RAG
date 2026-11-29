import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import NeedInfoForm from '@/components/NeedInfoForm.vue'
import RefusalNotice from '@/components/RefusalNotice.vue'
import { REFUSAL_CONFIDENCE_LABELS, REFUSAL_COPY } from '@/utils/copy'

/**
 * T21 组件测试（视图四态接入用例见 2/2 PR 追加的 describe）。
 * 文案断言全部指向 utils/copy.ts 常量：视图/组件不得写死句子（验收①）。
 */

/** 与后端 T18/T19 投影一致的追问字符串（needInfoFromSlots 格式） */
const NEED_INFO = [
  '请补充气候分区（例如：华南高温区）',
  '请补充交通荷载等级（例如：重交通）',
  '请补充病害类型（例如：车辙）',
]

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
    wrapper.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:model-value', ['rutting'])
    await flushPromises()

    expect(wrapper.find('[data-testid="needinfo-submit"]').attributes('disabled')).toBeUndefined()
    await wrapper.find('[data-testid="needinfo-submit"]').trigger('click')

    const payload = wrapper.emitted('submit')?.[0]?.[0] as { question: string; needInfoAnswers: Record<string, string> }
    expect(payload.question).toBe('该用什么沥青；气候分区：华南高温区；交通荷载等级：重交通；病害类型：车辙')
    expect(payload.needInfoAnswers).toEqual({ 'climate.zone': '华南高温区', 'traffic.level': '重交通', distresses: '车辙' })
  })
})
