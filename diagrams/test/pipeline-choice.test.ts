// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import {
  PipelineEditor,
  PipelineView,
  PipelineEditError,
  ancestors,
  completeExpr,
  editPipeline,
  exprAt,
  layoutGraph,
  pipelineGraph,
  readPipeline,
  type NodeTypeInfo,
  type PipelineOp,
  type RunState,
} from '../src'

const FORK = `# Icons and photos are worked in two ways.
trigger: {on: external}
nodes:
  - id: kind # what came
    use: choice
    with:
      cases:
        - {exit: icons, when: '{{ trigger.images == "icons" }}'}
        - {exit: photos, when: '{{ trigger.images == "photos" }}'}
      default: other
      end: [other]
  - {id: small, use: note.write, after: [kind.icons], with: {path: a}}
  - {id: large, use: note.write, after: [kind.photos], with: {path: b}}
  - id: both
    use: note.write
    after: [small, large]
    with: {path: 'out/{{ kind.exit }}'}
`
const pipe = (src: string) => readPipeline(src).pipeline!
const afters = (src: string) => Object.fromEntries(pipe(src).nodes.map((n) => [n.id, n.after]))
const exits = (src: string, id = 'kind') => pipe(src).nodes.find((n) => n.id === id)!.exits!.map((e) => `${e.name}${e.fallback ? '*' : ''}${e.ends ? '!' : ''}`)
function apply(src: string, ops: PipelineOp | PipelineOp[]) {
  const r = editPipeline(src, ops)
  expect(readPipeline(r.source).problems, r.source).toEqual([])
  return r.source
}

describe('a choice read and drawn', () => {
  it('reads the exits, and the nodes that start from them', () => {
    const { problems } = readPipeline(FORK)
    expect(problems).toEqual([])
    expect(exits(FORK)).toEqual(['icons', 'photos', 'other*!'])
    expect([...ancestors(pipe(FORK), 'both')].sort()).toEqual(['kind', 'large', 'small'])
    expect(pipe(FORK).nodes[1]!.exits).toBeUndefined()
  })

  it('says on its line what names no exit', () => {
    const says = (after: string) => readPipeline(FORK.replace('after: [kind.icons]', `after: [${after}]`)).problems
    expect(says('kind.icon')).toEqual([{ line: 12, message: 'node small: after names "kind.icon", but the choice "kind" has no exit "icon" (icons, photos, other)' }])
    expect(says('kind')[0]!.message).toContain('without its exit')
    expect(says('large.yes')[0]!.message).toContain('"large" has no exits')
    expect(says('zz.yes')[0]!.message).toBe('node small: after names "zz.yes", which is not a node')
  })

  it('draws a rhombus with its exits as ports, and lays the ports out over what they lead to', () => {
    const g = pipelineGraph(pipe(FORK))
    expect(g.nodes.find((n) => n.id === 'kind')).toMatchObject({ shape: 'decision', ports: ['icons', 'photos', 'other'] })
    expect(g.edges.map((e) => [e.id, e.port])).toEqual([
      ['trigger->kind', undefined],
      ['kind.icons->small', 'icons'],
      ['kind.photos->large', 'photos'],
      ['small->both', undefined],
      ['large->both', undefined],
    ])
    const at = { trigger: { x: 0, y: 0, w: 0, h: 0 }, kind: { x: 200, y: 100, w: 0, h: 0 }, small: { x: 600, y: 300, w: 0, h: 0 }, large: { x: 0, y: 300, w: 0, h: 0 }, both: { x: 200, y: 500, w: 0, h: 0 } }
    for (const fixed of [{}, at]) {
      const l = layoutGraph(g, (t) => t.length * 7, fixed)
      const kind = l.nodes.find((n) => n.id === 'kind')!
      if (fixed === at) expect(kind.portBoxes!.map((p) => p.id)).toEqual(['photos', 'icons', 'other'])
      for (const e of l.edges.filter((x) => x.port)) {
        const p = kind.portBoxes!.find((x) => x.id === e.port)!
        expect(e.points[0]).toEqual({ x: kind.x + p.x + p.w / 2, y: kind.y + p.y + p.h })
      }
      // The edge into the choice ends on the rhombus, not on the row of exits.
      const last = l.edges.find((e) => e.to === 'kind')!.points.at(-1)!
      expect(last.y).toBeLessThanOrEqual(kind.y + kind.body!.h)
    }
  })

  it('lays out a pipeline without a choice as before', () => {
    const g = pipelineGraph(pipe('nodes:\n  - {id: a, use: x}\n  - {id: b, use: y}\n'))
    const floor = (t: string) => Math.max(t.length * 7, 92)
    expect(layoutGraph(g, (t) => t.length * 7, {}, 92)).toEqual(layoutGraph(g, floor))
    expect(g.nodes[1]).toEqual({ id: 'a', label: 'a\nx', shape: 'box', cls: '', link: '', group: '', depth: 1 })
  })
})

describe('a choice edited', () => {
  it('renames an exit where it is named, and nothing else', () => {
    const src = FORK.replace("path: 'out/{{ kind.exit }}'", `path: 'out/icons', body: '{{ kind.exit == "icons" }} {{ "icons" != kind.exit }} {{ small.path == "icons" }}'`)
    const out = apply(src, { op: 'renameExit', id: 'kind', exit: 'icons', to: 'drawings' })
    expect(out).toBe(
      src
        .replace('{exit: icons', '{exit: drawings')
        .replace('[kind.icons]', '[kind.drawings]')
        .replace('kind.exit == "icons"', 'kind.exit == "drawings"')
        .replace('"icons" != kind', '"drawings" != kind'),
    )
    expect(exits(apply(FORK, { op: 'renameExit', id: 'kind', exit: 'other', to: 'rest' }))).toEqual(['icons', 'photos', 'rest*!'])
    expect(() => editPipeline(FORK, { op: 'renameExit', id: 'kind', exit: 'icons', to: 'photos' })).toThrow('already')
    expect(() => editPipeline(FORK, { op: 'renameExit', id: 'kind', exit: 'icons', to: 'No way' })).toThrow('no exit')
    expect(() => editPipeline(FORK, { op: 'renameExit', id: 'small', exit: 'icons', to: 'x' })).toThrow('not a choice')
  })

  it('adds, orders, sets and removes exits; one in use stays', () => {
    const out = apply(FORK, [
      { op: 'addExit', id: 'kind' },
      { op: 'moveExit', id: 'kind', exit: 'exit', by: -1 },
      { op: 'setExit', id: 'kind', exit: 'exit', when: '{{ trigger.n == 1 }}', ends: true },
    ])
    expect(out).toContain(`"icons" }}'}\n        - {exit: exit, when: "{{ trigger.n == 1 }}"}\n        - {exit: photos`)
    expect(out).toContain('end: [other, exit]')
    expect(apply(out, { op: 'removeExit', id: 'kind', exit: 'exit' })).toBe(FORK)
    const none = apply(FORK, { op: 'removeExit', id: 'kind', exit: 'other' })
    expect(none).toBe(FORK.replace('      default: other\n      end: [other]\n', ''))
    expect(exits(apply(none, { op: 'addExit', id: 'kind', fallback: true }))).toEqual(['icons', 'photos', 'other*'])
    expect(() => editPipeline(FORK, { op: 'removeExit', id: 'kind', exit: 'icons' })).toThrow('starts from')
    expect(() => editPipeline(FORK, { op: 'addExit', id: 'kind', fallback: true })).toThrow('default already')
  })

  it('joins from an exit, or from the first one nothing starts from', () => {
    const one = apply(FORK, { op: 'connect', from: 'kind.photos', to: 'small' })
    expect(afters(one).small).toEqual(['kind.icons', 'kind.photos'])
    const other = apply(FORK, { op: 'connect', from: 'kind', to: 'both' })
    expect(afters(other).both).toEqual(['small', 'large', 'kind.other'])
    // Something runs after it now: it is no end.
    expect(other).not.toContain('end:')
    expect(afters(apply(FORK, [{ op: 'connect', from: 'small', to: 'large' }, { op: 'disconnect', from: 'kind.photos', to: 'large' }])).large).toEqual(['small'])
    expect(() => editPipeline(FORK, { op: 'connect', from: 'kind.zz', to: 'both' })).toThrow(PipelineEditError)
    expect(() => editPipeline(FORK, { op: 'connect', from: 'kind.icons', to: 'kind' })).toThrow('itself')
  })

  it('adds a choice ready to fill, and a node after it from a free exit', () => {
    const src = 'nodes:\n  - {id: a, use: starlark}\n'
    const r = editPipeline(src, [
      { op: 'addNode', use: 'choice' },
      { op: 'addNode', use: 'starlark' },
      { op: 'addNode', use: 'note.write' },
      { op: 'connect', from: 'choice', to: 'write' },
    ])
    expect(r.source).toBe(
      src +
        '  - id: choice\n    use: choice\n    with:\n      cases:\n        - {exit: yes}\n      default: no\n' +
        '  - id: starlark\n    use: starlark\n    after: [choice.yes]\n  - id: write\n    use: note.write\n    after: [starlark, choice.no]\n',
    )
    expect(readPipeline(r.source).problems).toEqual([])
  })

  it('renames and removes the choice, and what is before it', () => {
    const src = FORK.replace("path: 'out/{{ kind.exit }}'", `path: '{{ "kind" == kind.exit }}', body: '{{ kind.exit == "kind" }}'`)
    const out = apply(src, { op: 'renameNode', id: 'kind', to: 'fork' })
    expect(out).toBe(src.replace('id: kind ', 'id: fork ').replaceAll('[kind.', '[fork.').replaceAll('kind.exit', 'fork.exit'))
    expect(afters(apply(FORK, { op: 'removeNode', id: 'kind' }))).toEqual({ small: [], large: [], both: ['small', 'large'] })
    expect(afters(apply(FORK, { op: 'removeNode', id: 'small' })).both).toEqual(['kind.icons', 'large'])
  })

  it('turns a node into a choice and back', () => {
    const src = 'nodes:\n  - {id: a, use: starlark}\n  - {id: b, use: starlark}\n'
    const out = apply(src, { op: 'setUse', id: 'a', use: 'choice' })
    expect(exits(out, 'a')).toEqual(['yes', 'no*'])
    expect(afters(out).b).toEqual(['a.yes'])
    expect(afters(apply(out, { op: 'setUse', id: 'a', use: 'starlark' })).b).toEqual(['a'])
  })

  it('offers references on both sides of a comparison', () => {
    const right = '{{ a.b == tri }}'
    expect(exprAt(right, 13)).toEqual({ query: 'tri', start: 10 })
    expect(completeExpr(right, 13, 'trigger.x').text).toBe('{{ a.b == trigger.x }}')
    expect(completeExpr('{{ tri == "x" }}', 6, 'trigger.x')).toEqual({ text: '{{ trigger.x == "x" }}', cursor: 12 })
    expect(exprAt('{{ a == "x', 10)).toBeNull()
    expect(exprAt('{{ a == "b == c', 15)).toBeNull()
  })
})

describe('a choice in the editor', () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
    globalThis.DOMMatrixReadOnly ??= class {
      m22 = 1
    } as unknown as typeof DOMMatrixReadOnly
  })
  const CATALOG: NodeTypeInfo[] = [
    { type: 'choice', group: 'base', input_schema: { type: 'object', properties: { cases: { type: 'array' } } }, output_schema: { type: 'object', properties: { exit: { type: 'string' } } } },
    { type: 'note.write', group: 'base', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
  ]
  const settle = async () => {
    await flushPromises()
    await nextTick()
    await flushPromises()
  }
  const RUN: RunState = { status: 'done', steps: { kind: { status: 'done', output: { exit: 'icons' } }, small: { status: 'done' }, large: { status: 'skipped', note: 'kind took icons' }, both: { status: 'done' } } }

  it('has a form for the exits, all from the keyboard', async () => {
    const source = ref(FORK)
    const Host = defineComponent({ setup: () => () => h(PipelineEditor, { source: source.value, catalog: CATALOG, run: RUN, 'onUpdate:source': (s: string) => (source.value = s) }) })
    const w = mount(Host, { attachTo: document.body })
    await settle()
    const node = (id: string) => w.findAll('.vue-flow__node').find((n) => n.attributes('data-id') === id)!
    expect(node('kind').findAll('.pd-pchoice__exit').map((x) => [x.text(), x.attributes('data-taken')])).toEqual([['icons', ''], ['photos', undefined], ['other', undefined]])
    expect(node('kind').attributes('aria-label')).toBe('kind, choice: icons, photos, other')
    await node('kind').trigger('keydown', { key: 'Enter' })
    await settle()
    const exit = (name: string) => w.find(`.pd-exit[data-exit="${name}"]`)
    expect(w.findAll('.pd-exit').map((x) => x.attributes('data-exit'))).toEqual(['icons', 'photos', 'other'])
    expect(exit('icons').find('legend').text()).toContain('taken in this run')
    expect(exit('icons').find('[data-action="exit-remove"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-field="with-cases"]').exists()).toBe(false)
    await exit('icons').find('[data-field="exit-name"]').setValue('drawings')
    await settle()
    expect(afters(source.value).small).toEqual(['kind.drawings'])
    await exit('other').find('[data-field="exit-to"]').setValue('both')
    await exit('other').find('[data-action="exit-connect"]').trigger('click')
    await settle()
    expect(afters(source.value).both).toEqual(['small', 'large', 'kind.other'])
    await w.find('[data-action="add-exit"]').trigger('click')
    await settle()
    await exit('exit').find('[data-field="exit-when"]').setValue('{{ trigger.a }}')
    await exit('exit').find('[data-field="exit-ends"]').setValue(true)
    expect(source.value).toContain('- {exit: exit, when: "{{ trigger.a }}"}')
    expect(source.value).toContain('end: [exit]')
    // A name taken is refused, said, and the field goes back.
    await exit('exit').find('[data-field="exit-name"]').setValue('photos')
    await settle()
    expect((exit('exit').find('[data-field="exit-name"]').element as HTMLInputElement).value).toBe('exit')
    expect(w.find('[role="alert"]').text()).toContain('already')
    w.unmount()
  })

  it('writes a condition typed a key at a time in quotes that need no escapes', () => {
    const typed = '{{ trigger.kind == "a" }}'
    for (const [id, op] of [
      ['kind', (v: string): PipelineOp => ({ op: 'setExit', id: 'kind', exit: 'icons', when: v })],
      ['small', (v: string): PipelineOp => ({ op: 'setNodeField', id: 'small', field: 'when', value: v })],
    ] as const) {
      let src = editPipeline(FORK, op('')).source
      for (let i = 1; i <= typed.length; i++) src = editPipeline(src, op(typed.slice(0, i))).source
      expect(src.split('\n').find((l) => l.includes('trigger.kind')), id).toContain(`when: '${typed}'`)
    }
  })

  it('keeps the space typed before ==', async () => {
    const source = ref(FORK)
    const Host = defineComponent({ setup: () => () => h(PipelineEditor, { source: source.value, catalog: CATALOG, 'onUpdate:source': (s: string) => (source.value = s) }) })
    const w = mount(Host, { attachTo: document.body })
    await settle()
    await w.findAll('.vue-flow__node').find((n) => n.attributes('data-id') === 'kind')!.trigger('keydown', { key: 'Enter' })
    await settle()
    const field = w.find('.pd-exit[data-exit="icons"] [data-field="exit-when"]')
    const el = field.element as HTMLInputElement
    await field.setValue('{{ trigger.kind ')
    await settle()
    expect(el.value).toBe('{{ trigger.kind ')
    await field.setValue('{{ trigger.kind == "a" }} ')
    await settle()
    expect(source.value).toContain(`when: '{{ trigger.kind == "a" }}'}`)
    w.unmount()
  })

  it('says beside a step what the page gives', async () => {
    const w = mount(PipelineView, { props: { source: FORK, catalog: CATALOG, run: RUN }, attachTo: document.body })
    await settle()
    await w.findAll('.vue-flow__node').find((n) => n.attributes('data-id') === 'large')!.trigger('click')
    await settle()
    expect(w.find('[data-run-step]').text()).toContain('kind took icons')
    w.unmount()
  })
})
