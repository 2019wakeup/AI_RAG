<script setup lang="ts">
import { computed, ref } from 'vue'

import NeedInfoForm from '@/components/NeedInfoForm.vue'
import QaAnswer from '@/components/QaAnswer.vue'
import RichBlocks from '@/components/RichBlocks.vue'
import RefusalNotice from '@/components/RefusalNotice.vue'
import { useEvidenceAnchor } from '@/composables/useEvidenceAnchor'
import { ERROR_COPY, QA_EMPTY_GUIDE, QA_EXAMPLE_QUESTIONS, QA_LOADING_HINT } from '@/utils/copy'
import { DOC_TYPE_LABELS } from '@/utils/labels'
import { useQaStore } from '@/stores/qa'
import type { QaCitation, QaRequest, RefusalConfidence } from '@ai-rag/contracts'

/**
 * 问答视图（T13 主链路 + T14 角标定位 + T21 拒答/追问/空态收口）。
 * 全部文案来自 utils/copy.ts；拒答卡片与后端 refusalReason 枚举一一对应。
 */
const store = useQaStore()
const question = ref('')
const { highlightId, flashId, anchorTo } = useEvidenceAnchor()

function onCite(citation: QaCitation): void {
  void anchorTo(citation.chunkId)
}

const refusalConfidence = computed<RefusalConfidence | undefined>(
  () => store.trace?.refusalConfidence as RefusalConfidence | undefined,
)

const errorTitle = computed(() =>
  store.errorKind ? ERROR_COPY[store.errorKind] : '问答请求失败，请重试。',
)

function ask(q?: string): void {
  const text = (q ?? question.value).trim()
  if (!text || store.status === 'loading') return
  question.value = text
  void store.askStreaming({ question: text })
}

/** 追问表单提交：拼回槽位的完整问题 + 结构化 needInfoAnswers（passthrough 扩展字段） */
function onSupplement(request: QaRequest): void {
  question.value = request.question
  void store.askStreaming(request)
}
</script>

<template>
  <div class="qa-page">
    <header class="qa-header">
      <h2>智能问答</h2>
      <p class="qa-subtitle">基于领域语料检索作答，每个结论可点开原文证据；证据不足会明确拒答。</p>
    </header>

    <div class="qa-input-row">
      <el-input
        v-model="question"
        data-testid="qa-input"
        placeholder="输入一个沥青路面养护材料问题，如：SBS 改性沥青软化点要求"
        maxlength="2000"
        :disabled="store.status === 'loading'"
        @keydown.enter.exact.prevent="ask()"
      />
      <el-button
        type="primary"
        data-testid="qa-submit"
        :loading="store.status === 'loading'"
        :disabled="!question.trim() || store.status === 'loading'"
        @click="ask()"
      >提问</el-button>
      <el-button v-if="store.status === 'loading'" data-testid="qa-cancel" @click="store.cancel()">取消</el-button>
    </div>

    <!-- 空态：引导 + 示例问题 -->
    <div v-if="store.status === 'idle' && !store.hasResult" class="qa-empty" data-testid="qa-empty">
      <p>{{ QA_EMPTY_GUIDE }}</p>
      <div class="qa-examples">
        <el-button
          v-for="example in QA_EXAMPLE_QUESTIONS"
          :key="example"
          size="small"
          round
          data-testid="qa-example"
          @click="ask(example)"
        >{{ example }}</el-button>
      </div>
    </div>

    <!-- 加载态：骨架屏 + 已到达的部分答案 -->
    <div v-else-if="store.status === 'loading'" class="qa-loading" data-testid="qa-loading">
      <el-skeleton :rows="3" animated />
      <p v-if="store.partialAnswer" class="qa-partial">{{ store.partialAnswer }}</p>
      <p class="qa-loading-hint">{{ QA_LOADING_HINT }}</p>
    </div>

    <!-- 错误态：归一文案 + 重试 -->
    <el-alert
      v-else-if="store.status === 'error'"
      type="error"
      data-testid="qa-error"
      :closable="false"
      show-icon
    >
      <template #title>{{ errorTitle }}</template>
      <template #default>
        <p v-if="store.errorMessage" class="qa-error-detail">{{ store.errorMessage }}</p>
        <el-button size="small" type="primary" plain data-testid="qa-retry" @click="store.retry()">重试</el-button>
        <span v-if="store.partialAnswer" class="qa-partial-hint">以下为失败前已生成部分：</span>
        <p v-if="store.partialAnswer" class="qa-partial">{{ store.partialAnswer }}</p>
      </template>
    </el-alert>

    <!-- 答案态 -->
    <template v-else-if="store.response">
      <el-card shadow="never" class="qa-answer" data-testid="qa-answer">
        <template #header>答案</template>
        <RefusalNotice
          v-if="store.refused"
          data-testid="qa-refusal"
          :reason="store.refusalReason ?? 'insufficient_evidence'"
          :confidence="refusalConfidence"
          @ask="ask"
        />
        <NeedInfoForm
          v-else-if="store.needInfo.length"
          data-testid="qa-needinfo"
          :need-info="store.needInfo"
          :question="store.response?.question ?? question"
          @submit="onSupplement"
        />
        <QaAnswer v-if="store.answer" :answer="store.answer" :citations="store.citations" @cite="onCite" />
        <p class="qa-trace" data-testid="qa-trace">
          命中 {{ store.trace?.hitCount ?? 0 }} 块 · 引用 {{ store.citations.length }} 条
          <template v-if="store.trace?.retrievalMs != null"> · 检索 {{ store.trace.retrievalMs }} ms</template>
          <el-tag v-if="store.degraded" size="small" type="warning" data-testid="qa-degraded-tag">降级模式</el-tag>
        </p>
      </el-card>

      <el-card shadow="never" class="qa-evidence" data-testid="qa-evidence">
        <template #header>证据（{{ store.citations.length }}）</template>
        <el-empty v-if="store.citations.length === 0" description="本次没有可引用的原文证据" :image-size="48" />
        <div v-else>
          <div
            v-for="citation in store.citations"
            :key="citation.chunkId"
            class="qa-citation"
            :class="{ 'is-highlighted': highlightId === citation.chunkId, 'is-flash': flashId === citation.chunkId }"
            :data-evidence-id="citation.chunkId"
          >
            <div class="qa-citation-head">
              <span class="qa-cite-n" data-testid="qa-cite-n">[{{ citation.n }}]</span>
              <el-tag size="small" effect="plain">{{ DOC_TYPE_LABELS[citation.docType] ?? citation.docType }}</el-tag>
              <span class="qa-citation-source">{{ citation.title ?? citation.sourceDocId }}</span>
            </div>
            <RichBlocks class="qa-citation-snippet" :text="citation.snippet" />
          </div>
        </div>
      </el-card>
    </template>
  </div>
</template>

<style scoped>
.qa-page { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.qa-header h2 { margin: 0; font-size: 20px; }
.qa-subtitle { margin: 4px 0 0; font-size: 13px; color: var(--el-text-color-secondary); }
.qa-input-row { display: flex; gap: 8px; }
/* T21 review#2：375px 下输入行换行，按钮不再越界裁切 */
@media (max-width: 767px) {
  .qa-input-row { flex-wrap: wrap; }
  .qa-input-row .el-input { flex: 1 1 100%; }
}
.qa-empty { padding: 40px 16px; text-align: center; color: var(--el-text-color-secondary); border: 1px dashed var(--app-border); border-radius: var(--app-radius-inner); }
.qa-examples { display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.qa-loading-hint { font-size: 12px; color: var(--el-text-color-placeholder); }
.qa-partial { margin: 8px 0 0; white-space: pre-line; color: var(--el-text-color-regular); }
.qa-partial-hint { display: block; margin-top: 6px; font-size: 12px; color: var(--el-text-color-secondary); }
.qa-error-detail { margin: 0 0 6px; font-size: 12px; }
.qa-trace { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 12px; color: var(--el-text-color-secondary); }
.qa-citation { padding: 10px 0; border-top: 1px solid var(--app-border); border-left: 3px solid transparent; padding-left: 8px; transition: background 0.18s ease, border-color 0.18s ease; }
.qa-citation.is-highlighted { border-left-color: var(--el-color-primary); }
.qa-citation.is-flash { background: var(--el-color-primary-light-8); }
.qa-citation:first-child { border-top: none; }
.qa-citation-head { display: flex; align-items: center; gap: 8px; }
.qa-cite-n { font-weight: 600; color: var(--el-color-primary); }
.qa-citation-source { font-size: 12px; color: var(--el-text-color-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qa-citation-snippet { margin: 6px 0 0; font-size: 13px; line-height: 1.6; color: var(--el-text-color-regular); }
</style>
