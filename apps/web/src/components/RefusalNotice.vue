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
.refusal-notice { padding: 12px 14px; border: 1px solid var(--el-color-warning-light-5); border-left: 3px solid var(--el-color-warning); border-radius: var(--app-radius-inner); background: var(--el-color-warning-light-9); }
.refusal-title { margin: 0; font-weight: 600; }
.refusal-detail { margin: 6px 0 0; font-size: 13px; color: var(--el-text-color-regular); line-height: 1.6; }
.refusal-meta { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.refusal-confidence { font-size: 12px; color: var(--el-text-color-secondary); }
.refusal-suggestions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.refusal-suggest-label { font-size: 12px; color: var(--el-text-color-secondary); }
</style>
