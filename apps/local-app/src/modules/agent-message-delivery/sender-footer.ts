export function sanitizeOneLineLabel(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function withSenderFooter(body: string, senderName?: string): string {
  if (!senderName || body.startsWith('/')) return body;
  const label = sanitizeOneLineLabel(senderName);
  return label ? `${body}\n[SentBy:${JSON.stringify(label)}]` : body;
}
