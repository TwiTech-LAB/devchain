/** Claude Code shortens workspace directories over 200 characters with a hash of the original path. */
export function encodeClaudeProjectPath(projectRoot: string): string {
  const encoded = projectRoot.replace(/[^a-zA-Z0-9]/g, '-');
  if (encoded.length <= 200) return encoded;
  let hash = 0;
  for (let index = 0; index < projectRoot.length; index += 1) {
    hash = ((hash << 5) - hash + projectRoot.charCodeAt(index)) | 0;
  }
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
