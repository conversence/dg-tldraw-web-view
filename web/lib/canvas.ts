import {
  createShapeId,
  toRichText,
  type Editor,
  type TLArrowBinding,
  type TLArrowShape,
  type TLShapeId,
  type VecLike,
} from "tldraw";
import {
  DISCOURSE_NODE_SHAPE,
  defaultNodeShapeSize,
  type DiscourseNodeShape,
  type GraphNode,
  type GraphRelation,
} from "@dg/shared";
import type { GraphIndex } from "./graph";

/** Every discourse-node shape on the current page, grouped by node id (a node can be placed more than once). */
export function nodeShapesOnPage(editor: Editor): Map<string, DiscourseNodeShape[]> {
  const out = new Map<string, DiscourseNodeShape[]>();
  for (const s of editor.getCurrentPageShapes()) {
    if (s.type === DISCOURSE_NODE_SHAPE) {
      const shape = s as DiscourseNodeShape;
      const list = out.get(shape.props.nodeId);
      if (list) list.push(shape);
      else out.set(shape.props.nodeId, [shape]);
    }
  }
  return out;
}

/** Centre the camera on a shape and select it. */
export function jumpToShape(editor: Editor, id: TLShapeId) {
  const bounds = editor.getShapePageBounds(id);
  if (!bounds) return;
  editor.centerOnPoint(bounds.center, { animation: { duration: 250 } });
  editor.select(id);
}

/**
 * Place a node on the canvas. `at` centres the card on a page point (drag and drop); `near` puts its
 * top-left corner there; otherwise it lands at the viewport centre, staggered so repeated inserts
 * don't stack exactly.
 */
export function addNodeShape(
  editor: Editor,
  index: GraphIndex,
  node: GraphNode,
  opts: { at?: VecLike; near?: VecLike; select?: boolean } = {},
): TLShapeId {
  const { w, h } = defaultNodeShapeSize(node.type);
  let x: number, y: number;
  if (opts.at) {
    x = opts.at.x - w / 2;
    y = opts.at.y - h / 2;
  } else if (opts.near) {
    x = opts.near.x;
    y = opts.near.y;
  } else {
    const c = editor.getViewportPageBounds().center;
    const n = editor.getCurrentPageShapes().length % 8;
    x = c.x - w / 2 + n * 24;
    y = c.y - h / 2 + n * 24;
  }
  const id = addNodeShapeWithoutArrows(editor, index, node, { x, y });
  drawRelationArrows(editor, index, new Set([node.id]));
  if (opts.select !== false) editor.select(id);
  return id;
}

function addNodeShapeWithoutArrows(editor: Editor, index: GraphIndex, node: GraphNode, at: VecLike): TLShapeId {
  const type = index.typesById.get(node.type);
  const { w, h } = defaultNodeShapeSize(node.type);
  const id = createShapeId();
  editor.createShape<DiscourseNodeShape>({
    id,
    type: DISCOURSE_NODE_SHAPE,
    x: at.x,
    y: at.y,
    props: {
      w,
      h,
      nodeId: node.id,
      title: node.label,
      nodeType: node.type,
      typeLabel: type?.label ?? node.type,
      color: type?.color ?? "#374151",
      expanded: false,
      showFigure: false,
      figureIndex: 0,
      showQuality: false,
    },
  });
  return id;
}

const BEND_STEP = 60;

/**
 * Arrows between the same two nodes would overlap, so each one curves by a different
 * amount: alternately to either side, further for each pair. A bend is measured along
 * the arrow's direction, so it is flipped for arrows going the other way.
 */
function bendFor(index: GraphIndex, relation: GraphRelation): number {
  const pair = (r: GraphRelation) => [r.source, r.destination].sort().join(" ");
  const siblings = index.data.relations
    .filter((r) => pair(r) === pair(relation))
    .map((r) => r.id)
    .sort();
  if (siblings.length < 2) return 0;
  const i = siblings.indexOf(relation.id);
  const side = i % 2 === 0 ? 1 : -1;
  const direction = relation.source < relation.destination ? 1 : -1;
  return BEND_STEP * (Math.floor(i / 2) + 1) * side * direction;
}

/** The relations that already have an arrow on the current page, by relation id. */
function relationArrowsOnPage(editor: Editor): Set<string> {
  const out = new Set<string>();
  for (const s of editor.getCurrentPageShapes()) {
    const relationId = s.type === "arrow" ? s.meta.relationId : undefined;
    if (typeof relationId === "string") out.add(relationId);
  }
  return out;
}

function addRelationArrow(
  editor: Editor,
  index: GraphIndex,
  relation: GraphRelation,
  ends: { source: DiscourseNodeShape; destination: DiscourseNodeShape },
) {
  const from = editor.getShapePageBounds(ends.source.id)?.center;
  const to = editor.getShapePageBounds(ends.destination.id)?.center;
  if (!from || !to) return;
  const id = createShapeId();
  editor.createShape<TLArrowShape>({
    id,
    type: "arrow",
    x: from.x,
    y: from.y,
    meta: { relationId: relation.id },
    props: {
      start: { x: 0, y: 0 },
      end: { x: to.x - from.x, y: to.y - from.y },
      richText: toRichText(index.relationTypesById.get(relation.type)?.label ?? relation.type),
      bend: bendFor(index, relation),
    },
  });
  const binding = (terminal: "start" | "end", toId: TLShapeId) => ({
    type: "arrow" as const,
    fromId: id,
    toId,
    props: {
      terminal,
      normalizedAnchor: { x: 0.5, y: 0.5 },
      isExact: false,
      isPrecise: false,
      snap: "none",
    } satisfies TLArrowBinding["props"],
  });
  editor.createBindings([binding("start", ends.source.id), binding("end", ends.destination.id)]);
}

/**
 * Draw an arrow, labelled with the relation type and attached to both cards, for each
 * relation whose two ends are on the page and that has no arrow yet. With `nodeIds`, only
 * relations touching those nodes are drawn. A relation keeps its arrow across placements,
 * so it is never drawn twice; an arrow someone deleted comes back only when one of its
 * ends is placed again. When a node has several cards, the arrow attaches to the first, and
 * moves to the next one when that card is deleted (see keepRelationArrowsOnDelete).
 */
export function drawRelationArrows(editor: Editor, index: GraphIndex, nodeIds?: Set<string>) {
  const shapes = nodeShapesOnPage(editor);
  const drawn = relationArrowsOnPage(editor);
  for (const relation of index.data.relations) {
    if (drawn.has(relation.id)) continue;
    if (nodeIds && !nodeIds.has(relation.source) && !nodeIds.has(relation.destination)) continue;
    const source = shapes.get(relation.source)?.[0];
    const destination = shapes.get(relation.destination)?.[0];
    if (source && destination && source !== destination)
      addRelationArrow(editor, index, relation, { source, destination });
  }
}

/**
 * Place every node of the graph that is not on the page yet, in a grid grouped by type,
 * to the right of what is already there, then draw the relations between them.
 */
export function placeAllNodes(editor: Editor, index: GraphIndex) {
  const shapes = nodeShapesOnPage(editor);
  const typeOrder = new Map(index.data.nodeTypes.map((t, i) => [t.id, i]));
  const missing = index.data.nodes
    .filter((n) => !shapes.has(n.id))
    .sort((a, b) => (typeOrder.get(a.type) ?? 0) - (typeOrder.get(b.type) ?? 0) || a.label.localeCompare(b.label));
  if (!missing.length) return;
  const sizes = missing.map((n) => defaultNodeShapeSize(n.type));
  const w = Math.max(...sizes.map((s) => s.w));
  const h = Math.max(...sizes.map((s) => s.h));
  const gapX = 120;
  const gapY = 100;
  const columns = Math.ceil(Math.sqrt(missing.length));
  const placed = editor.getCurrentPageBounds();
  const origin = placed
    ? { x: placed.maxX + gapX, y: placed.minY }
    : (() => {
        const c = editor.getViewportPageBounds().center;
        const rows = Math.ceil(missing.length / columns);
        return { x: c.x - (columns * (w + gapX)) / 2, y: c.y - (rows * (h + gapY)) / 2 };
      })();
  editor.run(() => {
    missing.forEach((node, i) => {
      addNodeShapeWithoutArrows(editor, index, node, {
        x: origin.x + (i % columns) * (w + gapX),
        y: origin.y + Math.floor(i / columns) * (h + gapY),
      });
    });
    drawRelationArrows(editor, index);
  });
  editor.zoomToFit({ animation: { duration: 250 } });
}

/** Place several nodes in a grid centred on the viewport, then select them all. */
export function addNodeShapes(editor: Editor, index: GraphIndex, nodes: GraphNode[]) {
  if (!nodes.length) return;
  const gap = 24;
  const sizes = nodes.map((n) => defaultNodeShapeSize(n.type));
  const cw = Math.max(...sizes.map((s) => s.w)) + gap;
  const ch = Math.max(...sizes.map((s) => s.h)) + gap;
  const cols = Math.min(nodes.length, 4);
  const rows = Math.ceil(nodes.length / cols);
  const c = editor.getViewportPageBounds().center;
  const x0 = c.x - (cols * cw - gap) / 2;
  const y0 = c.y - (rows * ch - gap) / 2;
  editor.run(() => {
    const ids = nodes.map((n, i) =>
      addNodeShapeWithoutArrows(editor, index, n, { x: x0 + (i % cols) * cw, y: y0 + Math.floor(i / cols) * ch }),
    );
    drawRelationArrows(editor, index, new Set(nodes.map((n) => n.id)));
    editor.select(...ids);
  });
}

/**
 * Place a copy of `node` to the right of the (first) shape showing `anchorNodeId`, stacked below
 * earlier siblings, or at the viewport centre when the anchor is not on the canvas.
 */
export function addNodeShapeNextTo(editor: Editor, index: GraphIndex, node: GraphNode, anchorNodeId: string | null) {
  const existing = nodeShapesOnPage(editor);
  const anchor = anchorNodeId ? existing.get(anchorNodeId)?.[0] : undefined;
  if (!anchor) return addNodeShape(editor, index, node);
  const bounds = editor.getShapePageBounds(anchor.id);
  if (!bounds) return addNodeShape(editor, index, node);
  const column = bounds.maxX + 60;
  const below = [...existing.values()]
    .flat()
    .filter((s) => Math.abs(s.x - column) < 1)
    .reduce((y, s) => Math.max(y, (editor.getShapePageBounds(s.id)?.maxY ?? y) + 24), bounds.minY);
  return addNodeShape(editor, index, node, { near: { x: column, y: below } });
}

/** "Show on canvas": jump to the node's first card, or place it when it isn't on the canvas yet. */
export function showNodeOnCanvas(editor: Editor, index: GraphIndex, node: GraphNode, anchorNodeId: string | null) {
  const first = nodeShapesOnPage(editor).get(node.id)?.[0];
  if (first) {
    jumpToShape(editor, first.id);
    return first.id;
  }
  return addNodeShapeNextTo(editor, index, node, anchorNodeId);
}

/**
 * Keep relation arrows in step with deleted cards: when someone deletes a card, its relation
 * arrows go with it, and any relation whose node still has another card on the page is drawn
 * again on that card. Arrows people drew themselves are left alone. Deletes made by other
 * people in a synced room are skipped, since their own client already did this. Returns a
 * function that removes the handlers.
 */
export function keepRelationArrowsOnDelete(editor: Editor, index: GraphIndex): () => void {
  // tldraw has already unbound the arrows from the deleted card by the time any handler of
  // ours runs, so the arrows to remove are this node's relation arrows that are no longer
  // attached at both ends. After-delete handlers run once the whole deletion is done, so
  // cards deleted together are all gone before any arrow is redrawn.
  return editor.sideEffects.registerAfterDeleteHandler("shape", (shape, source) => {
    if (source !== "user" || shape.type !== DISCOURSE_NODE_SHAPE) return;
    const nodeId = (shape as DiscourseNodeShape).props.nodeId;
    const touchesNode = new Set(
      index.data.relations.filter((r) => r.source === nodeId || r.destination === nodeId).map((r) => r.id),
    );
    const detached = editor
      .getCurrentPageShapes()
      .filter(
        (s) =>
          s.type === "arrow" &&
          typeof s.meta.relationId === "string" &&
          touchesNode.has(s.meta.relationId) &&
          editor.getBindingsFromShape(s.id, "arrow").length < 2,
      )
      .map((s) => s.id);
    if (detached.length) editor.deleteShapes(detached);
    drawRelationArrows(editor, index, new Set([nodeId]));
  });
}
