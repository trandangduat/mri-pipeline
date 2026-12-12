import {open, type OpenDialogOptions} from '@tauri-apps/plugin-dialog';
import {queryClient} from '../query/queryClient';
import {queryKeys} from '../query/keys';

export async function resolveLocalBrowseDir(
  rawPath?: string | null,
  baseDir?: string | null,
): Promise<string | undefined> {
  if (!rawPath || !rawPath.trim()) return undefined;
  try {
    const cachedProjectRoot = queryClient.getQueryData<{project_root?: string}>(
      queryKeys.metadata(),
    )?.project_root;
    const effectiveBaseDir = baseDir || cachedProjectRoot || undefined;
    const {invoke} = await import('@tauri-apps/api/core');
    const resolved = await invoke<string | null>('resolve_browse_dir', {
      path: rawPath,
      baseDir: effectiveBaseDir,
    });
    return resolved || undefined;
  } catch {
    return undefined;
  }
}

export async function openLocalDialog(
  options: OpenDialogOptions & {
    currentPath?: string | null | undefined;
    baseDir?: string | null | undefined;
  },
): Promise<string | string[] | null> {
  const {currentPath, baseDir, defaultPath, ...rest} = options;
  const resolvedDefault = defaultPath || (await resolveLocalBrowseDir(currentPath, baseDir));
  return open({
    ...rest,
    ...(resolvedDefault ? {defaultPath: resolvedDefault} : {}),
  });
}
