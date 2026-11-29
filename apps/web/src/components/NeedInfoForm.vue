<script setup lang="ts">
import { computed, reactive, watch } from 'vue'

import { FIELD_REGISTRY } from '@ai-rag/contracts'
import { QA_NEEDINFO_SUBMIT, QA_NEEDINFO_TITLE } from '@/utils/copy'
import type { QaRequest } from '@ai-rag/contracts'

/**
 * 追问表单（T21）：把后端 `needInfo: string[]`（`请补充<label>（例如：x）`）映射回
 * `FIELD_REGISTRY` 槽位渲染控件；提交时把用户选择**拼回问题文本**（后端只读 question，
 * 拼回后缺槽判据即满足），并附带结构化 `needInfoAnswers`（QaRequest 为 passthrough，允许扩展）。
 */
const props = defineProps<{ needInfo: string[]; question: string }>()
const emit = defineEmits<{ (e: 'submit', request: QaRequest): void }>()

interface FormSlot {
  key: string
  label: string
  control: string
  options: { label: string; value: string }[]
  example?: string
}

const slots = computed<FormSlot[]>(() => {
  const found: FormSlot[] = []
  for (const text of props.needInfo) {
    for (const [key, def] of Object.entries(FIELD_REGISTRY)) {
      if (text.includes(`请补充${def.label}`) && !found.some((s) => s.key === key)) {
        const example = text.match(/（例如：(.+)）/)?.[1]
        found.push({ key, label: def.label, control: def.control, options: def.options ?? [], ...(example ? { example } : {}) })
      }
    }
  }
  return found
})

const answers = reactive<Record<string, string | string[]>>({})
watch(
  slots,
  (list) => {
    for (const slot of list) {
      if (answers[slot.key] === undefined) answers[slot.key] = slot.control === 'checkbox' ? [] : ''
    }
  },
  { immediate: true },
)

const asArray = (value: string | string[] | undefined): string[] => (Array.isArray(value) ? value : [])
const asText = (value: string | string[] | undefined): string => (typeof value === 'string' ? value : '')

function labelOf(slot: FormSlot, value: string): string {
  return slot.options.find((option) => option.value === value)?.label ?? value
}

const canSubmit = computed(() =>
  slots.value.every((slot) => {
    const value = answers[slot.key]
    return Array.isArray(value) ? value.length > 0 : value.trim() !== ''
  }),
)

function submit(): void {
  if (!canSubmit.value) return
  const parts: string[] = []
  const needInfoAnswers: Record<string, string> = {}
  for (const slot of slots.value) {
    const raw = answers[slot.key]
    const labels = (Array.isArray(raw) ? raw : [raw]).map((value) => labelOf(slot, value))
    parts.push(`${slot.label}：${labels.join('、')}`)
    needInfoAnswers[slot.key] = labels.join('、')
  }
  emit('submit', { question: `${props.question}；${parts.join('；')}`, needInfoAnswers })
}
</script>

<template>
  <div class="needinfo-form" data-testid="needinfo-form">
    <p class="needinfo-title">{{ QA_NEEDINFO_TITLE }}</p>
    <div v-for="slot in slots" :key="slot.key" class="needinfo-row" :data-testid="`needinfo-row-${slot.key}`">
      <span class="needinfo-label">{{ slot.label }}</span>
      <el-select
        v-if="slot.control === 'select'"
        :model-value="asText(answers[slot.key])"
        :placeholder="slot.example ?? '请选择'"
        size="small"
        @update:model-value="answers[slot.key] = String($event)"
      >
        <el-option v-for="option in slot.options" :key="option.value" :label="option.label" :value="option.value" />
      </el-select>
      <el-checkbox-group
        v-else-if="slot.control === 'checkbox'"
        :model-value="asArray(answers[slot.key])"
        size="small"
        @update:model-value="answers[slot.key] = $event as string[]"
      >
        <el-checkbox v-for="option in slot.options" :key="option.value" :value="option.value">{{ option.label }}</el-checkbox>
      </el-checkbox-group>
      <el-input
        v-else
        :model-value="asText(answers[slot.key])"
        :placeholder="slot.example ?? '请输入'"
        size="small"
        @update:model-value="answers[slot.key] = String($event)"
      />
    </div>
    <el-button type="primary" size="small" :disabled="!canSubmit" data-testid="needinfo-submit" @click="submit">
      {{ QA_NEEDINFO_SUBMIT }}
    </el-button>
  </div>
</template>

<style scoped>
.needinfo-form { padding: 12px 14px; border: 1px solid var(--app-border); border-radius: var(--app-radius-inner); }
.needinfo-title { margin: 0 0 10px; font-weight: 600; }
.needinfo-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.needinfo-label { min-width: 96px; font-size: 13px; color: var(--el-text-color-secondary); }
</style>
