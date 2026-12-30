// Scopes are in cascade order. An alias wins only if its own option is
// active and no later group supplies a value (including a literal).
function aliasChoices(token, groups) {
  const byGroup = new Map();
  for (const [scope, entry] of token.scopes) {
    if (scope === "base") continue;
    const [group, option] = scope.split("/");
    if (!byGroup.has(group)) byGroup.set(group, new Map());
    byGroup.get(group).set(option, entry);
  }
  const choices = [];
  const remaining = new Map();
  for (const [group, declarations] of [...byGroup].reverse()) {
    // Options that point at the same target share one continuation.
    // Keep the individual declarations to locate only feasible cycles.
    const targets = new Map();
    for (const [option, entry] of declarations) {
      if (!entry.alias) continue;
      if (!targets.has(entry.alias)) targets.set(entry.alias, new Map());
      targets.get(entry.alias).set(option, entry);
    }
    const options = groups.get(group);
    for (const [target, entries] of targets) {
      const allowed = new Map(remaining);
      if (entries.size !== options.length) allowed.set(group, [...entries.keys()]);
      choices.push({ name: token.name, target, group, entries, allowed });
    }
    const absent = options.filter(option => !declarations.has(option));
    if (!absent.length) return choices;
    remaining.set(group, absent);
  }
  const base = token.scopes.get("base");
  if (base?.alias) choices.push({
    name: token.name, target: base.alias, entries: new Map([[undefined, base]]), allowed: remaining,
  });
  return choices;
}

// A group absent from the map is unrestricted. Only intersect groups
// encountered on this path, never the product of all theme selections.
function intersect(allowed, next) {
  if (!next.size) return allowed;
  const result = new Map(allowed);
  for (const [group, options] of next) {
    const previous = allowed.get(group);
    const common = previous ? options.filter(value => previous.includes(value)) : options;
    if (!common.length) return null;
    result.set(group, common);
  }
  return result;
}

// Strip acyclic chains before considering theme constraints. This keeps a
// long chain of aliases linear even when each link has several options.
function candidateGraph(tokens, groups) {
  const choices = new Map();
  const incoming = new Map();
  for (const token of tokens.values()) {
    if (![...token.scopes.values()].some(entry => entry.alias)) continue;
    const edges = aliasChoices(token, groups);
    choices.set(token.name, edges);
    for (const { target } of edges) incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const pending = [...choices.keys()].filter(name => !incoming.has(name));
  while (pending.length) {
    const name = pending.pop();
    for (const { target } of choices.get(name)) {
      const left = incoming.get(target) - 1;
      incoming.set(target, left);
      if (!left && choices.has(target)) pending.push(target);
    }
    choices.delete(name);
  }
  return choices;
}

// A link leading into a cycle is not itself an offending declaration.
// Look for a path back to the first link under compatible options.
function findCycle(graph, first, option, cycles) {
  const initial = new Map(first.allowed);
  if (first.group) initial.set(first.group, [option]);
  const visiting = new Set([first.name]);
  const stack = [{ edge: first, allowed: initial, index: 0 }];
  while (stack.length) {
    const current = stack.at(-1);
    const target = current.edge.target;
    if (target === first.name) {
      for (const { edge } of stack) {
        const options = current.allowed.get(edge.group);
        for (const [choice, entry] of edge.entries) {
          if (!options || options.includes(choice)) cycles.set(entry, edge.name);
        }
      }
      return;
    }
    const edge = graph.get(target)?.[current.index++];
    if (!edge || visiting.has(target)) {
      stack.pop();
      visiting.delete(current.edge.name);
      continue;
    }
    const allowed = intersect(current.allowed, edge.allowed);
    if (!allowed) continue;
    visiting.add(target);
    stack.push({ edge, allowed, index: 0 });
  }
}

export function tokenAliasCycles(tokens, groups) {
  const graph = candidateGraph(tokens, groups);
  const continuations = new Map(graph);
  for (const [name, edges] of graph) {
    // A theme repeating the base alias cannot change the next link.
    // Follow it once. Each real declaration still gets its own search
    // below, so an overridden declaration cannot inherit a cycle report.
    const scopes = tokens.get(name).scopes;
    if (edges.length > 1 && scopes.has("base") && [...scopes.values()].every(entry => entry.alias === edges[0].target))
      continuations.set(name, [{ name, target: edges[0].target, allowed: new Map(), entries: new Map() }]);
  }
  const cycles = new Map();
  for (const edges of graph.values()) {
    for (const edge of edges) {
      for (const [option, entry] of edge.entries) {
        if (!cycles.has(entry)) findCycle(continuations, edge, option, cycles);
      }
    }
  }
  return [...cycles].map(([entry, name]) => ({ entry, name })).sort((a, b) => a.entry.offset - b.entry.offset);
}
