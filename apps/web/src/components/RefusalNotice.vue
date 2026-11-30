<script setup lang="ts">
import { computed } from 'vue'

import { REFUSAL_CONFIDENCE_LABELS, REFUSAL_COPY } from '@/utils/copy'
import type { QaRefusalReason, RefusalConfidence } from '@ai-rag/contracts'

/**
 * 拒答卡片（T21）：原因 → 独立文案（来自 utils/copy），附置信度与可点推荐问题。
 * 硬约束：拒答必须可观测——不出现「出错了」类含糊文案（验收①）。
 */
const props = defineProps<{ reason: QaRefusalReason; confidence?: RefusalConfidence }>()
const emit = defineEmits<{ (e: 'ask', question: string): void }>()

const copy = computed(() => REFUSAL_COPY[props.reason])
</script>

<template>
  <div class="refusal-notice" data-testid="refusal-notice" role="status">
    <p class="refusal-title" data-testid="refusal-title">{{ copy.title }}</p>
    <p class="refusal-detail">{{ copy.detail }}</p>
    <div class="refusal-meta">
      <el-tag size="small" type="warning" effect="plain" data-testid="refusal-reason-tag">{{ reason }}</el-tag>
      <span v-if="confidence" class="refusal-confidence">{{ REFUSAL_CONFIDENCE_LABELS[confidence] }}</span>
    </div>
    <div class="refusal-suggestions">
      <span class="refusal-suggest-label">试试这些问题：</span>
      <el-button
        v-for="suggestion in copy.suggestions"
        :key="suggestion"
        size="small"
        round
        data-testid="refusal-suggestion"
        @click="emit('ask', suggestion)"
      >{{ suggestion }}</el-button>
    </div>
  </div>
</template>

<style scoped>
/* 主题感知配色（T21 review#1）：EP 的 warning-light-* 不随 html.dark 翻转，
   暗色下浅底+浅色文字对比度仅 1.14:1。这里按主题显式给底/字色，两主题对比度均 ≥4.5:1（WCAG AA）。 */
.refusal-notice {
  padding: 12px 14px;
  border: 1px solid #f5dab1;
  border-left: 3px solid var(--el-color-warning);
  border-radius: var(--app-radius-inner);
  background: #fdf6ec;
}
.refusal-title { margin: 0; font-weight: 600; color: #7c4a03; }
.refusal-detail { margin: 6px 0 0; font-size: 13px; line-height: 1.6; color: #5f4a1f; }
.refusal-meta { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.refusal-confidence { font-size: 12px; color: #6b5b3a; }
.refusal-suggestions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.refusal-suggest-label { font-size: 12px; color: #6b5b3a; }

html.dark .refusal-notice { background: #2b2111; border-color: rgba(230, 162, 60, 0.35); }
html.dark .refusal-title { color: #f0c674; }
html.dark .refusal-detail { color: #d9c49a; }
html.dark .refusal-confidence,
html.dark .refusal-suggest-label { color: #b8a878; }
</style>
