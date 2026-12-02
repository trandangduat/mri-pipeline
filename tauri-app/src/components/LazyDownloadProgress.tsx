import React from 'react';
import {Download, Loader2, CheckCircle2, AlertTriangle} from 'lucide-react';
import {BackendClient} from '../api/client';
import {buildRemotePayload} from '../api/runConfig';
import {usePipelineFormStore} from '../stores/pipelineFormStore';

const POLL_INTERVAL_MS = 2000;

export interface SubjectDownloadEntry {
  subject: string;
  state: string;
  pct: number;
  cleaned: boolean;
  warning?: string;
  error?: string;
}

export interface LazyDownloadState {
  local_output_dir: string;
  delete_on_server: boolean;
  active: boolean;
  terminal: boolean;
  done_count: number;
  failed_count: number;
  skipped_count: number;
  total_count: number;
  reports_warning?: string;
  subjects: SubjectDownloadEntry[];
}

export function LazyDownloadProgress({
  jobId,
  remoteJobDir,
  onActiveChange,
  onStateChange,
}: {
  jobId: string;
  remoteJobDir: string;
  onActiveChange?: (active: boolean) => void;
  onStateChange?: (state: LazyDownloadState | null) => void;
}) {
  const formValues = usePipelineFormStore((s) => s.formValues);
  const [state, setState] = React.useState<LazyDownloadState | null>(null);

  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- recursive poll timer is cleared in cleanup
  React.useEffect(() => {
    if (!jobId && !remoteJobDir) return;
    let cancelled = false;
    let timer: number | undefined;
    const client = new BackendClient();

    const poll = async () => {
      try {
        const payload = buildRemotePayload(formValues);
        const result = await client.fetchLazyDownloadState({
          ...payload,
          job_id: jobId,
          remote_job_dir: remoteJobDir,
        });
        if (cancelled) return;
        if (result?.ok) {
          const next: LazyDownloadState = {
            local_output_dir: String(result.local_output_dir || ''),
            delete_on_server: Boolean(result.delete_on_server),
            active: Boolean(result.active),
            terminal: Boolean(result.terminal),
            done_count: Number(result.done_count ?? 0),
            failed_count: Number(result.failed_count ?? 0),
            skipped_count: Number(result.skipped_count ?? 0),
            total_count: Number(result.total_count ?? 0),
            reports_warning: String(result.reports_warning || ''),
            subjects: Array.isArray(result.subjects) ? result.subjects : [],
          };
          setState(next);
          onActiveChange?.(next.active);
          onStateChange?.(next);
          if (next.terminal && next.failed_count === 0) {
            return;
          }
        }
      } catch {
        // ignore transient poll failures
      }
      if (!cancelled) timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    };

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      onActiveChange?.(false);
      onStateChange?.(null);
    };
  }, [jobId, remoteJobDir, formValues, onActiveChange, onStateChange]);

  if (!state) return null;

  const {done_count, total_count, failed_count, local_output_dir, delete_on_server, active, reports_warning} = state;
  const allComplete = !active && total_count > 0 && done_count === total_count && failed_count === 0;

  return (
    <div className="mt-2.5 rounded-md border border-cursor-hairline bg-cursor-surface-card p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-cursor-ink">
            {allComplete ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-cursor-semantic-success flex-none" />
            ) : (
              <Download className="h-3.5 w-3.5 text-cursor-primary flex-none" />
            )}
            <span>
              {allComplete
                ? `Downloaded outputs ${done_count}/${total_count}`
                : `Downloading outputs ${done_count}/${total_count}${failed_count > 0 ? ` · ${failed_count} failed` : ''}`}
            </span>
          </div>
          {local_output_dir && (
            <span
              className="max-w-[260px] truncate rounded border border-cursor-hairline bg-cursor-canvas-soft px-1.5 py-0.5 font-mono text-[11px] text-cursor-body"
              title={local_output_dir}
            >
              {local_output_dir}
            </span>
          )}
          {delete_on_server && (
            <span className="rounded border border-cursor-hairline bg-cursor-canvas-soft px-1.5 py-0.5 text-[11px] text-cursor-muted">
              Auto-delete on server
            </span>
          )}
        </div>
        {active && <Loader2 className="h-3 w-3 animate-spin text-cursor-muted flex-none" />}
      </div>

      {reports_warning && (
        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-cursor-semantic-warning">
          <AlertTriangle className="h-3 w-3 flex-none" />
          <span>{reports_warning}</span>
        </div>
      )}
    </div>
  );
}
