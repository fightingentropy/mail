// Where a reply stops being new and starts repeating the message it answers,
// so the reader can fold that part away. A port of mail-core's quotes.rs:
// it folds only when sure, and never a forward or a reply written between
// the quoted lines.

const WROTE = ['wrote:', 'writes:', 'a écrit :', 'a écrit:', 'schrieb:', 'escribió:', 'ha scritto:', 'escreveu:', 'schreef:'];
const FROM = ['From:', 'Von:', 'De:', 'De :', 'Da:', 'Van:'];
const SENT = ['Sent:', 'Date:', 'Gesendet:', 'Envoyé:', 'Envoyé :', 'Enviado:', 'Inviato:', 'Verzonden:'];
const ABOUT = ['Subject:', 'To:', 'Betreff:', 'An:', 'Objet:', 'Objet :', 'Asunto:', 'Para:', 'Oggetto:'];

interface Line {
  start: number;
  text: string;
}

/** The index in `text` where the quoted earlier message starts, if it can fold. */
export function quotedFrom(subject: string, text: string): number | undefined {
  const lower = subject.trimStart().toLowerCase();
  if (lower.startsWith('fw:') || lower.startsWith('fwd:')) return undefined;
  const lines: Line[] = [];
  let offset = 0;
  for (const raw of text.split(/(?<=\n)/)) {
    lines.push({ start: offset, text: raw.trim() });
    offset += raw.length;
  }
  if (lines.some((l) => l.text.toLowerCase().includes('forwarded message'))) return undefined;
  let start: number | undefined;
  for (let i = 0; i < lines.length && start === undefined; i++) start = startsQuote(lines, i);
  start ??= trailingQuote(lines);
  if (start === undefined) return undefined;
  const at = lines[start].start;
  return text.slice(0, at).trim() ? at : undefined;
}

const quoted = (line: string) => line.startsWith('>');
const isRule = (line: string) => line.length >= 5 && /^[-_]+$/.test(line);
const isSeparator = (line: string) => line.startsWith('---') && line.toLowerCase().includes('original message');
const startsWithAny = (line: string, labels: string[]) => labels.some((l) => line.startsWith(l));

function startsQuote(lines: Line[], index: number): number | undefined {
  const last = attributionEnd(lines, index);
  if (last !== undefined) return runsToTheEnd(lines.slice(last + 1)) ? index : undefined;
  if (isSeparator(lines[index].text)) return index;
  if (isHeaderBlock(lines, index)) {
    for (let above = index - 1; above >= 0; above--) {
      if (!lines[above].text) continue;
      return isRule(lines[above].text) ? above : index;
    }
    return index;
  }
  return undefined;
}

function attributionEnd(lines: Line[], index: number): number | undefined {
  let joined = '';
  for (let offset = 0; offset < 3 && index + offset < lines.length; offset++) {
    const line = lines[index + offset].text;
    if (!line || quoted(line)) return undefined;
    joined += (offset > 0 ? ' ' : '') + line;
    if (joined.length > 300) return undefined;
    if (WROTE.some((w) => joined.endsWith(w))) {
      const dated = /\d/.test(joined) || joined.includes('@');
      const english = joined.endsWith('wrote:') || joined.endsWith('writes:');
      const opens = !english || joined.startsWith('On ') || (offset === 0 && joined.includes('@'));
      return dated && opens ? index + offset : undefined;
    }
  }
  return undefined;
}

function runsToTheEnd(rest: Line[]): boolean {
  const written = rest.filter((l) => l.text);
  const marked = written.filter((l) => quoted(l.text)).length;
  return marked === 0 || marked === written.length;
}

function isHeaderBlock(lines: Line[], index: number): boolean {
  if (!startsWithAny(lines[index].text, FROM)) return false;
  const next = lines.slice(index + 1, index + 6).map((l) => l.text);
  return next.some((l) => startsWithAny(l, SENT)) && next.some((l) => startsWithAny(l, ABOUT));
}

function trailingQuote(lines: Line[]): number | undefined {
  let first: number | undefined;
  let count = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (quoted(lines[i].text)) {
      first = i;
      count++;
    } else if (lines[i].text) break;
  }
  return count >= 2 ? first : undefined;
}
