// Keep the existing UTF-16 length budgets, but never split a surrogate
// pair. Do this before quoting text or serializing it as JSON.
export function textPrefix(text, limit) {
  if (text.length <= limit) return text;
  const end = text.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit;
  return text.slice(0, end);
}

// Count omitted code points without allocating an array of the full text.
export function textExcerpt(text, limit) {
  const prefix = textPrefix(text, limit);
  let omitted = 0;
  for (const _ of text.slice(prefix.length)) omitted++;
  return { prefix, omitted };
}
