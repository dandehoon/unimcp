type Member = { key: string; start: number; valueStart: number; end: number };
type ObjectSpan = { members: Member[]; close: number };

export type MemberPath = { section: string; name: string };

/** Adds `section.name` to a JSONC object's text; everything already there, comments included, stays as written. */
export function addMember(raw: string, { section, name }: MemberPath, value: unknown): string {
  const shape = shapeOf(raw);
  const root = shape.indexOf("{");
  const parent = findSection(raw, shape, section);
  return parent
    ? insertMember(raw, parent.valueStart, { [name]: value })
    : insertMember(raw, root, { [section]: { [name]: value } });
}

/** Removes `section.name`, with a `//` comment on its last line; everything else stays as written. */
export function removeMember(raw: string, { section, name }: MemberPath): string {
  const shape = shapeOf(raw);
  const parent = findSection(raw, shape, section);
  if (!parent) return raw;
  const { members } = readObject(raw, shape, parent.valueStart);
  const index = members.findLastIndex((m) => m.key === name);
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

// --- helpers ---

/** `raw` at the same offsets with comments blanked and string contents masked, so every bracket and comma left is structure. */
function shapeOf(raw: string): string {
  return raw.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) =>
    m[0] === '"' ? `"${"_".repeat(m.length - 2)}"` : m.replace(/[^\n]/g, " "));
}

function findSection(raw: string, shape: string, section: string): Member | undefined {
  return readObject(raw, shape, shape.indexOf("{")).members.findLast((m) => m.key === section);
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

function insertMember(raw: string, open: number, member: Record<string, unknown>): string {
  const shape = shapeOf(raw);
  const { members, close } = readObject(raw, shape, open);
  const unit = /^[ \t]+(?=")/m.exec(shape)?.[0] ?? "  ";
  const outer = indentAt(raw, open);
  // The member as JSON.stringify lays it out inside an object, minus that object's braces.
  const body = JSON.stringify(member, null, unit).slice(1, -2).replaceAll("\n", "\n" + outer);

  const last = members.at(-1);
  const contentEnd = raw.slice(0, close).trimEnd().length;
  const closing = raw.slice(contentEnd, close);
  const comma = last && commaAfter(shape, last.end) === -1 ? "," : "";
  const splitAt = last ? last.end : contentEnd;
  return raw.slice(0, splitAt) + comma + raw.slice(splitAt, contentEnd) + body
    + (closing.includes("\n") ? closing : "\n" + outer) + raw.slice(close);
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
