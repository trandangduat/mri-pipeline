import React, {useRef, useEffect} from 'react';
import {ChevronDown, ChevronRight, Terminal} from 'lucide-react';
import {Alert, Button, StatusPill} from './ui';
import type {ImageDownloadState} from '../stores/toolsStore';

interface DownloadProgressProps {
  image: string;
  state: ImageDownloadState;
  onClear: () => void;
}

const STATUS_LABEL: Record<string, string> = {
  pulling: 'Pulling',
  success: 'Done',
  failed: 'Failed',
};

export function DownloadProgress({image, state, onClear}: DownloadProgressProps) {
  const [expanded, setExpanded] = React.useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (logRef.current && expanded) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [state.logs, expanded]);

  if (state.status === 'idle') return null;

  const shortImage = image.split('/').pop() || image;
  const isDone = state.status === 'success' || state.status === 'failed';
  const errorText = state.status === 'failed' ? state.error : null;

  return (
    <div className="rounded-md border border-cursor-hairline-soft bg-cursor-canvas-soft p-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Terminal className="h-3.5 w-3.5 flex-none text-cursor-muted" />
          <code className="truncate font-mono text-xs text-cursor-ink">{shortImage}</code>
          <StatusPill state={state.status === 'pulling' ? 'running' : state.status}>
            {STATUS_LABEL[state.status] ?? 'Failed'}
          </StatusPill>
        </div>
        <div className="flex items-center gap-1">
          {errorText && (
            <span className="max-w-[180px] truncate text-xs text-cursor-semantic-error">{errorText}</span>
          )}
          <button
            type="button"
            aria-label={expanded ? 'Collapse logs' : 'Expand logs'}
            className="flex h-5.5 w-5.5 items-center justify-center rounded text-cursor-muted hover:bg-cursor-hairline-soft hover:text-cursor-ink"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
          {isDone && (
            <Button variant="ghost" className="h-5.5 px-1.5 text-2xs" onClick={onClear}>
              Dismiss
            </Button>
          )}
        </div>
      </div>

      {expanded && state.logs.length > 0 && (
        <pre
          ref={logRef}
          className="mt-1.5 max-h-40 overflow-auto rounded border border-cursor-hairline-soft bg-cursor-surface-card p-2 font-mono text-2xs leading-relaxed text-cursor-body"
        >
          {state.logs.join('\n')}
        </pre>
      )}

      {errorText && !expanded && (
        <Alert severity="error" size="sm" className="mt-1.5">{errorText}</Alert>
      )}
    </div>
  );
}
