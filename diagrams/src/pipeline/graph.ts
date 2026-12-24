import type { Graph, GraphEdge, GraphNode } from '../layout/graph'
import { splitAfter } from './read'
import { TRIGGER_ID, type Pipeline } from './types'

/**
 * A pipeline as a graph for the layout: the trigger first, then each node,
 * an edge from each node it waits for, and from the trigger to each node
 * that starts at once (after: [], or the first). A node's label is its id
 * over its type, which sizes its box. A choice is a rhombus with its id and
 * its exits as ports, and an edge starts from the exit its node names.
 */
export function pipelineGraph(p: Pipeline): Graph {
  const nodes: GraphNode[] = [
    { id: TRIGGER_ID, label: `${TRIGGER_ID}\n${p.trigger.on}`, shape: 'pill', cls: '', link: '', group: '', depth: 0 },
  ]
  const ids = new Map<string, string[] | undefined>()
  for (const n of p.nodes) {
    if (!n.id || ids.has(n.id) || n.id === TRIGGER_ID) continue
    const ports = n.exits?.map((e) => e.name)
    ids.set(n.id, ports)
    if (ports) nodes.push({ id: n.id, label: n.id, shape: 'decision', cls: '', link: '', group: '', depth: 1, ports })
    else nodes.push({ id: n.id, label: `${n.id}\n${n.use || '?'}`, shape: 'box', cls: '', link: '', group: '', depth: 1 })
  }
  const edges: GraphEdge[] = []
  const edge = (after: string, to: string) => {
    const [from, exit] = splitAfter(after)
    edges.push({ id: `${after}->${to}`, from, to, label: '', style: 'solid', nth: 0, ...(ids.get(from)?.includes(exit) ? { port: exit } : {}) })
  }
  for (const n of p.nodes) {
    if (!ids.has(n.id)) continue
    const after = n.after.filter((a) => ids.has(splitAfter(a)[0]) && splitAfter(a)[0] !== n.id)
    if (after.length === 0) edge(TRIGGER_ID, n.id)
    for (const a of after) edge(a, n.id)
  }
  return { direction: 'TB', nodes, edges, groups: [] }
}
