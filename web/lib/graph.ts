import type { GraphData, GraphNode, GraphNodeType, GraphRelation, GraphRelationType } from "@dg/shared";

export interface GraphIndex {
  data: GraphData;
  nodesById: Map<string, GraphNode>;
  nodesByUrl: Map<string, GraphNode>;
  typesById: Map<string, GraphNodeType>;
  relationTypesById: Map<string, GraphRelationType>;
  outgoing: Map<string, GraphRelation[]>;
  incoming: Map<string, GraphRelation[]>;
}

export function indexGraph(data: GraphData): GraphIndex {
  const nodesById = new Map(data.nodes.map((n) => [n.id, n]));
  const nodesByUrl = new Map<string, GraphNode>();
  for (const n of data.nodes) {
    nodesByUrl.set(n.iri, n);
    if (n.url) nodesByUrl.set(n.url.replace(/\/+$/, ""), n);
  }
  const outgoing = new Map<string, GraphRelation[]>();
  const incoming = new Map<string, GraphRelation[]>();
  for (const r of data.relations) {
    (outgoing.get(r.source) ?? outgoing.set(r.source, []).get(r.source)!).push(r);
    (incoming.get(r.destination) ?? incoming.set(r.destination, []).get(r.destination)!).push(r);
  }
  return {
    data,
    nodesById,
    nodesByUrl,
    typesById: new Map(data.nodeTypes.map((t) => [t.id, t])),
    relationTypesById: new Map(data.relationTypes.map((t) => [t.id, t])),
    outgoing,
    incoming,
  };
}

/** Linked nodes grouped by relation label. Incoming relations use the inverse label when defined. */
export function linkedNodes(index: GraphIndex, nodeId: string): { label: string; nodes: GraphNode[] }[] {
  const groups = new Map<string, GraphNode[]>();
  const push = (label: string, n: GraphNode | undefined) => {
    if (!n) return;
    (groups.get(label) ?? groups.set(label, []).get(label)!).push(n);
  };
  for (const r of index.outgoing.get(nodeId) ?? []) {
    const t = index.relationTypesById.get(r.type);
    push(t?.label ?? r.type, index.nodesById.get(r.destination));
  }
  for (const r of index.incoming.get(nodeId) ?? []) {
    const t = index.relationTypesById.get(r.type);
    const inverse = t ? index.data.relationTypes.find((x) => x.inverseOf === t.id) : undefined;
    push(inverse?.label ?? (t ? `${t.label} (incoming)` : r.type), index.nodesById.get(r.source));
  }
  return [...groups.entries()].map(([label, nodes]) => ({ label, nodes }));
}

const tokenize = (s: string) => s.toLowerCase().split(/[^a-z0-9%.@-]+/).filter(Boolean);

export interface NodeFilter {
  query: string;
  type: string | null;
  task: string | null;
  /** Any of these tasks (multi-select); overrides `task` when non-empty. */
  tasks?: string[];
  /** Any of these node types (multi-select); overrides `type` when non-empty. */
  types?: string[];
  /** Keep only nodes with an id in this set ("on canvas") or only those without ("not on canvas"). */
  placed?: { ids: Set<string>; want: boolean } | null;
  /** Any extra predicate, e.g. the quality filters. */
  match?: ((n: GraphNode) => boolean) | null;
}

/** Ranked search over labels, titles, ids, and citekeys, after the type, task, and placement filters. */
export function searchNodes(index: GraphIndex, f: NodeFilter, limit = 200): { total: number; nodes: GraphNode[] } {
  const pool = index.data.nodes.filter(
    (n) =>
      (!f.type || n.type === f.type) &&
      (!f.types?.length || f.types.includes(n.type)) &&
      (!f.task || n.tasks.includes(f.task)) &&
      (!f.tasks?.length || f.tasks.some((t) => n.tasks.includes(t))) &&
      (!f.placed || f.placed.ids.has(n.id) === f.placed.want) &&
      (!f.match || f.match(n)),
  );
  const q = f.query.trim().toLowerCase();
  const terms = tokenize(q);
  if (!terms.length) {
    const sorted = [...pool].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id, undefined, { numeric: true }));
    return { total: sorted.length, nodes: sorted.slice(0, limit) };
  }
  const scored: { n: GraphNode; s: number }[] = [];
  for (const n of pool) {
    const label = n.label.toLowerCase();
    const title = n.title.toLowerCase();
    const id = n.id.toLowerCase();
    const citekey = String(n.extras.citekey ?? "").toLowerCase();
    let s = 0;
    if (label.includes(q) || title.includes(q) || id === q) s += 10;
    for (const t of terms) {
      const bare = t.replace(/^@/, "");
      if (label.includes(t) || title.includes(t)) s += 2;
      else if (id.includes(t) || (citekey && citekey.includes(bare))) s += 1.5;
      else if (n.tags.some((tag) => tag.toLowerCase().includes(t))) s += 0.5;
    }
    if (s > 0) scored.push({ n, s });
  }
  scored.sort((a, b) => b.s - a.s || a.n.label.localeCompare(b.n.label));
  return { total: scored.length, nodes: scored.slice(0, limit).map((x) => x.n) };
}

/** The SRC a node was derived from (EVD → SRC), if the graph records it. */
export function sourceOf(index: GraphIndex, nodeId: string): GraphNode | undefined {
  for (const r of index.outgoing.get(nodeId) ?? []) {
    const n = index.nodesById.get(r.destination);
    if (n?.type === "SRC") return n;
  }
  return undefined;
}
