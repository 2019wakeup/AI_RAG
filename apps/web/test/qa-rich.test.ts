import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { askStream } from '@/api/qa'
import CitationBadge from '@/components/CitationBadge.vue'
import QaAnswer from '@/components/QaAnswer.vue'
import RichBlocks from '@/components/RichBlocks.vue'
import QaView from '@/views/QaView.vue'
import type { QaCitation, QaResponse } from '@ai-rag/contracts'

vi.mock('@/api/qa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/qa')>()
  return { ...actual, askQuestion: vi.fn(), askStream: vi.fn() }
})

const askStreamMock = vi.mocked(askStream)

const citation1: QaCitation = {
  n: 1, chunkId: 'chunk-1', sourceDocId: 'jtg-f40-2004', docType: 'standard',
  score: 0.9, snippet: '软化点不小于 84 ℃',
}

const responseFixture = (overrides: Partial<QaResponse> = {}): QaResponse => ({
  schemaVersion: '1',
  question: '车辙试验怎么做',
  answer: '',
  citations: [citation1],
  refused: false,
  needInfo: [],
  status: 'ok',
  trace: { retrievalMs: 10, hitCount: 8 },
  ...overrides,
})

beforeEach(() => {
  setActivePinia(createPinia())
  askStreamMock.mockReset()
})

describe('RichBlocks - Markdown / 表格（验收①②）', () => {
  it('## 标题渲染为标题元素，不再出现字面 ##', () => {
    const wrapper = mount(RichBlocks, { props: { text: '## jtg-3410-T0719 车辙试验与动稳定度' } })
    const heading = wrapper.find('[data-testid="rb-heading"]')
    expect(heading.exists()).toBe(true)
    expect(heading.text()).toBe('jtg-3410-T0719 车辙试验与动稳定度')
    expect(wrapper.text()).not.toContain('##')
  })

  it('**粗体** 与 `code` 行内渲染（转义后包标签）', () => {
    const wrapper = mount(RichBlocks, { props: { text: '动稳定度 **DS≥2400** 次/mm，按 `T 0719` 试验' } })
    expect(wrapper.find('strong').text()).toBe('DS≥2400')
    expect(wrapper.find('code').text()).toBe('T 0719')
  })

  it('- 列表渲染为 ul', () => {
    const wrapper = mount(RichBlocks, { props: { text: '- 轮压 0.7MPa\n- 行车方向往返' } })
    expect(wrapper.findAll('[data-testid="rb-list"] li')).toHaveLength(2)
  })

  it('行中 ## （如「】## 标题」）换行归一后渲染为标题，不留字面 ##', () => {
    const wrapper = mount(RichBlocks, {
      props: { text: '根据检索到的证据：【规范要求】## aashto-hm40-T324 汉堡车辙试验 T 324-19' },
    })
    expect(wrapper.find('[data-testid="rb-heading"]').text()).toContain('汉堡车辙试验')
    expect(wrapper.text()).not.toContain('##')
  })

  it('Markdown 管道表渲染为 table', () => {
    const wrapper = mount(RichBlocks, {
      props: { text: '| 检测指标 | 技术要求 |\n| --- | --- |\n| 针入度 | ≥60 |' },
    })
    const table = wrapper.find('[data-testid="rb-table"]')
    expect(table.exists()).toBe(true)
    expect(table.findAll('th')).toHaveLength(2)
    expect(table.findAll('td')).toHaveLength(2)
  })

  it('语料原生 HTML <table> 渲染为表格，页面不直出 <td>', () => {
    const wrapper = mount(RichBlocks, {
      props: { text: '<table><tr><th>沥青等级</th></tr><tr><td>PG76-22</td></tr></table>' },
    })
    expect(wrapper.find('[data-testid="rb-table"]').exists()).toBe(true)
    expect(wrapper.html()).not.toContain('&lt;td&gt;')
    expect(wrapper.find('td').text()).toBe('PG76-22')
  })
})

describe('RichBlocks - KaTeX 公式（验收③）', () => {
  it('$\\sigma_{max}$ 行内公式渲染为 KaTeX，不残留字面 $', () => {
    const wrapper = mount(RichBlocks, { props: { text: '最大应力 $\\sigma_{max}$ 计算' } })
    const math = wrapper.find('[data-testid="rb-math"]')
    expect(math.exists()).toBe(true)
    expect(math.element.querySelector('.katex')).not.toBeNull()
    // 可见文本出现渲染后的 σ；字面 $ 分隔符不再存在（annotation 内的 TeX 源码为隐藏无障碍层）
    expect(wrapper.text()).toContain('σ')
    expect(wrapper.text()).not.toContain('$')
  })

  it('$$…$$ 独立公式渲染', () => {
    const wrapper = mount(RichBlocks, { props: { text: '$$S_T = \\frac{V}{N}$$' } })
    expect(wrapper.find('[data-testid="rb-math"] .katex-display').exists() || wrapper.find('[data-testid="rb-math"]').exists()).toBe(true)
  })

  it('非法公式降级为原文直出且不抛错', () => {
    const wrapper = mount(RichBlocks, { props: { text: '坏公式 $\\qqqnotacmd{x}$ 结束' } })
    expect(wrapper.find('[data-testid="rb-math-fallback"]').text()).toContain('\\qqqnotacmd')
    expect(wrapper.text()).toContain('坏公式')
  })

  it('\\sqrt{x} 净化后保留内联 SVG 根号（review 阻塞点1回归）', () => {
    const wrapper = mount(RichBlocks, { props: { text: '强度 $\\sqrt{x}$ 计算' } })
    const math = wrapper.find('[data-testid="rb-math"]')
    expect(math.exists()).toBe(true)
    expect(math.element.querySelector('.katex')).not.toBeNull()
    expect(math.element.querySelector('svg')).not.toBeNull()
    expect(math.element.querySelector('svg path')).not.toBeNull()
  })

  it('\\left\\{\\frac{a}{b}\\right\\} 伸缩括号正常渲染', () => {
    const wrapper = mount(RichBlocks, { props: { text: '$\\left\\{\\frac{a}{b}\\right\\}$' } })
    const math = wrapper.find('[data-testid="rb-math"]')
    expect(math.exists()).toBe(true)
    expect(math.element.querySelector('.katex')).not.toBeNull()
    expect(wrapper.find('[data-testid="rb-math-fallback"]').exists()).toBe(false)
  })
})

describe('RichBlocks - 安全净化（验收④）', () => {
  it('<script> / onerror / javascript: 均被剥离，不产生可执行内容', () => {
    const hostile =
      '<script>window.pwned=1</script>正文<img src=x onerror=alert(1)>[点我](javascript:alert(2))<iframe src="data:text/html,1"></iframe>'
    const wrapper = mount(RichBlocks, { props: { text: hostile } })
    const html = wrapper.html()
    expect(html).not.toContain('<script')
    expect(html).not.toContain('onerror')
    expect(html).not.toContain('<img')
    // javascript: 只允许作为无害纯文本存在，不得进入链接/属性
    expect(html).not.toMatch(/href="javascript/i)
    expect(wrapper.find('a').exists()).toBe(false)
    expect(html).not.toContain('<iframe')
    expect((globalThis as Record<string, unknown>).pwned).toBeUndefined()
  })

  it('KaTeX \\href{javascript:…} 不产生可点击链接（trust 关闭 → 无 <a>/href 输出）', () => {
    const wrapper = mount(RichBlocks, { props: { text: '$\\href{javascript:alert(1)}{x}$' } })
    expect(wrapper.find('a').exists()).toBe(false)
    expect(wrapper.html()).not.toMatch(/href="javascript/i)
    // 要么降级原文，要么渲染但无链接元素——两者都不许出现可执行 href
    const math = wrapper.find('[data-testid="rb-math"]')
    if (math.exists()) expect(math.html()).not.toMatch(/<a[\s>]/)
  })
})

describe('QaAnswer / QaView 集成（验收⑤：[n] 与定位不回归）', () => {
  it('答案含 [1] 时角标与富文本共存；越界 [9] 保持纯文本', () => {
    const wrapper = mount(QaAnswer, {
      props: { answer: '## 试验要求\n动稳定度 **DS≥2400** [1]；另一说 [9]。', citations: [citation1] },
    })
    expect(wrapper.findAllComponents(CitationBadge)).toHaveLength(1)
    expect(wrapper.find('[data-testid="rb-heading"]').exists()).toBe(true)
    expect(wrapper.find('strong').exists()).toBe(true)
    expect(wrapper.text()).toContain('[9]')
  })

  it('QaView 实链路：答案公式/表格与证据片段表格均富文本渲染', async () => {
    askStreamMock.mockImplementationOnce(async (_req, handlers) => {
      handlers?.onDone?.(
        responseFixture({
          answer: '## 规范 T 0719 车辙试验\n应力 $S_T$ 满足 [1]。',
          citations: [{ ...citation1, snippet: '<table><tr><td>沥青等级</td><td>PG76-22</td></tr></table>' }],
        }),
      )
    })
    const wrapper = mount(QaView)
    await flushPromises()
    await wrapper.find('[data-testid="qa-input"]').setValue('车辙试验怎么做')
    await wrapper.find('[data-testid="qa-submit"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="qa-answer-text"] [data-testid="rb-math"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="qa-answer-text"] [data-testid="rb-heading"]').exists()).toBe(true)
    // 证据片段里的 HTML 表格被渲染为 <table>
    expect(wrapper.find('[data-evidence-id="chunk-1"] [data-testid="rb-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-evidence-id="chunk-1"]').text()).not.toContain('<td>')
    // T14 定位不回归：点角标 → 卡片高亮
    await wrapper.find('[data-testid="cite-badge"]').trigger('click')
    expect(wrapper.find('[data-evidence-id="chunk-1"]').classes()).toContain('is-highlighted')
  })
})
