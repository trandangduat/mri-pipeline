import React from 'react';
import {
  FolderOpen,
  X,
  ArrowRight,
  ArrowUp,
  RefreshCw,
  FolderPlus,
  Search,
  Loader2,
  Check,
  Server,
  Layers,
  Folder,
  FileText,
} from 'lucide-react';
import {toast} from 'sonner';
import {Button, Alert} from './ui';
import {inputCls} from '../lib/uiTokens';
import {ModalPortal} from './ModalPortal';
import {useRemoteBrowseMutation, useRemoteMkdirMutation} from '../query/useRemote';
import {isPathWithinBoundary, normalizePosixPath} from '../lib/serverPaths';
import type {RemotePayload} from '../api/runConfig';
import type {RemoteBrowseEntry} from '../types/backend';

function remoteBrowseErrorMessage(message: string | undefined): string {
  if (message === 'Not found') {
    return 'Remote browse endpoint is not available. Restart npm run dev so the backend loads the latest code.';
  }
  return message || 'Browse failed.';
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parentPosixPath(path: string): string {
  const cleaned = path.trim().replace(/\/+$/, '');
  if (!cleaned || cleaned === '/' || cleaned === '~') return cleaned || '/';
  const idx = cleaned.lastIndexOf('/');
  if (idx <= 0) return cleaned.startsWith('/') ? '/' : cleaned;
  return cleaned.slice(0, idx);
}

export function WideModalOverlay({onClose, children}: {onClose: () => void; children: React.ReactNode}) {
  return (
    <ModalPortal>
      <div
        role="presentation"
        className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-cursor-ink/30 p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="relative my-auto w-full max-w-[min(64rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-cursor-hairline bg-cursor-surface-card shadow-none">
          {children}
        </div>
      </div>
    </ModalPortal>
  );
}

export function ServerBrowserModal({
  title,
  initialPath,
  remotePayload,
  foldersOnly = false,
  rootBoundary,
  onConfirm,
  onClose,
}: {
  title: string;
  initialPath: string;
  remotePayload: RemotePayload;
  foldersOnly?: boolean;
  rootBoundary?: string;
  onConfirm: (path: string) => void;
  onClose: () => void;
}) {
  const browseMutation = useRemoteBrowseMutation();
  const mkdirMutation = useRemoteMkdirMutation();
  const normalizedBoundary = React.useMemo(
    () => (rootBoundary ? normalizePosixPath(rootBoundary, remotePayload.username) : ''),
    [rootBoundary, remotePayload.username],
  );

  const [currentPath, setCurrentPath] = React.useState(initialPath || normalizedBoundary || '~');
  const [entries, setEntries] = React.useState<RemoteBrowseEntry[]>([]);
  const [parentPath, setParentPath] = React.useState('~');
  const [statusMsg, setStatusMsg] = React.useState('');
  const [isError, setIsError] = React.useState(false);
  const [fallbackNote, setFallbackNote] = React.useState<string | null>(null);
  const [boundaryWarning, setBoundaryWarning] = React.useState<string | null>(null);
  const [manualPath, setManualPath] = React.useState(initialPath || normalizedBoundary || '');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [selectedEntryPath, setSelectedEntryPath] = React.useState<string | null>(null);

  const [isCreatingFolder, setIsCreatingFolder] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState('');
  const [newFolderError, setNewFolderError] = React.useState<string | null>(null);
  const newFolderInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (isCreatingFolder) {
      newFolderInputRef.current?.focus();
    }
  }, [isCreatingFolder]);

  const handleEscape = React.useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Escape' && !isCreatingFolder) {
      onClose();
    }
  });

  React.useEffect(() => {
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);

  const cleanTitle = React.useMemo(() => {
    return title.replace(/^Browse server\s*[-–—:]\s*/i, '').trim() || title;
  }, [title]);

  const doBrowse = React.useCallback(
    (rawTargetPath: string, opts?: {allowFallback?: boolean; missingOrigin?: string}) => {
      const targetPath = rawTargetPath.trim();
      if (normalizedBoundary && !isPathWithinBoundary(targetPath, normalizedBoundary, remotePayload.username)) {
        if (opts?.allowFallback) {
          doBrowse(normalizedBoundary);
          return;
        }
        setBoundaryWarning(`Output location must be inside the workspace directory (${normalizedBoundary}).`);
        setFallbackNote(null);
        setIsError(false);
        setStatusMsg('');
        return;
      }
      setBoundaryWarning(null);
      if (!opts?.missingOrigin) {
        setFallbackNote(null);
      }
      setStatusMsg('Loading...');
      setIsError(false);
      setSelectedEntryPath(null);
      browseMutation.mutate(
        {...remotePayload, path: targetPath} as Parameters<typeof browseMutation.mutate>[0],
        {
          onSuccess: (res) => {
            if (!res.ok) {
              const isMissing = /no such file|not found|enoent/i.test(res.error || '');
              if (opts?.allowFallback && isMissing) {
                const parent = parentPosixPath(normalizePosixPath(targetPath, remotePayload.username));
                const normalizedCurrent = normalizePosixPath(targetPath, remotePayload.username);
                if (
                  parent !== normalizedCurrent &&
                  (!normalizedBoundary || isPathWithinBoundary(parent, normalizedBoundary, remotePayload.username))
                ) {
                  doBrowse(parent, {
                    allowFallback: true,
                    missingOrigin: opts.missingOrigin || targetPath,
                  });
                  return;
                }
              }
              setStatusMsg(remoteBrowseErrorMessage(res.error));
              setIsError(true);
              setEntries([]);
              return;
            }
            const resolvedPath = res.path ?? targetPath;
            setCurrentPath(resolvedPath);
            setManualPath(resolvedPath);
            setParentPath(res.parent ?? resolvedPath);
            setEntries(res.entries ?? []);
            setStatusMsg('');
            setIsError(false);
            if (opts?.missingOrigin) {
              setFallbackNote(
                `Folder "${opts.missingOrigin}" does not exist yet — showing "${resolvedPath}". It will be created automatically when the pipeline runs, or you can create a subfolder here.`,
              );
            }
          },
          onError: (err: unknown) => {
            setStatusMsg(remoteBrowseErrorMessage((err as Error).message));
            setIsError(true);
          },
        },
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [remotePayload, normalizedBoundary],
  );

  React.useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) doBrowse(initialPath || normalizedBoundary || '~', {allowFallback: true});
    });
    return () => {
      active = false;
    };
    // This picker is intentionally initialized only when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canGoUp =
    parentPath !== currentPath &&
    (!normalizedBoundary || isPathWithinBoundary(parentPath, normalizedBoundary, remotePayload.username));

  const handleCreateFolder = () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setNewFolderError('Folder name is required');
      return;
    }
    if (trimmed.includes('/') || trimmed.includes('\\')) {
      setNewFolderError('Folder name cannot contain path separators');
      return;
    }
    const base = currentPath.replace(/\/+$/, '') || '/';
    const targetPath = base === '/' ? `/${trimmed}` : `${base}/${trimmed}`;
    setNewFolderError(null);

    mkdirMutation.mutate(
      {
        ...remotePayload,
        path: targetPath,
      },
      {
        onSuccess: (res) => {
          if (res.ok) {
            setIsCreatingFolder(false);
            setNewFolderName('');
            setNewFolderError(null);
            setSelectedEntryPath(targetPath);
            setManualPath(targetPath);
            toast.success(`Created folder "${trimmed}"`);
            doBrowse(currentPath);
          } else {
            setNewFolderError(res.error || 'Failed to create folder');
          }
        },
        onError: (err: unknown) => {
          setNewFolderError(err instanceof Error ? err.message : 'Failed to create folder');
        },
      },
    );
  };

  const filteredEntries = React.useMemo(() => {
    const list = foldersOnly ? entries.filter((e) => e.kind === 'directory') : entries;
    if (!searchQuery.trim()) return list;
    const q = searchQuery.toLowerCase().trim();
    return list.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, searchQuery, foldersOnly]);

  const {dirs, files} = React.useMemo(() => ({
    dirs: filteredEntries.filter((entry) => entry.kind === 'directory'),
    files: foldersOnly ? [] : filteredEntries.filter((entry) => entry.kind === 'file'),
  }), [filteredEntries, foldersOnly]);
  const isLoading = browseMutation.isPending;

  const selectedItemName = React.useMemo(() => {
    if (!selectedEntryPath) return null;
    const parts = selectedEntryPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts[parts.length - 1] || selectedEntryPath;
  }, [selectedEntryPath]);

  const targetPathToConfirm = selectedEntryPath || manualPath || currentPath;
  const targetPathOutsideBoundary = Boolean(
    normalizedBoundary &&
      targetPathToConfirm.trim() &&
      !isPathWithinBoundary(targetPathToConfirm, normalizedBoundary, remotePayload.username),
  );
  const activeBoundaryWarning =
    boundaryWarning ||
    (targetPathOutsideBoundary
      ? `Output location must be inside the workspace directory (${normalizedBoundary}).`
      : null);

  const confirmBtnLabel = React.useMemo(() => {
    if (foldersOnly) return 'Select folder';
    if (selectedEntryPath) {
      const isFile = files.some((f) => f.path === selectedEntryPath);
      if (isFile) return 'Select file';
    }
    return 'Select folder';
  }, [foldersOnly, selectedEntryPath, files]);

  return (
    <WideModalOverlay onClose={onClose}>
      <div className="border-b border-cursor-hairline px-4 py-3">
        <div className="mb-2.5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 flex-none items-center justify-center rounded bg-cursor-primary/10 text-cursor-primary">
              <Server className="h-4 w-4" />
            </span>
            <h3 className="m-0 truncate text-base font-semibold text-cursor-ink">{cleanTitle}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 w-8 flex-none items-center justify-center rounded-md text-cursor-muted transition-colors hover:bg-cursor-canvas-soft hover:text-cursor-ink"
            aria-label="Close"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <input
              className={`${inputCls} w-full font-mono text-sm`}
              value={manualPath}
              onChange={(e) => {
                setManualPath(e.target.value);
                setSelectedEntryPath(null);
                if (boundaryWarning) setBoundaryWarning(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') doBrowse(manualPath);
              }}
              placeholder="/home/user/mri-data"
              aria-label="Remote path"
            />
          </div>
          <button
            type="button"
            onClick={() => doBrowse(manualPath)}
            disabled={isLoading}
            title="Go to path"
            aria-label="Go"
            className="inline-flex h-8.5 w-8.5 flex-none items-center justify-center rounded-md border border-cursor-hairline bg-cursor-surface-card text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowRight className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => doBrowse(parentPath)}
            disabled={!canGoUp || isLoading}
            title={canGoUp ? `Parent directory: ${parentPath}` : normalizedBoundary ? 'At Workspace root' : 'At root directory'}
            aria-label="Parent directory"
            className="inline-flex h-8.5 w-8.5 flex-none items-center justify-center rounded-md border border-cursor-hairline bg-cursor-surface-card text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => doBrowse(currentPath)}
            disabled={isLoading}
            title="Refresh directory"
            aria-label="Refresh directory"
            className="inline-flex h-8.5 w-8.5 flex-none items-center justify-center rounded-md border border-cursor-hairline bg-cursor-surface-card text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => {
              setIsCreatingFolder((v) => !v);
              setNewFolderName('');
              setNewFolderError(null);
            }}
            disabled={isLoading || mkdirMutation.isPending}
            title="Create new folder"
            aria-label="Create new folder"
            className={`inline-flex h-8.5 w-8.5 flex-none items-center justify-center rounded-md border transition-colors ${
              isCreatingFolder
                ? 'border-cursor-primary bg-cursor-primary/10 text-cursor-primary'
                : 'border-cursor-hairline bg-cursor-surface-card text-cursor-ink hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft'
            } disabled:cursor-not-allowed disabled:opacity-40`}
          >
            <FolderPlus className="h-4 w-4" />
          </button>
        </div>

        {isCreatingFolder && (
          <div className="mt-2 flex flex-col gap-1 rounded-md border border-cursor-primary/30 bg-cursor-primary/5 p-2">
            <div className="flex items-center gap-2">
              <FolderPlus className="h-4.5 w-4.5 flex-none text-cursor-primary" />
              <input
                ref={newFolderInputRef}
                type="text"
                value={newFolderName}
                onChange={(e) => {
                  setNewFolderName(e.target.value);
                  if (newFolderError) setNewFolderError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreateFolder();
                  if (e.key === 'Escape') {
                    setIsCreatingFolder(false);
                    setNewFolderName('');
                    setNewFolderError(null);
                  }
                }}
                placeholder="New folder name..."
                aria-label="New folder name"
                className="h-8 min-w-0 flex-1 rounded border border-cursor-hairline bg-cursor-surface-card px-2.5 text-sm text-cursor-ink outline-none placeholder:text-cursor-muted focus:border-cursor-primary"
              />
              <button
                type="button"
                onClick={handleCreateFolder}
                disabled={mkdirMutation.isPending || !newFolderName.trim()}
                className="inline-flex h-8 items-center gap-1 rounded bg-cursor-primary px-3 text-xs font-medium text-white transition-colors hover:bg-cursor-primary-hover disabled:opacity-50 cursor-pointer"
              >
                {mkdirMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                <span>Create</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreatingFolder(false);
                  setNewFolderName('');
                  setNewFolderError(null);
                }}
                className="inline-flex h-8 w-8 items-center justify-center rounded text-cursor-muted hover:bg-cursor-canvas-soft hover:text-cursor-ink cursor-pointer"
                aria-label="Cancel"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {newFolderError && (
              <div className="pl-6.5 text-xs font-medium text-red-500">
                {newFolderError}
              </div>
            )}
          </div>
        )}

        {entries.length > 0 && (
          <div className="relative mt-2">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-cursor-muted" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={foldersOnly ? 'Filter folders...' : 'Filter files and folders...'}
              aria-label={foldersOnly ? 'Filter folders' : 'Filter files and folders'}
              className="h-8.5 w-full rounded-md border border-cursor-hairline bg-cursor-canvas-soft pl-9 pr-8 text-sm text-cursor-ink outline-none placeholder:text-cursor-muted focus:border-cursor-hairline-strong focus:bg-cursor-surface-card"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-cursor-muted hover:text-cursor-ink"
                aria-label="Clear filter"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="max-h-[min(26rem,55vh)] overflow-y-auto bg-cursor-canvas-soft">
        {activeBoundaryWarning && (
          <div className="px-4 py-3">
            <Alert severity="warning" size="sm">{activeBoundaryWarning}</Alert>
          </div>
        )}

        {!isLoading && !isError && !activeBoundaryWarning && fallbackNote && (
          <div className="border-b border-cursor-hairline-soft bg-cursor-primary/5 px-4 py-2 text-xs text-cursor-body">
            {fallbackNote}
          </div>
        )}

        {canGoUp && !isLoading && !searchQuery && (
          <button
            type="button"
            onClick={() => doBrowse(parentPath)}
            className="flex w-full items-center gap-2.5 border-b border-cursor-hairline-soft px-4 py-2.5 text-left text-sm text-cursor-muted transition-colors hover:bg-cursor-surface-card hover:text-cursor-ink"
          >
            <ArrowUp className="h-4.5 w-4.5 flex-none text-cursor-primary/70" />
            <span className="text-sm font-normal">.. (Parent directory)</span>
          </button>
        )}

        {isLoading && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-sm text-cursor-muted">
            <Loader2 className="h-5 w-5 animate-spin text-cursor-primary" />
            <span>Loading directory...</span>
          </div>
        )}

        {!isLoading && isError && statusMsg && (
          <div className="px-4 py-3">
            <Alert severity="error" size="sm">{statusMsg}</Alert>
          </div>
        )}

        {!isLoading && !isError && entries.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-cursor-muted">
            <FolderOpen className="h-8 w-8 stroke-[1.5] text-cursor-muted/40" />
            <span>This directory is empty.</span>
          </div>
        )}

        {!isLoading && !isError && entries.length > 0 && filteredEntries.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-1.5 py-8 text-sm text-cursor-muted">
            <Search className="h-6 w-6 stroke-[1.5] text-cursor-muted/40" />
            <span>No matching {foldersOnly ? 'folders' : 'items'} found</span>
          </div>
        )}

        {!isLoading &&
          dirs.map((entry) => {
            const isDcm = entry.is_dicom_series;
            const isSelected = selectedEntryPath === entry.path;
            return (
              <button
                key={entry.path}
                type="button"
                title={`${entry.name} (Double-click to open)`}
                onClick={() => {
                  setSelectedEntryPath(entry.path);
                  setManualPath(entry.path);
                }}
                onDoubleClick={() => {
                  doBrowse(entry.path);
                }}
                className={`flex w-full items-center gap-2.5 border-b border-cursor-hairline-soft px-4 py-2.5 text-left text-sm transition-colors ${
                  isSelected
                    ? 'bg-cursor-primary/10 font-medium text-cursor-primary'
                    : 'text-cursor-ink hover:bg-cursor-surface-card'
                }`}
              >
                {isDcm ? (
                  <Layers className="h-4.5 w-4.5 flex-none text-cursor-primary" />
                ) : (
                  <Folder className="h-4.5 w-4.5 flex-none text-cursor-primary/80" />
                )}
                <span className="min-w-0 flex-1 truncate font-normal">{entry.name}</span>
                {isDcm && (
                  <span className="inline-flex flex-none items-center rounded bg-cursor-primary/10 px-1.5 py-0.5 text-xs font-medium text-cursor-primary">
                    {entry.slice_count ? `${entry.slice_count} slices` : 'DICOM'}
                  </span>
                )}
                {entry.size != null && (
                  <span className="flex-none text-right text-sm text-cursor-muted" style={{minWidth: '4.5rem'}}>
                    {fmtBytes(entry.size)}
                  </span>
                )}
              </button>
            );
          })}

        {!isLoading &&
          !foldersOnly &&
          files.map((entry) => {
            const isImg = entry.selectable;
            const isSelected = selectedEntryPath === entry.path;
            return (
              <button
                key={entry.path}
                type="button"
                onClick={() => {
                  setSelectedEntryPath(entry.path);
                  setManualPath(entry.path);
                }}
                onDoubleClick={() => {
                  onConfirm(entry.path);
                }}
                className={`flex w-full cursor-pointer items-center gap-2.5 border-b border-cursor-hairline-soft px-4 py-2.5 text-left text-sm transition-colors ${
                  isSelected
                    ? 'bg-cursor-primary/10 font-medium text-cursor-primary'
                    : 'text-cursor-ink hover:bg-cursor-surface-card'
                }`}
              >
                <FileText className="h-4.5 w-4.5 flex-none text-cursor-muted" />
                <span
                  title={entry.path}
                  className={`min-w-0 flex-1 truncate font-normal ${isImg ? 'text-cursor-ink' : 'text-cursor-muted'}`}
                >
                  {entry.name}
                </span>
                {entry.size != null && (
                  <span className="flex-none text-right text-sm text-cursor-muted" style={{minWidth: '4.5rem'}}>
                    {fmtBytes(entry.size)}
                  </span>
                )}
              </button>
            );
          })}
      </div>

      <div className="flex items-center justify-between gap-2.5 border-t border-cursor-hairline bg-cursor-surface-card px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm text-cursor-muted">
          {selectedItemName ? (
            <>
              <span className="text-sm text-cursor-muted">Selected:</span>
              <span className="truncate text-sm font-medium text-cursor-ink" title={targetPathToConfirm}>
                {selectedItemName}
              </span>
            </>
          ) : null}
        </div>
        <div className="flex flex-none gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={Boolean(activeBoundaryWarning)}
            onClick={() => onConfirm(targetPathToConfirm)}
          >
            {confirmBtnLabel}
          </Button>
        </div>
      </div>
    </WideModalOverlay>
  );
}
