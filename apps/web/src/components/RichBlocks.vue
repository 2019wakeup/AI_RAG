<script setup lang="ts">
import { computed } from 'vue'

import katex from 'katex'
import 'katex/dist/katex.min.css'
import { parseRichText, TABLE_ROW_LIMIT } from '@/utils/richText'
import type { Block, TableCell } from '@/utils/richText'

/**
 * 富文本渲染（T29）：语料/答案天然含 Markdown（## 标题、列表、管道表）、
 * 原生 HTML `<table>` 与 LaTeX 公式（$…$ / $$…$$）。
 * 安全策略：
 * - Markdown/HTML 块走既有 `parseRichText`（DOMParser 白名单，剥 script/style/iframe 与 on 事件、href 属性）；
 * - 行内粗体与 code 先 HTML 转义再包标签，绝不 v-html 未净化内容；
 * - 公式经 KaTeX（throwOnError:true，trust 默认关闭 → \href 等被拒），输出再过一次白名单净化；
 * - 解析失败降级为原文直出，不抛错（验收③）。
 */
const props = defineProps<{ text: string }>()

type Item =
  | { kind: 'block'; block: Block }
  | { kind: 'math'; html?: string; fallback?: string }

const MATH_RE = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g

function renderMath(tex: string, displayMode: boolean): Item {
  try {
    // throwOnError:true + 默认 trust:false：非法/危险命令抛错 → 降级原文
    const raw = katex.renderToString(tex, { throwOnError: true, displayMode })
    return { kind: 'math', html: sanitizeKatex(raw) }
  } catch {
    return { kind: 'math', fallback: displayMode ? `$$${tex}$$` : `$${tex}$` }
  }
}

// KaTeX 0.19 输出含内联 SVG（\sqrt 伸缩根号）与 MathML 结构层，白名单必须覆盖，否则解包后符号丢失
const KATEX_ALLOWED_TAGS = new Set([
  'span', 'annotation', 'semantics',
  // MathML 结构
  'math', 'mrow', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt', 'mroot', 'mi', 'mn', 'mo', 'mtext',
  'mtable', 'mtr', 'mtd', 'mstyle', 'mspace', 'munder', 'mover', 'munderover', 'menclose', 'mpadded', 'merror', 'mphantom',
  // SVG（KaTeX size-1~6 等差符号用 <svg><path>）
  'svg', 'path', 'g', 'use', 'defs', 'symbol', 'line', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'clippath',
])

/** KaTeX 输出白名单净化：非白名单标签解包、on* 属性与 href/xlink:href 的 javascript: 一律剥离。 */
function sanitizeKatex(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const walk = (node: Element): void => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase()
      if (tag === 'script' || tag === 'style' || tag === 'iframe') {
        child.remove()
        continue
      }
      if (!KATEX_ALLOWED_TAGS.has(tag)) {
        const parent = child.parentNode
        while (child.firstChild) parent?.insertBefore(child.firstChild, child)
        child.remove()
        continue
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        const linkAttr = name === 'href' || name === 'xlink:href'
        const dangerous = name.startsWith('on') || (linkAttr && /^\s*javascript:/i.test(attr.value))
        if (dangerous) child.removeAttribute(attr.name)
      }
      walk(child)
    }
  }
  walk(doc.body)
  return doc.body.innerHTML
}

function splitMath(text: string): Array<{ kind: 'md'; text: string } | { kind: 'math'; tex: string; display: boolean }> {
  const out: Array<{ kind: 'md'; text: string } | { kind: 'math'; tex: string; display: boolean }> = []
  let last = 0
  for (const match of text.matchAll(MATH_RE)) {
    const index = match.index ?? 0
    const display = match[0].startsWith('$$')
    const tex = (display ? match[1] : match[2]).trim()
    // 含 HTML 标签的“公式”实为 MinerU 跨表格的成对 $：按普通文本走 parseRichText，避免吞掉表格
    if (tex.includes('<')) continue
    if (index > last) out.push({ kind: 'md', text: text.slice(last, index) })
    out.push({ kind: 'math', tex, display })
    last = index + match[0].length
  }
  if (last < text.length) out.push({ kind: 'md', text: text.slice(last) })
  return out
}

/** 语料抽取文本常见「】## 标题」行中 ##：换行归一后按块级标题渲染（验收①不留字面 ##） */
function normalizeHeadingBreaks(text: string): string {
  return text.replace(/([^#\n]|^)(#{2,3}\s+)/g, (_m, prefix: string, hashes: string) =>
    (prefix ? `${prefix}\n` : '') + hashes,
  )
}

const items = computed<Item[]>(() => {
  const out: Item[] = []
  for (const piece of splitMath(props.text ?? '')) {
    if (piece.kind === 'math') out.push(renderMath(piece.tex, piece.display))
    else out.push(...parseRichText(normalizeHeadingBreaks(piece.text)).map((block) => ({ kind: 'block' as const, block })))
  }
  return out
})

/** 行内 Markdown：先转义再包 <strong>/<code>，输出可安全 v-html。 */
function inlineHtml(text: string): string {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
}

const headerRowsOf = (block: Block): TableCell[][] => block.table?.header ?? []
const bodyRowsOf = (block: Block): TableCell[][] => block.table?.rows ?? []
const visibleRows = (rows: TableCell[][]): TableCell[][] => rows.slice(0, TABLE_ROW_LIMIT)
const totalRowsOf = (block: Block): number => block.table?.totalRows ?? 0
const colCountOf = (block: Block): number => Math.max(1, ...headerRowsOf(block).map((r) => r.length))
</script>

<template>
  <div class="rich-blocks">
    <template v-for="(item, i) in items" :key="i">
      <span v-if="item.kind === 'math' && item.html" class="rb-math" data-testid="rb-math" v-html="item.html"></span>
      <span v-else-if="item.kind === 'math'" class="rb-math-fallback" data-testid="rb-math-fallback">{{ item.fallback }}</span>
      <h3 v-else-if="item.block.type === 'heading' && item.block.level === 3" class="rb-heading rb-h3" data-testid="rb-heading" v-html="inlineHtml(item.block.text ?? '')"></h3>
      <h4 v-else-if="item.block.type === 'heading'" class="rb-heading rb-h4" data-testid="rb-heading" v-html="inlineHtml(item.block.text ?? '')"></h4>
      <ul v-else-if="item.block.type === 'list'" class="rb-list" data-testid="rb-list">
        <li v-for="(liItem, li) in item.block.items ?? []" :key="li" v-html="inlineHtml(liItem)"></li>
      </ul>
      <div v-else-if="item.block.type === 'table' && item.block.table" class="rb-table-wrap" data-testid="rb-table">
        <table class="rb-table">
          <thead v-if="headerRowsOf(item.block).length > 0">
            <tr v-for="(row, ri) in headerRowsOf(item.block)" :key="ri">
              <th v-for="(cell, ci) in row" :key="ci" :colspan="cell.colspan" :rowspan="cell.rowspan">{{ cell.text }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, ri) in visibleRows(bodyRowsOf(item.block))" :key="ri">
              <td v-for="(cell, ci) in row" :key="ci" :colspan="cell.colspan" :rowspan="cell.rowspan">{{ cell.text }}</td>
            </tr>
            <tr v-if="totalRowsOf(item.block) > TABLE_ROW_LIMIT">
              <td :colspan="colCountOf(item.block)" class="rb-table-more">…（共 {{ totalRowsOf(item.block) }} 行）</td>
            </tr>
          </tbody>
        </table>
      </div>
      <span v-else class="rb-para" v-html="inlineHtml(item.block.text ?? '')"></span>
    </template>
  </div>
</template>

<style scoped>
.rich-blocks { line-height: 1.7; color: var(--el-text-color-primary); }
.rb-para { white-space: pre-wrap; }
.rb-heading { margin: 8px 0 4px; font-size: 14px; font-weight: 600; }
.rb-h3 { font-size: 15px; }
.rb-list { margin: 4px 0 8px; padding-left: 20px; }
.rb-list li { margin: 4px 0; }
.rb-table-wrap { margin: 8px 0; overflow-x: auto; border: 1px solid var(--app-border); border-radius: var(--app-radius-inner); max-width: 100%; }
.rb-table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
.rb-table th, .rb-table td { padding: 6px 10px; border-bottom: 1px solid var(--app-border); text-align: left; white-space: nowrap; }
.rb-table th { background: var(--el-fill-color-light); font-weight: 600; }
.rb-table-more { text-align: center; color: var(--el-text-color-secondary); }
.rb-math { white-space: normal; }
.rb-math-fallback { font-family: var(--el-font-family, inherit); color: var(--el-text-color-secondary); }
</style>
