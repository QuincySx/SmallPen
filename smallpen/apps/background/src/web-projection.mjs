import {
  activeTokenSetIds,
  annotatePenpotAppliedTokens,
  listTokenThemes,
  ownTokenNames,
  projectComponentVariant,
  projectScreen,
  projectPrototypeInteraction,
  SmallPenError,
  stableRuntimeUuid,
} from "@smallpen/core";

function projectionError(error, screenId, presentationId, nodeId) {
  return {
    code: error?.code ?? "web_projection_failed",
    details: error?.details ?? {},
    message: error instanceof Error ? error.message : String(error),
    ...(nodeId ? { nodeId } : {}),
    presentationId,
    screenId,
  };
}

function penpotInteraction(snapshot, presentation, interaction) {
  return projectPrototypeInteraction(snapshot, presentation, interaction);
}

// Both projectors return fresh node trees owned by this response.
function adaptLocatedInstances(result) {
  for (const node of Object.values(result)) {
    if (node.componentId && node.variantId) {
      // The Web projector accepts a full Asset Reference here. Keeping the
      // owner package is required for Foundation instances; a bare stable id
      // would incorrectly resolve against the Product package.
      node.componentId = structuredClone(node.componentRef);
      node.componentVariantId = node.variantId;
    }
    delete node.componentOwnerPackageId;
    delete node.componentRef;
    delete node.variantId;
    delete node.variantSelection;
  }
  return result;
}

function attachInteractions(snapshot, screen, presentation, result, errors) {
  const descriptor = { ...presentation, screenId: screen.id };
  for (const interaction of presentation.interactions ?? []) {
    try {
      const source = result[interaction.sourceNodeId];
      if (!source) {
        throw new Error(
          `Interaction source Node is unavailable: ${interaction.sourceNodeId}`,
        );
      }
      source.interactions = [
        ...(source.interactions ?? []),
        penpotInteraction(snapshot, descriptor, interaction),
      ];
    } catch (error) {
      errors.push(
        projectionError(
          error,
          screen.id,
          presentation.id,
          interaction.sourceNodeId,
        ),
      );
    }
  }
  return result;
}

function webProjectionFailure(error, screen, presentation) {
  return new SmallPenError(
    "web_projection_failed",
    `SmallPen cannot load ${screen.name} / ${presentation.name} in Web: ${
      error instanceof Error ? error.message : String(error)
    }`,
    {
      causeCode: error?.code ?? "web_projection_failed",
      causeDetails: error?.details ?? {},
      presentationId: presentation.id,
      presentationName: presentation.name,
      screenId: screen.id,
      screenName: screen.name,
    },
  );
}

async function registerExpandedNodes(
  product,
  runtime,
  screen,
  presentation,
  nodes,
) {
  const nodeIds = runtime.nodes[screen.id][presentation.id];
  for (const nodeId of Object.keys(nodes)) {
    if (nodeIds[nodeId]) continue;
    const runtimeId = await stableRuntimeUuid(
      product.manifest.packageId,
      "node",
      `${screen.id}\0${presentation.id}\0${nodeId}`,
    );
    nodeIds[nodeId] = runtimeId;
    runtime.reverseNodes[runtimeId] = {
      nodeId,
      presentationId: presentation.id,
      screenId: screen.id,
    };
  }
}

function applyEditorTokens(nodes, product, names, editorOnly) {
  annotatePenpotAppliedTokens(nodes, product, names);
  // The editor consumes the applied attribute names, not the storage references.
  if (editorOnly) {
    for (const node of Object.values(nodes)) delete node.tokenBindings;
  }
  return nodes;
}

// Expands every Component Set variant into the node trees the native
// Components page draws, registering the derived descendants' runtime ids.
async function expandComponentSets(product, entries, runtime, options) {
  // The native Components page is projected even when the user opens the
  // generated system sheet. It needs the same expanded trees as screens;
  // canonical INSTANCE descriptors alone have no native component reference.
  for (const entry of product.manifest.entries.components) {
    for (const set of entries[entry].componentSets ?? []) {
      for (const variant of set.variants) {
        variant.nodes = applyEditorTokens(
          adaptLocatedInstances(projectComponentVariant(product, variant, options)),
          product,
          options.names,
          options.editorOnly,
        );
        const ids = runtime.componentNodes[set.id][variant.id];
        for (const nodeId of Object.keys(variant.nodes)) {
          if (ids[nodeId]) continue;
          ids[nodeId] = await stableRuntimeUuid(
            product.manifest.packageId,
            "component-node",
            `${set.id}\0${variant.id}\0${nodeId}`,
          );
          // Derived descendants are not canonical nodes. Do not register an
          // unsafe direct write target; system-sheet samples carry their own
          // occurrence-aware reverse mapping for nested overrides.
        }
      }
    }
  }
}

// The Penpot ids a session gave to Component Set items (a new variant
// container, a duplicated variant and its nodes, a variant combined into
// another set) stay their runtime ids for that session, so a reprojection
// keeps the shapes, selection and undo history the workspace already holds.
// Screen node descriptors (the children of a new or switched Instance) only
// resolve commits; removed items are remembered for an exact undo.
export function applySessionRuntimeIds(runtime, sessionIds) {
  for (const [runtimeId, descriptor] of sessionIds ?? []) {
    const { componentId, kind, nodeId, variantId } = descriptor;
    if (kind === "component-set") {
      const previous = runtime.components?.[componentId];
      if (previous === undefined) continue;
      delete runtime.reverseComponents[previous];
      runtime.components[componentId] = runtimeId;
      runtime.reverseComponents[runtimeId] = { componentId };
    } else if (kind === "variant") {
      const ids = runtime.variants?.[componentId];
      if (ids?.[variantId] === undefined) continue;
      delete runtime.reverseVariants[ids[variantId]];
      ids[variantId] = runtimeId;
      runtime.reverseVariants[runtimeId] = { componentId, variantId };
    } else if (kind === "component-node") {
      const ids = runtime.componentNodes?.[componentId]?.[variantId];
      if (ids?.[nodeId] === undefined) continue;
      delete runtime.reverseComponentNodes[ids[nodeId]];
      ids[nodeId] = runtimeId;
      runtime.reverseComponentNodes[runtimeId] = { componentId, nodeId, variantId };
    } else if (kind === "removed-component-node") {
      runtime.removedComponentItems ??= {};
      runtime.removedComponentItems[runtimeId] = { ...descriptor, kind: "node" };
    } else if (kind === "component-set-position") {
      runtime.componentSetPositions ??= {};
      runtime.componentSetPositions[componentId] = {
        entry: descriptor.entry,
        index: descriptor.index,
      };
    } else if (kind === "component-set-state") {
      runtime.componentSetStates ??= {};
      runtime.componentSetStates[runtimeId] = descriptor.set;
    } else if (kind === "removed-component") {
      runtime.removedComponentItems ??= {};
      runtime.removedComponentItems[runtimeId] = { ...descriptor, kind: "component" };
    } else if (kind === "removed-component-set") {
      runtime.removedComponentItems ??= {};
      runtime.removedComponentItems[runtimeId] = { ...descriptor, kind: "set" };
    } else if (kind === undefined) {
      runtime.reverseNodes[runtimeId] ??= descriptor;
    }
  }
  return runtime;
}

// HTML stores project defaults. Keep the user's selection on the open
// backend and resolve stable theme ids against the latest CSS on each read.
export function editorSnapshot(ctx, backend) {
  const snapshot = backend.snapshot;
  const library = snapshot.entries["tokens.css"];
  const ids = ctx.editorThemes.get(backend);
  if (!library || !ids?.length) return snapshot;
  const selected = new Set(ids);
  const defaults = new Set(library.activeThemeIds);
  const groups = new Map();
  for (const theme of library.themes) {
    if (selected.has(theme.id) || (!groups.has(theme.group) && defaults.has(theme.id))) {
      groups.set(theme.group, theme.id);
    }
  }
  const view = { ...library, activeThemeIds: [...groups.values()] };
  view.activeSetIds = [...activeTokenSetIds(view)];
  return { ...snapshot, entries: { ...snapshot.entries, "tokens.css": view } };
}

// The opt-in editor transport shares immutable attributes across repeated
// component copies. Keep each stable id once alongside its runtime UUID.
// Child offsets are local to a tree, never persisted in a package.
function packEditorTrees(entries, runtime) {
  const attributes = [];
  const indexes = new Map();
  const trees = [];
  function pack(tree, path, kind, owner) {
    const ids = runtime[kind][owner][tree.id];
    const nodes = Object.values(tree.nodes);
    const offsets = new Map(nodes.map(({ id }, i) => [id, i]));
    const rows = nodes.map(({ id, children, ...props }) => {
      const key = JSON.stringify(props);
      if (!indexes.has(key)) {
        indexes.set(key, attributes.length);
        attributes.push(props);
      }
      const row = [id, ids[id], indexes.get(key)];
      delete ids[id];
      if (children !== undefined)
        row.push(children?.map((child) => offsets.get(child) ?? child) ?? null);
      return row;
    });
    delete tree.nodes;
    trees.push([path, [kind, owner, tree.id], rows]);
  }
  for (const [entry, screen] of Object.entries(entries)) {
    screen.presentations?.forEach((presentation, index) =>
      pack(presentation, [entry, "presentations", index], "nodes", screen.id));
    screen.componentSets?.forEach((set, i) =>
      set.variants.forEach((variant, j) =>
        pack(variant, [entry, "componentSets", i, "variants", j], "componentNodes", set.id)));
  }
  return { attributes, trees };
}

export async function createWebWorkspaceSnapshot(product, options = {}) {
  const entries = structuredClone(product.entries);
  const runtime = applySessionRuntimeIds(
    structuredClone(product.runtime),
    options.sessionRuntimeIds,
  );
  const errors = [];
  // Applied Tokens are computed here, from core's one table, for every node
  // the App draws; the App translates no binding itself.
  const names = ownTokenNames(product);

  await expandComponentSets(product, entries, runtime, { ...options, names });

  // Keep the full source and runtime available for cross-canvas references.
  // Only the response omits inactive screens. Unknown deep links fall back
  // to the full document so the router can recover a valid selection.
  const requested = new Set(options.pageIds);
  const omitted = new Set();
  if (options.editorOnly && requested.size &&
      (runtime.canvases.some(({ pageId }) => requested.has(pageId)) ||
       requested.has(runtime.componentsPage))) {
    // Legacy located components have their main on a regular canvas.
    // Keep that canvas available for copy synchronization and editing.
    const mains = new Set(product.manifest.entries.components.map((entry) => entries[entry].screenId));
    const screens = new Map(product.manifest.entries.screens.map((entry) => [entries[entry].id, entries[entry]]));
    for (const canvas of runtime.canvases) {
      if (requested.has(canvas.pageId) || !canvas.boards.length ||
          canvas.boards.some(({ screenId }) => mains.has(screenId))) continue;
      canvas.targets = canvas.boards.flatMap(({ screenId, presentationId }) => {
        const board = screens.get(screenId).presentations.find(({ id }) => id === presentationId);
        return (board.rootIds ?? [board.rootId]).flatMap((id) => {
          const node = board.nodes[id];
          if (!["FRAME", "INSTANCE", "COMPONENT"].includes(node?.type) || node["hide-in-viewer"]) return [];
          return [{ id: runtime.nodes[screenId][presentationId][id], name: node.name }];
        });
      });
      canvas.deferred = true;
      for (const { screenId } of canvas.boards) omitted.add(screenId);
    }
  }
  for (const entry of product.manifest.entries.screens) {
    const screen = product.entries[entry];
    if (omitted.has(screen.id)) {
      delete entries[entry];
      continue;
    }
    const presentations = [];
    for (const presentation of screen.presentations) {
      try {
        const projected = projectScreen(product, screen.id, {
          foundation: options.foundation,
          libraries: options.libraries,
          presentationId: presentation.id,
        });
        const locatedNodes = adaptLocatedInstances(projected.nodes);
        await registerExpandedNodes(
          product,
          runtime,
          screen,
          presentation,
          locatedNodes,
        );
        const nodes = attachInteractions(
          { ...product, runtime },
          screen,
          presentation,
          locatedNodes,
          errors,
        );
        applyEditorTokens(nodes, product, names, options.editorOnly);
        presentations.push(projected.presentation);
      } catch (error) {
        // A failed design projection is not an invitation to rewrite the
        // user's design. The request fails with precise context instead, so
        // the Web client can leave its loading state and present the error.
        // The canonical Package remains untouched and can be repaired by the
        // authoring tool that produced the unsupported reference.
        throw webProjectionFailure(error, screen, presentation);
      }
    }
    entries[entry].presentations = presentations;
  }

  // Only the commit compiler needs the reverse indexes. The default API
  // still exposes them for callers that compile changes locally.
  if (options.editorOnly) {
    for (const id of omitted) delete runtime.nodes[id];
    delete runtime.reverseNodes;
    delete runtime.reverseComponentNodes;
  }
  return {
    ...product,
    domain: product.domain,
    entries,
    ...(options.editorOnly && options.compact && {
      editorRows: packEditorTrees(entries, runtime),
    }),
    projectionErrors: errors,
    runtime,
    tokenThemes: listTokenThemes(product),
  };
}
