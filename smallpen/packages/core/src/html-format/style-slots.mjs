// INPUT:  resolved class slots of one element, its node type and parent
// OUTPUT: package-model node fields plus Token bindings
// POS:    The decode half of the class vocabulary: slots -> node fields.

import { TYPOGRAPHY_OVERRIDE_FIELDS } from "../package/validate-styles.mjs";
import { DEFAULT_FONT_SIZE, resolveTextUnits } from "../text-units.mjs";
import { uuidFromKey } from "./ids.mjs";
import { alphaFromByte, resolveClass, splitClasses } from "./vocabulary.mjs";

export function createState() {
  return { padding: {}, margin: {}, radius: {}, text: {}, touched: new Set() };
}

// Record the fields actually written by each class. A shorthand can write
// several fields, and text-, font- and border- each address different fields.
function applySlot(state, slot, payload, record) {
  state.touched.add(slot);
  function set(target, ...keys) {
    for (const key of keys) target[key] = payload;
    record(target, keys);
  }
  function setStroke(target, key) {
    // A list and the individual classes write the same color and width.
    if (state.strokeList) record(state, ["strokeColor", "strokeWidth"], "clear");
    delete state.strokeList;
    target[key] = payload;
    record(target, [key], state.strokeNone ? "disabled" : undefined);
  }
  switch (slot) {
    case "padding": set(state.padding, "top", "right", "bottom", "left"); break;
    case "paddingX": set(state.padding, "right", "left"); break;
    case "paddingY": set(state.padding, "top", "bottom"); break;
    case "paddingTop": set(state.padding, "top"); break;
    case "paddingRight": set(state.padding, "right"); break;
    case "paddingBottom": set(state.padding, "bottom"); break;
    case "paddingLeft": set(state.padding, "left"); break;
    case "margin": set(state.margin, "top", "right", "bottom", "left"); break;
    case "marginX": set(state.margin, "right", "left"); break;
    case "marginY": set(state.margin, "top", "bottom"); break;
    case "marginTop": set(state.margin, "top"); break;
    case "marginRight": set(state.margin, "right"); break;
    case "marginBottom": set(state.margin, "bottom"); break;
    case "marginLeft": set(state.margin, "left"); break;
    case "gap": set(state, "rowGap", "columnGap"); break;
    case "radius":
      set(state.radius, "topLeft", "topRight", "bottomRight", "bottomLeft");
      state.radius.uniform = true;
      break;
    case "radiusTop": set(state.radius, "topLeft", "topRight"); state.radius.uniform = false; break;
    case "radiusRight": set(state.radius, "topRight", "bottomRight"); state.radius.uniform = false; break;
    case "radiusBottom": set(state.radius, "bottomLeft", "bottomRight"); state.radius.uniform = false; break;
    case "radiusLeft": set(state.radius, "topLeft", "bottomLeft"); state.radius.uniform = false; break;
    case "radiusTopLeft": set(state.radius, "topLeft"); state.radius.uniform = false; break;
    case "radiusTopRight": set(state.radius, "topRight"); state.radius.uniform = false; break;
    case "radiusBottomRight": set(state.radius, "bottomRight"); state.radius.uniform = false; break;
    case "radiusBottomLeft": set(state.radius, "bottomLeft"); state.radius.uniform = false; break;
    case "fill":
      delete state.svgFill;
      set(state, "fill");
      break;
    case "svgFill":
      delete state.fill;
      set(state, "svgFill");
      break;
    case "svgStroke":
      if (payload.tokenType === "color" || payload.color) {
        delete state.strokeColor;
        set(state, "svgStrokeColor");
      } else {
        delete state.strokeWidth;
        set(state, "svgStrokeWidth");
      }
      break;
    case "border":
      if (payload.strokes) {
        // A stroke list states every stroke; it replaces the single-stroke classes.
        if (state.strokeSides) record(state.strokeSides, Object.keys(state.strokeSides), "clear");
        for (const key of ["strokeColor", "strokeWidth", "svgStrokeColor", "svgStrokeWidth", "strokeStyle", "strokeAlignment", "strokeSides", "strokeNone"]) delete state[key];
        state.strokeList = payload.strokes;
        record(state, ["strokeColor", "strokeWidth"]);
        break;
      }
      if (payload.tokenType === "color" || payload.color) {
        delete state.svgStrokeColor;
        setStroke(state, "strokeColor");
      } else {
        delete state.svgStrokeWidth;
        setStroke(state, "strokeWidth");
      }
      break;
    case "stroke":
      state.strokeNone = payload === null;
      if (payload === null) {
        if (state.strokeSides) record(state.strokeSides, Object.keys(state.strokeSides), "clear");
        record(state, ["strokeColor", "strokeWidth", "svgStrokeColor", "svgStrokeWidth"], "clear");
        delete state.strokeColor;
        delete state.strokeWidth;
        delete state.svgStrokeColor;
        delete state.svgStrokeWidth;
        delete state.strokeList;
      }
      break;
    case "strokeWidth":
    case "strokeStyle":
    case "strokeAlignment":
      setStroke(state, slot);
      break;
    case "strokeWidthTop":
    case "strokeWidthRight":
    case "strokeWidthBottom":
    case "strokeWidthLeft":
      setStroke(state.strokeSides ??= {}, slot);
      break;
    case "text":
      if (payload.tokenType === "color" || payload.color) set(state, "textColor");
      else set(state.text, "fontSize");
      break;
    case "font": {
      const weight = payload.tokenType === "font-weight" || payload.weight !== undefined;
      const literal = weight ? payload.weight : payload.family;
      if (literal !== undefined) payload = { value: literal, literal: true };
      set(state.text, weight ? "fontWeight" : "fontFamily");
      break;
    }
    case "typography":
    case "lineHeight":
    // text-sm brings a line height; a leading class wins over it whatever
    // the order, as in Tailwind.
    case "impliedLineHeight":
    case "whitespace":
    case "letterSpacing":
    case "textAlign":
    case "fontStyle":
    case "textTransform":
    case "textDecoration":
    case "verticalAlign":
    case "textDirection":
      set(state.text, slot);
      break;
    case "size": set(state, "width", "height"); break;
    case "inset": set(state, "x", "y", "right", "bottom"); break;
    case "insetX": set(state, "x", "right"); break;
    case "insetY": set(state, "y", "bottom"); break;
    default:
      set(state, slot);
  }
}

function classTokens(payload) {
  if (payload?.token) return [payload.token];
  if (payload?.layers) return [...new Set(payload.layers.map(layer => layer.token).filter(Boolean))];
  if (payload?.strokes) {
    const names = payload.strokes.flatMap(stroke => [stroke.color?.token, stroke.width?.token]);
    return [...new Set(names.filter(Boolean))];
  }
  return [];
}

// Reads every class of a class attribute (plus inherited sources such as
// variant rules) into the state. sources: [{ value, offset }]. onRaw hears
// each raw value (a bracket literal or a Tailwind default) and its slot.
export function readClasses(state, sources, tokens, report, onRaw) {
  for (const source of sources) {
    if (!source?.value) continue;
    // An inherited class and a variant override are separate attributes.
    const owners = new Map();
    const bindings = new Map();
    for (const { name, start } of splitClasses(source.value)) {
      const offset = source.offset + start;
      const result = resolveClass(name, tokens);
      if (result.error) {
        report(result.error.code, result.error.message, offset, result.error);
        continue;
      }
      if (result.warning) report(result.warning.code, result.warning.message, offset, result.warning);
      for (const [slot, payload] of result.slots) {
        const owner = { name, tokens: classTokens(payload) };
        applySlot(state, slot, payload, (target, keys, effect) => {
          const cleared = effect === "clear";
          let fields = owners.get(target);
          if (!fields && (cleared || !owner.tokens.length)) return;
          if (!fields) owners.set(target, (fields = new Map()));
          const winner = effect === "disabled" ? { name: "border-none", tokens: [] }
            : cleared ? { name, tokens: [] } : owner;
          for (const key of keys) fields.set(key, winner);
          if (!cleared && owner.tokens.length) bindings.set(name, { offset, owner, fields, keys });
        });
        if (payload?.literal) onRaw?.(slot, payload, offset);
      }
    }
    // Warn only when no side, axis or paint layer still binds the Token.
    for (const [name, { offset, owner, fields, keys }] of bindings) {
      const winners = keys.map(key => fields.get(key));
      if (winners.includes(owner)) continue;
      const remaining = new Set(winners.flatMap(winner => winner.tokens));
      const lost = owner.tokens.filter(token => !remaining.has(token));
      if (!lost.length) continue;
      const classes = [...new Set(winners.map(winner => winner.name))];
      const action = classes.length === 1 ? "overrides" : "override";
      const labels = lost.map(token => `--${token}`).join(", ");
      report("token_class_overridden",
        `${classes.join(" and ")} ${action} ${name}. Remove the conflicting classes to keep ${labels} bound here.`,
        offset, { severity: "warning" });
    }
  }
  return state;
}

// payload -> { value, binding } using the Token resolver.
export function valueOf(payload, ctx, field) {
  if (!payload) return undefined;
  if (payload.token) {
    return {
      value: ctx.tokenValue(payload.token),
      binding: field ? [field, ctx.tokenRef(payload.token)] : undefined,
    };
  }
  return { value: payload.value ?? payload.color };
}

function splitAlpha(hex) {
  if (typeof hex === "string" && hex.length === 9) {
    return { color: hex.slice(0, 7), opacity: alphaFromByte(Number.parseInt(hex.slice(7), 16)) };
  }
  return { color: hex };
}

function paint(payload, ctx, bindingField, bindings) {
  if (payload.gradient) return structuredClone(payload.gradient);
  if (payload.image !== undefined) {
    const media = ctx.mediaRef(payload.image, ctx.currentElement);
    const fill = { mediaRef: media ?? { path: undefined }, type: "image" };
    if (payload.opacity !== undefined) fill.opacity = payload.opacity;
    return fill;
  }
  const resolved = valueOf(payload, ctx, bindingField);
  const value = typeof resolved?.value === "string" ? resolved.value : "#000000";
  if (resolved?.binding) {
    bindings[resolved.binding[0]] = resolved.binding[1];
    // A binding replaces the full color, including alpha. A separate paint
    // opacity would multiply that alpha and survive later theme changes.
    return { color: value, type: "solid" };
  }
  const { color, opacity } = splitAlpha(value);
  return opacity === undefined ? { color, type: "solid" } : { color, opacity, type: "solid" };
}

// Visual fields shared by every node type. Returns { fields, bindings }.
export function visualFields(type, state, ctx, { partial = false } = {}) {
  const fields = {};
  const bindings = {};
  const isText = type === "TEXT";

  if (type === "PATH") {
    const hasFill = state.svgFill !== undefined || state.fill !== undefined;
    const fill = state.svgFill !== undefined ? state.svgFill : state.fill;
    state = {
      ...state,
      fill: hasFill ? fill : (partial ? undefined : null),
      strokeColor: state.svgStrokeColor !== undefined ? state.svgStrokeColor : state.strokeColor,
      strokeWidth: state.svgStrokeWidth !== undefined ? state.svgStrokeWidth : state.strokeWidth,
      strokeAlignment: state.strokeAlignment ?? "center",
    };
  }

  if (isText) {
    if (state.textColor) fields.fills = [paint(state.textColor, ctx, "fill", bindings)];
  } else if (state.fill === null) {
    fields.fills = [];
  } else if (state.fill?.layers) {
    // One Token layer alone is bg-<token>; in a list each Token layer binds
    // its own fill, fills.0 being the one the App shows as the fill Token.
    const single = state.fill.layers.length === 1;
    fields.fills = state.fill.layers.map((layer, index) =>
      paint(layer, ctx, single ? "fill" : `fills.${index}`, bindings));
  } else if (state.fill) {
    fields.fills = [paint(state.fill, ctx, "fill", bindings)];
  }

  if (state.strokeList) {
    const single = state.strokeList.length === 1;
    fields.strokes = state.strokeList.map((entry, index) => {
      const color = paint(entry.color, ctx, single ? "stroke" : `strokes.${index}`, bindings);
      const width = entry.width ? valueOf(entry.width, ctx, index === 0 ? "strokeWidth" : undefined) : { value: 1 };
      if (width.binding) bindings[width.binding[0]] = width.binding[1];
      if (entry.width?.token && index !== 0) {
        ctx.issue?.("unsupported_class", "The width Token binds the first stroke; use px for later strokes", ctx.currentElement?.offset ?? 0);
      }
      const stroke = { alignment: entry.alignment ?? "inner", color: color.color, type: "solid", width: width.value };
      if (color.opacity !== undefined) stroke.opacity = color.opacity;
      if (entry.style && entry.style !== "solid") stroke.style = entry.style;
      // border-hidden hides every stroke; hidden in a stroke hides that one.
      if (entry.hidden || state.strokeHidden) stroke.hidden = true;
      return stroke;
    });
  } else if (!state.strokeNone && (state.strokeWidth || state.strokeColor || state.strokeSides)) {
    // As in CSS, border-b-* alone draws the bottom only: the other sides
    // take the border width, which is 0 unless border or border-* sets it.
    const width = state.strokeWidth
      ? valueOf(state.strokeWidth, ctx, "strokeWidth")
      : { value: state.strokeSides ? 0 : 1 };
    if (width.binding) bindings[width.binding[0]] = width.binding[1];
    const color = state.strokeColor
      ? paint(state.strokeColor, ctx, "stroke", bindings)
      : { color: "#000000", type: "solid" };
    const stroke = {
      alignment: state.strokeAlignment ?? "inner",
      color: color.color,
      type: "solid",
      width: width.value,
    };
    if (color.opacity !== undefined) stroke.opacity = color.opacity;
    if (state.strokeStyle && state.strokeStyle !== "solid") stroke.style = state.strokeStyle;
    if (state.strokeHidden) stroke.hidden = true;
    const sideFields = { strokeWidthTop: "widthTop", strokeWidthRight: "widthRight", strokeWidthBottom: "widthBottom", strokeWidthLeft: "widthLeft" };
    for (const [slot, payload] of Object.entries(state.strokeSides ?? {})) {
      const resolved = valueOf(payload, ctx, slot);
      stroke[sideFields[slot]] = resolved.value;
      if (resolved.binding) bindings[slot] = resolved.binding[1];
    }
    // A zero-width stroke still owns its bindings, including a side whose
    // width can become positive in another theme.
    const anySide = Object.keys(sideFields).some((key) => stroke[sideFields[key]] > 0 || bindings[key]);
    if (width.value > 0 || width.binding || bindings.stroke || anySide) fields.strokes = [stroke];
    else fields.strokes = [];
  } else if (state.strokeNone) {
    fields.strokes = [];
  }

  const corners = ["topLeft", "topRight", "bottomRight", "bottomLeft"];
  if (corners.some((corner) => state.radius[corner])) {
    const bindingNames = { topLeft: "radiusTopLeft", topRight: "radiusTopRight", bottomRight: "radiusBottomRight", bottomLeft: "radiusBottomLeft" };
    const values = corners.map((corner) => valueOf(state.radius[corner], ctx) ?? { value: 0 });
    const sameCorner = (a, b) => a && b && (a.token ? a.token === b.token : !b.token && a.value === b.value);
    const same = corners.every((corner) => sameCorner(state.radius[corner], state.radius.topLeft));
    if (same && state.radius.topLeft) {
      const resolved = valueOf(state.radius.topLeft, ctx, "cornerRadius");
      fields.cornerRadius = resolved.value;
      if (resolved.binding) bindings.cornerRadius = resolved.binding[1];
    } else {
      fields.cornerRadius = values.map((entry) => entry.value);
      for (const corner of corners) {
        if (state.radius[corner]?.token) bindings[bindingNames[corner]] = ctx.tokenRef(state.radius[corner].token);
      }
    }
  }

  if (state.shadow === null) {
    // shadow-none clears an inherited shadow; nothing to store.
  } else if (state.shadow) {
    const resolved = valueOf(state.shadow, ctx, "shadow");
    fields.shadow = resolved.value;
    if (resolved.binding) bindings.shadow = resolved.binding[1];
  }
  if (state.opacity) {
    const resolved = valueOf(state.opacity, ctx, "opacity");
    fields.opacity = resolved.value;
    if (resolved.binding) bindings.opacity = resolved.binding[1];
  }
  if (state.visible === false) fields.visible = false;
  if (state.visible === true && state.touched.has("visible")) fields.visible = true;
  for (const [slot, type] of [["blur", "layer-blur"], ["backgroundBlur", "background-blur"]]) {
    if (!state[slot]) continue;
    fields[slot] = { hidden: state[slot].hidden === true, id: uuidFromKey(`${ctx.currentNodeId ?? "node"}\0${slot}`), type, value: state[slot].value };
  }
  if (state.rotation) fields.rotation = state.rotation.value;
  if (state.flipX) fields.flipX = true;
  if (state.flipY) fields.flipY = true;
  if (state.blendMode && state.blendMode !== "normal") fields["blend-mode"] = state.blendMode;
  if (state.fixedScroll) fields["fixed-scroll"] = true;
  if (state.viewerHidden) fields["hide-in-viewer"] = true;
  if (state.pinX) fields["constraints-h"] = state.pinX;
  if (state.pinY) fields["constraints-v"] = state.pinY;
  return { fields, bindings };
}

const TEXT_FIELD_BINDINGS = {
  fontFamily: "fontFamily",
  fontSize: "fontSize",
  fontWeight: "fontWeight",
  letterSpacing: "letterSpacing",
};

export { DEFAULT_FONT_SIZE };

export function textStyleOf(state, ctx, bindings) {
  const style = {};
  const text = state.text;
  if (text.typography) {
    const value = ctx.tokenValue(text.typography.token);
    if (value && typeof value === "object") {
      for (const field of TYPOGRAPHY_OVERRIDE_FIELDS) {
        if (value[field] !== undefined) style[field] = value[field];
      }
    }
    bindings.typography = ctx.tokenRef(text.typography.token);
  }
  for (const field of ["fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight"]) {
    if (!text[field]) continue;
    if (text[field].px !== undefined || text[field].em !== undefined) continue;
    const resolved = valueOf(text[field], ctx, TEXT_FIELD_BINDINGS[field]);
    style[field] = resolved.value;
    if (resolved.binding) bindings[resolved.binding[0]] = resolved.binding[1];
  }
  // A single-field class beats the same field of a type-* Token, in any
  // order, as Tailwind's leading-* beats text-sm; the rest still follows
  // the Token. Worth a look, so a warning a comment can mute.
  if (text.typography) {
    const labels = { fontFamily: "font (font-*)", fontSize: "font size (text-*)", fontWeight: "weight (font-*)", fontStyle: "font style (italic or not-italic)", lineHeight: "line height (leading-*)", letterSpacing: "letter spacing (tracking-*)" };
    const overridden = Object.keys(labels).filter((field) => text[field] || (field === "lineHeight" && text.impliedLineHeight));
    if (overridden.length) {
      const name = `type-${String(text.typography.token).replace(/^type-/, "")}`;
      ctx.warn?.(
        "typography_overridden",
        `${overridden.map((field) => labels[field]).join(", ")} replaces ${name}'s; the rest still follows ${name}. If that is meant, put <!-- smallpen-ignore typography_overridden --> before the element; if this text is another style, give it its own type Token`,
        ctx.currentElement?.offset ?? 0,
      );
    }
  }
  const lineHeight = text.lineHeight ?? text.impliedLineHeight;
  if (!text.lineHeight && lineHeight?.value !== undefined) style.lineHeight = lineHeight.value;
  if (lineHeight?.px !== undefined || text.letterSpacing?.em !== undefined) {
    const units = {};
    if (lineHeight?.px !== undefined) units.lineHeightPx = lineHeight.px;
    if (text.letterSpacing?.em !== undefined) units.letterSpacingEm = text.letterSpacing.em;
    resolveTextUnits(style, units, (code, message) => ctx.issue(code, message, ctx.currentElement?.offset ?? 0));
    if (bindings.fontSize || (bindings.typography && !text.fontSize)) Object.assign(style, units);
  }
  for (const field of ["textAlign", "fontStyle", "textTransform", "textDecoration", "verticalAlign", "textDirection"]) {
    if (text[field] !== undefined) style[field] = text[field];
  }
  return style;
}

function spacingValue(payload, ctx, bindingField, bindings) {
  if (!payload) return 0;
  const resolved = valueOf(payload, ctx, bindingField);
  if (resolved.binding) bindings[bindingField] = resolved.binding[1];
  return resolved.value;
}

// Container layout fields for a node with `flex`.
export function layoutFields(state, ctx) {
  const fields = {};
  const bindings = {};
  if (state.layout !== "flex" && state.layout !== "grid") return { fields, bindings };
  fields.layout = state.layout;
  if (state.layout === "flex") {
    fields["layout-flex-dir"] = state.direction ?? "row";
    if (state.wrap === "wrap") fields["layout-wrap-type"] = "wrap";
  } else {
    // The flow direction gets tracks as children need them (auto, as in
    // CSS); the other direction has one 1fr track unless the classes say.
    const dir = state.gridDir ?? "row";
    fields["layout-grid-dir"] = dir;
    fields["layout-grid-columns"] = structuredClone(state.gridColumns ?? (dir === "row" ? [{ type: "flex", value: 1 }] : []));
    fields["layout-grid-rows"] = structuredClone(state.gridRows ?? (dir === "row" ? [] : [{ type: "flex", value: 1 }]));
    // As in CSS, grid items stretch across their cell unless told.
    fields["layout-justify-items"] = state.justifyItems ?? "stretch";
  }
  // As in CSS, align-items is stretch unless a class says otherwise.
  fields["layout-align-items"] = state.alignItems ?? "stretch";
  if (state.justify) fields["layout-justify-content"] = state.justify;
  if (state.alignContent) fields["layout-align-content"] = state.alignContent;
  if (state.rowGap || state.columnGap) {
    fields["layout-gap"] = {
      "column-gap": spacingValue(state.columnGap, ctx, "columnGap", bindings),
      "row-gap": spacingValue(state.rowGap, ctx, "rowGap", bindings),
    };
  }
  const padding = state.padding;
  if (padding.top || padding.right || padding.bottom || padding.left) {
    fields["layout-padding"] = {
      p1: spacingValue(padding.top, ctx, "paddingTop", bindings),
      p2: spacingValue(padding.right, ctx, "paddingRight", bindings),
      p3: spacingValue(padding.bottom, ctx, "paddingBottom", bindings),
      p4: spacingValue(padding.left, ctx, "paddingLeft", bindings),
    };
    fields["layout-padding-type"] = "multiple";
  }
  return { fields, bindings };
}

// Item fields for a child of a flex or grid container. A grid child's
// alignment belongs to its cell (gridCell), not to the child.
export function itemFields(state, ctx, { grid = false } = {}) {
  const fields = {};
  const bindings = {};
  const margin = state.margin;
  if (margin.top || margin.right || margin.bottom || margin.left) {
    fields["layout-item-margin"] = {
      m1: spacingValue(margin.top, ctx, "marginTop", bindings),
      m2: spacingValue(margin.right, ctx, "marginRight", bindings),
      m3: spacingValue(margin.bottom, ctx, "marginBottom", bindings),
      m4: spacingValue(margin.left, ctx, "marginLeft", bindings),
    };
    fields["layout-item-margin-type"] = "multiple";
  }
  if (state.alignSelf && !grid) fields["layout-item-align-self"] = state.alignSelf;
  if (state.absolute) fields["layout-item-absolute"] = true;
  if (state.zIndex) fields["layout-item-z-index"] = state.zIndex.value;
  for (const [slot, field, binding] of [
    ["minWidth", "layout-item-min-w", "minWidth"],
    ["maxWidth", "layout-item-max-w", "maxWidth"],
    ["minHeight", "layout-item-min-h", "minHeight"],
    ["maxHeight", "layout-item-max-h", "maxHeight"],
  ]) {
    if (!state[slot]) continue;
    const resolved = valueOf(state[slot], ctx, binding);
    fields[field] = resolved.value;
    if (resolved.binding) bindings[binding] = resolved.binding[1];
  }
  return { fields, bindings };
}

// Where a grid child goes: an explicit line and span, alignment in its cell.
export function gridItem(state) {
  return {
    column: state.columnStart,
    row: state.rowStart,
    columnSpan: state.columnSpan ?? 1,
    rowSpan: state.rowSpan ?? 1,
    alignSelf: state.alignSelf,
    justifySelf: state.justifySelf,
  };
}

// Preserves untouched corners and bindings from a component source when an
// instance or part overrides only a subset of corners (e.g. rounded-b-*).
export function mergePartialRadius(fields, bindings, state, base) {
  if (!base || base.cornerRadius === undefined) return;
  const corners = ["topLeft", "topRight", "bottomRight", "bottomLeft"];
  if (!corners.some((corner) => state.radius[corner]) || corners.every((corner) => state.radius[corner])) return;
  const bindingNames = { topLeft: "radiusTopLeft", topRight: "radiusTopRight", bottomRight: "radiusBottomRight", bottomLeft: "radiusBottomLeft" };
  const baseValues = Array.isArray(base.cornerRadius)
    ? base.cornerRadius
    : [base.cornerRadius, base.cornerRadius, base.cornerRadius, base.cornerRadius];
  const merged = Array.isArray(fields.cornerRadius)
    ? [...fields.cornerRadius]
    : [fields.cornerRadius ?? 0, fields.cornerRadius ?? 0, fields.cornerRadius ?? 0, fields.cornerRadius ?? 0];
  for (let index = 0; index < corners.length; index += 1) {
    const corner = corners[index];
    if (state.radius[corner]) continue;
    merged[index] = baseValues[index] ?? 0;
    const inherited = base.tokenBindings?.[bindingNames[corner]] ?? base.tokenBindings?.cornerRadius;
    if (inherited) bindings[bindingNames[corner]] = inherited;
  }
  fields.cornerRadius = merged;
}
