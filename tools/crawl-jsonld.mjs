#!/usr/bin/env node
// Build the node store the web app reads (web/public/graph.json) by crawling a
// Discourse Graphs website from one node, following the links in node bodies
// and the relations between nodes, each up to its own depth.
//
//   node tools/crawl-jsonld.mjs <node page or /data URL> [--link-depth 1]
//     [--relation-depth 1] [--max 200] [--include-start] [--out web/public/graph.json]
//
// A node is read when the path to it takes at most --link-depth body links and
// at most --relation-depth relations (a source document counts as a relation).
// A depth of 0 neither follows nor draws that kind; both at 0 read the start
// node alone.
//
// The start node, often a collection, is left out of the view with its
// relations and links, unless --include-start.
//
// To read nodes that are not public, put a website session cookie in DG_COOKIE
// (the whole Cookie header value). Without it, the crawl sees public nodes only.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let start;
let linkDepth = 1;
let relationDepth = 1;
let maxNodes = 200;
let includeStart = false;
let out = path.join(here, "..", "web", "public", "graph.json");
const USAGE = `usage: crawl-jsonld.mjs <node URL> [options]

Crawl a Discourse Graphs website from one node (its page or /data URL) and
write the node store the web app reads.

options:
  --link-depth N      follow at most N body links on the path to a node (default 1)
  --relation-depth N  follow at most N relations on the path to a node; a source
                      document counts as a relation (default 1)
                      A depth of 0 neither follows nor draws that kind; both at 0
                      read the start node alone.
  --max N             stop after reading N nodes (default 200)
  --include-start     keep the start node, with its relations and links, in the view
  --out FILE          where to write the store (default web/public/graph.json)
  -h, --help          show this help

To read nodes that are not public, put a website session cookie (the whole
Cookie header value) in DG_COOKIE.`;
function usageError(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-h" || args[i] === "--help") {
    console.log(USAGE);
    process.exit(0);
  } else if (args[i] === "--out") out = args[++i];
  else if (args[i] === "--link-depth") linkDepth = Number(args[++i]);
  else if (args[i] === "--relation-depth") relationDepth = Number(args[++i]);
  else if (args[i] === "--max") maxNodes = Number(args[++i]);
  else if (args[i] === "--include-start") includeStart = true;
  else if (args[i].startsWith("-")) usageError(`unknown option: ${args[i]}`);
  else if (start) usageError(`unexpected argument: ${args[i]}`);
  else start = args[i];
}
if (!start) usageError("missing node URL");
if (!(linkDepth >= 0)) usageError("--link-depth needs a number of 0 or more");
if (!(relationDepth >= 0)) usageError("--relation-depth needs a number of 0 or more");
if (!(maxNodes > 0)) usageError("--max needs a number above 0");
if (!out) usageError("--out needs a file");
const followLinks = linkDepth > 0;
const followRelations = relationDepth > 0;

const PREFIXES = {
  dgc: "https://discoursegraphs.com/schema/dg_core#",
  dgb: "https://discoursegraphs.com/schema/dg_base#",
  mira: "http://purl.org/mira-science/mira#",
};
const expand = (value) => {
  const m = /^(\w+):(.*)$/.exec(value);
  return m && PREFIXES[m[1]] ? PREFIXES[m[1]] + m[2] : value;
};
const BASE_COLORS = {
  [`${PREFIXES.dgc}Question`]: "#856404",
  [`${PREFIXES.dgc}Claim`]: "#166534",
  [`${PREFIXES.dgc}Evidence`]: "#c0392b",
  [`${PREFIXES.dgc}Source`]: "#1e3a8a",
};
const FALLBACK_COLORS = ["#7f1d1d", "#b45309", "#0f766e", "#6d28d9", "#be185d", "#374151"];
const REFERENCES = "references";
const SOURCE_DOCUMENT = "sourceDocument";

const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const isIri = (v) => typeof v === "string" && /^https?:\/\//.test(v);

// A node's IRI is `<page>/data#it`; its page is `/id/<encoded RID>`.
const dataUrlOf = (url) => {
  const u = new URL(url);
  u.hash = "";
  u.search = "";
  if (!u.pathname.endsWith("/data")) u.pathname = `${u.pathname.replace(/\/+$/, "")}/data`;
  return u.toString();
};
const iriOf = (url) => `${dataUrlOf(url)}#it`;
const pageOf = (iri) => dataUrlOf(iri).replace(/\/data$/, "");
const ridOf = (iri) => {
  const segment = /\/id\/([^/]+)/.exec(new URL(iri).pathname)?.[1];
  return segment ? decodeURIComponent(segment) : iri;
};

const headers = { Accept: "application/ld+json" };
if (process.env.DG_COOKIE) headers.Cookie = process.env.DG_COOKIE;

const fetchNode = async (iri) => {
  const query = followRelations ? "context=1&schema=1&format=markdown" : "format=markdown";
  const url = `${dataUrlOf(iri)}?${query}`;
  const response = await fetch(url, { headers, redirect: "manual" });
  if (!response.ok) {
    console.warn(`skipped ${pageOf(iri)}: ${response.status}`);
    return undefined;
  }
  return response.json();
};

// Links in a body that lead to node pages on the same site.
const bodyLinks = (markdown, origin) => {
  const links = new Set();
  for (const [, href] of markdown.matchAll(/\]\(<?([^)>\s]+)>?\)/g)) {
    try {
      const url = new URL(href, origin);
      if (url.origin === origin && /^\/id\/[^/]+\/?$/.test(url.pathname)) links.add(iriOf(url.toString()));
    } catch {
      // Not a URL.
    }
  }
  return [...links];
};

const stripFrontmatter = (markdown) => markdown.replace(/^---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/, "");

const nodeTypes = new Map(); // iri -> type
const relationTypes = new Map(); // iri -> type
const nodes = new Map(); // iri -> node
const relations = new Map(); // key -> { type, source, destination }

const addRelation = (type, source, destination) =>
  relations.set(`${type} ${source} ${destination}`, { type, source, destination });

const origin = new URL(start).origin;

// Reads a node into the store and returns its neighbours, each with the kind
// of step that reaches it.
const readNode = async (iri) => {
  const doc = await fetchNode(iri);
  if (!doc) return [];
  const neighbours = [];
  for (const item of asList(doc["@graph"] ?? doc)) {
    const id = item["@id"];
    const types = asList(item["@type"]);
    if (types.includes("NodeSchema")) {
      nodeTypes.set(id, {
        iri: id,
        label: item.label ?? ridOf(id),
        baseType: asList(item.subClassOf).map(expand).find((t) => t.startsWith(PREFIXES.dgc)) ?? null,
      });
    } else if (types.includes("RelationDef") || types.includes("AbstractRelationDef")) {
      relationTypes.set(id, { iri: id, label: item.label ?? ridOf(id) });
    } else if (item.source && item.destination) {
      const type = types.find(isIri);
      if (!type) continue;
      addRelation(type, item.source, item.destination);
      for (const end of [item.source, item.destination]) if (end !== iri) neighbours.push({ iri: end, kind: "relation" });
    } else if (id === iri) {
      const description = item.description;
      const content = typeof description?.content === "string" ? description.content : "";
      nodes.set(iri, {
        iri,
        typeIri: types.find(isIri) ?? null,
        title: item.title ?? item.label ?? ridOf(iri),
        content: stripFrontmatter(content),
        created: item.created ?? null,
        modified: item.modified ?? null,
        rid: item.sameAs ?? ridOf(iri),
      });
      if (followRelations && isIri(item[SOURCE_DOCUMENT])) {
        addRelation(SOURCE_DOCUMENT, iri, item[SOURCE_DOCUMENT]);
        neighbours.push({ iri: item[SOURCE_DOCUMENT], kind: "relation" });
      }
      if (followLinks)
        for (const link of bodyLinks(content, origin)) {
          if (link === iri) continue;
          addRelation(REFERENCES, iri, link);
          neighbours.push({ iri: link, kind: "link" });
        }
    }
  }
  return neighbours;
};

// A node can be reached by paths that use different numbers of links and
// relations. It is expanded again when a new path leaves more room in either
// count than every path seen so far; it is read only once.
const reached = new Map(); // iri -> [{ links, relations }]
const roomierThanSeen = (iri, step) =>
  !(reached.get(iri) ?? []).some((seen) => seen.links <= step.links && seen.relations <= step.relations);
const neighboursOf = new Map(); // iri -> neighbours, once read
const queue = [{ iri: iriOf(start), links: 0, relations: 0 }];
reached.set(queue[0].iri, [{ links: 0, relations: 0 }]);
while (queue.length) {
  const step = queue.shift();
  if (!neighboursOf.has(step.iri)) {
    if (nodes.size >= maxNodes) {
      queue.unshift(step);
      break;
    }
    neighboursOf.set(step.iri, await readNode(step.iri));
  }
  for (const next of neighboursOf.get(step.iri)) {
    if (new URL(next.iri).origin !== origin) continue;
    const nextStep = {
      iri: next.iri,
      links: step.links + (next.kind === "link" ? 1 : 0),
      relations: step.relations + (next.kind === "relation" ? 1 : 0),
    };
    if (nextStep.links > linkDepth || nextStep.relations > relationDepth) continue;
    if (!roomierThanSeen(next.iri, nextStep)) continue;
    reached.set(next.iri, [...(reached.get(next.iri) ?? []), { links: nextStep.links, relations: nextStep.relations }]);
    queue.push(nextStep);
  }
}

const startIri = iriOf(start);
const startNode = nodes.get(startIri);
if (!includeStart) {
  nodes.delete(startIri);
  for (const [key, r] of relations) if (r.source === startIri || r.destination === startIri) relations.delete(key);
}
// Only the types of nodes in the view are listed.
const usedNodeTypes = new Set([...nodes.values()].map((n) => n.typeIri ?? "unknown"));
for (const iri of nodeTypes.keys()) if (!usedNodeTypes.has(iri)) nodeTypes.delete(iri);

// Short ids: the last part of the RID when unique, else the whole RID.
const shortIds = (iris, nameOf) => {
  const counts = new Map();
  for (const iri of iris) counts.set(nameOf(iri), (counts.get(nameOf(iri)) ?? 0) + 1);
  return new Map(iris.map((iri) => [iri, counts.get(nameOf(iri)) === 1 ? nameOf(iri) : ridOf(iri)]));
};
const lastPart = (iri) => ridOf(iri).split(/[/:]/).pop() || ridOf(iri);

// Nodes whose type was not served (not public) get a placeholder type.
for (const node of nodes.values()) {
  node.typeIri ??= "unknown";
  if (!nodeTypes.has(node.typeIri))
    nodeTypes.set(node.typeIri, { iri: node.typeIri, label: "Node", baseType: null });
}
const nodeIds = shortIds([...nodes.keys()], lastPart);
const typeIds = shortIds([...nodeTypes.keys()], (iri) => nodeTypes.get(iri).label);
// Relations are drawn when both ends were read; their types are listed only then.
const usedRelationTypes = new Set(
  [...relations.values()].filter((r) => nodes.has(r.source) && nodes.has(r.destination)).map((r) => r.type),
);
if (usedRelationTypes.has(REFERENCES)) relationTypes.set(REFERENCES, { iri: REFERENCES, label: "References" });
if (usedRelationTypes.has(SOURCE_DOCUMENT)) relationTypes.set(SOURCE_DOCUMENT, { iri: SOURCE_DOCUMENT, label: "Source document" });
const relTypeIds = shortIds([...relationTypes.keys()], (iri) => relationTypes.get(iri).label);

let fallbackIdx = 0;
const outTypes = [...nodeTypes.values()].map((t) => ({
  id: typeIds.get(t.iri),
  iri: t.iri,
  label: t.label,
  baseType: t.baseType,
  prefix: t.label.split(/\s+/).map((w) => w[0]).join("").toUpperCase().slice(0, 4),
  color: (t.baseType && BASE_COLORS[t.baseType]) ?? FALLBACK_COLORS[fallbackIdx++ % FALLBACK_COLORS.length],
  description: "",
}));
const outRelTypes = [...relationTypes.values()]
  .filter((r) => usedRelationTypes.has(r.iri))
  .map((r) => ({ id: relTypeIds.get(r.iri), iri: r.iri, label: r.label, inverseOf: null, domain: [], range: [], coreType: null }));
const outNodes = [...nodes.values()].map((n) => ({
  id: nodeIds.get(n.iri),
  iri: n.iri,
  url: pageOf(n.iri),
  type: typeIds.get(n.typeIri),
  title: n.title,
  label: n.title,
  aliases: [],
  tasks: [],
  grounding: [],
  content: n.content,
  created: n.created,
  modified: n.modified,
  creator: null,
  status: null,
  tags: [],
  extras: { rid: n.rid },
}));
const outRelations = [];
let dropped = 0;
for (const r of relations.values()) {
  const source = nodeIds.get(r.source);
  const destination = nodeIds.get(r.destination);
  const type = relTypeIds.get(r.type);
  if (!source || !destination || !type) {
    dropped++;
    continue;
  }
  outRelations.push({ id: `${type}/${source}/${destination}`, type, source, destination });
}

const result = {
  generatedAt: new Date().toISOString(),
  sources: [{ iri: startIri, title: startNode?.title ?? null, generatedAt: new Date().toISOString(), file: start }],
  nodeTypes: outTypes,
  relationTypes: outRelTypes,
  tasks: [],
  nodes: outNodes,
  relations: outRelations,
};
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(result));
console.log(
  `wrote ${out}: ${outTypes.length} node types, ${outRelTypes.length} relation types, ${outNodes.length} nodes, ${outRelations.length} relations` +
    (dropped ? ` (${dropped} relations dropped: an end was not crawled)` : "") +
    (queue.length ? ` (stopped at --max ${maxNodes})` : ""),
);
