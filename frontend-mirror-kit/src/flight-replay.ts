// Flight T records use a hexadecimal UTF-8 byte count instead of a newline.
// Their content can include newlines and the next record follows immediately.
function rewriteStream(stream: string, localize: (s: string) => string): string {
  const bytes = Buffer.from(stream);
  const rows: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    const header = /^([\da-f]+:T)([\da-f]+),/.exec(bytes.toString('latin1', start, start + 40));
    if (!header) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline + 1;
      rows.push(localize(bytes.toString('utf8', start, end)));
      start = end;
      continue;
    }
    const from = start + header[0].length;
    const end = from + parseInt(header[2]!, 16);
    // Leave partial or malformed streams intact instead of guessing boundaries.
    if (end > bytes.length || (end < bytes.length && (bytes[end]! & 0xc0) === 0x80)) return stream;
    const text = localize(bytes.toString('utf8', from, end));
    rows.push(`${header[1]}${Buffer.byteLength(text).toString(16)},${text}`);
    start = end;
  }
  return rows.join('');
}

interface Chunk { start: number; end: number; value: string }

function rewriteChunks(chunks: Chunk[], localize: (s: string) => string) {
  const stream = rewriteStream(chunks.map(c => c.value).join(''), localize);
  let pos = 0;
  for (const chunk of chunks) {
    let end = chunk === chunks.at(-1) ? stream.length : Math.min(pos + chunk.value.length, stream.length);
    if (end < stream.length && /[\uDC00-\uDFFF]/.test(stream[end]!)) end++;
    chunk.value = stream.slice(pos, end);
    pos = end;
  }
}

// Parse only JSON string arguments, never execute captured script. Reassemble
// split rows before transforming them and preserve the order of script tags.
export function rewriteFlightHtml(html: string, localize: (s: string) => string, sanitizeMarkup: (s: string) => string) {
  if (!html.includes('.rsc.push(') && !html.includes('__next_f.push(')) return sanitizeMarkup(html);
  const chunks: Chunk[] = [];
  const streams = new Map<string, Chunk[]>();
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = script[1]!;
    const prefix = /(?:\.rsc\.push\(\s*|__next_f\.push\(\s*\[\s*1\s*,\s*)(?=")/.exec(body);
    if (!prefix) continue;
    const offset = prefix.index + prefix[0].length;
    const literal = body.slice(offset, body.lastIndexOf('"') + 1);
    if (!/^\s*\]?\s*\)\s*;?\s*$/.test(body.slice(offset + literal.length))) continue;
    try {
      const value: string = JSON.parse(literal);
      const start = script.index + script[0].indexOf('>') + 1 + offset;
      const chunk = { start, end: start + literal.length, value };
      chunks.push(chunk);
      const receiver = body.slice(0, offset).trim();
      const group = streams.get(receiver) ?? [];
      group.push(chunk);
      streams.set(receiver, group);
    } catch { /* Unsupported script expression. */ }
  }
  if (!chunks.length) return sanitizeMarkup(html);
  for (const group of streams.values()) rewriteChunks(group, localize);
  let cursor = 0;
  const output: string[] = [];
  for (const chunk of chunks) {
    output.push(sanitizeMarkup(html.slice(cursor, chunk.start)), JSON.stringify(chunk.value).replaceAll('<', '\\u003c'));
    cursor = chunk.end;
  }
  output.push(sanitizeMarkup(html.slice(cursor)));
  return output.join('');
}
