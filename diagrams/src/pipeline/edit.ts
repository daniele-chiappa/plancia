import { parseDocument, isMap, isPair, isScalar, isSeq, visit, Pair, Scalar, YAMLMap, YAMLSeq, type Document, type Node as YamlNode } from 'yaml'
import { readPipeline, splitAfter } from './read'
import { CHOICE, TRIGGER_ID } from './types'
import type { LayoutPosition } from '../edit/edit'

// The pipeline editor's changes to a ```pipeline block (IMP-169, F4), on
// the yaml library's Document as editDiagram does: what they do not touch
// stays as written (comments, flow or block collections, the order of the
// fields, the list or map form of the nodes); what they add is plain YAML;
// positions go to layout:, which the server ignores. With nothing changed
// the text comes back as it was.
//
// `after` keeps its meaning: unset, a node waits for the one before it. An
// operation that would change that silently writes it out: a node taken
// away hands the nodes after it to what it waited for. After a choice it is
// always written, since it names the exit.

export type PipelineOp =
  | { op: 'move'; positions: Record<string, LayoutPosition> }
  | { op: 'relayout' }
  | { op: 'addNode'; use: string; id?: string; at?: LayoutPosition; with?: Record<string, unknown> }
  | { op: 'removeNode'; id: string }
  | { op: 'connect'; from: string; to: string }
  | { op: 'disconnect'; from: string; to: string }
  | { op: 'renameNode'; id: string; to: string }
  | { op: 'setUse'; id: string; use: string }
  | { op: 'setWith'; id: string; key: string; value: unknown }
  | { op: 'setNodeField'; id: string; field: 'when' | 'unless' | 'each' | 'timeout' | 'on_error'; value: string }
  | { op: 'setRetry'; id: string; attempts?: number; backoff?: string }
  /** An exit more of a choice, last of its cases, or its default. */
  | { op: 'addExit'; id: string; exit?: string; fallback?: boolean }
  /** Its name, where the nodes start from it and where the choice's exit is compared to it. */
  | { op: 'renameExit'; id: string; exit: string; to: string }
  /** Refused while a node starts from it. */
  | { op: 'removeExit'; id: string; exit: string }
  /** Its condition, and whether the run ends after it (`end`). */
  | { op: 'setExit'; id: string; exit: string; when?: string; ends?: boolean }
  /** An earlier (-1) or later (1) place among the cases, which are tried in order. */
  | { op: 'moveExit'; id: string; exit: string; by: -1 | 1 }
  | {
      op: 'setTrigger'
      on?: string
      kinds?: string[]
      folder?: string
      every?: string
      match?: string
      batch?: boolean
      skip?: string[]
      status?: string[]
      pipelines?: string
    }

export interface PipelineEditResult {
  source: string
  changed: boolean
  /** The ids the operations gave to the nodes they added, in order. */
  ids: string[]
}

/** An operation that cannot apply: the YAML does not read, or what it names is not there. */
export class PipelineEditError extends Error {}

const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const
const idRe = /^[a-z][a-z0-9_]*$/
const RESERVED = ['trigger', 'run', 'item', 'index']

/** A value as text: a Scalar's, or a plain value set in this edit. */
const text = (n: unknown): string => {
  if (isScalar(n)) return n.value === null || n.value === undefined ? '' : String(n.value)
  return typeof n === 'string' || typeof n === 'number' || typeof n === 'boolean' ? String(n) : ''
}

/** What a new choice starts with; the condition is the user's. */
const NEW_CHOICE = { cases: [{ exit: 'yes' }], default: 'no' }

/** Writes a choice's cases one a line, and its lists of exits on one, as the docs do. */
function onOneLine(n: YamlNode) {
  visit(n, {
    Map: (key, m) => {
      if (key !== null && m.has('exit')) m.flow = true
    },
    Seq: (_, s) => {
      if (s.items.every(isScalar)) s.flow = true
    },
  })
}

interface Entry {
  id: string
  map: YAMLMap
  index: number
}

class Editor {
  private doc: Document
  private root: YAMLMap
  changed = false
  ids: string[] = []

  constructor(source: string) {
    const r = readPipeline(source)
    if (!r.pipeline) throw new PipelineEditError('the pipeline does not read: fix it in the YAML first')
    this.doc = parseDocument(source)
    if (this.doc.errors.length || !isMap(this.doc.contents)) throw new PipelineEditError('the pipeline does not read: fix it in the YAML first')
    this.root = this.doc.contents
  }

  toString(): string {
    return this.doc.toString(STRINGIFY)
  }

  private touch() {
    this.changed = true
  }

  // --- the nodes, in either form ---

  private nodesNode(create = false): YAMLSeq | YAMLMap | null {
    const n = this.root.get('nodes', true)
    if (isSeq(n) || isMap(n)) return n
    if (!create) return null
    const s = new YAMLSeq()
    this.root.set('nodes', s)
    return s
  }

  private entries(): Entry[] {
    const n = this.nodesNode()
    if (isSeq(n)) {
      return n.items.flatMap((it, index) => (isMap(it) ? [{ id: text(it.get('id', true)), map: it, index }] : []))
    }
    if (isMap(n)) {
      return n.items.flatMap((p, index) => (isPair(p) && isMap(p.value) ? [{ id: text(p.key), map: p.value, index }] : []))
    }
    return []
  }

  private entry(id: string): Entry {
    const e = this.entries().find((x) => x.id === id)
    if (!e) throw new PipelineEditError(`no node ${id}`)
    return e
  }

  /** What a node waits for, as the server reads it. */
  private afterOf(e: Entry, all = this.entries()): string[] {
    const a = e.map.get('after', true)
    if (isSeq(a)) return a.items.map(text).filter(Boolean)
    if (isScalar(a)) return text(a) ? [text(a)] : []
    const i = all.findIndex((x) => x.id === e.id)
    return i > 0 ? [all[i - 1]!.id] : []
  }

  /** Writes a node's after out, as a list on one line. */
  private setAfter(e: Entry, after: string[]) {
    const cur = e.map.get('after', true)
    if (isSeq(cur) && cur.items.map(text).join('\u0000') === after.join('\u0000')) return
    const seq = this.doc.createNode(after, { flow: true }) as YAMLSeq
    if (isSeq(cur)) cur.items = seq.items
    else e.map.set('after', seq)
    this.touch()
  }

  // --- a choice's exits ---

  /** The exits of a node, in order, its default last; null when it is no choice. */
  private exitsOf(id: string, all = this.entries()): string[] | null {
    const e = all.find((x) => x.id === id)
    if (!e || text(e.map.get('use', true)) !== CHOICE) return null
    const out = this.cases(e).map((c) => text(c.get('exit', true)))
    out.push(text(e.map.getIn(['with', 'default'], true)))
    return out.filter(Boolean)
  }

  private cases(e: Entry): YAMLMap[] {
    const c = e.map.getIn(['with', 'cases'], true)
    return isSeq(c) ? c.items.filter((x) => isMap(x)) : []
  }

  /** Whether a node starts from the exit. */
  private exitUsed(id: string, exit: string, all = this.entries()): boolean {
    return all.some((x) => this.afterOf(x, all).includes(`${id}.${exit}`))
  }

  /** What a node after `from` writes: of a choice, the first exit nothing starts from, else the first. */
  private startOf(from: string, all = this.entries()): string {
    const exits = this.exitsOf(from, all)
    if (!exits?.length) return from
    return `${from}.${exits.find((x) => !this.exitUsed(from, x, all)) ?? exits[0]}`
  }

  private exitName(id: string, name: string): string {
    if (!idRe.test(name)) throw new PipelineEditError(`"${name}" is no exit: lowercase letters, digits and _, starting with a letter`)
    if (this.exitsOf(id)?.includes(name)) throw new PipelineEditError(`${id} has an exit ${name} already`)
    return name
  }

  private choice(id: string, exit?: string): Entry {
    const e = this.entry(id)
    const exits = this.exitsOf(id)
    if (!exits) throw new PipelineEditError(`${id} is not a choice`)
    if (exit !== undefined && !exits.includes(exit)) throw new PipelineEditError(`${id} has no exit ${exit}`)
    return e
  }

  addExit(id: string, exit?: string, fallback?: boolean) {
    const e = this.choice(id)
    if (fallback && text(e.map.getIn(['with', 'default'], true))) throw new PipelineEditError(`${id} has a default already`)
    const taken = this.exitsOf(id)!
    let name = fallback ? 'other' : 'exit'
    for (let i = 2; taken.includes(name); i++) name = `${fallback ? 'other' : 'exit'}_${i}`
    name = exit ? this.exitName(id, exit) : name
    if (fallback) return this.setWith(id, 'default', name)
    const list = e.map.getIn(['with', 'cases'], true)
    if (!isSeq(list)) return this.setWith(id, 'cases', [{ exit: name }])
    const last = list.items.at(-1)
    list.items.push(this.doc.createNode({ exit: name }, { flow: !isMap(last) || !!last.flow }))
    this.touch()
  }

  renameExit(id: string, exit: string, to: string) {
    if (exit === to) return
    const e = this.choice(id, exit)
    this.exitName(id, to)
    const w = e.map.get('with') as YAMLMap
    for (const c of this.cases(e)) if (text(c.get('exit', true)) === exit) c.set('exit', to)
    if (text(w.get('default', true)) === exit) w.set('default', to)
    const end = w.get('end', true)
    if (isSeq(end)) for (const it of end.items) if (isScalar(it) && text(it) === exit) it.value = to
    // {{ kind.exit == "icons" }}, either way round; the name holds no
    // character a pattern reads.
    const compared = [new RegExp(`(\\b${id}\\.exit\\s*[=!]=\\s*["'])${exit}(?=["'])`, 'g'), new RegExp(`(["'])${exit}(?=["']\\s*[=!]=\\s*${id}\\.exit\\b)`, 'g')]
    for (const x of this.entries()) {
      this.renameAfter(x, (a) => (a === `${id}.${exit}` ? `${id}.${to}` : a))
      this.inExpressions(x, (s) => compared.reduce((t, re) => t.replace(re, `$1${to}`), s))
    }
    this.touch()
  }

  removeExit(id: string, exit: string) {
    const e = this.choice(id, exit)
    if (this.exitUsed(id, exit)) throw new PipelineEditError(`a node starts from the exit ${exit}`)
    this.setExit(id, exit, undefined, false)
    const list = e.map.getIn(['with', 'cases'], true)
    if (isSeq(list)) list.items = list.items.filter((c) => !isMap(c) || text(c.get('exit', true)) !== exit)
    if (text(e.map.getIn(['with', 'default'], true)) === exit) e.map.deleteIn(['with', 'default'])
    this.touch()
  }

  setExit(id: string, exit: string, when?: string, ends?: boolean) {
    const e = this.choice(id, exit)
    if (when !== undefined) {
      const c = this.cases(e).find((x) => text(x.get('exit', true)) === exit)
      if (c) this.setText(c, 'when', when.trim())
    }
    if (ends === undefined) return
    const w = e.map.get('with') as YAMLMap
    const cur = w.get('end', true)
    const now = isSeq(cur) ? cur.items.map(text) : []
    if (now.includes(exit) !== ends) this.setList(w, 'end', ends ? [...now, exit] : now.filter((x) => x !== exit))
  }

  moveExit(id: string, exit: string, by: -1 | 1) {
    const list = this.choice(id, exit).map.getIn(['with', 'cases'], true)
    if (!isSeq(list)) return
    const i = list.items.findIndex((c) => isMap(c) && text(c.get('exit', true)) === exit)
    if (i < 0 || i + by < 0 || i + by >= list.items.length) return
    const [c] = list.items.splice(i, 1)
    list.items.splice(i + by, 0, c)
    this.touch()
  }

  /** Writes each entry of a node's after, when it is written, as `to` gives it. */
  private renameAfter(x: Entry, to: (entry: string) => string) {
    const a = x.map.get('after', true)
    for (const it of isSeq(a) ? a.items : [a]) {
      if (isScalar(it) && to(text(it)) !== text(it)) it.value = to(text(it))
    }
  }

  /** Changes the {{ }} in a node's texts. */
  private inExpressions(x: Entry, change: (expr: string) => string) {
    visit(x.map, {
      Scalar: (key, s) => {
        if (key === 'key' || typeof s.value !== 'string' || !s.value.includes('{{')) return
        const next = s.value.replace(/\{\{[^{}]*\}\}/g, change)
        if (next !== s.value) s.value = next
      },
    })
  }

  private fresh(base: string): string {
    const taken = new Set(this.entries().map((e) => e.id))
    // The trailing underscores go by hand: /_+$/ is quadratic on a long
    // run of them that something follows.
    let b = base.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '')
    let end = b.length
    while (end > 0 && b[end - 1] === '_') end--
    b = b.slice(0, end) || 'node'
    if (RESERVED.includes(b)) b = `${b}_node`
    if (!taken.has(b)) return b
    let i = 2
    while (taken.has(`${b}_${i}`)) i++
    return `${b}_${i}`
  }

  addNode(use: string, id?: string, at?: LayoutPosition, withValues?: Record<string, unknown>): string {
    if (!use) throw new PipelineEditError('a node has a type')
    const nid = id && idRe.test(id) && !this.entries().some((e) => e.id === id) ? id : this.fresh(use.split('.').pop() ?? use)
    const n = this.nodesNode(true)!
    const all = this.entries()
    const fields: Record<string, unknown> = { use }
    if (use === CHOICE) withValues = { ...NEW_CHOICE, ...withValues }
    if (withValues && Object.keys(withValues).length) fields.with = withValues
    const before = all.at(-1)?.id ?? ''
    const start = this.startOf(before, all)
    if (start !== before) fields.after = this.doc.createNode([start], { flow: true })
    // On one line like the node before it, or when it is the first; on
    // several like a node before it written so, or with settings.
    const last: unknown = n.items.at(-1)
    const prev = isSeq(n) ? last : isPair(last) ? last.value : null
    const flow = !fields.with && (!isMap(prev) || !!prev.flow)
    if (isSeq(n)) {
      if (n.flow && n.items.length === 0) n.flow = false
      const m = this.doc.createNode({ id: nid, ...fields }) as YAMLMap
      m.flow = flow
      if (use === CHOICE) onOneLine(m)
      n.items.push(m)
    } else {
      const m = this.doc.createNode(fields) as YAMLMap
      m.flow = flow
      if (use === CHOICE) onOneLine(m)
      n.items.push(new Pair(this.doc.createNode(nid), m))
    }
    this.touch()
    if (at) this.move({ [nid]: at })
    return nid
  }

  removeNode(id: string) {
    const all = this.entries()
    const e = all.find((x) => x.id === id)
    if (!e) throw new PipelineEditError(`no node ${id}`)
    const waited = this.afterOf(e, all)
    // What each node will wait for: the same as now, the node taken away
    // replaced by what it waited for, so the order goes on.
    const want = new Map<string, string[]>()
    for (const x of all) {
      if (x.id === id) continue
      const before = this.afterOf(x, all)
      const after = (a: string) => splitAfter(a)[0] === id
      want.set(x.id, before.some(after) ? [...new Set(before.flatMap((a) => (after(a) ? waited : [a])))].filter((a) => a !== x.id) : before)
    }
    this.nodesNode()!.items.splice(e.index, 1)
    this.touch()
    // after is written where the order alone would now read another one.
    const rest = this.entries()
    for (const x of rest) {
      const w = want.get(x.id) ?? []
      if (this.afterOf(x, rest).join('\u0000') !== w.join('\u0000')) this.setAfter(x, w)
    }
    this.dropLayout(id)
  }

  connect(from: string, to: string) {
    const [node, exit] = splitAfter(from)
    if (node === to) throw new PipelineEditError('a node cannot come after itself')
    const all = this.entries()
    const e = all.find((x) => x.id === to)
    if (!e) throw new PipelineEditError(`no node ${to}`)
    if (from === TRIGGER_ID) {
      // From the trigger: the node starts at once, when the run does.
      this.setAfter(e, [])
      return
    }
    if (!all.some((x) => x.id === node)) throw new PipelineEditError(`no node ${node}`)
    if (exit) this.choice(node, exit)
    const after = this.afterOf(e, all)
    const start = exit ? from : this.startOf(node, all)
    if (after.includes(start)) return
    // A choice the order alone put before it gives way to the exit named.
    this.setAfter(e, [...after.filter((a) => a !== node), start])
    // Something runs after the exit now.
    if (start !== node) this.setExit(node, splitAfter(start)[1], undefined, false)
  }

  disconnect(from: string, to: string) {
    if (from === TRIGGER_ID) return
    const all = this.entries()
    const e = all.find((x) => x.id === to)
    if (!e) throw new PipelineEditError(`no node ${to}`)
    const after = this.afterOf(e, all)
    if (!after.includes(from)) return
    this.setAfter(
      e,
      after.filter((a) => a !== from),
    )
  }

  renameNode(id: string, to: string) {
    if (id === to) return
    if (!idRe.test(to) || RESERVED.includes(to)) throw new PipelineEditError(`"${to}" is no id: lowercase letters, digits and _, starting with a letter`)
    const all = this.entries()
    if (all.some((x) => x.id === to)) throw new PipelineEditError(`the id ${to} is taken`)
    const e = all.find((x) => x.id === id)
    if (!e) throw new PipelineEditError(`no node ${id}`)
    const n = this.nodesNode()!
    if (isSeq(n)) {
      const cur = e.map.get('id', true)
      if (isScalar(cur)) cur.value = to
      else e.map.set('id', to)
    } else {
      const pair = n.items[e.index] as Pair
      if (isScalar(pair.key)) pair.key.value = to
      else pair.key = this.doc.createNode(to)
    }
    // Its name where it is waited for, in the references to it, in layout:.
    for (const x of all) {
      this.renameAfter(x, (a) => (splitAfter(a)[0] === id ? to + a.slice(id.length) : a))
      visit(x.map, {
        Scalar: (key, s) => {
          if (key === 'key' || typeof s.value !== 'string') return
          const re = new RegExp(`(\\{\\{\\s*)${id}(?=[\\s.}])`, 'g')
          if (re.test(s.value)) s.value = s.value.replace(re, `$1${to}`)
        },
      })
      // The right side of a comparison, not a text in quotes.
      this.inExpressions(x, (s) =>
        s.replace(/"[^"]*"|'[^']*'|([=!]=\s*)([\w.]+)/g, (m, op?: string, ref?: string) => (ref && splitAfter(ref)[0] === id ? op + to + ref.slice(id.length) : m)),
      )
    }
    const layout = this.root.get('layout', true)
    if (isMap(layout) && layout.has(id)) {
      const v = layout.get(id, true)
      layout.delete(id)
      layout.set(to, v)
    }
    this.touch()
  }

  setUse(id: string, use: string) {
    if (!use) throw new PipelineEditError('a node has a type')
    const all = this.entries()
    const was = this.exitsOf(id, all)
    this.setText(this.entry(id).map, 'use', use)
    if (use === CHOICE && !was && !this.exitsOf(id)!.length) for (const [k, v] of Object.entries(NEW_CHOICE)) this.setWith(id, k, v)
    if (!!was === (use === CHOICE)) return
    // What came after the node starts from the choice's first exit now, or
    // from the node itself when it is a choice no more.
    const start = use === CHOICE ? `${id}.${this.exitsOf(id)![0]}` : id
    for (const x of all) {
      const after = this.afterOf(x, all)
      if (after.some((a) => splitAfter(a)[0] === id)) this.setAfter(x, [...new Set(after.map((a) => (splitAfter(a)[0] === id ? start : a)))])
    }
  }

  private setText(map: YAMLMap, key: string, value: string) {
    const cur = map.get(key, true)
    if (value === '') {
      if (map.has(key)) {
        map.delete(key)
        this.touch()
      }
      return
    }
    if (isScalar(cur) && text(cur) === value) return
    if (isScalar(cur)) {
      // Typed a key at a time, a condition had its quotes before the text it
      // compares: single ones around the first ", instead of \".
      if (cur.type === Scalar.QUOTE_DOUBLE && value.includes('"') && !/["\\]/.test(text(cur)) && !value.includes("'")) cur.type = Scalar.QUOTE_SINGLE
      cur.value = value
    } else map.set(key, value)
    this.touch()
  }

  setWith(id: string, key: string, value: unknown) {
    const e = this.entry(id)
    let w: unknown = e.map.get('with', true)
    if (value === undefined || value === '') {
      if (isMap(w) && w.has(key)) {
        w.delete(key)
        if (w.items.length === 0) e.map.delete('with')
        this.touch()
      }
      return
    }
    if (!isMap(w)) {
      w = new YAMLMap()
      ;(w as YAMLMap).flow = e.map.flow ?? false
      e.map.set('with', w)
    }
    const map = w as YAMLMap
    const cur = map.get(key, true)
    if (isScalar(cur) && typeof value !== 'object' && cur.value === value) return
    if (typeof value === 'string' && value.includes('\n')) {
      // A text of several lines is a block: |, and its mappings blocks too.
      e.map.flow = false
      map.flow = false
      if (isScalar(cur)) {
        cur.value = value
        cur.type = Scalar.BLOCK_LITERAL
      } else {
        const s = this.doc.createNode(value) as Scalar
        s.type = Scalar.BLOCK_LITERAL
        map.set(key, s)
      }
    } else if (isScalar(cur) && typeof value !== 'object') {
      cur.value = value
      if (cur.type === Scalar.BLOCK_LITERAL || cur.type === Scalar.BLOCK_FOLDED) cur.type = undefined
    } else {
      const n = this.doc.createNode(value)
      if (isSeq(n) && n.items.every(isScalar)) n.flow = true
      if (text(e.map.get('use', true)) === CHOICE) onOneLine(n)
      map.set(key, n)
    }
    this.touch()
  }

  setNodeField(id: string, field: string, value: string) {
    this.setText(this.entry(id).map, field, value.trim())
  }

  setRetry(id: string, attempts?: number, backoff?: string) {
    const e = this.entry(id)
    if (!attempts && !backoff) {
      if (e.map.has('retry')) {
        e.map.delete('retry')
        this.touch()
      }
      return
    }
    const want: Record<string, unknown> = {}
    if (attempts) want.attempts = attempts
    if (backoff) want.backoff = backoff
    const cur = e.map.get('retry', true)
    if (isMap(cur) && JSON.stringify(cur.toJSON()) === JSON.stringify(want)) return
    e.map.set('retry', this.doc.createNode(want, { flow: true }))
    this.touch()
  }

  setTrigger(f: {
    on?: string
    kinds?: string[]
    folder?: string
    every?: string
    match?: string
    batch?: boolean
    skip?: string[]
    status?: string[]
    pipelines?: string
  }) {
    let t: unknown = this.root.get('trigger', true)
    if (!isMap(t)) {
      t = this.doc.createNode({}, { flow: true })
      // The trigger goes first, as the docs write it.
      this.root.items.unshift(new Pair(this.doc.createNode('trigger'), t))
      this.touch()
    }
    const map = t as YAMLMap
    if (f.on !== undefined) this.setText(map, 'on', f.on)
    if (f.kinds !== undefined) this.setList(map, 'kinds', f.kinds)
    if (f.skip !== undefined) this.setList(map, 'skip', f.skip)
    if (f.status !== undefined) this.setList(map, 'status', f.status)
    if (f.pipelines !== undefined) this.setText(map, 'pipelines', f.pipelines)
    if (f.folder !== undefined) this.setText(map, 'folder', f.folder)
    if (f.every !== undefined) this.setText(map, 'every', f.every)
    if (f.match !== undefined) this.setText(map, 'match', f.match)
    if (f.batch !== undefined) {
      const cur = map.get('batch')
      if (f.batch && cur !== true) {
        map.set('batch', true)
        this.touch()
      } else if (!f.batch && map.has('batch')) {
        map.delete('batch')
        this.touch()
      }
    }
    // The fields of another trigger go: an ingest's kinds on a schedule.
    const on = text(map.get('on', true)) || 'manual'
    const keep: Record<string, string[]> = {
      ingest: ['kinds', 'folder'],
      schedule: ['every'],
      in: ['kinds', 'folder', 'match', 'batch'],
      commit: ['folder', 'match', 'skip'],
      run: ['status', 'pipelines'],
    }
    for (const k of ['kinds', 'folder', 'every', 'match', 'batch', 'skip', 'status', 'pipelines']) {
      if (map.has(k) && !(keep[on] ?? []).includes(k)) {
        map.delete(k)
        this.touch()
      }
    }
  }

  /** setList writes key as a flow list, or deletes it when list is empty. */
  private setList(map: YAMLMap, key: string, list: string[]) {
    const cur = map.get(key, true)
    const now = isSeq(cur) ? cur.items.map(text) : []
    if (list.length === 0) {
      if (map.has(key)) {
        map.delete(key)
        this.touch()
      }
    } else if (now.join('\u0000') !== list.join('\u0000')) {
      map.set(key, this.doc.createNode(list, { flow: true }))
      this.touch()
    }
  }

  // --- layout ---

  move(positions: Record<string, LayoutPosition>) {
    let layout: unknown = this.root.get('layout', true)
    if (!isMap(layout)) {
      layout = new YAMLMap()
      this.root.set('layout', layout)
      this.touch()
    }
    const map = layout as YAMLMap
    for (const [id, p] of Object.entries(positions)) {
      const want: Record<string, number> = { x: Math.round(p.x), y: Math.round(p.y) }
      const cur = map.get(id, true)
      if (isMap(cur)) {
        for (const [k, v] of Object.entries(want)) {
          if (Number(text(cur.get(k, true))) !== v || !cur.has(k)) {
            cur.set(k, v)
            this.touch()
          }
        }
      } else {
        map.set(id, this.doc.createNode(want, { flow: true }))
        this.touch()
      }
    }
  }

  relayout() {
    if (this.root.has('layout')) {
      this.root.delete('layout')
      this.touch()
    }
  }

  private dropLayout(id: string) {
    const layout = this.root.get('layout', true)
    if (isMap(layout) && layout.has(id)) {
      layout.delete(id)
      if (layout.items.length === 0) this.root.delete('layout')
      this.touch()
    }
  }
}

/**
 * Applies operations to a ```pipeline block's YAML and gives the new text;
 * without a change, the text given. Throws PipelineEditError when the YAML
 * does not read or an operation names what is not there.
 */
export function editPipeline(source: string, ops: PipelineOp | PipelineOp[]): PipelineEditResult {
  const e = new Editor(source)
  for (const o of Array.isArray(ops) ? ops : [ops]) {
    switch (o.op) {
      case 'move':
        e.move(o.positions)
        break
      case 'relayout':
        e.relayout()
        break
      case 'addNode':
        e.ids.push(e.addNode(o.use, o.id, o.at, o.with))
        break
      case 'removeNode':
        e.removeNode(o.id)
        break
      case 'connect':
        e.connect(o.from, o.to)
        break
      case 'disconnect':
        e.disconnect(o.from, o.to)
        break
      case 'renameNode':
        e.renameNode(o.id, o.to)
        break
      case 'setUse':
        e.setUse(o.id, o.use)
        break
      case 'setWith':
        e.setWith(o.id, o.key, o.value)
        break
      case 'setNodeField':
        e.setNodeField(o.id, o.field, o.value)
        break
      case 'setRetry':
        e.setRetry(o.id, o.attempts, o.backoff)
        break
      case 'setTrigger':
        e.setTrigger(o)
        break
      case 'addExit':
        e.addExit(o.id, o.exit, o.fallback)
        break
      case 'renameExit':
        e.renameExit(o.id, o.exit, o.to)
        break
      case 'removeExit':
        e.removeExit(o.id, o.exit)
        break
      case 'setExit':
        e.setExit(o.id, o.exit, o.when, o.ends)
        break
      case 'moveExit':
        e.moveExit(o.id, o.exit, o.by)
        break
    }
  }
  if (!e.changed) return { source, changed: false, ids: e.ids }
  const out = e.toString()
  return { source: out, changed: out !== source, ids: e.ids }
}
