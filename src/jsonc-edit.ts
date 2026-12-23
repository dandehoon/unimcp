type Member = { key: string; start: number; valueStart: number; end: number };
type ObjectSpan = { members: Member[]; close: number };

/** Adds the member at `path` to a JSONC object's text; everything already there, comments included, stays as written. */
export function addMember(raw: string, path: string[], value: unknown): string {
  const { open, depth } = descend(raw, path);
  const missing = path.slice(depth + 1).reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
  return insertMember(raw, open, [path[depth]!, missing]);
}

/** Removes the member at `path`, with a `//` comment on its last line; everything else stays as written. */
export function removeMember(raw: string, path: string[]): string {
  const next = removeLast(raw, path);
  // A duplicate key left behind would take effect in place of the one removed.
  return next === raw ? raw : removeMember(next, path);
}

// --- helpers ---

function removeLast(raw: string, path: string[]): string {
  const shape = shapeOf(raw);
  const { open, depth } = descend(raw, path);
  if (depth < path.length - 1) return raw;
  const { members } = readObject(raw, shape, open);
  const index = members.findLastIndex((m) => m.key === path[depth]);
  const member = members[index];
  if (!member) return raw;

  const comma = commaAfter(shape, member.end);
  const cut = widenToLines(raw, member.start, comma === -1 ? member.end : comma + 1);
  // The last member had no comma after it, so the one before it must lose its own.
  const previous = comma === -1 ? members[index - 1] : undefined;
  const orphan = previous ? commaAfter(shape, previous.end) : -1;
  const before = orphan === -1 ? raw.slice(0, cut.start) : raw.slice(0, orphan) + raw.slice(orphan + 1, cut.start);
  return before + raw.slice(cut.end);
}

/** `raw` at the same offsets with comments blanked and string contents masked, so every bracket and comma left is structure. */
function shapeOf(raw: string): string {
  return raw.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) =>
    m[0] === '"' ? `"${"_".repeat(m.length - 2)}"` : m.replace(/[^\n]/g, " "));
}

/** The deepest object on the way to `path`'s last key that exists: where it opens, and how many keys lead to it. */
function descend(raw: string, path: string[]): { open: number; depth: number } {
  const shape = shapeOf(raw);
  let open = shape.indexOf("{");
  let depth = 0;
  for (; depth < path.length - 1; depth++) {
    const child = readObject(raw, shape, open).members.findLast((m) => m.key === path[depth]);
    if (!child) break;
    open = child.valueStart;
  }
  return { open, depth };
}

/** The members of the object opening at `open`; the text must already have parsed. */
function readObject(raw: string, shape: string, open: number): ObjectSpan {
  const members: Member[] = [];
  let i = skip(shape, open + 1, /[\s,]/);
  while (i < shape.length && shape[i] !== "}") {
    const keyEnd = shape.indexOf('"', i + 1) + 1;
    const valueStart = skip(shape, keyEnd, /[\s:]/);
    const end = valueEnd(shape, valueStart);
    members.push({ key: JSON.parse(raw.slice(i, keyEnd)) as string, start: i, valueStart, end });
    i = skip(shape, end, /[\s,]/);
  }
  return { members, close: i };
}

function valueEnd(shape: string, start: number): number {
  let depth = 0;
  let i = start;
  for (; i < shape.length; i++) {
    const ch = shape[i]!;
    if (depth === 0 && ",}]".includes(ch)) break;
    if ("{[".includes(ch)) depth++;
    if ("}]".includes(ch)) depth--;
  }
  return start + shape.slice(start, i).trimEnd().length;
}

function insertMember(raw: string, open: number, [key, value]: [string, unknown]): string {
  const shape = shapeOf(raw);
  const { members, close } = readObject(raw, shape, open);
  const contentEnd = raw.slice(0, close).trimEnd().length;
  const last = members.at(-1);
  const comma = last && commaAfter(shape, last.end) === -1 ? "," : "";
  const head = raw.slice(0, last?.end ?? contentEnd) + comma + raw.slice(last?.end ?? contentEnd, contentEnd);
  if (last && !raw.slice(open, close).includes("\n")) {
    return `${head} ${JSON.stringify(key)}: ${JSON.stringify(value)}${raw.slice(contentEnd)}`;
  }

  const unit = /^[ \t]+(?=")/m.exec(shape)?.[0] ?? "  ";
  const outer = indentAt(raw, open);
  // The member as JSON.stringify lays it out inside an object, minus that object's braces.
  const body = JSON.stringify({ [key]: value }, null, unit).slice(1, -2).replaceAll("\n", "\n" + outer);
  const closing = raw.slice(contentEnd, close);
  return head + body + (closing.includes("\n") ? closing : "\n" + outer) + raw.slice(close);
}

/** Widens a cut that covers whole lines to take the line break before it and a trailing `//` comment. */
function widenToLines(raw: string, start: number, end: number): { start: number; end: number } {
  const lead = /\r?\n[ \t]*$/.exec(raw.slice(0, start));
  const tail = /^[ \t]*(?:\/\/[^\n]*)?(?=\r?\n)/.exec(raw.slice(end));
  if (lead && tail) return { start: lead.index, end: end + tail[0].length };
  return { start, end: skip(raw, end, /[ \t]/) };
}

function indentAt(raw: string, offset: number): string {
  return /^[ \t]*/.exec(raw.slice(raw.lastIndexOf("\n", offset) + 1))![0];
}

function commaAfter(shape: string, end: number): number {
  const i = skip(shape, end, /\s/);
  return shape[i] === "," ? i : -1;
}

function skip(text: string, from: number, chars: RegExp): number {
  let i = from;
  while (i < text.length && chars.test(text[i]!)) i++;
  return i;
}
