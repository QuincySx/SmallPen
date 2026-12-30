// What changed between two revisions of a Package, in the names an agent
// reads and writes: Token paths, theme options, components with their
// variants and elements, pages with their platforms and elements. The CLI
// rebuilds the earlier revision from the batch history and compares it
// with the current one, so a person's edits in the App reach the agent as
// a short list it can align code with.
import { canonicalJSON } from "./canonical.mjs";
import { canvasLayout, resolveCanvases } from "./canvases.mjs";
import { listEffectiveTokens } from "./tokens/resolver.mjs";
import { tokenAliasPath } from "./tokens/schema.mjs";
import { bindingTargetField } from "./internal.mjs";
import { flowLinks } from "./named-edits.mjs";
import { defaultTokenWorkspace, listTokenThemes, selectTokenThemes } from "./tokens/themes.mjs";

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const short = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return "none";
  if (text.length <= 48) return text;
  const end = text.codePointAt(44) > 0xffff ? 44 : 45;
  return `${text.slice(0, end)}...`;
};

// --- Tokens -----------------------------------------------------------------

function tokenView(product, foundation) {
  const workspace = defaultTokenWorkspace({ product, foundation });
  const themes = listTokenThemes(workspace.product, workspace.foundation);
  const groupSizes = new Map();
  for (const { group } of themes) groupSizes.set(group, (groupSizes.get(group) ?? 0) + 1);
  return { workspace, themes, groupSizes, paths: new Set(themes.map(theme => theme.path)) };
}

// path -> {type, value, values: {"Group/Option": value}}: the value under
// the shared selection and under each other option, as token list shows them.
function tokenTable(view, defaults) {
  const shared = view.themes.filter(theme => !theme.active && defaults.get(theme.group) === theme.path);
  const workspace = selectTokenThemes(view.workspace, shared.map(theme => theme.path));
  const read = (selection) =>
    new Map(
      listEffectiveTokens(selection.product, { foundation: selection.foundation }).map((item) => [
        item.token.path,
        { type: item.token.type, value: item.value },
      ]),
    );
  const table = read(workspace);
  for (const theme of view.themes) {
    const under = read(selectTokenThemes(workspace, [theme.path]));
    for (const [path, token] of under) {
      if (!table.has(path)) table.set(path, { type: token.type, value: undefined });
    }
    for (const [path, entry] of table) {
      const value = under.get(path)?.value;
      if (!same(value, entry.value)) (entry.values ??= {})[theme.path] = value;
    }
  }
  // Two targets can resolve alike except under a combination of options.
  // Read each definition once instead of enumerating those combinations.
  for (const source of new Set([workspace.foundation, workspace.product])) {
    for (const token of source?.domain.tokens.values() ?? []) {
      if (source !== workspace.product && token.visibility !== "public") continue;
      const target = tokenAliasPath(token.rawValue, token);
      // A sparse alias may have no value in any single-option preview.
      if (target && !table.has(token.path)) table.set(token.path, { type: token.type, value: undefined });
      const entry = table.get(token.path);
      if (target) (entry.aliases ??= new Map()).set(token.group ?? "base", target);
      // CSS sets are in resolver order. Within a group only one option can win.
      if (entry && token.filePath === "tokens.css" && view.paths.has(token.group)) {
        const group = token.group.split("/")[0];
        const groups = entry.groups ??= new Map();
        if (!groups.has(group)) groups.set(group, new Map());
        groups.get(group).set(token.group, token);
      }
    }
  }
  return table;
}

function priorityCandidates(groups, other, view) {
  const candidates = new Map();
  let masked = false;
  for (const [group, definitions] of [...groups].reverse()) {
    const examples = new Map();
    candidates.set(group, { rank: candidates.size, examples });
    if (masked) continue;
    // A later group that defines this Token in every option always wins.
    masked = definitions.size === view.groupSizes.get(group);
    for (const [scope, token] of definitions) {
      if (!other.get(group)?.has(scope)) continue;
      examples.set(canonicalJSON([token.rawValue, !!token.cssLiteral]), scope);
      // Two distinct definitions suffice to show a difference with any other group.
      if (examples.size === 2) break;
    }
  }
  return candidates;
}

function priorityChange(before, after, prior, current) {
  if (!(before?.size > 1 && after?.size > 1) || same([...before.keys()], [...after.keys()])) return;
  const old = priorityCandidates(before, after, prior);
  const now = priorityCandidates(after, before, current);
  for (const [left, from] of old) {
    for (const [right, to] of now) {
      if (!(from.rank < old.get(right)?.rank && to.rank < now.get(left)?.rank)) continue;
      for (const [a, previous] of from.examples)
        for (const [b, next] of to.examples)
          if (a !== b) return `priority ${previous} → ${next} when both are active`;
    }
  }
}

// A typography or shadow Token reads key by key: "font family Inter →
// Source Sans Pro", not two cut-off objects.
function valueChange(from, to) {
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(from) || !object(to)) return `${short(from)} → ${short(to)}`;
  return [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .filter((key) => !same(from[key], to[key]))
    .map((key) => `${STYLE_WORDS[key] ?? key} ${short(from[key] ?? "none")} → ${short(to[key] ?? "none")}`)
    .join(", ");
}

function tokenChanges(before, after, options) {
  const prior = tokenView(before, options.beforeFoundation);
  const current = tokenView(after, options.afterFoundation);
  // Compare like options, preferring the new default if both sides have it.
  // A switch by itself belongs to the theme, not its Token definitions.
  const defaults = new Map();
  for (const theme of [...prior.themes, ...current.themes]) {
    if ((theme.active || !defaults.has(theme.group)) && prior.paths.has(theme.path) && current.paths.has(theme.path))
      defaults.set(theme.group, theme.path);
  }
  const now = tokenTable(current, defaults);
  const old = tokenTable(prior, defaults);
  const changes = [];
  for (const [path, entry] of now) {
    const previous = old.get(path);
    if (!previous) {
      changes.push({
        kind: "token",
        name: path,
        change: "added",
        detail: [`${entry.type} ${short(entry.value)}`, ...Object.entries(entry.values ?? {}).map(([option, value]) => `${option} ${short(value)}`)].join("; "),
      });
      continue;
    }
    const details = [];
    if (previous.type !== entry.type) details.push(`type ${previous.type} → ${entry.type}`);
    const priority = priorityChange(previous.groups, entry.groups, prior, current);
    if (priority) details.push(priority);
    const scopes = new Set([...(previous.aliases?.keys() ?? []), ...(entry.aliases?.keys() ?? [])]);
    const alias = target => target ? `var(--${target})` : "none";
    for (const scope of scopes) {
      const from = previous.aliases?.get(scope), to = entry.aliases?.get(scope);
      if (from !== to) details.push(`${scope} alias ${alias(from)} → ${alias(to)}`);
    }
    // A Token that differs by option says which option its default is.
    const groups = new Set(Object.keys({ ...(previous.values ?? {}), ...(entry.values ?? {}) }).map((path) => path.split("/")[0]));
    const under = [...defaults.values()].filter((path) => groups.has(path.split("/")[0]));
    if (!same(previous.value, entry.value)) details.push(`${under.length ? `${under.join(" + ")} ` : ""}${valueChange(previous.value, entry.value)}`);
    const options = new Set([...Object.keys(previous.values ?? {}), ...Object.keys(entry.values ?? {})]);
    for (const option of options) {
      const from = !prior.paths.has(option) ? undefined : Object.hasOwn(previous.values ?? {}, option) ? previous.values[option] : previous.value;
      const to = !current.paths.has(option) ? undefined : Object.hasOwn(entry.values ?? {}, option) ? entry.values[option] : entry.value;
      if (!same(from, to) && !(same(previous.value, from) && same(entry.value, to)))
        details.push(`${option} ${valueChange(from, to)}`);
    }
    if (details.length) changes.push({ kind: "token", name: path, change: "changed", detail: details.join("; ") });
  }
  for (const [path] of old)
    if (!now.has(path)) changes.push({ kind: "token", name: path, change: "removed" });
  return changes.sort((left, right) => left.name.localeCompare(right.name));
}

// --- colors, typographies, fonts and media -------------------------------------

const ASSET_WORDS = { colors: "color", typographies: "typography", fonts: "font", media: "media" };

function assetTable(snapshot) {
  const table = new Map();
  for (const entry of snapshot?.manifest.entries.assets ?? [])
    for (const kind of Object.keys(ASSET_WORDS))
      for (const asset of snapshot.entries[entry]?.[kind] ?? []) table.set(`${kind}\0${asset.id}`, { kind, asset });
  return table;
}

function assetChanges(old, now) {
  const nameOf = (asset) => asset.name ?? asset.family ?? asset.fontFamily ?? asset.id;
  const changes = [];
  for (const [key, { kind, asset }] of now) {
    const was = old.get(key)?.asset;
    const name = `${ASSET_WORDS[kind]} ${nameOf(asset)}`;
    if (!was) changes.push({ kind: "asset", name, change: "added", ...(asset.variants ? { detail: `${asset.variants.length} variant${asset.variants.length === 1 ? "" : "s"}` } : {}) });
    else if (nameOf(was) !== nameOf(asset)) changes.push({ kind: "asset", name, change: "renamed", detail: `was ${nameOf(was)}` });
    else if (!same(was, asset)) changes.push({ kind: "asset", name, change: "changed" });
  }
  for (const [key, { kind, asset }] of old)
    if (!now.has(key)) changes.push({ kind: "asset", name: `${ASSET_WORDS[kind]} ${nameOf(asset)}`, change: "removed" });
  return changes;
}

// --- themes -----------------------------------------------------------------

function themeChanges(before, after, options) {
  const old = tokenView(before, options.beforeFoundation).themes;
  const now = tokenView(after, options.afterFoundation).themes;
  const changes = [];
  for (const theme of now) {
    const previous = old.find(({ id }) => id === theme.id);
    if (!previous) changes.push({ kind: "theme", name: theme.path, change: "added" });
    else if (previous.path !== theme.path)
      changes.push({ kind: "theme", name: theme.path, change: "renamed", detail: `was ${previous.path}` });
    if (theme.active) {
      const from = old.find(item => item.active && item.group === theme.group && item.owner === theme.owner);
      if (from && from.id !== theme.id && from.path !== theme.path)
        changes.push({ kind: "theme", name: theme.group, change: "changed", detail: `default ${from.path} → ${theme.path}` });
    }
  }
  for (const theme of old)
    if (!now.some(({ id }) => id === theme.id)) changes.push({ kind: "theme", name: theme.path, change: "removed" });
  return changes;
}

// --- nodes ------------------------------------------------------------------

function elementPath(nodes, rootId, id) {
  const parent = new Map();
  for (const [key, node] of Object.entries(nodes))
    for (const child of node.children ?? []) parent.set(child, key);
  const names = [];
  for (let at = id; at !== undefined; at = parent.get(at)) {
    if (at === rootId) break;
    names.unshift(nodes[at]?.name ?? at);
  }
  return names.join(" / ");
}

function paintName(layer, names) {
  if (!layer) return "none";
  const base = layer.mediaRef ? `image ${names.image(layer.mediaRef)}` : layer.color ?? layer.type ?? "paint";
  return base + (layer.opacity !== undefined && layer.opacity !== 1 ? ` opacity ${layer.opacity}` : "");
}

// A single shadow is stored as an object, multiple shadows as a list.
const layersOf = value => Array.isArray(value) ? value : value ? [value] : [];

function paintBindings(node, field, index) {
  const bindings = node.tokenBindings;
  if (!bindings || !["fills", "strokes"].includes(field)) return {};
  const color = bindings[`${field}.${index}`] ?? (index === 0 ? bindings[field === "fills" ? "fill" : "stroke"] : undefined);
  const width = field === "strokes" ? bindings[`strokeWidth.${index}`] ?? (index === 0 ? bindings.strokeWidth : undefined) : undefined;
  return { color, width };
}

// Compare each property before shortening the description. A long first
// layer, or a Token controlling its color, says nothing about later layers.
function layerChanges(field, old, now, names) {
  const before = layersOf(old[field]), after = layersOf(now[field]);
  const word = { fills: "fill", strokes: "stroke", shadow: "shadow" }[field];
  const words = { offsetX: "offset x", offsetY: "offset y", mediaRef: "image" };
  const changes = [];
  function compare(label, from, to, boundColor = false, boundWidth = false) {
    if (same(from, to)) return;
    if (!from || !to || from.type !== to.type) {
      changes.push(`${label} ${paintName(from, names)} → ${paintName(to, names)}`);
      return;
    }
    for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
      if (same(from[key], to[key])) continue;
      if ((boundColor && ["color", "opacity"].includes(key)) || (boundWidth && key === "width")) continue;
      if (key === "stops") {
        layers(label + " stop", from.stops ?? [], to.stops ?? []);
        continue;
      }
      const value = entry => key === "mediaRef" ? names.image(entry[key]) : short(entry[key] ?? (key === "opacity" ? 1 : undefined));
      const a = value(from), b = value(to);
      const name = key === "color" && from.type === "solid" ? label : `${label} ${words[key] ?? key}`;
      if (a !== b) changes.push(`${name} ${a} → ${b}`);
      else if (key !== "opacity") changes.push(`${name} changed`);
    }
  }
  function layers(name, from, to) {
    const count = Math.max(from.length, to.length);
    for (let i = 0; i < count; i++) {
      const a = name === word ? paintBindings(old, field, i) : {};
      const b = name === word ? paintBindings(now, field, i) : {};
      compare(count === 1 ? name : `${name} ${i + 1}`, from[i], to[i],
        a.color && sameBinding(a.color, b.color, names), a.width && sameBinding(a.width, b.width, names));
    }
  }
  layers(word, before, after);
  return changes;
}

const IGNORED = new Set(["id", "children", "interactions"]);

// Field changes of one node, merged into readable groups.
// What auto layout decides for a node: its place in a flex parent (unless
// it is absolute), and a size that fills or hugs. The App writes back what
// the layout computed; that is not a design change.
// A text that grows (auto width, auto height) takes its size from its words.
function layoutDecided(node, parent) {
  const flexChild = (parent?.layout === "flex" || parent?.layout === "grid") && node["layout-item-absolute"] !== true;
  const grows = node.type === "TEXT" ? node.growType : undefined;
  // A container that hugs takes its size from its content.
  const hugs = (axis) => (node.layout || node.type === "INSTANCE" || node.instance) && node[axis] === "auto";
  return {
    position: flexChild,
    width: (flexChild && ["fill", "auto"].includes(node["layout-item-h-sizing"])) || grows === "auto-width" || hugs("layout-item-h-sizing"),
    height: (flexChild && ["fill", "auto"].includes(node["layout-item-v-sizing"])) || grows === "auto-width" || grows === "auto-height" || hugs("layout-item-v-sizing"),
  };
}

// Values that follow the same Token in both versions changed with the
// Token, which is reported once as a Token change.
const TYPOGRAPHY_KEYS = new Set(["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "fontStyle", "fontId", "fontVariantId"]);
const FOLLOWS = { textStyle: ["typography"], cornerRadius: ["cornerRadius", "radius"], width: ["width"], height: ["height"], "layout-gap": ["rowGap", "columnGap", "itemSpacing"], "layout-padding": ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] };
// Different options can bind to different ids for the same Token path.
function sameBinding(from, to, names) {
  if (same(from, to)) return true;
  if (!from || !to || from.packageId !== to.packageId) return false;
  const path = names.token(from);
  return path !== "a removed Token" && path === names.token(to);
}

function followsToken(old, now, field, names) {
  const bindings = FOLLOWS[field] ?? [];
  return bindings.some((name) => now.tokenBindings?.[name]) &&
    bindings.every((name) => sameBinding(old.tokenBindings?.[name], now.tokenBindings?.[name], names));
}

function nodeFieldChanges(old, now, names, decided = {}) {
  const details = [];
  const changed = new Set(
    [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(
      (key) => !IGNORED.has(key) && !same(old[key], now[key]),
    ),
  );
  const take = (key) => changed.delete(key);
  for (const field of Object.keys(FOLLOWS)) {
    if (!changed.has(field) || !followsToken(old, now, field, names)) continue;
    // A typography Token sets the font; alignment and case stay the
    // element's own.
    if (field === "textStyle") {
      const own = (style) => Object.fromEntries(Object.entries(style ?? {}).filter(([key]) => !TYPOGRAPHY_KEYS.has(key)));
      if (!same(own(old.textStyle), own(now.textStyle))) continue;
    }
    take(field);
  }
  // Grid cells hold element ids; the cells read by the children's names.
  if (changed.has("layout-grid-cells")) {
    const cells = (node) => Object.values(node["layout-grid-cells"] ?? {}).map((cell) => [cell.row, cell.column, cell["row-span"], cell["column-span"], cell["align-self"], cell["justify-self"], (cell.shapes ?? []).length]).sort();
    take("layout-grid-cells");
    if (!same(cells(old), cells(now))) details.push("grid cells changed");
  }
  if (decided.width) take("width");
  if (decided.height) take("height");
  if (decided.position) {
    take("x");
    take("y");
  }
  // Bitwise | runs both takes.
  if (take("width") | take("height"))
    details.push(`size ${sizeOf(old)} → ${sizeOf(now)}`);
  if (take("x") | take("y"))
    details.push(`position ${Math.round(old.x ?? 0)},${Math.round(old.y ?? 0)} → ${Math.round(now.x ?? 0)},${Math.round(now.y ?? 0)}`);
  for (const field of ["fills", "strokes", "shadow"])
    if (take(field)) details.push(...layerChanges(field, old, now, names));
  if (take("mediaRef")) {
    const from = names.image(old.mediaRef), to = names.image(now.mediaRef);
    details.push(from === to ? `relinked image ${to}` : `image ${from} → ${to}`);
  }
  // Text and visibility read as their Token's name while they follow one,
  // so "text text.greeting → "Hi"" says the text stopped following it.
  const valueOf = (node, field) => {
    const token = node.tokenBindings?.[field];
    if (token) return names.token(token);
    return field === "text" ? `"${short(textOf(node))}"` : short(node.visible ?? true);
  };
  const textChanged = take("text") | take("textBlocks");
  const visibleChanged = take("visible");
  const bindingChanged = (field) => !sameBinding(old.tokenBindings?.[field], now.tokenBindings?.[field], names);
  // Only when the words differ: an unset field and its default read the same.
  if (bindingChanged("text") || (textChanged && !now.tokenBindings?.text && textOf(old) !== textOf(now))) details.push(`text ${valueOf(old, "text")} → ${valueOf(now, "text")}`);
  if ((visibleChanged || bindingChanged("visible")) && valueOf(old, "visible") !== valueOf(now, "visible")) details.push(`visible ${valueOf(old, "visible")} → ${valueOf(now, "visible")}`);
  if (take("tokenBindings")) {
    const fields = new Set([...Object.keys(old.tokenBindings ?? {}), ...Object.keys(now.tokenBindings ?? {})]);
    for (const field of fields) {
      if (field === "text" || field === "visible") continue;
      const from = old.tokenBindings?.[field], to = now.tokenBindings?.[field];
      if (bindingChanged(field)) details.push(`${STYLE_WORDS[field] ?? FIELD_WORDS[field] ?? field} token ${from ? names.token(from) : "none"} → ${to ? names.token(to) : "none"}`);
    }
  }
  // A text style reads key by key: "font size 13 → 16".
  if (take("textStyle")) {
    const from = old.textStyle ?? {}, to = now.textStyle ?? {};
    for (const key of new Set([...Object.keys(from), ...Object.keys(to)]))
      if (!same(from[key], to[key]) && !/Id$/.test(key)) details.push(`${STYLE_WORDS[key] ?? key} ${short(from[key] ?? "none")} → ${short(to[key] ?? "none")}`);
  }
  if (take("instance")) {
    const from = old.instance ?? {}, to = now.instance ?? {};
    const variantFrom = names.variant(from.component, from.variant), variantTo = names.variant(to.component, to.variant);
    if (!same(from.variant, to.variant) && variantFrom !== variantTo) details.push(`variant ${variantFrom} → ${variantTo}`);
    if (!same(from.overrides, to.overrides))
      details.push(...overrideChanges(from.overrides ?? {}, to.overrides ?? {}, to.component ?? from.component, names));
    if (!same(from.component, to.component))
      details.push(`component ${names.component(from.component)} → ${names.component(to.component)}`);
  }
  // A text hugs by its grow type, as in the App: its sizes read as one
  // word each (hug, fill or fixed), whichever fields hold them.
  if (old.type === "TEXT" || now.type === "TEXT") {
    const taken = ["growType", "layout-item-h-sizing", "layout-item-v-sizing"].map(take);
    const mode = (node, axis) => {
      const sizing = node[axis === "width" ? "layout-item-h-sizing" : "layout-item-v-sizing"];
      if (sizing === "fill") return "fill";
      if (sizing === "auto" || node.growType === "auto-width" || (axis === "height" && node.growType === "auto-height")) return "hug";
      return "fixed";
    };
    if (taken.some(Boolean))
      for (const axis of ["width", "height"])
        if (mode(old, axis) !== mode(now, axis)) details.push(`${axis} ${mode(old, axis)} → ${mode(now, axis)}`);
  }
  // Sides and gaps in the words a stylesheet uses: "padding 0/12/0/12".
  const sides = (value, keys) => (value && typeof value === "object" ? keys.map((side) => value[side] ?? 0).join("/") : short(value));
  const shape = {
    "layout-padding": (value) => sides(value, ["p1", "p2", "p3", "p4"]),
    "layout-item-margin": (value) => sides(value, ["m1", "m2", "m3", "m4"]),
    "layout-gap": (value) => (value && typeof value === "object" ? `row ${value["row-gap"] ?? 0} column ${value["column-gap"] ?? 0}` : short(value)),
  };
  for (const key of changed) {
    const word = FIELD_WORDS[key];
    if (word === null) continue;
    const value = (node) => (shape[key] ? shape[key](node[key]) : short(VALUE_WORDS[node[key]] ?? node[key]));
    if (value(old) === value(now)) continue;
    details.push(`${word ?? key} ${value(old)} → ${value(now)}`);
  }
  return details;
}

const STYLE_WORDS = {
  fontSize: "font size", fontWeight: "font weight", fontFamily: "font", lineHeight: "line height",
  letterSpacing: "letter spacing", textAlign: "text align", textTransform: "text case", textDecoration: "text decoration",
  typography: "typography", fill: "fill", stroke: "stroke", cornerRadius: "radius", itemSpacing: "gap",
  paddingTop: "padding top", paddingRight: "padding right", paddingBottom: "padding bottom", paddingLeft: "padding left",
};

// Stored field names in the words page draw uses; null is not a design
// change of its own (it comes with another field).
const FIELD_WORDS = {
  growType: "text size",
  "layout-item-h-sizing": "width",
  "layout-item-v-sizing": "height",
  "layout-flex-dir": "direction",
  "layout-gap": "gap",
  "layout-padding": "padding",
  "layout-padding-type": null,
  "layout-align-items": "align",
  "layout-justify-content": "justify",
  "layout-item-absolute": "placed freely",
  "layout-wrap-type": "wrap",
  "layout-item-margin": "margin",
  "layout-item-min-w": "min width",
  "layout-item-max-w": "max width",
  "layout-item-min-h": "min height",
  "layout-item-max-h": "max height",
  cornerRadius: "radius",
  textStyle: "text style",
  layout: "layout",
};
const VALUE_WORDS = { fix: "fixed", auto: "hug", "auto-width": "hug", "auto-height": "hug height", fixed: "fixed", flex: "auto layout" };

// A side that fills its parent is laid out by the App; say "fill".
function sizeOf(node) {
  const side = (value, sizing) => (sizing === "fill" ? "fill" : Math.round(value ?? 0));
  return `${side(node.width, node["layout-item-h-sizing"])}×${side(node.height, node["layout-item-v-sizing"])}`;
}

function textOf(node) {
  if (typeof node.text === "string") return node.text;
  if (Array.isArray(node.textBlocks)) return node.textBlocks.map((block) => block.text ?? "").join("");
  return undefined;
}

// Nodes inside a placed component copy ("parent__child") follow the
// component; only the copy itself (variant, overrides, size) is compared.
const ownNode = (id) => !String(id).includes("__");

// What changed in one placed copy's own values, element by element. A
// value that follows a Token shows the Token's name: "Label text
// text.task.new → "Add task"" means the label stopped following it.
function overrideChanges(old, now, component, names) {
  const bindingsOf = (overrides, element) => overrides[`${element}:tokenBindings`] ?? {};
  const shown = (overrides, element, field) => {
    const bound = Object.entries(bindingsOf(overrides, element))
      .filter(([binding, reference]) => reference && bindingTargetField(binding) === field)
      .map(([, reference]) => names.token(reference));
    if (bound.length) return bound.join("+");
    const raw = overrides[`${element}:${field}`];
    if (raw === undefined) return "none";
    if (field === "fills" || field === "strokes") return layersOf(raw).map(layer => paintName(layer, names)).join(", ") || "none";
    if (field === "variant") return names.variantOf(component, element, raw);
    return field === "text" ? `"${short(raw)}"` : short(raw);
  };
  const pairs = new Map();
  for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
    if (same(old[key], now[key])) continue;
    const separator = key.lastIndexOf(":");
    const element = key.slice(0, separator);
    const field = key.slice(separator + 1);
    // Links from inside a copy are reported as links.
    if (field === "interactions") continue;
    if (field === "tokenBindings") {
      const before = old[key] ?? {}, after = now[key] ?? {};
      for (const binding of new Set([...Object.keys(before), ...Object.keys(after)]))
        if (!same(before[binding], after[binding])) {
          const target = bindingTargetField(binding);
          pairs.set(`${element}:${target}`, { element, field: target });
        }
      continue;
    }
    pairs.set(`${element}:${field}`, { element, field });
  }
  const label = { fills: "fill", strokes: "stroke", cornerRadius: "radius", textStyle: "text style" };
  // One line per element and field, by name: an element whose id changed
  // (one "none → X", one "X → none") reads as what really changed, or not
  // at all.
  const merged = new Map();
  for (const { element, field } of [...pairs.values()].sort((left, right) => `${left.element}:${left.field}`.localeCompare(`${right.element}:${right.field}`))) {
    const key = `${names.element(component, element)} ${label[field] ?? field}`;
    const from = shown(old, element, field), to = shown(now, element, field);
    const entry = merged.get(key) ?? { from: "none", to: "none" };
    if (from !== "none") entry.from = from;
    if (to !== "none") entry.to = to;
    merged.set(key, entry);
  }
  return [...merged].filter(([, { from, to }]) => from !== to).map(([key, { from, to }]) => `${key} ${from} → ${to}`);
}

// A file edit can regenerate every id under a renamed element. Compare the
// actual design, including its descendants, without the outer name or position.
function renameContent(nodes, root) {
  const visit = key => {
    const { id, children = [], ...fields } = nodes[key];
    // The binding identifies the design even when the same edit also
    // changes the Token value. Keep alignment and other local text styles.
    if (fields.tokenBindings) for (const [field, bindings] of Object.entries(FOLLOWS)) {
      if (!bindings.some(binding => fields.tokenBindings[binding])) continue;
      if (field === "textStyle")
        fields.textStyle = Object.fromEntries(Object.entries(fields.textStyle ?? {}).filter(([name]) => !TYPOGRAPHY_KEYS.has(name)));
      else delete fields[field];
    }
    if (fields.tokenBindings) for (const field of ["fills", "strokes"]) {
      if (!fields[field]) continue;
      fields[field] = fields[field].map((layer, index) => {
        const bindings = paintBindings(fields, field, index);
        const local = { ...layer };
        if (bindings.color) {
          delete local.color;
          delete local.opacity;
        }
        if (bindings.width) delete local.width;
        return local;
      });
    }
    if (key === root) {
      delete fields.name;
      delete fields.x;
      delete fields.y;
    }
    return [fields, children.map(visit)];
  };
  return canonicalJSON(visit(root));
}

// Map each renamed or moved element and its descendants to their old ids.
function matchRenames(oldNodes, newNodes) {
  const pairs = new Map();
  const parentsOf = (nodes) => {
    const parents = new Map();
    for (const [id, node] of Object.entries(nodes)) for (const child of node.children ?? []) parents.set(child, id);
    return parents;
  };
  const removed = new Set(Object.keys(oldNodes).filter((id) => ownNode(id) && !newNodes[id]));
  const added = new Set(Object.keys(newNodes).filter((id) => ownNode(id) && !oldNodes[id]));
  if (!removed.size || !added.size) return pairs;
  const oldParents = parentsOf(oldNodes), newParents = parentsOf(newNodes);
  const signatures = new Map();
  const signature = (nodes, id) => {
    const node = nodes[id];
    if (!signatures.has(node)) signatures.set(node, renameContent(nodes, id));
    return signatures.get(node);
  };
  const tops = (ids, parents) => [...ids].filter((id) => !ids.has(parents.get(id)));
  const oldTops = tops(removed, oldParents);
  const taken = new Set();
  const depth = (id, parents) => {
    let count = 0;
    for (let at = parents.get(id); at; at = parents.get(at)) count += 1;
    return count;
  };
  const pair = (newId, oldId) => {
    pairs.set(newId, oldId);
    taken.add(oldId);
    for (const child of newNodes[newId].children ?? []) {
      const match = (oldNodes[oldId].children ?? []).find((other) => oldNodes[other]?.name === newNodes[child]?.name && !newNodes[other]);
      if (match && added.has(child)) pair(child, match);
    }
  };
  const match = (id, pool) => {
    const wanted = signature(newNodes, id);
    let candidates = pool.filter((old) => !taken.has(old) && signature(oldNodes, old) === wanted);
    // Several look alike (copies of one component): the one with its name.
    if (candidates.length > 1) candidates = candidates.filter((old) => oldNodes[old].name === newNodes[id].name);
    if (candidates.length !== 1) return;
    // The old element must also have only one possible successor.
    const name = oldNodes[candidates[0]].name;
    for (const other of added)
      if (other !== id && !pairs.has(other) && (name !== newNodes[id].name || name === newNodes[other].name) &&
          signature(newNodes, other) === wanted) return;
    pair(id, candidates[0]);
  };
  for (const id of tops(added, newParents)) match(id, oldTops);
  // Moved into a new container: an added element under an added parent
  // that matches a removed one anywhere, outermost first.
  const rest = [...removed].filter((id) => !taken.has(id));
  for (const id of [...added].filter((id) => !pairs.has(id)).sort((left, right) => depth(left, newParents) - depth(right, newParents)))
    if (!pairs.has(id)) match(id, rest);
  return pairs;
}

function nodeChanges(where, before, after, names) {
  const changes = [];
  const oldNodes = before?.nodes ?? {}, newNodes = after?.nodes ?? {};
  const renamed = matchRenames(oldNodes, newNodes);
  const pairedOld = new Set(renamed.values());
  const parentIds = new Map();
  for (const [key, entry] of Object.entries(newNodes)) for (const child of entry.children ?? []) parentIds.set(child, key);
  for (const [id, node] of Object.entries(newNodes)) {
    if (!ownNode(id)) continue;
    // The root is the page version or variant itself.
    const name = id === after.rootId ? undefined : elementPath(newNodes, after.rootId, id) || node.name;
    const previous = oldNodes[id] ?? oldNodes[renamed.get(id)];
    if (!previous) {
      changes.push({ where, element: name, change: "added" });
      continue;
    }
    const parent = Object.values(newNodes).find((candidate) => candidate.children?.includes(id));
    // A renamed or moved element says where it was; its name is not a
    // field change.
    const was = renamed.has(id) ? elementPath(oldNodes, before.rootId, renamed.get(id)) : undefined;
    const parentRenamed = renamed.has(parentIds.get(id));
    if (was && !parentRenamed) {
      const details = nodeFieldChanges({ ...previous, name: node.name }, node, names, layoutDecided(node, parent));
      changes.push({ where, element: name, change: previous.name === node.name ? "moved" : "renamed", detail: [`was ${was}`, ...details].join("; ") });
      continue;
    }
    // The root's name is the page's or the variant's: their rename says it.
    const details = id === after.rootId || was
      ? nodeFieldChanges({ ...previous, name: node.name }, node, names, layoutDecided(node, parent))
      : nodeFieldChanges(previous, node, names, layoutDecided(node, parent));
    // The same children in another order (in reading order: a flex line
    // places its last stored child first).
    const kept = (node.children ?? []).filter((child) => (previous.children ?? []).includes(child));
    const keptBefore = (previous.children ?? []).filter((child) => kept.includes(child));
    if (kept.length > 1 && !same(kept, keptBefore)) {
      const reading = (ids, holder) => (holder.layout === "flex" && !String(holder["layout-flex-dir"] ?? "row").endsWith("reverse") ? [...ids].reverse() : ids);
      const label = (ids, holder, table) => reading(ids, holder).map((child) => table[child]?.name ?? child).join(", ");
      const from = label(keptBefore, previous, oldNodes), to = label(kept, node, newNodes);
      if (from !== to) details.push(`order ${from} → ${to}`);
    }
    if (details.length) changes.push({ where, element: name, change: "changed", detail: details.join("; ") });
  }
  for (const [id, node] of Object.entries(oldNodes))
    if (ownNode(id) && !newNodes[id] && !pairedOld.has(id))
      changes.push({ where, element: elementPath(oldNodes, before.rootId, id) || node.name, change: "removed" });
  return changes;
}

// --- components -------------------------------------------------------------

function variantLabel(set, variant) {
  return set.axes.map((axis) => `${axis.name}: ${variant.selection?.[axis.id]}`).join("; ");
}

// Several variants in one phrase: "Content=leading|trailing|icon" when they
// are every combination of those values, else "36 of 48 variants".
// The variants a change is in, as few words as say them: "Tone: neutral |
// success", or each variant when they do not form a grid of values.
function variantsText(set, variants, labels) {
  const values = set.axes.map((axis) => [...new Set(variants.map((variant) => variant.selection?.[axis.id]))]);
  const combinations = values.reduce((total, list) => total * list.length, 1);
  if (combinations === variants.length) {
    const parts = set.axes
      .map((axis, index) => [axis, values[index]])
      .filter(([axis, list]) => list.length < axis.domain.length)
      .map(([axis, list]) => `${axis.name}: ${list.join(" | ")}`);
    if (parts.length) return `${parts.join("; ")}${variants.length > 3 ? ` · ${variants.length} variants` : ""}`;
  }
  if (variants.length <= 3) return labels.filter(Boolean).join(" · ");
  return `${variants.length} of ${set.variants.length} variants`;
}

// A variant's nodes keyed like another version's, where their name paths
// match: a renamed component gives every node a new id.
function alignByPath(before, after) {
  const pathOf = (variant, id) => (id === variant.rootId ? "" : elementPath(variant.nodes, variant.rootId, id));
  const ids = new Map(Object.keys(after.nodes).map((id) => [pathOf(after, id), id]));
  const rename = new Map();
  for (const id of Object.keys(before.nodes)) {
    const target = ids.get(pathOf(before, id));
    if (target) rename.set(id, target);
  }
  const nodes = {};
  for (const [id, node] of Object.entries(before.nodes))
    nodes[rename.get(id) ?? id] = { ...node, children: (node.children ?? []).map((child) => rename.get(child) ?? child) };
  return { ...before, nodes, rootId: rename.get(before.rootId) ?? before.rootId };
}

function componentChanges(before, after, names) {
  const changes = [];
  const old = before.domain.componentSets;
  // A variant by its values, property by property name (a renamed
  // component's axes have new ids).
  const values = (set, variant) => JSON.stringify(set.axes.map((axis) => [axis.name.toLowerCase(), variant.selection?.[axis.id]]).sort());
  const removedSets = [...old.values()].filter(set => !after.domain.componentSets.has(set.id));
  const addedSets = [...after.domain.componentSets.values()].filter(set => !old.has(set.id));
  // A rename may add a property value. Every existing combination must
  // still have the same design, with a unique match in both directions.
  const designs = new Map();
  const variants = set => {
    if (!designs.has(set)) designs.set(set, new Map(set.variants.map(variant =>
      [values(set, variant), renameContent(variant.nodes, variant.rootId)])));
    return designs.get(set);
  };
  const retains = (previous, next) => previous.variants.length > 0 &&
    [...variants(previous)].every(([key, content]) => variants(next).get(key) === content);
  const renamedFrom = new Map();
  for (const set of addedSets) {
    const candidates = removedSets.filter(other => retains(other, set));
    if (candidates.length === 1 && addedSets.filter(other => retains(candidates[0], other)).length === 1)
      renamedFrom.set(set.id, candidates[0]);
  }
  for (const set of after.domain.componentSets.values()) {
    const previous = old.get(set.id) ?? renamedFrom.get(set.id);
    const target = { component: set.name };
    if (!previous) {
      changes.push({ kind: "component", target, name: set.name, change: "added", detail: `${set.variants.length} variant${set.variants.length === 1 ? "" : "s"}` });
      continue;
    }
    if (previous.name !== set.name)
      changes.push({ kind: "component", target, name: set.name, change: "renamed", detail: `was ${previous.name}` });
    const axes = (list) => list.map((axis) => `${axis.name}: ${axis.domain.join("|")}`).join(" · ");
    if (axes(previous.axes) !== axes(set.axes))
      changes.push({ kind: "component", target, name: set.name, change: "changed", detail: `properties ${axes(previous.axes) || "none"} → ${axes(set.axes) || "none"}` });
    // The same element change in every variant is reported once.
    const grouped = new Map();
    for (const variant of set.variants) {
      const label = variantLabel(set, variant);
      const same = previous.variants.find(({ id }) => id === variant.id);
      const matched = same ?? previous.variants.find((candidate) => values(previous, candidate) === values(set, variant));
      const before = matched && !same ? alignByPath(matched, variant) : matched;
      if (!before) {
        changes.push({ kind: "component", target: { ...target, variant: label }, name: `${set.name} (${label})`, change: "added" });
        continue;
      }
      for (const change of nodeChanges(label, before, variant, names)) {
        const key = `${change.element}\0${change.change}\0${change.detail ?? ""}`;
        if (!grouped.has(key)) grouped.set(key, { ...change, labels: [], variants: [] });
        grouped.get(key).labels.push(label);
        grouped.get(key).variants.push(variant);
      }
    }
    for (const change of grouped.values())
      changes.push({
        kind: "component",
        target: change.labels.length === 1 && change.labels[0] ? { ...target, variant: change.labels[0] } : target,
        name: (() => {
          const labels = change.labels.length === set.variants.length && set.variants.length > 1 ? "all variants" : variantsText(set, change.variants, change.labels);
          return labels ? `${set.name} (${labels})` : set.name;
        })(),
        element: change.element,
        change: change.change,
        ...(change.detail ? { detail: change.detail } : {}),
      });
    for (const variant of previous.variants)
      if (!set.variants.some(({ id }) => id === variant.id) && !set.variants.some((candidate) => values(set, candidate) === values(previous, variant)))
        changes.push({ kind: "component", name: `${set.name} (${variantLabel(previous, variant)})`, change: "removed" });
  }
  const renamed = new Set(renamedFrom.values());
  for (const set of old.values())
    if (!after.domain.componentSets.has(set.id) && !renamed.has(set)) changes.push({ kind: "component", name: set.name, change: "removed" });
  return changes;
}

// --- pages ------------------------------------------------------------------

function screensOf(snapshot) {
  return new Map(snapshot.manifest.entries.screens.map((entry) => [snapshot.entries[entry].id, snapshot.entries[entry]]));
}

// "desktop 840×501, 21 elements, uses Title, Badge, Button".
function pageContents(presentation, names) {
  const root = presentation.nodes[presentation.rootId] ?? {};
  const own = Object.keys(presentation.nodes).filter((id) => ownNode(id) && id !== presentation.rootId);
  const used = [...new Set(own.map((id) => presentation.nodes[id].instance?.component).filter(Boolean).map(names.component))];
  return [
    `${presentation.platform ?? presentation.name} ${Math.round(root.width ?? 0)}×${Math.round(root.height ?? 0)}`,
    `${own.length} element${own.length === 1 ? "" : "s"}`,
    ...(used.length ? [`uses ${used.join(", ")}`] : []),
  ].join(", ");
}

function pageChanges(before, after, names) {
  const changes = [];
  const old = screensOf(before), now = screensOf(after);
  for (const [id, screen] of now) {
    const previous = old.get(id);
    if (!previous) {
      changes.push({ kind: "page", target: { page: screen.name }, name: screen.name, change: "added", detail: screen.presentations.map((presentation) => pageContents(presentation, names)).join("; ") });
      continue;
    }
    if (previous.name !== screen.name)
      changes.push({ kind: "page", target: { page: screen.name }, name: screen.name, change: "renamed", detail: `was ${previous.name}` });
    for (const presentation of screen.presentations) {
      const platform = presentation.platform ?? presentation.name;
      const item = { kind: "page", name: `${screen.name} (${platform})`, target: { page: screen.name, platform } };
      const was = previous.presentations.find(({ id: other }) => other === presentation.id);
      if (!was) {
        changes.push({ ...item, change: "added", detail: pageContents(presentation, names) });
        continue;
      }
      for (const change of nodeChanges(platform, was, presentation, names))
        changes.push({ ...item, element: change.element, change: change.change, ...(change.detail ? { detail: change.detail } : {}) });
      if (!same(was.interactions ?? [], presentation.interactions ?? []))
        changes.push({ ...item, change: "changed", detail: "links changed" });
    }
    for (const presentation of previous.presentations)
      if (!screen.presentations.some(({ id: other }) => other === presentation.id))
        changes.push({ kind: "page", name: `${screen.name} (${presentation.platform ?? presentation.name})`, change: "removed" });
  }
  for (const [id, screen] of old)
    if (!now.has(id)) changes.push({ kind: "page", name: screen.name, change: "removed" });
  return changes;
}

// --- links ------------------------------------------------------------------

function linkText(link) {
  const target = ({ to, toPlatform }) => `${to ?? "unknown"}${toPlatform ? ` (${toPlatform})` : ""}`;
  return [
    `${link.on} → ${link.to ? target(link) : link.url ?? link.action}${link.to && link.action !== "navigate" ? ` (${link.action})` : ""}`,
    ...(link.result ? [`result: ${link.result}`] : []),
    ...(link.outcomes ?? []).map(outcome => `result: ${outcome.label}=${target(outcome)}`),
  ].join("; ");
}

function linkChanges(before, after, options = {}) {
  const changes = [];
  const screens = screensOf(after);
  const targetOf = source => {
    const screen = screens.get(source.screenId);
    const presentation = screen?.presentations.find(item => item.id === source.presentationId);
    return presentation && { page: screen.name, platform: presentation.platform ?? presentation.name };
  };
  const index = (links) => {
    const map = new Map();
    for (const link of links) {
      const at = `${link.screenId}\0${link.presentationId}\0${link.nodeId}\0${link.sourcePath ?? ""}`;
      map.set(at, [...(map.get(at) ?? []), link]);
    }
    return map;
  };
  const old = flowLinks(before, { foundation: options.beforeFoundation }), now = flowLinks(after, { foundation: options.afterFoundation });
  const oldLinks = index(old.links), newLinks = index(now.links);
  for (const at of new Set([...oldLinks.keys(), ...newLinks.keys()])) {
    const was = (oldLinks.get(at) ?? []).map(linkText), is = (newLinks.get(at) ?? []).map(linkText);
    if (same(was, is)) continue;
    const link = (newLinks.get(at) ?? oldLinks.get(at))[0];
    const name = `${link.page} (${link.platform})`;
    const added = is.filter((text) => !was.includes(text)), removed = was.filter((text) => !is.includes(text));
    const oldLink = (oldLinks.get(at) ?? [])[0], newLink = (newLinks.get(at) ?? [])[0];
    const target = targetOf(link);
    for (const text of added) changes.push({ kind: "page", name, target, element: (newLink ?? link).element, change: "link added", detail: text });
    for (const text of removed) changes.push({ kind: "page", name, target, element: (oldLink ?? link).element, change: "link removed", detail: text });
  }
  // An element renamed or moved keeps its links: a removed and an added link
  // with the same words on an element of the same name cancel out.
  const leaf = (element) => String(element ?? "").split(/ [›/] /).at(-1);
  for (let index = changes.length - 1; index >= 0; index -= 1) {
    const change = changes[index];
    if (change.change !== "link added") continue;
    const pair = changes.findIndex((other) => other.change === "link removed" && other.name === change.name && other.detail === change.detail && leaf(other.element) === leaf(change.element));
    if (pair === -1) continue;
    changes.splice(Math.max(index, pair), 1);
    changes.splice(Math.min(index, pair), 1);
    index = Math.min(index, changes.length);
  }
  const startKey = (start) => `${start.screenId}\0${start.presentationId}`;
  const oldStarts = new Set(old.starts.map(startKey)), newStarts = new Set(now.starts.map(startKey));
  for (const start of now.starts)
    if (!oldStarts.has(startKey(start))) changes.push({ kind: "page", target: targetOf(start), name: `${start.page} (${start.platform})`, change: "made a start" });
  for (const start of old.starts)
    if (!newStarts.has(startKey(start))) changes.push({ kind: "page", target: targetOf(start), name: `${start.page} (${start.platform})`, change: "no longer a start" });
  return changes;
}

// --- canvases ----------------------------------------------------------------

// Canvases added, renamed or removed; pages put on another canvas; the
// order of a business flow's pages.
function canvasChanges(before, after) {
  const changes = [];
  const pageNames = new Map();
  for (const snapshot of [after, before])
    for (const entry of snapshot.manifest.entries.screens) {
      const screen = snapshot.entries[entry];
      if (!pageNames.has(screen.id)) pageNames.set(screen.id, screen.name);
    }
  const old = resolveCanvases(before.manifest, before.entries);
  const now = resolveCanvases(after.manifest, after.entries);
  const canvasOf = (canvases) => new Map(canvases.flatMap((canvas) => canvas.screens.map((id) => [id, canvas])));
  const oldCanvasOf = canvasOf(old), newCanvasOf = canvasOf(now);
  for (const canvas of now) {
    const was = old.find(({ id }) => id === canvas.id);
    if (!was) changes.push({ kind: "canvas", name: canvas.name, change: "added" });
    else if (was.name !== canvas.name) changes.push({ kind: "canvas", name: canvas.name, change: "renamed", detail: `was ${was.name}` });
  }
  for (const canvas of old)
    if (!now.some(({ id }) => id === canvas.id)) changes.push({ kind: "canvas", name: canvas.name, change: "removed" });
  for (const [id, canvas] of newCanvasOf) {
    const was = oldCanvasOf.get(id);
    if (was && was.id !== canvas.id)
      changes.push({ kind: "canvas", name: canvas.name, element: pageNames.get(id), change: "page moved here", detail: `from ${was.name}` });
  }
  // Flow order, per canvas and business flow, among pages on both sides.
  const orders = (snapshot) => {
    const map = new Map();
    for (const canvas of canvasLayout(snapshot.manifest, snapshot.entries, snapshot.runtime))
      for (const board of canvas.boards) {
        const at = `${canvas.id ?? canvas.name}\0${board.flow}`;
        const list = map.get(at) ?? { canvas: canvas.name, flow: board.flow, pages: [] };
        if (!list.pages.includes(board.screenId)) list.pages.push(board.screenId);
        map.set(at, list);
      }
    return map;
  };
  // Order follows starts and links, which are reported themselves; only a
  // page moved in the stored order (a drag in the App, canvas put) is news.
  const storedMoved = (canvasId) => {
    const was = old.find(({ id }) => id === canvasId)?.screens ?? [];
    const is = now.find(({ id }) => id === canvasId)?.screens ?? [];
    const kept = is.filter((id) => was.includes(id));
    return !same(kept, was.filter((id) => kept.includes(id)));
  };
  const oldOrders = orders(before);
  for (const [at, list] of orders(after)) {
    const was = oldOrders.get(at);
    if (!was || !storedMoved(at.split("\0")[0])) continue;
    const kept = list.pages.filter((id) => was.pages.includes(id));
    const keptBefore = was.pages.filter((id) => list.pages.includes(id));
    if (kept.length > 1 && !same(kept, keptBefore))
      changes.push({
        kind: "canvas",
        name: list.canvas,
        element: list.flow ? `${list.flow} row` : "Other pages",
        change: "page order",
        detail: `${kept.map((id) => pageNames.get(id)).join(", ")} (was ${keptBefore.map((id) => pageNames.get(id)).join(", ")})`,
      });
  }
  return changes;
}

// --- all --------------------------------------------------------------------

export function designChanges(before, after, options = {}) {
  const paths = new Map();
  for (const snapshot of [after, before, options.afterFoundation, options.beforeFoundation])
    for (const token of snapshot?.domain.tokens.values() ?? []) if (!paths.has(token.id)) paths.set(token.id, token.path);
  // Element names inside components, by source node id.
  const elements = new Map();
  const sets = new Map();
  for (const snapshot of [after, before, options.afterFoundation, options.beforeFoundation])
    for (const set of snapshot?.domain.componentSets.values() ?? []) {
      if (!sets.has(set.id)) sets.set(set.id, set);
      for (const variant of set.variants)
        for (const [id, node] of Object.entries(variant.nodes))
          if (!elements.has(`${set.id}\0${id}`)) elements.set(`${set.id}\0${id}`, node.name ?? id);
    }
  const partNames = new Map();
  for (const set of sets.values())
    for (const variant of set.variants)
      for (const [id, node] of Object.entries(variant.nodes)) if (node.name && !partNames.has(id)) partNames.set(id, node.name);
  const oldAssets = assetTable(before), newAssets = assetTable(after);
  const names = {
    image: reference => {
      if (!reference) return "none";
      const key = `media\0${reference.assetId ?? reference}`;
      return (newAssets.get(key) ?? oldAssets.get(key))?.asset.name ?? "unknown image";
    },
    component: (reference) => sets.get(reference?.assetId)?.name ?? "none",
    // A nested copy's variant, by the axes of the component it places.
    variantOf: (reference, element, selection) => {
      const set = sets.get(reference?.assetId);
      const nested = set?.variants.flatMap((variant) => [variant.nodes[element]]).find(Boolean);
      const inner = sets.get(nested?.instance?.component?.assetId);
      return inner ? inner.axes.filter((axis) => selection[axis.id] !== undefined).map((axis) => `${axis.name}: ${selection[axis.id]}`).join("; ") : short(selection);
    },
    variant: (reference, selection) => {
      const set = sets.get(reference?.assetId);
      if (!set || !selection) return short(selection);
      return set.axes.map((axis) => `${axis.name}: ${selection[axis.id]}`).join("; ") || "default";
    },
    token: (reference) => paths.get(reference?.assetId) ?? (reference ? "a removed Token" : "none"),
    // A part of a component that was renamed or replaced keeps the name it
    // had in either version.
    element: (component, id) => elements.get(`${component?.assetId}\0${id}`) ?? partNames.get(String(id).split("__").at(-1)) ?? "a component part",
  };
  return [
    ...themeChanges(before, after, options),
    ...tokenChanges(before, after, options),
    ...assetChanges(oldAssets, newAssets),
    ...componentChanges(before, after, names),
    ...pageChanges(before, after, names),
    ...linkChanges(before, after, options),
    ...canvasChanges(before, after),
  ];
}

const HEADINGS = { theme: "Themes", token: "Tokens", asset: "Assets", component: "Components", page: "Pages", canvas: "Canvases" };

export function designChangesText(changes) {
  const lines = [];
  for (const kind of Object.keys(HEADINGS)) {
    const members = changes.filter((change) => change.kind === kind);
    if (!members.length) continue;
    lines.push(HEADINGS[kind]);
    for (const change of members)
      lines.push(
        `  ${change.name}${change.element ? ` / ${change.element}` : ""}: ${change.change}${change.detail ? ` — ${change.detail}` : ""}`,
      );
  }
  return lines.join("\n") || "No design changes.";
}
