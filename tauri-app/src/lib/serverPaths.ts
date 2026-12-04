/**
 * Helpers for normalizing POSIX server paths and checking whether a server
 * output directory is strictly inside the configured server workspace directory.
 */

export function normalizePosixPath(rawPath: string, username?: string): string {
  const trimmed = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!trimmed) return '';
  let normalized = trimmed.replace(/\/+/g, '/');
  const cleanUser = String(username || '').trim();
  if (cleanUser) {
    if (normalized === '~') {
      normalized = `/home/${cleanUser}`;
    } else if (normalized.startsWith('~/')) {
      normalized = `/home/${cleanUser}/${normalized.slice(2)}`;
    }
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

/**
 * Returns true when `outputPath` is strictly inside `workspacePath`
 * (e.g. `/home/user/ws/outputs` inside `/home/user/ws`).
 */
export function isOutputInsideWorkspace(
  outputPath: string,
  workspacePath: string,
  username?: string,
): boolean {
  const out = normalizePosixPath(outputPath, username);
  const ws = normalizePosixPath(workspacePath, username);
  if (!out || !ws) return true;
  if (ws === '/') return out.startsWith('/') && out.length > 1;
  return out.startsWith(`${ws}/`);
}

/**
 * Returns true when `candidatePath` is equal to or inside `boundaryPath`.
 * Used to keep a root-scoped server browser within the Workspace directory.
 */
export function isPathWithinBoundary(
  candidatePath: string,
  boundaryPath: string,
  username?: string,
): boolean {
  const cand = normalizePosixPath(candidatePath, username);
  const bound = normalizePosixPath(boundaryPath, username);
  if (!cand || !bound) return true;
  if (bound === '/') return cand.startsWith('/');
  return cand === bound || cand.startsWith(`${bound}/`);
}

export function defaultOutputForWorkspace(
  workspacePath: string,
  currentOutput?: string,
  username?: string,
): string {
  const ws = String(workspacePath || '').trim().replace(/\/+$/, '');
  if (!ws) return currentOutput || '';
  if (currentOutput && isOutputInsideWorkspace(currentOutput, ws, username)) {
    return currentOutput;
  }
  return `${ws}/outputs`;
}
