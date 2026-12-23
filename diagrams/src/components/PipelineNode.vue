<script setup lang="ts">
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import type { LaidNode } from '../layout/layout'
import { shapePaths } from '../layout/shapes'
import type { StepState } from '../pipeline/types'

// A node of a pipeline on its drawing: its id over its type, the colour of
// where the type comes from (a plugin's), and the state of the node in the
// run shown. The trigger is a pill, a choice a rhombus over its exits. The
// handles join nodes in the editor: an exit has its own.
const props = defineProps<{
  data: {
    node: LaidNode
    id: string
    use: string
    trigger: boolean
    plugin: boolean
    unknown: boolean
    step?: StepState
    stepLabel?: string
    /** The exit a choice took. */
    taken?: string
    editable?: boolean
    selected?: boolean
  }
}>()

const n = computed(() => props.data.node)
const place = (b: { x: number; y: number; w: number; h: number }) => ({ left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` })
</script>

<template>
  <div
    v-if="n.body"
    class="pd-pnode pd-pchoice"
    :data-unknown="data.unknown ? '' : undefined"
    :data-status="data.step?.status"
    :data-editable="data.editable ? '' : undefined"
    :data-selected="data.selected ? '' : undefined"
    :style="{ width: `${n.w}px`, height: `${n.h}px` }"
    :title="data.step?.error || data.step?.note || undefined"
  >
    <span class="pd-pchoice__body" :style="place(n.body)">
      <svg class="pd-pchoice__shape" :width="n.body.w" :height="n.body.h" aria-hidden="true"><path :d="shapePaths('decision', n.body.w, n.body.h)[0]" /></svg>
      <span class="pd-pnode__id">{{ data.id }}</span>
      <span v-if="data.step" class="pd-pnode__status" :aria-label="data.stepLabel">
        <span class="pd-pnode__dot" aria-hidden="true" />{{ data.stepLabel }}
      </span>
    </span>
    <span
      v-for="p in n.portBoxes"
      :key="p.id"
      class="pd-pchoice__exit"
      :data-exit="p.id"
      :data-taken="data.taken === p.id ? '' : undefined"
      :data-missed="data.taken && data.taken !== p.id ? '' : undefined"
      :style="place(p)"
    >
      {{ p.id }}
      <Handle :id="p.id" type="source" :position="Position.Bottom" :connectable="!!data.editable" />
    </span>
    <Handle type="target" :position="Position.Top" :connectable="!!data.editable" />
  </div>
  <div
    v-else
    class="pd-pnode"
    :data-trigger="data.trigger ? '' : undefined"
    :data-plugin="data.plugin ? '' : undefined"
    :data-unknown="data.unknown ? '' : undefined"
    :data-status="data.step?.status"
    :data-editable="data.editable ? '' : undefined"
    :data-selected="data.selected ? '' : undefined"
    :style="{ width: `${n.w}px`, height: `${n.h}px` }"
    :title="data.step?.error || data.step?.note || undefined"
  >
    <span class="pd-pnode__id">{{ data.id }}</span>
    <span class="pd-pnode__use">{{ data.use }}</span>
    <span v-if="data.step" class="pd-pnode__status" :aria-label="data.stepLabel">
      <span class="pd-pnode__dot" aria-hidden="true" />{{ data.stepLabel }}<template v-if="(data.step.attempt ?? 1) > 1"> ×{{ data.step.attempt }}</template>
    </span>
    <Handle v-if="!data.trigger" type="target" :position="Position.Top" :connectable="!!data.editable" />
    <Handle type="source" :position="Position.Bottom" :connectable="!!data.editable" />
  </div>
</template>
