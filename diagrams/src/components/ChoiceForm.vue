<script setup lang="ts">
import { computed, ref } from 'vue'
import ExprInput from './ExprInput.vue'
import { ancestors } from '../pipeline/read'
import type { ExprSuggestion } from '../pipeline/expr'
import type { PipelineOp } from '../pipeline/edit'
import type { Pipeline, PipelineNode } from '../pipeline/types'
import type { PipelineLabels } from '../labels'

// The exits of a choice, in the order they are tried, its default last:
// each with its name, its condition, the nodes that start from it (more
// are joined from a menu, so without the mouse) and, when none does,
// whether the run ends there. What the user does comes out as operations.
const props = defineProps<{
  pipeline: Pipeline
  node: PipelineNode
  suggestions: ExprSuggestion[]
  labels: PipelineLabels
  /** The exit the run shown took. */
  taken?: string
}>()
const emit = defineEmits<{ ops: [ops: PipelineOp[], key?: string] }>()

const exits = computed(() => props.node.exits ?? [])
const cases = computed(() => exits.value.filter((x) => !x.fallback).length)
const followers = (exit: string) => props.pipeline.nodes.filter((n) => n.after.includes(`${props.node.id}.${exit}`)).map((n) => n.id)
// Where an exit may lead: not to the choice, nor to what runs before it.
const targets = computed(() => {
  const before = ancestors(props.pipeline, props.node.id)
  return props.pipeline.nodes.map((n) => n.id).filter((id) => id !== props.node.id && !before.has(id))
})
const picked = ref<Record<string, string>>({})
function connect(exit: string) {
  const to = picked.value[exit]
  if (!to) return
  delete picked.value[exit]
  emit('ops', [{ op: 'connect', from: `${props.node.id}.${exit}`, to }])
}
function rename(exit: string, e: Event) {
  const el = e.target as HTMLInputElement
  const to = el.value.trim()
  if (to && to !== exit) emit('ops', [{ op: 'renameExit', id: props.node.id, exit, to }])
  // The field says what the YAML has: a name taken comes back drawn again.
  el.value = exit
}
</script>

<template>
  <div class="pd-exits">
    <h4>{{ labels.exits }}</h4>
    <fieldset v-for="(x, i) in exits" :key="i" class="pd-exit" :data-exit="x.name" :data-taken="x.name === taken ? '' : undefined">
      <legend>
        {{ x.fallback ? labels.exitFallback : labels.exitCase(i + 1) }}<template v-if="x.name === taken"> — {{ labels.exitTaken }}</template>
      </legend>
      <span class="pd-form__row">
        <input data-field="exit-name" :value="x.name" :aria-label="labels.exitName" spellcheck="false" @change="rename(x.name, $event)" />
        <span class="pd-form__moves">
          <template v-if="!x.fallback">
            <button type="button" data-action="exit-up" :disabled="i === 0" :title="labels.exitUp" :aria-label="`${labels.exitUp}: ${x.name}`" @click="emit('ops', [{ op: 'moveExit', id: node.id, exit: x.name, by: -1 }])">↑</button>
            <button type="button" data-action="exit-down" :disabled="i === cases - 1" :title="labels.exitDown" :aria-label="`${labels.exitDown}: ${x.name}`" @click="emit('ops', [{ op: 'moveExit', id: node.id, exit: x.name, by: 1 }])">↓</button>
          </template>
          <button
            type="button"
            data-action="exit-remove"
            :disabled="followers(x.name).length > 0"
            :title="followers(x.name).length ? labels.exitInUse : labels.exitRemove"
            :aria-label="`${labels.exitRemove}: ${x.name}`"
            @click="emit('ops', [{ op: 'removeExit', id: node.id, exit: x.name }])"
          >✕</button>
        </span>
      </span>
      <ExprInput
        v-if="!x.fallback"
        field="exit-when"
        :value="x.when"
        :suggestions="suggestions"
        :label="`${labels.exitWhen}: ${x.name}`"
        placeholder="{{ trigger.kind == &quot;a&quot; }}"
        @input="(v) => emit('ops', [{ op: 'setExit', id: node.id, exit: x.name, when: v }], `exit:${node.id}:${x.name}`)"
      />
      <p class="pd-exit__leads">
        {{ labels.exitLeads }}:
        <span v-for="f in followers(x.name)" :key="f" class="pd-chip">{{ f }}
          <button type="button" :aria-label="`${labels.remove} ${x.name} → ${f}`" @click="emit('ops', [{ op: 'disconnect', from: `${node.id}.${x.name}`, to: f }])">✕</button>
        </span>
        <label v-if="!followers(x.name).length" class="pd-exit__ends">
          <input type="checkbox" data-field="exit-ends" :checked="x.ends" @change="emit('ops', [{ op: 'setExit', id: node.id, exit: x.name, ends: ($event.target as HTMLInputElement).checked }])" />
          {{ labels.exitEnds }}
        </label>
      </p>
      <span v-if="targets.some((t) => !followers(x.name).includes(t))" class="pd-form__row">
        <select v-model="picked[x.name]" data-field="exit-to" :aria-label="`${labels.exitTo}: ${x.name}`">
          <option :value="undefined">{{ labels.exitTo }}…</option>
          <option v-for="t in targets.filter((t) => !followers(x.name).includes(t))" :key="t" :value="t">{{ t }}</option>
        </select>
        <button type="button" data-action="exit-connect" :disabled="!picked[x.name]" @click="connect(x.name)">{{ labels.exitConnect }}</button>
      </span>
    </fieldset>
    <span class="pd-form__row">
      <button type="button" data-action="add-exit" @click="emit('ops', [{ op: 'addExit', id: node.id }])">{{ labels.addExit }}</button>
      <button v-if="cases === exits.length" type="button" data-action="add-fallback" @click="emit('ops', [{ op: 'addExit', id: node.id, fallback: true }])">{{ labels.addFallback }}</button>
    </span>
    <p class="pd-editor__hint">{{ labels.exitsHint }}</p>
  </div>
</template>
