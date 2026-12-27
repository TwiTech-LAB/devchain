/**
 * Split text into parts of at most `maxBytes` UTF-8 bytes without cutting a character. The parts
 * joined give the text again. `maxBytes` must hold the longest character (4 bytes).
 *
 * It works on bytes because a seed can hold 4 MB: measuring each character blocks the server for
 * hundreds of milliseconds.
 */
export function chunkUtf8(data: string, maxBytes: number): string[] {
  if (Buffer.byteLength(data, 'utf8') <= maxBytes) return [data];

  const bytes = Buffer.from(data, 'utf8');
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; ) {
    let end = Math.min(start + maxBytes, bytes.length);
    // 0b10xxxxxx continues a character that began before `end`.
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    chunks.push(bytes.toString('utf8', start, end));
    start = end;
  }
  return chunks;
}
