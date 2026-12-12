import React, {useCallback, useEffect, useRef, useState} from 'react';
import {useParams, useNavigate} from 'react-router';
import {
  AlertTriangle,
  ArrowLeft,
  BrainCircuit,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  Download,
  HardDrive,
  ImageIcon,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {Card, CardTitle} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {toast} from 'sonner';
import {
  REMOTE_DETAIL_TIMEOUT_MS,
  REMOTE_JOBS_TIMEOUT_MS,
  isAbortError,
  isBackendUnreachableMessage,
  isSshConnectionMessage,
} from '../lib/connection';
import {StatusDotLarge} from '../components/ui';
import {normalizeJob, normalizeJobState, sortJobsByStartedAtDesc, jobBasename} from '../jobFormatters';
import {
  appendModalMetricsEvents,
  deriveBatchImages,
  compareBatchImagesByStartTime,
  deriveBatchSummary,
  deriveImageSteps,
  deriveJobDisplayMetadata,
  deriveMetricsSeries,
  deriveSubjectStageInfo,
  reduceBatchImages,
  displayJobState,
  type BatchSummary,
  StageStepDetail,
  DEFAULT_STAGE_ORDER,
  DEFAULT_STAGE_LABELS,
  formatCpuMetric,
  formatMemory,
  formatStepCpu,
  formatStepRam,
} from '../lib/jobs';
import {
  useListLocalJobsMutation,
  useReadLocalEventsMutation,
  useReadLocalLogMutation,
  useReadLocalMetricsMutation,
} from '../query/useJobs';
import {
  useListRemoteJobsMutation,
  useReadRemoteEventsMutation,
  useReadRemoteLogMutation,
  useReadRemoteMetricsMutation,
} from '../query/useRemote';
import {useMetadata} from '../query/useEnvironment';
import {useJobsStore, capLogLines} from '../stores/jobsStore';
import {usePipelineFormStore} from '../stores/pipelineFormStore';
import {useRemoteStore} from '../stores/remoteStore';
import {useUiStore} from '../stores/uiStore';
import {buildRemotePayload} from '../api/runConfig';
import type {PipelineEvent} from '../types/backend';
import type {BatchImageItem} from '../lib/jobs';
import {DownloadOutputsDialog} from '../components/DownloadOutputsDialog';
import {ModalPortal} from '../components/ModalPortal';
import {OperatorConsoleLog} from '../components/OperatorConsoleLog';
import {ConfirmDialog} from '../components/ConfirmDialog';
import {LazyUploadProgress} from '../components/LazyUploadProgress';
import {
  LazyDownloadProgress,
  type LazyDownloadState,
  type SubjectDownloadEntry,
} from '../components/LazyDownloadProgress';
import type {DownloadStep} from '../components/DownloadOutputsDialog';
import {BackendClient, DEFAULT_BACKEND_URL} from '../api/client';

function selectedDialogPath(selected: unknown) {
  if (Array.isArray(selected)) return selected[0] || '';
  return (selected as string) || '';
}

const EVENT_PAGE_SIZE = 10_000;
const MAX_MODAL_METRICS_EVENTS = 10_000;

function canonicalJobId(id: string | null | undefined): string {
  if (!id) return '';
  return id.startsWith('remote_') ? id.slice(7) : id;
}

function matchesJobId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return canonicalJobId(a) === canonicalJobId(b);
}

export function BatchPieChart({
  success = 0,
  failed = 0,
  interrupted,
  stopped,
  running = 0,
  pending = 0,
  total = 0,
  size = 80,
}: {
  success?: number;
  failed?: number;
  interrupted?: number;
  stopped?: number;
  running?: number;
  pending?: number;
  total?: number;
  size?: number;
}) {
  const [hovered, setHovered] = useState<{label: string; color: string} | null>(null);
  const radius = 44;
  const center = 50;
  const chartStyle = {width: `${size}px`, height: `${size}px`, minWidth: `${size}px`, minHeight: `${size}px`};
  const stoppedCount = (typeof stopped === 'number' ? stopped : interrupted) || 0;
  const countedNonPending = (success || 0) + (failed || 0) + stoppedCount + (running || 0);
  const sumCount = countedNonPending + (pending || 0);
  const safeTotal = total > 0 ? total : sumCount;
  const effectivePending = Math.max(0, safeTotal - countedNonPending);
  const finalPending = Math.max(pending || 0, effectivePending);

  const segments = [
    {count: success || 0, color: '#1f8a65', key: 'success', label: `Finished: ${success || 0}`}, // Semantic Success
    {count: failed || 0, color: '#cf2d56', key: 'failed', label: `Failed: ${failed || 0}`}, // Semantic Error
    {count: stoppedCount, color: '#f59e0b', key: 'interrupted', label: `Stopped: ${stoppedCount}`}, // Semantic Warn
    {count: running || 0, color: '#0077b6', key: 'running', label: `Running: ${running || 0}`}, // Primary
    {count: finalPending, color: '#cfcdc4', key: 'pending', label: `Pending: ${finalPending}`}, // Muted / Pending
  ].filter((s) => s.count > 0);

  if (safeTotal <= 0 || segments.length === 0) {
    return (
      <div className="relative flex items-center justify-center flex-none" style={chartStyle}>
        <svg viewBox="0 0 100 100" className="block flex-none" style={chartStyle}>
          <circle cx={center} cy={center} r={radius} fill="#e6e5e0" />
        </svg>
      </div>
    );
  }

  // If only 1 category exists and it fully accounts for the total, render a full solid circle
  const firstSegment = segments[0];
  const singleSeg = segments.length === 1 && firstSegment && firstSegment.count >= safeTotal ? firstSegment : undefined;
  if (singleSeg) {
    return (
      <div className="relative flex items-center justify-center flex-none" style={chartStyle}>
        {hovered && (
          <div className="pointer-events-none absolute -top-7 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded bg-cursor-ink px-2 py-0.75 text-2xs font-medium text-cursor-canvas shadow-md transition-opacity">
            <div className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full" style={{backgroundColor: hovered.color}} />
              <span>{hovered.label}</span>
            </div>
            <div className="absolute left-1/2 top-full -translate-x-1/2 border-4 border-transparent border-t-cursor-ink" />
          </div>
        )}
        <svg viewBox="0 0 100 100" className="block flex-none" style={chartStyle}>
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill={singleSeg.color}
            stroke="#ffffff"
            strokeWidth="1.5"
            className="cursor-pointer transition-opacity duration-200 hover:opacity-85"
            onMouseEnter={() => setHovered({label: singleSeg.label, color: singleSeg.color})}
            onMouseLeave={() => setHovered(null)}
          />
        </svg>
      </div>
    );
  }

  // Multiple segments: generate SVG pie slice paths
  let currentAngle = -Math.PI / 2; // Start from top (12 o'clock)
  const paths = segments.map((seg) => {
    const sliceAngle = (seg.count / safeTotal) * 2 * Math.PI;
    const startAngle = currentAngle;
    const endAngle = currentAngle + sliceAngle;
    currentAngle = endAngle;

    const x1 = center + radius * Math.cos(startAngle);
    const y1 = center + radius * Math.sin(startAngle);
    const x2 = center + radius * Math.cos(endAngle);
    const y2 = center + radius * Math.sin(endAngle);
    const largeArcFlag = sliceAngle > Math.PI ? 1 : 0;

    const d = `M ${center} ${center} L ${x1} ${y1} A ${radius} ${radius} 0 ${largeArcFlag} 1 ${x2} ${y2} Z`;

    return (
      <path
        key={seg.key}
        d={d}
        fill={seg.color}
        stroke="#ffffff"
        strokeWidth="1.5"
        className="cursor-pointer transition-opacity duration-200 hover:opacity-85"
        onMouseEnter={() => setHovered({label: seg.label, color: seg.color})}
        onMouseLeave={() => setHovered(null)}
      />
    );
  });

  return (
    <div className="relative flex items-center justify-center flex-none" style={chartStyle}>
      {hovered && (
        <div className="pointer-events-none absolute -top-7 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded bg-cursor-ink px-2 py-0.75 text-2xs font-medium text-cursor-canvas shadow-md transition-opacity">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full" style={{backgroundColor: hovered.color}} />
            <span>{hovered.label}</span>
          </div>
          <div className="absolute left-1/2 top-full -translate-x-1/2 border-4 border-transparent border-t-cursor-ink" />
        </div>
      )}
      <svg viewBox="0 0 100 100" className="block flex-none" style={chartStyle}>
        {paths}
      </svg>
    </div>
  );
}

function jobStatusLabel(state: unknown): string {
  const normalized = normalizeJobState(state);
  if (normalized === 'completed') return 'Finished';
  if (normalized === 'stopped') return 'Stopped';
  if (normalized === 'failed') return 'Failed';
  if (normalized === 'running') return 'Running';
  return 'Unknown';
}

function jobStatusBadgeClasses(state: unknown): string {
  const normalized = normalizeJobState(state);
  if (normalized === 'completed')
    return 'bg-cursor-semantic-success/10 text-cursor-semantic-success';
  if (normalized === 'stopped')
    return 'bg-cursor-semantic-warn/10 text-cursor-semantic-warn';
  if (normalized === 'failed')
    return 'bg-cursor-semantic-error/10 text-cursor-semantic-error';
  if (normalized === 'running')
    return 'bg-cursor-primary/10 text-cursor-primary';
  return 'bg-cursor-surface-strong/70 text-cursor-body';
}

function formatClockTime(timestampSeconds: number | null | undefined): string {
  if (!timestampSeconds || timestampSeconds <= 0) return '—';
  const date = new Date(timestampSeconds * 1000);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString();
}

function formatRelativeTime(timestampSeconds: number): string {
  if (!timestampSeconds || timestampSeconds <= 0) return 'Not started';
  const nowSec = Math.floor(Date.now() / 1000);
  const diffSec = Math.max(0, nowSec - timestampSeconds);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} ${diffMin === 1 ? 'minute' : 'minutes'} ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} ${diffHours === 1 ? 'hour' : 'hours'} ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays} ${diffDays === 1 ? 'day' : 'days'} ago`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths} ${diffMonths === 1 ? 'month' : 'months'} ago`;
  const diffYears = Math.floor(diffDays / 365);
  return `${diffYears} ${diffYears === 1 ? 'year' : 'years'} ago`;
}

function jobBatchSummary(job: Record<string, unknown>): BatchSummary {
  const normState = normalizeJobState(job.state);
  const raw = job.batch_summary;
  let total = 0;
  let success = 0;
  let failed = 0;
  let running = 0;
  let pending = 0;
  let stopped = 0;

  if (raw && typeof raw === 'object') {
    const summary = raw as Partial<BatchSummary>;
    total = Number(summary.total || 0);
    success = Number(summary.success || 0);
    failed = Number(summary.failed || 0);
    running = Number(summary.running || 0);
    pending = Number(summary.pending || 0);
    stopped = Number(summary.stopped || summary.interrupted || 0);
  }

  // Fallback total if total <= 0
  if (total <= 0) {
    if (Array.isArray(job.input_files) && job.input_files.length > 0) {
      total = job.input_files.length;
    } else if (job.input_file) {
      total = 1;
    } else if (normState !== 'unknown') {
      total = 1;
    }
  }

  // Terminal state reconciliation
  if (normState === 'completed') {
    if (success === 0 && failed === 0 && stopped === 0) {
      success = total;
      running = 0;
      pending = 0;
    }
  } else if (normState === 'stopped') {
    if (stopped === 0 && success === 0 && failed === 0) {
      stopped = total;
      running = 0;
      pending = 0;
    } else {
      stopped = stopped + running + pending;
      running = 0;
      pending = 0;
    }
    if (stopped === 0 && failed > 0) {
      stopped = failed;
      failed = 0;
    } else if (stopped === 0 && success === total && total > 0) {
      stopped = total;
      success = 0;
    }
  } else if (normState === 'failed') {
    if (failed === 0 && success === 0 && stopped === 0) {
      failed = total;
      running = 0;
      pending = 0;
    }
  } else if (normState === 'running') {
    if (running === 0 && pending === 0 && success === 0) {
      running = total;
    }
  }

  const remaining = Math.max(0, total - success - failed - stopped - running);
  if (pending <= 0 && remaining > 0 && normState === 'running') {
    pending = remaining;
  }

  const completed = success + failed + stopped;
  return {
    total,
    success,
    failed,
    running,
    pending,
    stopped,
    interrupted: stopped,
    completedPercent: total > 0 ? Math.round((completed / total) * 100) : 0,
  };
}

function JobCard({
  job,
  onClick,
  onDelete,
  deleting,
  deleteBlocked = false,
  deleteBlockedReason,
}: {
  job: Record<string, unknown>;
  onClick: () => void;
  onDelete: () => void;
  deleting: boolean;
  deleteBlocked?: boolean;
  deleteBlockedReason?: string;
}) {
  const normState = normalizeJobState(job.state);
  const batchSummary = jobBatchSummary(job);
  const title = jobBasename(job.display_name || job.job_id);
  const startedAt = Number(job.started_at || job.created_at || 0);
  const startedStr =
    startedAt > 0
      ? new Date(startedAt * 1000).toLocaleString(undefined, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : 'Not started';

  const req = (job.run_request_summary as Record<string, unknown>) || {};
  const mode = String(req.pipeline_mode || job.pipeline_mode || 'Default');

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      className="group flex flex-col gap-2 rounded-lg border border-cursor-hairline bg-cursor-surface-card p-3 text-left hover:border-cursor-primary hover:bg-cursor-canvas-soft hover:shadow-xs cursor-pointer"
    >
      {/* Top Header Row: Full Job Name + Status Badges */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <strong
          className="min-w-0 flex-1 truncate text-sm font-semibold text-cursor-ink transition-colors group-hover:text-cursor-primary"
          title={title}
        >
          {title}
        </strong>
        <div className="flex shrink-0 items-center gap-1">
          <span
            className={`inline-flex items-center rounded px-2 py-0.5 text-2xs font-semibold uppercase tracking-[0.06em] ${jobStatusBadgeClasses(normState)}`}
          >
            {jobStatusLabel(normState)}
          </span>
        </div>
      </div>

      {/* Body: Left Pie Chart + Right Details (Preset, Started, Actions) */}
      <div className="relative flex items-center gap-3.5 border-t border-cursor-hairline-soft pt-2">
        <div className="flex items-center justify-center shrink-0" title="Batch summary">
          <BatchPieChart {...batchSummary} size={64} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 pr-8">
          <div className="flex items-center gap-1.5 text-xs text-cursor-body min-w-0" title={`Preset: ${mode}`}>
            <SlidersHorizontal className="h-3.5 w-3.5 text-cursor-muted shrink-0" />
            <span className="text-cursor-muted shrink-0 font-normal">Preset:</span>
            <span className="font-medium text-cursor-ink truncate">{mode}</span>
          </div>

          <div className="flex items-center gap-1.5 text-xs text-cursor-body min-w-0" title={`Started: ${startedStr}`}>
            <Clock className="h-3.5 w-3.5 text-cursor-muted shrink-0" />
            <span className="text-cursor-muted shrink-0 font-normal">Started:</span>
            <span className="font-medium text-cursor-ink truncate">{formatRelativeTime(startedAt)}</span>
          </div>
        </div>

        {/* Bottom Right Actions */}
        <div className="absolute right-0 bottom-0 flex items-center gap-1">
          <button
            type="button"
            aria-label={`Delete ${title}`}
            title={
              deleteBlocked && deleteBlockedReason
                ? deleteBlockedReason
                : normState === 'running'
                  ? 'Stop the job before deleting it'
                  : 'Delete job'
            }
            disabled={normState === 'running' || deleting || deleteBlocked}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
            className="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-cursor-muted transition-colors hover:bg-cursor-semantic-error/10 hover:text-cursor-semantic-error disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Plain italic "last updated" label with the exact date-time. */
function UpdatedAtLabel({timestamp, className = ''}: {timestamp: number | null; className?: string}) {
  if (!timestamp) return null;
  const exact = new Date(timestamp).toLocaleString(undefined, {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
  return (
    <span className={`text-xs italic font-normal text-cursor-muted whitespace-nowrap ${className}`}>
      Updated {exact}
    </span>
  );
}

function JobsListView({
  jobs,
  runtimeTarget,
  onSelectJob,
  onRefresh,
  isRefreshing,
  isInitialLoading,
  onDeleteJob,
  deletingJobId,
  serverActionsBlocked,
  localActionsBlocked,
  serverActionsBlockedReason,
  localActionsBlockedReason,
}: {
  jobs: Record<string, unknown>[];
  runtimeTarget?: string;
  onSelectJob: (jobId: string) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  isInitialLoading?: boolean;
  onDeleteJob: (job: Record<string, unknown>) => void;
  deletingJobId: string | null;
  serverActionsBlocked: boolean;
  localActionsBlocked: boolean;
  serverActionsBlockedReason: string;
  localActionsBlockedReason: string;
}) {
  // Hook first: there is an early return for the loading state below.
  const lastListRefreshAt = useJobsStore((s) => s.lastListRefreshAt);
  if (isInitialLoading || (isRefreshing && jobs.length === 0)) {
    return (
      <div className="h-full w-full overflow-y-auto p-4 flex flex-col gap-4 text-cursor-ink">
        <div className="flex items-center gap-2 text-sm text-cursor-muted">
          <Loader2 className="h-4 w-4 animate-spin text-cursor-muted" />
          <span>Loading...</span>
        </div>
      </div>
    );
  }

  const sortedJobs = sortJobsByStartedAtDesc(jobs);
  const localJobs = sortedJobs.filter((job) => String(job.target || 'Local') !== 'Server');
  const serverJobs = sortedJobs.filter((job) => String(job.target || 'Local') === 'Server');
  const isServerFirst = runtimeTarget === 'Server';

  const refreshButton = (
    <Button
      variant="outline"
      size="sm"
      onClick={onRefresh}
      disabled={isRefreshing}
      className="h-8 px-3 text-sm font-medium border-cursor-hairline bg-cursor-surface-card hover:bg-cursor-canvas-soft flex-none cursor-pointer"
    >
      {isRefreshing ? (
        <>
          <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> Refreshing...
        </>
      ) : (
        <>
          <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Refresh
        </>
      )}
    </Button>
  );

  const refreshCluster = (
    <div className="flex flex-none items-center gap-3">
      <UpdatedAtLabel timestamp={lastListRefreshAt} />
      {refreshButton}
    </div>
  );

  const localSection = (
    <section key="local-jobs">
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="flex items-center gap-1.5">
          <HardDrive className="h-4 w-4 text-cursor-primary" />
          <h2 className="text-base font-semibold text-cursor-ink">Local Jobs ({localJobs.length})</h2>
        </div>
        {!isServerFirst && refreshCluster}
      </div>

      {localJobs.length > 0 && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(22rem,1fr))]">
          {localJobs.map((j) => (
            <JobCard
              key={String(j.job_id || j.display_name)}
              job={j}
              onClick={() => onSelectJob(String(j.job_id))}
              onDelete={() => onDeleteJob(j)}
              deleting={deletingJobId === String(j.job_id)}
              deleteBlocked={localActionsBlocked}
              deleteBlockedReason={localActionsBlockedReason}
            />
          ))}
        </div>
      )}
    </section>
  );

  const serverSection = (
    <section key="server-jobs">
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="flex items-center gap-1.5">
          <Server className="h-4 w-4 text-cursor-primary" />
          <h2 className="text-base font-semibold text-cursor-ink">Server Jobs ({serverJobs.length})</h2>
        </div>
        {isServerFirst && refreshCluster}
      </div>

      {serverJobs.length > 0 && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(22rem,1fr))]">
          {serverJobs.map((j) => (
            <JobCard
              key={String(j.job_id || j.display_name)}
              job={j}
              onClick={() => onSelectJob(String(j.job_id))}
              onDelete={() => onDeleteJob(j)}
              deleting={deletingJobId === String(j.job_id)}
              deleteBlocked={serverActionsBlocked}
              deleteBlockedReason={serverActionsBlockedReason}
            />
          ))}
        </div>
      )}
    </section>
  );

  return (
    <div className="h-full w-full overflow-y-auto p-4 flex flex-col gap-4 text-cursor-ink">
      {isServerFirst ? (
        <>
          {serverSection}
          {localSection}
        </>
      ) : (
        <>
          {localSection}
          {serverSection}
        </>
      )}
    </div>
  );
}

export function JobsPage() {
  const latestJobs = useJobsStore((s) => s.latestJobs);
  const remoteConnected = useRemoteStore((s) => s.connected);
  const hasLoadedInitialJobs = useJobsStore((s) => s.hasLoadedInitialJobs);
  const setHasLoadedInitialJobs = useJobsStore((s) => s.setHasLoadedInitialJobs);

  const setLatestJobs = useJobsStore((s) => s.setLatestJobs);
  const lastDetailRefreshAt = useJobsStore((s) => s.lastDetailRefreshAt);
  const selectedJobId = useJobsStore((s) => s.selectedJobId);
  const setSelectedJobId = useJobsStore((s) => s.setSelectedJobId);
  // Select a primitive snapshot so derived-data memoization is insulated from
  // mutable records supplied by the external job store.
  const selectedJobSnapshot = useJobsStore((s) => {
    const selected = s.latestJobs.find((candidate) =>
      candidate && matchesJobId((candidate as {job_id?: string}).job_id, selectedJobId),
    );
    return JSON.stringify(selected ?? {});
  });
  const jobEvents = useJobsStore((s) => s.jobEvents);
  const setJobEvents = useJobsStore((s) => s.setJobEvents);
  const appendJobEvents = useJobsStore((s) => s.appendJobEvents);
  const setOutputText = useJobsStore((s) => s.setOutputText);
  const appendOutputText = useJobsStore((s) => s.appendOutputText);
  const outputText = useJobsStore((s) => s.outputText);
  const appendOutput = useJobsStore((s) => s.appendOutput);

  const [failureLogExpanded, setFailureLogExpanded] = useState<boolean>(true);
  const [isLoadingFailureLog, setIsLoadingFailureLog] = useState<boolean>(false);
  const [failureLogError, setFailureLogError] = useState<string | null>(null);
  const failureLogLoadedForRef = useRef<string | null>(null);
  const failureLogPreRef = useRef<HTMLPreElement | null>(null);

  const [isLoadingDetails, setIsLoadingDetails] = useState<boolean>(false);
  const [detailsNotice, setDetailsNotice] = useState<{type: 'error' | 'info'; message: string} | null>(null);
  const [subjectViewMode, setSubjectViewMode] = useState<'grid' | 'list'>('grid');
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const handleCopy = (key: string, text: string) => {
    if (!text) return;
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedField(key);
    setTimeout(() => setCopiedField(null), 2000);
  };

  // Subject panel search, filter & modal state
  const [subjectSearchQuery, setSubjectSearchQuery] = useState<string>('');
  const [subjectStatusFilter, setSubjectStatusFilter] = useState<
    'all' | 'success' | 'running' | 'stopped' | 'interrupted' | 'failed' | 'pending'
  >('all');
  const [activeModalSubjectFile, setActiveModalSubjectFile] = useState<string | null>(null);
  const [subjectSortMode, setSubjectSortMode] = useState<'start-time' | 'input-order'>('start-time');

  const activeModalSubjectFileRef = useRef<string | null>(null);
  const [modalMetricsEvents, setModalMetricsEvents] = useState<PipelineEvent[]>([]);
  const [isLoadingModalMetrics, setIsLoadingModalMetrics] = useState<boolean>(false);
  const [reducedBatchImages, setReducedBatchImages] = useState<BatchImageItem[]>([]);
  const modalMetricsOffsetRef = useRef<number>(0);
  const prevModalSubjectRef = useRef<string | null>(null);
  const activeModalSubjectIdRef = useRef<string | null>(null);

  useEffect(() => {
    activeModalSubjectFileRef.current = activeModalSubjectFile;
  }, [activeModalSubjectFile]);

  // Reset accumulated telemetry whenever the modal subject changes (including
  // close). Byte offsets are per-file; reusing a stale offset from another
  // subject/job seeks past EOF and returns empty metrics forever.
  useEffect(() => {
    if (prevModalSubjectRef.current !== activeModalSubjectFile) {
      prevModalSubjectRef.current = activeModalSubjectFile;
      activeModalSubjectFileRef.current = activeModalSubjectFile;
      setModalMetricsEvents([]);
      modalMetricsOffsetRef.current = 0;
      setIsLoadingModalMetrics(Boolean(activeModalSubjectFile));
    }
  }, [activeModalSubjectFile]);

  // Download dialog state
  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false);
  const [downloadLocalDir, setDownloadLocalDir] = useState('');
  const [downloadPhase, setDownloadPhase] = useState<'select' | 'running' | 'success' | 'failed'>('select');
  const [downloadSteps, setDownloadSteps] = useState<DownloadStep[]>([]);
  const [downloadCopiedFiles, setDownloadCopiedFiles] = useState<number | undefined>(undefined);
  const [downloadTotalFiles, setDownloadTotalFiles] = useState<number | undefined>(undefined);
  const [downloadSpeed, setDownloadSpeed] = useState<number | undefined>(undefined);
  const [downloadEta, setDownloadEta] = useState<number | undefined>(undefined);
  const [downloadCancelled, setDownloadCancelled] = useState(false);
  const [downloadFinalPath, setDownloadFinalPath] = useState<string | undefined>(undefined);
  const [downloadError, setDownloadError] = useState<string | undefined>(undefined);
  const [downloadRunning, setDownloadRunning] = useState(false);
  const [lazyDownloadActive, setLazyDownloadActive] = useState(false);
  const [lazyDownloadState, setLazyDownloadState] = useState<LazyDownloadState | null>(null);
  const [retryingDownloadSubject, setRetryingDownloadSubject] = useState<string | null>(null);

  const lazyDownloadBySubject = React.useMemo(() => {
    const map = new Map<string, SubjectDownloadEntry>();
    if (lazyDownloadState?.subjects) {
      for (const entry of lazyDownloadState.subjects) {
        map.set(entry.subject, entry);
      }
    }
    return map;
  }, [lazyDownloadState]);

  const handleRetryLazyDownload = useCallback(
    async (subjectId: string, jobId: string, remoteJobDir: string) => {
      if (!jobId && !remoteJobDir) return;
      setRetryingDownloadSubject(subjectId);
      try {
        const client = new BackendClient();
        const payload = buildRemotePayload(usePipelineFormStore.getState().formValues);
        await client.retryLazyDownload({
          ...payload,
          job_id: jobId,
          remote_job_dir: remoteJobDir,
          subject_id: subjectId,
        });
      } catch {
        // poll will reflect current status
      } finally {
        setRetryingDownloadSubject(null);
      }
    },
    [],
  );
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadPayloadRef = useRef<Record<string, unknown> | null>(null);
  // Sliding-window samples for files/sec + ETA (client-side; the stream only
  // carries file counts, no bytes/timestamps).
  const downloadSamplesRef = useRef<Array<{t: number; c: number}>>([]);
  const downloadTotalRef = useRef<number | undefined>(undefined);
  const [deletingJobId, setDeletingJobId] = useState<string | null>(null);
  const [jobToDelete, setJobToDelete] = useState<Record<string, unknown> | null>(null);
  const [stoppingJob, setStoppingJob] = useState(false);
  const [showStopConfirm, setShowStopConfirm] = useState(false);

  const reqSeqRef = useRef<number>(0);
  const hasInitialRefreshed = useRef<boolean>(false);
  const prevSelectedJobIdRef = useRef<string | null | undefined>(undefined);
  const eventsOffsetRef = useRef<number>(0);
  const logOffsetRef = useRef<number>(0);
  const [lastSyncedAt, setLastSyncedAt] = useState(() => Date.now());
  const currentJobIdRef = useRef<string | null>(null);
  const detailsAbortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
    },
    [],
  );

  const closeSubjectModal = useCallback(() => {
    // Legacy jobs can have very large telemetry files. Abort detail reads as
    // soon as the subject view is no longer visible.
    reqSeqRef.current += 1;
    detailsAbortRef.current?.abort();
    detailsAbortRef.current = null;
    activeModalSubjectFileRef.current = null;
    prevModalSubjectRef.current = null;
    modalMetricsOffsetRef.current = 0;
    setModalMetricsEvents([]);
    setActiveModalSubjectFile(null);
    setIsLoadingModalMetrics(false);
  }, []);

  const formValues = usePipelineFormStore((s) => s.formValues);
  const sshStatus = useRemoteStore((s) => s.sshStatus);
  const backendStatus = useRemoteStore((s) => s.backendStatus);

  // Channel health (see lib/connection.ts):
  // - backendDown: HTTP link UI -> local backend is down. Everything remote or
  //   local that needs the backend is blocked, auto-polling pauses.
  // - sshDown: backend is alive but the SSH leg backend -> server just failed.
  //   Only Server jobs are stale/blocked; Local jobs keep working.
  // The global status line above the footer (all pages) appears on the first
  // failure. Recovery is always manual (Retry).
  const backendDown = backendStatus === 'down';
  const sshDown = sshStatus === 'disconnected';
  const serverActionsBlocked = backendDown || sshDown;
  const localActionsBlocked = backendDown;
  const serverActionsBlockedReason = backendDown
    ? 'Unavailable: the local backend is unreachable. Retry once it is running again.'
    : 'Unavailable: the SSH connection to the server is down. Reconnect from Pipeline Configuration.';
  const localActionsBlockedReason =
    'Unavailable: the local backend is unreachable. Retry once it is running again.';

  const busy = useUiStore((s) => s.busy);
  const setBusyKey = useUiStore((s) => s.setBusyKey);

  const {data: metadata} = useMetadata();

  const print = useCallback((label: string, payload: unknown) => {
    appendOutput(`${label}\n${JSON.stringify(payload, null, 2)}\n\n`);
  }, [appendOutput]);

  const listLocalJobsMutation = useListLocalJobsMutation();
  const readEventsMutation = useReadLocalEventsMutation();
  const readLocalMetricsMutation = useReadLocalMetricsMutation();
  const readLogMutation = useReadLocalLogMutation();
  const listRemoteJobsMutation = useListRemoteJobsMutation();
  const readRemoteEventsMutation = useReadRemoteEventsMutation();
  const readRemoteMetricsMutation = useReadRemoteMetricsMutation();
  const readRemoteLogMutation = useReadRemoteLogMutation();

  // useMutation() returns a NEW result object identity on every render
  // (`{...result, mutate, mutateAsync}`). Depending on the whole objects in
  // useCallback/useEffect dep arrays recreates the callbacks every render and
  // re-fires the detail-fetch effects in a loop. Only `mutateAsync` is
  // referentially stable, so depend on these instead.
  const listLocalJobsAsync = listLocalJobsMutation.mutateAsync;
  const readEventsAsync = readEventsMutation.mutateAsync;
  const readLocalMetricsAsync = readLocalMetricsMutation.mutateAsync;
  const readLogAsync = readLogMutation.mutateAsync;
  const listRemoteJobsAsync = listRemoteJobsMutation.mutateAsync;
  const readRemoteEventsAsync = readRemoteEventsMutation.mutateAsync;
  const readRemoteMetricsAsync = readRemoteMetricsMutation.mutateAsync;
  const readRemoteLogAsync = readRemoteLogMutation.mutateAsync;

  const {jobId: urlJobId} = useParams<{jobId?: string}>();

  const navigate = useNavigate();

  const loadJobDetails = useCallback(
    async (
      jobId: string | null,
      targetJob?: Record<string, unknown> | null,
      options: {resetUi?: boolean; fetchLog?: boolean; force?: boolean; trackHealth?: boolean} = {},
    ) => {
      const seq = ++reqSeqRef.current;
      if (!jobId) {
        detailsAbortRef.current?.abort();
        detailsAbortRef.current = null;
        activeModalSubjectFileRef.current = null;
            currentJobIdRef.current = null;
        eventsOffsetRef.current = 0;
        logOffsetRef.current = 0;
        if (seq === reqSeqRef.current) {
          setJobEvents([]);
          setReducedBatchImages([]);
          setOutputText('Log stream is idle.');
          setDetailsNotice(null);
          setActiveModalSubjectFile(null);
          setIsLoadingDetails(false);
          setIsLoadingModalMetrics(false);
        }
        return;
      }

      const isJobChanged = !matchesJobId(currentJobIdRef.current, jobId);
      currentJobIdRef.current = canonicalJobId(jobId);

      const currentEvents = useJobsStore.getState().jobEvents || [];
      const isInitial =
        options.resetUi === true ||
        isJobChanged ||
        (eventsOffsetRef.current === 0 && currentEvents.length === 0);

      if (isInitial) {
        // A new job must not inherit a modal subject or its telemetry query.
        activeModalSubjectFileRef.current = null;
        eventsOffsetRef.current = 0;
        logOffsetRef.current = 0;
        setIsLoadingDetails(true);
        setJobEvents([]);
        setReducedBatchImages([]);
        setOutputText('');
        setDetailsNotice(null);
        setActiveModalSubjectFile(null);
      }

      if (!targetJob) {
        const jobs = (useJobsStore.getState().latestJobs || []) as Record<string, unknown>[];
        targetJob = (jobs.find((j) => j && matchesJobId((j as {job_id?: string}).job_id, jobId)) as Record<string, unknown> | undefined) || null;
      }

      const isRemote =
        String(targetJob?.target || '').toLowerCase() === 'server' ||
        (!targetJob && (useRemoteStore.getState().connected || formValues.runtimeTarget === 'Server'));

      // Fail fast while a channel is down: don't hang the detail view on a
      // request that is known to fail. Manual retries pass `force: true`.
      if (!options.force) {
        const health = useRemoteStore.getState();
        if (health.backendStatus === 'down') {
          if (seq === reqSeqRef.current) {
            if (isInitial) {
              setJobEvents([]);
              setOutputText('');
            }
            setDetailsNotice({
              type: 'error',
              message: 'Cannot load job details: the local backend is unreachable. Retry once it is running again.',
            });
            setIsLoadingDetails(false);
            setIsLoadingModalMetrics(false);
          }
          return;
        }
        if (isRemote && health.sshStatus === 'disconnected') {
          if (seq === reqSeqRef.current) {
            if (isInitial) {
              setJobEvents([]);
              setOutputText('');
            }
            setDetailsNotice({
              type: 'error',
              message:
                'Cannot load server job details: the SSH connection is down. Reconnect from Pipeline Configuration, then retry.',
            });
            setIsLoadingDetails(false);
            setIsLoadingModalMetrics(false);
          }
          return;
        }
      }

      const eventOffset = isInitial ? 0 : eventsOffsetRef.current;
      const logOffset = isInitial ? 0 : logOffsetRef.current;
      const shouldFetchLog = Boolean(
        options.fetchLog,
      );
      const shouldFetchMetrics = Boolean(activeModalSubjectFileRef.current);
      if (shouldFetchMetrics) {
        setIsLoadingModalMetrics(true);
      }
      const controller = new AbortController();
      detailsAbortRef.current?.abort();
      detailsAbortRef.current = controller;

      type EventsResult = {ok?: boolean; aborted?: boolean; error?: string; events?: PipelineEvent[]; next_offset?: number; events_file_found?: boolean};
      type LogResult = {ok?: boolean; text?: string; next_offset?: number};
      let newEvents: PipelineEvent[] = [];
      let newLogText = '';
      let notice: {type: 'error' | 'info'; message: string} | null = null;
      let evRes: EventsResult | null = null;

      try {
        if (isRemote) {
          const remotePayload = buildRemotePayload(formValues);
          const remoteJobDir = String(targetJob?.remote_job_dir || targetJob?.job_dir || jobId);
          const inferredWorkspace = remoteJobDir.startsWith('/') ? remoteJobDir.replace(/\/[^/]+$/, '') : '';
          const jobWorkspace = String(targetJob?.remote_workspace || inferredWorkspace || '');
          if (jobWorkspace) remotePayload.workspace = jobWorkspace;
          const eventFetch = readRemoteEventsAsync({
              ...remotePayload,
              remote_job_dir: remoteJobDir,
              job_id: jobId,
              offset: eventOffset,
              limit: EVENT_PAGE_SIZE,
              signal: controller.signal,
              timeoutMs: REMOTE_DETAIL_TIMEOUT_MS,
            })
            .catch((err: unknown) =>
              // Only the detail controller aborting means the user moved on
              // (navigation/modal close). Internal request timeouts abort a
              // different controller and must still count as failures.
              isAbortError(err) && controller.signal.aborted
                ? ({ok: false, aborted: true, events: []}) as EventsResult
                : ({ok: false, error: (err as Error).message, events: []}) as EventsResult,
            );
          const logFetch = shouldFetchLog
            ? (readRemoteLogAsync({
                  ...remotePayload,
                  remote_job_dir: remoteJobDir,
                  job_id: jobId,
                  offset: logOffset,
                  signal: controller.signal,
                  timeoutMs: REMOTE_DETAIL_TIMEOUT_MS,
                })
                .catch(() => ({text: ''})) as Promise<LogResult>)
            : Promise.resolve({text: '', next_offset: logOffset} as LogResult);
          const metricsFetch = shouldFetchMetrics
            ? (readRemoteMetricsAsync({
                  ...remotePayload,
                  remote_job_dir: remoteJobDir,
                  job_id: jobId,
                  offset: modalMetricsOffsetRef.current,
                  limit: 5000,
                  input_file: activeModalSubjectFileRef.current || '',
                  ...(activeModalSubjectIdRef.current ? { subject_id: activeModalSubjectIdRef.current } : {}),
                  signal: controller.signal,
                  timeoutMs: REMOTE_DETAIL_TIMEOUT_MS,
                })
                .catch(() => ({events: []})) as Promise<EventsResult>)
            : Promise.resolve({events: [], next_offset: modalMetricsOffsetRef.current} as EventsResult);
          const [eventsResult, logResult, metricsResult] = await Promise.all([eventFetch, logFetch, metricsFetch]);
          evRes = eventsResult as EventsResult;
          const metRes = metricsResult as EventsResult;
          newEvents = Array.isArray(evRes?.events) ? (evRes.events as PipelineEvent[]) : [];
          newLogText = logResult?.text || '';
          const newMetrics = Array.isArray(metRes?.events) ? (metRes.events as PipelineEvent[]) : [];
          if (newMetrics.length > 0) {
            setModalMetricsEvents((prev) => appendModalMetricsEvents(prev, newMetrics, MAX_MODAL_METRICS_EVENTS));
          }
          if (typeof metRes?.next_offset === 'number' && metRes.next_offset > 0) {
            modalMetricsOffsetRef.current = metRes.next_offset;
          }
          if (typeof evRes?.next_offset === 'number' && evRes.next_offset > 0) {
            eventsOffsetRef.current = evRes.next_offset;
          }
          if (typeof logResult?.next_offset === 'number' && logResult.next_offset > 0) {
            logOffsetRef.current = logResult.next_offset;
          }
          if (evRes?.ok === false && evRes?.error) {
            // Connection breakdowns stay silent here: the global status line
            // above the footer already warns, and stale data stays on screen.
            // Only app-level errors (unknown job, ...) get an inline notice.
            notice =
              isSshConnectionMessage(evRes.error) || isBackendUnreachableMessage(evRes.error)
                ? null
                : {type: 'error', message: evRes.error};
          } else if (isInitial && newEvents.length === 0 && evRes?.events_file_found === false) {
            notice = {type: 'info', message: 'No metric data recorded for this job (events.jsonl not found on the server).'};
          }
        } else {
          const eventFetch = readEventsAsync({jobId, offset: eventOffset, limit: EVENT_PAGE_SIZE, signal: controller.signal})
            .catch((err: unknown) =>
              isAbortError(err) && controller.signal.aborted
                ? ({ok: false, aborted: true, events: []}) as EventsResult
                : ({ok: false, error: (err as Error).message, events: []}) as EventsResult,
            );
          const logFetch = shouldFetchLog
            ? (readLogAsync({jobId, offset: logOffset, maxBytes: 65536, signal: controller.signal})
                .catch(() => ({text: ''})) as Promise<LogResult>)
            : Promise.resolve({text: '', next_offset: logOffset} as LogResult);
          const metricsFetch = shouldFetchMetrics
            ? (readLocalMetricsAsync({
                  jobId,
                  offset: modalMetricsOffsetRef.current,
                  limit: 5000,
                  inputFile: activeModalSubjectFileRef.current || '',
                  ...(activeModalSubjectIdRef.current ? { subjectId: activeModalSubjectIdRef.current } : {}),
                  signal: controller.signal,
                })
                .catch(() => ({events: []})) as Promise<EventsResult>)
            : Promise.resolve({events: [], next_offset: modalMetricsOffsetRef.current} as EventsResult);
          const [eventsResult, logResult, metricsResult] = await Promise.all([eventFetch, logFetch, metricsFetch]);
          evRes = eventsResult as EventsResult;
          const metRes = metricsResult as EventsResult;
          newEvents = Array.isArray(evRes?.events) ? (evRes.events as PipelineEvent[]) : [];
          newLogText = logResult?.text || '';
          const newMetrics = Array.isArray(metRes?.events) ? (metRes.events as PipelineEvent[]) : [];
          if (newMetrics.length > 0) {
            setModalMetricsEvents((prev) => appendModalMetricsEvents(prev, newMetrics, MAX_MODAL_METRICS_EVENTS));
          }
          if (typeof metRes?.next_offset === 'number' && metRes.next_offset > 0) {
            modalMetricsOffsetRef.current = metRes.next_offset;
          }
          if (typeof evRes?.next_offset === 'number' && evRes.next_offset > 0) {
            eventsOffsetRef.current = evRes.next_offset;
          }
          if (typeof logResult?.next_offset === 'number' && logResult.next_offset > 0) {
            logOffsetRef.current = logResult.next_offset;
          }
          if (evRes?.ok === false && evRes?.error) {
            notice =
              isBackendUnreachableMessage(evRes.error)
                ? null
                : {type: 'error', message: evRes.error};
          } else if (isInitial && newEvents.length === 0 && evRes?.events_file_found === false) {
            notice = {type: 'info', message: 'No metric data recorded for this job (events.jsonl not found).'};
          }
        }
        if (seq !== reqSeqRef.current) return;
        // Feed channel health from the main events fetch so a terminal detail
        // view (whose list auto-poll is paused) still goes stale when its
        // channel drops. Aborts, superseded requests, and app-level errors
        // (unknown job, ...) never touch the counters. refreshJobs passes
        // trackHealth: false for its internal reload to avoid counting one
        // round twice (list + detail).
        if (options.trackHealth !== false && !controller.signal.aborted) {
          const conn = useRemoteStore.getState();
          if (isRemote && conn.connected) {
            if (evRes?.ok === true) conn.reportSshSuccess();
            else if (evRes?.aborted !== true && evRes?.error && isSshConnectionMessage(evRes.error)) {
              conn.reportSshFailure(evRes.error);
            }
          } else if (!isRemote) {
            if (evRes?.ok === true) conn.reportBackendSuccess();
            else if (evRes?.aborted !== true && evRes?.error && isBackendUnreachableMessage(evRes.error)) {
              conn.reportBackendFailure(evRes.error);
            }
          }
        }
      } finally {
        if (detailsAbortRef.current === controller) detailsAbortRef.current = null;
        if (seq === reqSeqRef.current) {
          setLastSyncedAt(Date.now());
          if (evRes && evRes.ok !== false && evRes.aborted !== true && !controller.signal.aborted) {
            useJobsStore.getState().setLastDetailRefreshAt(Date.now());
          }
          if (isInitial) {
            setJobEvents(newEvents);
            setReducedBatchImages(deriveBatchImages(newEvents, targetJob || {}));
            setOutputText(newLogText ? capLogLines(newLogText) : '');
          } else {
            if (newEvents.length > 0) {
              appendJobEvents(newEvents);
            }
            setReducedBatchImages((previous) => {
              const targetFiles = Array.isArray(targetJob?.input_files)
                ? (targetJob.input_files as unknown[]).map(String)
                : [];
              const hasStaleLocalPaths =
                isRemote &&
                targetFiles.length > 0 &&
                targetFiles.every((f) => f.startsWith('/')) &&
                previous.some((img) => !img.input_file.startsWith('/'));
              if (hasStaleLocalPaths) {
                const allEvents = [...useJobsStore.getState().jobEvents];
                return deriveBatchImages(allEvents, targetJob || {});
              }
              return newEvents.length > 0 ? reduceBatchImages(previous, newEvents, targetJob || {}) : previous;
            });
            if (newLogText) {
              appendOutputText(newLogText);
            }
          }
          setDetailsNotice(notice);
        }
        setIsLoadingDetails((prev) => (seq === reqSeqRef.current ? false : prev));
        setIsLoadingModalMetrics((prev) => (seq === reqSeqRef.current ? false : prev));
      }
    },
    [
      appendJobEvents,
      appendOutputText,
      formValues,
      readEventsAsync,
      readLocalMetricsAsync,
      readLogAsync,
      readRemoteEventsAsync,
      readRemoteMetricsAsync,
      readRemoteLogAsync,
      setJobEvents,
      setOutputText,
    ],
  );

  // Idempotency key for the modal fetch below. Even with stable callback
  // identities, any unrelated rerender must not restart the telemetry
  // download for the already-open subject.
  const modalFetchKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (activeModalSubjectFile && (selectedJobId || urlJobId)) {
      const jId = selectedJobId || urlJobId || null;
      const fetchKey = `${jId}::${activeModalSubjectFile}`;
      if (modalFetchKeyRef.current === fetchKey) return;
      modalFetchKeyRef.current = fetchKey;
      void loadJobDetails(jId, null, {resetUi: false});
    } else {
      modalFetchKeyRef.current = null;
    }
  }, [activeModalSubjectFile, selectedJobId, urlJobId, loadJobDetails]);

  // Refresh both channels and track their health independently.
  // - Backend channel: proven alive by a local-jobs request that gets a
  //   usable HTTP response. Only transport-level throws count as failures;
  //   an `{ok: false}` payload means the backend answered, so the channel
  //   itself is fine (and the last good list is kept, not wiped).
  // - SSH channel: counted only while the user is connected. Any throw
  //   counts (local already proved the backend is up in this round), plus
  //   `{ok: false}` payloads with connection-like errors (backend-reported
  //   "SSH ..." failures). Other app errors leave the counters alone.
  // While a leg is down it is skipped unless this is a manual retry
  // (`force: true`). Failed/skipped legs keep their previous jobs so the
  // status line describes genuinely stale data instead of an emptied list.
  // The warning appears on the first consecutive failure (MAX = 1).
  // Manual retries get an immediate toast so the user is never left staring
  // at a spinner; automatic polling stays silent.
  const refreshJobs = useCallback(
    async (options: {force?: boolean} = {}) => {
      const force = options.force === true;
      const health = () => useRemoteStore.getState();
      setBusyKey('refreshJobs', true);
      let freshLocalJobs: Record<string, unknown>[] | null = null;
      let freshRemoteJobs: Record<string, unknown>[] | null = null;
      try {
        const prevJobs = (useJobsStore.getState().latestJobs || []) as Record<string, unknown>[];
        const prevLocalJobs = prevJobs.filter((j) => String(j?.target || 'Local') !== 'Server');
        const prevServerJobs = prevJobs.filter((j) => String(j?.target || 'Local') === 'Server');

        let backendOkThisRound = health().backendStatus !== 'down' || force;
        try {
          const localRes = await listLocalJobsAsync();
          if (localRes && localRes.ok === false) {
            print('Refresh local jobs failed', {error: localRes.error || 'Unknown error'});
          } else {
            const rawJobs = Array.isArray(localRes?.jobs) ? (localRes.jobs as unknown[]) : [];
            freshLocalJobs = rawJobs.map((j) => normalizeJob(j as Record<string, unknown>, 'Local'));
          }
          health().reportBackendSuccess();
          backendOkThisRound = true;
        } catch (err: unknown) {
          const message = (err as Error)?.message || 'Backend request failed.';
          print('Refresh jobs failed', {error: message});
          if (isBackendUnreachableMessage(message)) {
            health().reportBackendFailure(message);
            backendOkThisRound = false;
            if (force) {
              toast.error('Cannot reach the local backend.');
            }
          } else {
            // The backend answered but the payload was unusable: the channel
            // itself is alive, so don't trip the offline warning.
            health().reportBackendSuccess();
            backendOkThisRound = true;
          }
        }

        const {connected, sshStatus: currentSsh} = health();
        if (connected && backendOkThisRound && (currentSsh !== 'disconnected' || force)) {
          try {
            const remoteRes = await listRemoteJobsAsync({
              ...buildRemotePayload(formValues),
              timeoutMs: REMOTE_JOBS_TIMEOUT_MS,
            });
            if (remoteRes.ok === false) {
              const message = remoteRes.error || 'Server jobs request failed.';
              print('Refresh server jobs failed', {error: message});
              if (isSshConnectionMessage(message)) {
                health().reportSshFailure(message);
                if (force) {
                  toast.error('Cannot reach the server.');
                }
              }
            } else {
              freshRemoteJobs = (Array.isArray(remoteRes.jobs) ? remoteRes.jobs : []).map((j) =>
                normalizeJob(j as Record<string, unknown>, 'Server'),
              );
              health().reportSshSuccess();
            }
          } catch (err: unknown) {
            const message = (err as Error)?.message || 'Server jobs request failed.';
            health().reportSshFailure(message);
            print('Refresh server jobs failed', {error: message});
            if (force) {
              toast.error('Cannot reach the server.');
            }
          }
        }
        const jobs = sortJobsByStartedAtDesc([
          ...((freshLocalJobs ?? prevLocalJobs) as Record<string, unknown>[]),
          ...((freshRemoteJobs ?? prevServerJobs) as Record<string, unknown>[]),
        ] as Record<string, unknown>[]);
        setLatestJobs(jobs as Record<string, unknown>[]);

        if (urlJobId || selectedJobId) {
          const targetId = urlJobId || selectedJobId;
          const currentJob = jobs.find((j) => matchesJobId((j as {job_id?: string}).job_id, targetId));
          if (currentJob) {
            const st = health();
            const targetIsServer =
              String((currentJob as {target?: unknown}).target || 'Local') === 'Server';
            const channelDown =
              st.backendStatus === 'down' || (targetIsServer && st.sshStatus === 'disconnected');
            if (!channelDown) {
              // trackHealth: false — the list leg already counted this round.
              await loadJobDetails(targetId, currentJob as Record<string, unknown>, {
                force,
                trackHealth: false,
              });
            } else if (!force) {
              // Fail-fast path only: surfaces the stale-data notice without
              // hanging on a request that is known to fail.
              await loadJobDetails(targetId, currentJob as Record<string, unknown>);
            }
            // Manual retry while still down: skip the detail fetch entirely.
            // The banner + toast already explain; stale data stays on screen.
          }
        }
      } catch (err: unknown) {
        print('Refresh jobs failed', {error: (err as Error).message});
      } finally {
        // "Last updated" only moves when at least one leg actually returned
        // fresh data; failed rounds keep the previous timestamp.
        if (freshLocalJobs || freshRemoteJobs) {
          useJobsStore.getState().setLastListRefreshAt(Date.now());
        }
        setHasLoadedInitialJobs(true);
        setBusyKey('refreshJobs', false);
      }
    },
    [
      formValues,
      listLocalJobsAsync,
      listRemoteJobsAsync,
      loadJobDetails,
      selectedJobId,
      setBusyKey,
      setHasLoadedInitialJobs,
      setLatestJobs,
      urlJobId,
      print,
    ],
  );

  const isServerTarget = (targetJob: Record<string, unknown>) =>
    String(targetJob?.target || 'Local') === 'Server';

  const actionBlockedReason = (serverJob: boolean): string | null => {
    const st = useRemoteStore.getState();
    if (st.backendStatus === 'down') return localActionsBlockedReason;
    if (serverJob && st.sshStatus === 'disconnected') return serverActionsBlockedReason;
    return null;
  };

  const handleDeleteJob = (targetJob: Record<string, unknown>) => {
    const jobId = String(targetJob.job_id || '');
    if (!jobId || normalizeJobState(targetJob.state) === 'running') return;
    const blocked = actionBlockedReason(isServerTarget(targetJob));
    if (blocked) {
      toast.error(blocked);
      return;
    }
    setJobToDelete(targetJob);
  };

  const handleConfirmDeleteJob = async () => {
    if (!jobToDelete) return;
    const jobId = String(jobToDelete.job_id || '');
    if (!jobId) return;
    const blocked = actionBlockedReason(isServerTarget(jobToDelete));
    if (blocked) {
      print('Delete job blocked', {error: blocked});
      toast.error(blocked);
      setJobToDelete(null);
      return;
    }

    setDeletingJobId(jobId);
    try {
      const client = new BackendClient(DEFAULT_BACKEND_URL);
      const result =
        String(jobToDelete.target || 'Local') === 'Server'
          ? await client.deleteRemoteJob({
              ...buildRemotePayload(formValues),
              job_id: jobId,
              remote_job_dir: String(jobToDelete.remote_job_dir || jobToDelete.job_dir || ''),
            })
          : await client.deleteLocalJob(jobId);
      if (!result.ok) {
        print('Delete job failed', {error: result.error || 'Unknown error'});
        return;
      }
      setJobToDelete(null);
      if (matchesJobId(selectedJobId, jobId)) {
        setSelectedJobId(null);
        navigate('/jobs');
      }
      await refreshJobs();
    } catch (err: unknown) {
      print('Delete job failed', {error: (err as Error).message});
    } finally {
      setDeletingJobId(null);
    }
  };

  const handleStopJob = () => {
    if (!job || normState !== 'running' || isTerminal || stoppingJob) return;
    const blocked = actionBlockedReason(isServerJob);
    if (blocked) {
      toast.error(blocked);
      return;
    }
    setShowStopConfirm(true);
  };

  const handleConfirmStopJob = async () => {
    if (!job || normState !== 'running' || isTerminal || stoppingJob) return;
    const blocked = actionBlockedReason(isServerJob);
    if (blocked) {
      print('Stop job blocked', {error: blocked});
      toast.error(blocked);
      setShowStopConfirm(false);
      return;
    }
    setStoppingJob(true);
    try {
      const client = new BackendClient(DEFAULT_BACKEND_URL);
      const result = isServerJob
        ? await client.stopRemoteJob({
            ...buildRemotePayload(formValues),
            job_id: String(job.job_id || ''),
            remote_job_dir: String(job.remote_job_dir || job.job_dir || ''),
          })
        : await client.stopLocalJob(String(job.job_id || ''));
      if (!result.ok) {
        print('Stop job failed', {error: result.error || 'Unknown error'});
        return;
      }
      setShowStopConfirm(false);
      await refreshJobs();
    } catch (err: unknown) {
      print('Stop job failed', {error: (err as Error).message});
    } finally {
      setStoppingJob(false);
    }
  };

  // Sync URL jobId with selectedJobId
  useEffect(() => {
    if (urlJobId) {
      if (!matchesJobId(urlJobId, selectedJobId)) {
        setSelectedJobId(urlJobId);
      }
    } else {
      if (selectedJobId) {
        setSelectedJobId(null);
      }
    }
  }, [urlJobId, selectedJobId, setSelectedJobId]);

  const onSelectedJobIdChange = React.useEffectEvent((nextJobId: string | null) => {
    if (nextJobId) {
      // A new job must not inherit the previous job's "last updated" label.
      useJobsStore.getState().setLastDetailRefreshAt(null);
      const jobs = (useJobsStore.getState().latestJobs || []) as Record<string, unknown>[];
      const jobObj = jobs.find((j) => j && matchesJobId((j as {job_id?: string}).job_id, nextJobId)) as
        Record<string, unknown> | undefined;
      queueMicrotask(() => {
        void loadJobDetails(nextJobId, jobObj, {resetUi: true});
      });
    } else {
      queueMicrotask(() => {
        setJobEvents([]);
        setReducedBatchImages([]);
        setOutputText('Log stream is idle.');
        closeSubjectModal();
        setIsLoadingDetails(false);
      });
    }
  });

  // Load details ONLY when selectedJobId actually changes
  useEffect(() => {
    if (matchesJobId(prevSelectedJobIdRef.current, selectedJobId)) {
      return;
    }
    prevSelectedJobIdRef.current = selectedJobId;
    onSelectedJobIdChange(selectedJobId);
  }, [selectedJobId]);

  const onTriggerRefresh = React.useEffectEvent(() => {
    if (backendDown || useUiStore.getState().busy.refreshJobs) return;
    void refreshJobs();
  });

  // Always refresh jobs on mount (e.g. after switching back from Pipeline Configuration / SSH Reconnect)
  // and whenever SSH connection state or server workspace changes.
  useEffect(() => {
    hasInitialRefreshed.current = true;
    onTriggerRefresh();
  }, [remoteConnected, formValues.host, formValues.port, formValues.username, formValues.workspace]);

  // Keyboard Escape listener to close subject modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeSubjectModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeSubjectModal]);

  const jobsList = latestJobs;
  const jobSnapshot = selectedJobSnapshot;
  const job = jobSnapshot === '{}' ? null : (JSON.parse(jobSnapshot) as Record<string, unknown>);
  const reqSummary = (job?.run_request_summary as Record<string, unknown>) || {};
  const stateStr = (job?.state as string) || 'unknown';
  const normState = normalizeJobState(stateStr);
  const isServerJob = String(job?.target || 'Local') === 'Server';

  const safeEvents = jobEvents;
  const batchImages = React.useMemo(
    () => reduceBatchImages(reducedBatchImages, [], JSON.parse(jobSnapshot) as Record<string, unknown>),
    [reducedBatchImages, jobSnapshot],
  );
  const expectedJobTotal = React.useMemo(() => {
    const raw = job?.batch_summary as Record<string, unknown> | undefined;
    const summary = (job?.run_request_summary as Record<string, unknown>) || {};
    return Number(raw?.total || summary.batchImageCount || (Array.isArray(job?.input_files) ? job.input_files.length : 0));
  }, [job]);

  const batchSummary = React.useMemo(
    () => deriveBatchSummary(batchImages, expectedJobTotal),
    [batchImages, expectedJobTotal],
  );
  const displayMeta = React.useMemo(
    () => deriveJobDisplayMetadata(JSON.parse(jobSnapshot) as Record<string, unknown>, safeEvents, batchImages),
    [jobSnapshot, safeEvents, batchImages],
  );
  const isTerminal = ['completed', 'failed', 'stopped'].includes(displayMeta.status_reconciled);

  const fetchFailureLog = useCallback(
    async (targetId: string, targetJob: Record<string, unknown> | null) => {
      if (!targetId) return;
      const isRemote =
        String(targetJob?.target || '').toLowerCase() === 'server' || targetId.startsWith('remote_');
      setIsLoadingFailureLog(true);
      setFailureLogError(null);
      try {
        let text = '';
        if (isRemote) {
          const remotePayload = buildRemotePayload(formValues);
          const remoteJobDir = String(targetJob?.remote_job_dir || targetJob?.job_dir || targetId);
          const inferredWorkspace = remoteJobDir.startsWith('/') ? remoteJobDir.replace(/\/[^/]+$/, '') : '';
          const jobWorkspace = String(targetJob?.remote_workspace || inferredWorkspace || '');
          if (jobWorkspace) remotePayload.workspace = jobWorkspace;
          const res = await readRemoteLogAsync({
            ...remotePayload,
            remote_job_dir: remoteJobDir,
            job_id: targetId,
            offset: 0,
            max_bytes: 65536,
            tail: true,
            timeoutMs: REMOTE_DETAIL_TIMEOUT_MS,
          });
          if (res?.ok === false && res?.error) {
            setFailureLogError(res.error);
          }
          text = res?.text || '';
        } else {
          const res = await readLogAsync({
            jobId: targetId,
            offset: 0,
            maxBytes: 65536,
            tail: true,
          });
          if (res?.ok === false && res?.error) {
            setFailureLogError(res.error);
          }
          text = res?.text || '';
        }
        setOutputText(text ? capLogLines(text) : '');
      } catch (err: unknown) {
        setFailureLogError(err instanceof Error ? err.message : 'Failed to load failure log.');
      } finally {
        setIsLoadingFailureLog(false);
      }
    },
    [formValues, readLogAsync, readRemoteLogAsync, setOutputText],
  );

  useEffect(() => {
    failureLogLoadedForRef.current = null;
    setFailureLogError(null);
    setFailureLogExpanded(true);
  }, [selectedJobId]);

  useEffect(() => {
    if (
      selectedJobId &&
      displayMeta.status_reconciled === 'failed' &&
      failureLogLoadedForRef.current !== selectedJobId
    ) {
      failureLogLoadedForRef.current = selectedJobId;
      const parsedJob = JSON.parse(jobSnapshot) as Record<string, unknown>;
      void fetchFailureLog(selectedJobId, Object.keys(parsedJob).length > 0 ? parsedJob : null);
    }
  }, [selectedJobId, displayMeta.status_reconciled, jobSnapshot, fetchFailureLog]);

  useEffect(() => {
    if (failureLogExpanded && failureLogPreRef.current) {
      failureLogPreRef.current.scrollTop = failureLogPreRef.current.scrollHeight;
    }
  }, [outputText, failureLogExpanded]);

  const failedEventErrors = React.useMemo(() => {
    const seen = new Set<string>();
    const messages: string[] = [];
    for (const ev of safeEvents) {
      const isErr =
        ev.success === false ||
        String(ev.status || '').toLowerCase() === 'failed' ||
        String(ev.kind || '').toLowerCase() === 'error';
      if (!isErr) continue;
      const msg = String(ev.error || ev.message || '').trim();
      if (msg && !seen.has(msg)) {
        seen.add(msg);
        messages.push(msg);
      }
    }
    return messages;
  }, [safeEvents]);

  // Adaptive polling:
  // - If looking at a running job: poll every 10s with lightweight delta fetch
  // - If looking at a terminal job: do not poll (paused)
  // - If on jobs list: poll every 20s
  // - If the backend is down: pause entirely. The status-line Retry is the
  //   manual path (no auto-reconnect). SSH-down still polls Local jobs; the
  //   remote leg is skipped inside refreshJobs until a manual retry.
  // Ticks never overlap: a tick while a refresh is in flight is skipped.
  const onPollJobs = React.useEffectEvent(() => {
    if (useUiStore.getState().busy.refreshJobs) return;
    void refreshJobs();
  });

  useEffect(() => {
    if (backendDown) {
      return;
    }
    if (selectedJobId && isTerminal) {
      return;
    }
    const pollDelay = selectedJobId && normState === 'running' ? 10_000 : 20_000;
    const interval = setInterval(() => {
      onPollJobs();
    }, pollDelay);
    return () => clearInterval(interval);
  }, [selectedJobId, isTerminal, normState, backendDown]);

  const selectedTools = React.useMemo(() => {
    const snapshot = JSON.parse(jobSnapshot) as Record<string, unknown>;
    const summary = (snapshot.run_request_summary as Record<string, unknown>) || {};
    const fromJob = (summary.selected_tools as Record<string, string>) || {};
    const mode = String(summary.pipeline_mode || snapshot.pipeline_mode || '');
    const presets = (metadata?.presets || {}) as Record<string, {tools?: Record<string, string>}>;

    const presetMode = presets[mode]
      ? mode
      : (metadata?.pipeline_modes || []).find((m) => m.id === mode || m.aliases?.includes(mode))?.id || mode;
    const presetTools = presets[presetMode]?.tools || {};

    if (presetMode && presetMode !== 'Custom' && Object.keys(presetTools).length > 0) {
      return {...presetTools, ...fromJob};
    }

    return fromJob;
  }, [
    jobSnapshot,
    metadata?.pipeline_modes,
    metadata?.presets,
  ]);
  const stageOrder = metadata?.stage_order || DEFAULT_STAGE_ORDER;
  const stageLabels = React.useMemo(() => {
    const labels: Record<string, string> = {...DEFAULT_STAGE_LABELS};
    if (metadata?.stages && Array.isArray(metadata.stages)) {
      metadata.stages.forEach((s) => {
        if (s?.id && s?.label) {
          labels[s.id] = s.label;
        }
      });
    }
    return labels;
  }, [metadata]);

  const toolDisplayNames = React.useMemo(() => {
    const tools = (metadata?.tools || {}) as Record<string, {display_name?: string}>;
    return Object.fromEntries(Object.entries(tools).map(([key, tool]) => [key, tool.display_name || key]));
  }, [metadata?.tools]);



  const handleDownloadClick = () => {
    if (!job || !isTerminal) return;
    if (isServerJob) {
      const blocked = actionBlockedReason(true);
      if (blocked) {
        toast.error(blocked);
        return;
      }
      setDownloadDialogOpen(true);
      setDownloadPhase('select');
      setDownloadSteps([]);
      setDownloadCopiedFiles(undefined);
      setDownloadTotalFiles(undefined);
      setDownloadSpeed(undefined);
      setDownloadEta(undefined);
      setDownloadCancelled(false);
      setDownloadFinalPath(undefined);
      setDownloadError(undefined);
      setDownloadRunning(false);
    } else {
      const effDir = String(displayMeta.output_dir_str);
      const subDir = String(job?.download_subdir || '');
      const fullPath = subDir && subDir !== 'N/A' ? `${effDir}/${subDir}` : effDir;
      print('Download Outputs', {ok: true, output_path: fullPath, target: 'Local'});
    }
  };

  const handleBrowseDownloadDir = async () => {
    try {
      const {openLocalDialog} = await import('../lib/localBrowse');
      const selected = await openLocalDialog({
        directory: true,
        multiple: false,
        currentPath: downloadLocalDir,
      });
      const path = selectedDialogPath(selected);
      if (path) setDownloadLocalDir(path);
    } catch {
      // ignore picker errors
    }
  };

  const handleStartServerDownload = () => {
    const trimmedDir = downloadLocalDir.trim();
    if (!trimmedDir || !job) return;
    const blocked = actionBlockedReason(true);
    if (blocked) {
      setDownloadPhase('failed');
      setDownloadError(blocked);
      return;
    }

    const initialSteps: DownloadStep[] = [
      {id: 'connect', label: 'Connecting to server', status: 'pending'},
      {id: 'count', label: 'Counting remote files', status: 'pending'},
      {id: 'copy', label: 'Copying outputs', status: 'pending'},
    ];
    setDownloadSteps(initialSteps);
    setDownloadPhase('running');
    setDownloadCopiedFiles(undefined);
    setDownloadTotalFiles(undefined);
    setDownloadSpeed(undefined);
    setDownloadEta(undefined);
    setDownloadCancelled(false);
    downloadSamplesRef.current = [];
    downloadTotalRef.current = undefined;
    setDownloadTotalFiles(undefined);
    setDownloadFinalPath(undefined);
    setDownloadError(undefined);
    setDownloadRunning(true);

    const remotePayload = buildRemotePayload(formValues);
    const remoteJobDir = String(job?.remote_job_dir || job?.job_dir || '');
    const rawRemoteOutputDir = String(job?.effective_output_dir || job?.output_dir || '');
    const remoteOutputDir = rawRemoteOutputDir && rawRemoteOutputDir !== 'N/A' ? rawRemoteOutputDir : '';
    const jobId = String(job?.job_id || '');
    const payload = {
      ...remotePayload,
      job_id: jobId,
      remote_job_dir: remoteJobDir,
      remote_output_dir: remoteOutputDir,
      local_target_dir: trimmedDir,
      download_subdir: String(job?.download_subdir || ''),
    };
    downloadPayloadRef.current = payload;
    downloadAbortRef.current?.abort();
    const controller = new AbortController();
    downloadAbortRef.current = controller;

    const client = new BackendClient(DEFAULT_BACKEND_URL);
    client.startRemoteDownloadStream(
      payload,
      (event, data) => {
        if (controller.signal.aborted) return;
        if (event === 'step') {
          const stepId = data.step as string;
          const status = data.status as DownloadStep['status'];
          const rawDetail = (data.detail as string) || '';
          // Keep the full "remote → local" detail: the dialog splits it into
          // a file-name line and a destination line.
          const detail = rawDetail;
          setDownloadSteps((prev) => prev.map((s) => (s.id === stepId ? {...s, status, detail} : s)));
          if (data.total_files != null) {
            const total = data.total_files as number;
            downloadTotalRef.current = total;
            setDownloadTotalFiles(total);
          }
          if (stepId === 'copy' && status === 'running' && data.copied_files != null) {
            const copied = data.copied_files as number;
            setDownloadCopiedFiles(copied);
            // Sliding 5s window; publish speed/ETA only with >= 2s of samples
            // so the numbers don't jump on the first files.
            const now = Date.now();
            const samples = downloadSamplesRef.current;
            samples.push({t: now, c: copied});
            while (samples.length > 1 && now - (samples[0]?.t ?? now) > 5000) samples.shift();
            const first = samples[0];
            const dt = first != null ? (now - first.t) / 1000 : 0;
            const dc = first != null ? copied - first.c : 0;
            if (samples.length >= 2 && dt >= 2 && dc > 0) {
              const speed = dc / dt;
              setDownloadSpeed(speed);
              const total = downloadTotalRef.current;
              if (total != null && total > 0) setDownloadEta(Math.max(0, (total - copied) / speed));
            }
          } else {
            if (data.copied_files != null) setDownloadCopiedFiles(data.copied_files as number);
          }
        } else if (event === 'complete') {
          const ok = data.ok as boolean;
          if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
          setDownloadRunning(false);
          if (ok) {
            setDownloadPhase('success');
            setDownloadFinalPath(data.local_path as string);
            setDownloadCopiedFiles(data.copied_files as number);
            setDownloadTotalFiles(data.total_files as number);
          } else {
            setDownloadPhase('failed');
            const message = (data.error as string) || 'Download failed';
            setDownloadError(message);
            if (message.toLowerCase().includes('stopped by user')) setDownloadCancelled(true);
          }
        }
      },
      (error) => {
        if (controller.signal.aborted) return;
        if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
        setDownloadRunning(false);
        setDownloadPhase('failed');
        setDownloadError(error);
      },
      controller.signal,
    );
  };

  const handleStopServerDownload = useCallback(() => {
    const controller = downloadAbortRef.current;
    const payload = downloadPayloadRef.current;
    // Abort SSE first so late server events can't flip the dialog back to
    // success after the user already stopped.
    controller?.abort();
    downloadAbortRef.current = null;
    if (payload) {
      // Best effort: tell the backend to stop copying between files.
      const client = new BackendClient(DEFAULT_BACKEND_URL);
      void client.cancelRemoteDownload(payload);
    }
    setDownloadRunning(false);
    setDownloadSteps((prev) =>
      prev.map((s) => (s.status === 'running' ? {...s, status: 'failed' as const, detail: 'Cancelled by user'} : s)),
    );
    setDownloadPhase('failed');
    setDownloadCancelled(true);
    setDownloadError('Download stopped. Resume to continue where it stopped.');
  }, []);

  // Filter batch images by search query & status filter, then sort by
  // execution start time (default) or input order
  const filteredBatchImages = React.useMemo(() => {
    const q = subjectSearchQuery.trim().toLowerCase();
    const filtered = batchImages.filter((img) => {
      const matchesStatus =
        subjectStatusFilter === 'all'
          ? true
          : subjectStatusFilter === 'pending'
            ? img.status === 'pending'
            : subjectStatusFilter === 'stopped'
              ? img.status === 'stopped' || (img.status as string) === 'interrupted'
              : img.status === subjectStatusFilter;

      if (!q) return matchesStatus;

      const matchesText =
        img.subject_id.toLowerCase().includes(q) ||
        img.input_file.toLowerCase().includes(q) ||
        `#${img.idx}`.includes(q) ||
        String(img.idx) === q;

      return matchesStatus && matchesText;
    });
    const sorted = [...filtered];
    if (subjectSortMode === 'start-time') {
      sorted.sort(compareBatchImagesByStartTime);
    } else {
      sorted.sort((a, b) => a.idx - b.idx);
    }
    return sorted;
  }, [batchImages, subjectStatusFilter, subjectSearchQuery, subjectSortMode]);

  // Modal active subject
  const modalSubject = React.useMemo(() => {
    return batchImages.find((img) => img.input_file === activeModalSubjectFile) || null;
  }, [batchImages, activeModalSubjectFile]);

  useEffect(() => {
    if (modalSubject) {
      activeModalSubjectIdRef.current = modalSubject.subject_id || null;
      return;
    }
    if (activeModalSubjectFile && batchImages.length > 0) {
      const prevSubjectId = activeModalSubjectIdRef.current;
      const bySubject = prevSubjectId
        ? batchImages.find((img) => img.subject_id === prevSubjectId)
        : undefined;
      if (bySubject && bySubject.input_file !== activeModalSubjectFile) {
        setActiveModalSubjectFile(bySubject.input_file);
        return;
      }
    }
    activeModalSubjectIdRef.current = null;
  }, [modalSubject, activeModalSubjectFile, batchImages]);

  const modalEvents = React.useMemo(() => {
    const lifecycleEvents = safeEvents.filter((event) => event.kind !== 'metrics');
    if (modalMetricsEvents.length === 0) return lifecycleEvents;
    return [...lifecycleEvents, ...modalMetricsEvents];
  }, [safeEvents, modalMetricsEvents]);

  const modalImageSteps = React.useMemo(() => {
    return modalSubject
      ? deriveImageSteps(modalEvents, modalSubject, selectedTools, stageOrder, stageLabels)
      : [];
  }, [modalEvents, modalSubject, selectedTools, stageOrder, stageLabels]);

  const visibleModalSteps = React.useMemo(() => {
    const active = modalImageSteps.filter(
      (step) => step.status !== 'not_scheduled' && step.status !== 'skipped',
    );
    return active.length > 0 ? active : modalImageSteps;
  }, [modalImageSteps]);

  const modalMetricsSeries = React.useMemo(() => {
    return modalSubject
      ? deriveMetricsSeries(modalEvents, modalSubject)
      : {cpuSeries: [], ramSeries: [], gpuSeries: [], latestContainer: '', peakCpu: 0, peakRam: 0, peakGpu: 0};
  }, [modalEvents, modalSubject]);

  const subjectStageInfoMap = React.useMemo(() => {
    const map = new Map<
      string,
      {
        label: string;
        status: 'running' | 'success' | 'failed' | 'stopped' | 'pending';
        isBeforeStart?: boolean;
      }
    >();

    for (const img of batchImages) {
      const steps = deriveImageSteps(safeEvents, img, selectedTools, stageOrder, stageLabels);
      map.set(img.input_file, deriveSubjectStageInfo(img, steps));
    }
    return map;
  }, [batchImages, safeEvents, selectedTools, stageOrder, stageLabels]);

  const getSubjectStageInfo = (img: (typeof batchImages)[0]) => {
    return (
      subjectStageInfoMap.get(img.input_file) || {
        label: 'Processing...',
        status: 'pending' as const,
      }
    );
  };

  const toolsSummary = React.useMemo(() => {
    const tools = Object.values(selectedTools).filter(Boolean);
    const unique = Array.from(new Set(tools));
    return unique.join(', ');
  }, [selectedTools]);

  const jobContainer = React.useMemo(() => {
    // 1. Look for active container names from currently running steps across batch subjects
    const runningContainers = new Set<string>();
    for (const img of batchImages) {
      if (img.status === 'running') {
        const steps = deriveImageSteps(safeEvents, img, selectedTools, stageOrder, stageLabels);
        for (const s of steps) {
          if (s.status === 'running') {
            const cName = s.container_name || (s.tool && img.subject_id ? `mri-${img.subject_id}-${s.tool}` : '');
            if (cName) {
              runningContainers.add(cName);
            }
          }
        }
      }
    }
    if (runningContainers.size > 0) {
      return Array.from(runningContainers).join(', ');
    }

    // 2. Look for the most recent container_name in safeEvents
    for (let i = safeEvents.length - 1; i >= 0; i -= 1) {
      const cName = safeEvents[i]?.container_name;
      if (typeof cName === 'string' && cName.trim() && cName.trim() !== 'None') {
        return cName.trim();
      }
    }

    // 3. Look for any container_name recorded in any step
    for (const img of batchImages) {
      const steps = deriveImageSteps(safeEvents, img, selectedTools, stageOrder, stageLabels);
      for (const s of steps) {
        if (s.container_name && s.container_name !== 'None') {
          return s.container_name;
        }
      }
    }

    // 4. If the job is currently running but no container name was captured yet
    if (!isTerminal && (normState === 'running' || displayMeta.status_reconciled === 'running')) {
      return isServerJob ? 'Docker (Server, Running)' : 'Docker (Local, Running)';
    }

    // 5. If the job is queued or pending
    if (!isTerminal && (displayMeta.status_reconciled === 'pending' || normState === 'unknown')) {
      return isServerJob ? 'Docker (Server, Queued)' : 'Docker (Local, Queued)';
    }

    // 6. For finished jobs (completed, stopped, failed): show actual execution runtime
    return isServerJob ? 'Docker (Server)' : 'Docker (Local)';
  }, [
    batchImages,
    safeEvents,
    selectedTools,
    stageOrder,
    stageLabels,
    isTerminal,
    normState,
    displayMeta.status_reconciled,
    isServerJob,
  ]);

  if (!selectedJobId && !urlJobId) {
    return (
      <>
        <JobsListView
          jobs={jobsList}
          runtimeTarget={formValues.runtimeTarget}
          onSelectJob={(id) => {
            setSelectedJobId(id);
            navigate(`/jobs/${encodeURIComponent(id)}`);
          }}
          onRefresh={() => void refreshJobs({force: true})}
          isRefreshing={busy.refreshJobs}
          isInitialLoading={(!hasLoadedInitialJobs || busy.refreshJobs) && jobsList.length === 0}
          onDeleteJob={handleDeleteJob}
          deletingJobId={deletingJobId}
          serverActionsBlocked={serverActionsBlocked}
          localActionsBlocked={localActionsBlocked}
          serverActionsBlockedReason={serverActionsBlockedReason}
          localActionsBlockedReason={localActionsBlockedReason}
        />

        <ConfirmDialog
          open={jobToDelete !== null}
          title="Delete Job"
          entityName={jobToDelete ? jobBasename(jobToDelete.display_name || jobToDelete.job_id) : undefined}
          description="Are you sure you want to delete this job? All associated output files, execution logs, and benchmark records will be permanently removed from disk."
          confirmLabel="Delete Job"
          confirmLoadingLabel="Deleting..."
          isLoading={deletingJobId !== null}
          onConfirm={handleConfirmDeleteJob}
          onClose={() => {
            if (deletingJobId === null) setJobToDelete(null);
          }}
        />
      </>
    );
  }

  const stopBlockedReason = actionBlockedReason(isServerJob);
  const serverDownloadBlockedReason = isServerJob ? actionBlockedReason(true) : null;

  const renderSubjectDownloadStrip = (dlEntry: SubjectDownloadEntry | undefined, compact = false) => {
    if (!dlEntry) return null;
    const isDone = dlEntry.state === 'done';
    const isFailed = dlEntry.state === 'failed' || dlEntry.state === 'cancelled';
    const isCleaning = dlEntry.state === 'cleaning';
    const isSkipped = dlEntry.state === 'skipped';
    const isPending = dlEntry.state === 'pending';
    const pct = Math.round(isDone || isCleaning ? 100 : dlEntry.pct || 0);

    if (compact) {
      if (isDone) {
        return (
          <span
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
              dlEntry.warning
                ? 'bg-cursor-semantic-warning/10 text-cursor-semantic-warning'
                : 'bg-cursor-semantic-success/10 text-cursor-semantic-success'
            }`}
            title={dlEntry.warning || (dlEntry.cleaned ? 'Saved locally & cleaned on server' : 'Saved locally')}
          >
            {dlEntry.warning ? <AlertTriangle className="h-3 w-3" /> : <CheckCircle2 className="h-3 w-3" />}
            <span>{dlEntry.cleaned ? 'Saved & cleaned' : 'Saved locally'}</span>
          </span>
        );
      }
      if (isFailed) {
        return (
          <span className="inline-flex items-center gap-1.5">
            <span
              className="inline-flex items-center gap-1 rounded bg-cursor-semantic-error/10 px-1.5 py-0.5 text-[11px] font-medium text-cursor-semantic-error"
              title={dlEntry.error || 'Download failed'}
            >
              <AlertTriangle className="h-3 w-3" />
              <span>Download failed</span>
            </span>
            <button
              type="button"
              disabled={retryingDownloadSubject === dlEntry.subject}
              onClick={(e) => {
                e.stopPropagation();
                void handleRetryLazyDownload(
                  dlEntry.subject,
                  String(job?.job_id || ''),
                  String(job?.remote_job_dir || job?.job_dir || ''),
                );
              }}
              className="inline-flex items-center gap-1 rounded border border-cursor-hairline bg-cursor-surface-card px-1.5 py-0.5 text-[11px] font-medium text-cursor-ink hover:bg-cursor-canvas-soft disabled:opacity-50"
            >
              <RotateCw className={`h-2.5 w-2.5 ${retryingDownloadSubject === dlEntry.subject ? 'animate-spin' : ''}`} />
              <span>Retry</span>
            </button>
          </span>
        );
      }
      if (isSkipped) {
        return (
          <span className="rounded bg-cursor-canvas-soft px-1.5 py-0.5 text-[11px] text-cursor-muted">
            Skipped
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-1 rounded bg-cursor-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-cursor-primary tabular-nums">
          <Download className="h-3 w-3" />
          <span>{isCleaning ? 'Cleaning...' : isPending ? 'Queued' : `${pct}%`}</span>
        </span>
      );
    }

    if (isDone) {
      return (
        <div
          className={`mt-2.5 -mx-3.5 -mb-3.5 flex items-center justify-center gap-1.5 border-t border-cursor-hairline-soft px-3 py-2 text-xs font-medium ${
            dlEntry.warning
              ? 'bg-cursor-semantic-warning/10 text-cursor-semantic-warning'
              : 'bg-cursor-semantic-success/10 text-cursor-semantic-success'
          }`}
          title={dlEntry.warning || (dlEntry.cleaned ? 'Saved locally & cleaned on server' : 'Saved locally')}
        >
          {dlEntry.warning ? <AlertTriangle className="h-3.5 w-3.5 flex-none" /> : <CheckCircle2 className="h-3.5 w-3.5 flex-none" />}
          <span>{dlEntry.cleaned ? 'Saved & cleaned' : 'Saved locally'}</span>
        </div>
      );
    }

    if (isFailed) {
      return (
        <div
          className="mt-2.5 -mx-3.5 -mb-3.5 flex items-center justify-between gap-2 border-t border-cursor-semantic-error/20 bg-cursor-semantic-error/10 px-3 py-1.5 text-xs font-medium text-cursor-semantic-error"
          title={dlEntry.error || 'Download failed'}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
            <AlertTriangle className="h-3.5 w-3.5 flex-none" />
            <span className="truncate">Download failed</span>
          </span>
          <button
            type="button"
            disabled={retryingDownloadSubject === dlEntry.subject}
            onClick={(e) => {
              e.stopPropagation();
              void handleRetryLazyDownload(
                dlEntry.subject,
                String(job?.job_id || ''),
                String(job?.remote_job_dir || job?.job_dir || ''),
              );
            }}
            className="inline-flex items-center gap-1 rounded border border-cursor-hairline bg-cursor-surface-card px-2 py-0.5 text-[11px] font-medium text-cursor-ink hover:bg-cursor-canvas-soft flex-none disabled:opacity-50"
          >
            <RotateCw className={`h-3 w-3 ${retryingDownloadSubject === dlEntry.subject ? 'animate-spin' : ''}`} />
            <span>Retry</span>
          </button>
        </div>
      );
    }

    if (isSkipped) {
      return (
        <div className="mt-2.5 -mx-3.5 -mb-3.5 flex items-center justify-center gap-1.5 border-t border-cursor-hairline-soft bg-cursor-canvas-soft px-3 py-2 text-xs text-cursor-muted">
          <span>Skipped (failed on server)</span>
        </div>
      );
    }

    return (
      <div className="mt-2.5 -mx-3.5 -mb-3.5 border-t border-cursor-hairline-soft bg-cursor-primary/5">
        <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-cursor-primary">
          <Download className="h-3.5 w-3.5 flex-none" />
          <span>
            {isCleaning ? 'Cleaning server...' : isPending ? 'Queued for download' : `Downloading... ${pct}%`}
          </span>
        </div>
        <div className="h-[3px] w-full bg-cursor-primary/15">
          <div className="h-full bg-cursor-primary transition-all" style={{width: `${pct}%`}} />
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-hidden text-cursor-ink p-6">
      {/* 0. Top Bar: Back Button + Status Badge + Job Title */}
      {(() => {
        const isServerJob =
          String(job?.target || '').toLowerCase() === 'server' ||
          String(job?.job_id || '').startsWith('remote_job_') ||
          String(job?.display_name || '').startsWith('remote_job_');
        const baseJobTitle = (job?.display_name as string) || (job?.job_id as string) || 'No Job Selected';
        const jobTitle =
          isServerJob && !baseJobTitle.startsWith('[Server]') && !baseJobTitle.startsWith('[server]')
            ? `[Server] ${baseJobTitle}`
            : baseJobTitle;

        return (
          <div className="flex flex-wrap items-center justify-between gap-2.5 flex-none">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  closeSubjectModal();
                  setSelectedJobId(null);
                  navigate('/jobs');
                }}
                className="h-7.5 px-2.5 text-xs font-semibold text-cursor-ink border-cursor-hairline bg-cursor-surface-card hover:bg-cursor-canvas-soft flex-none cursor-pointer"
                aria-label="Back to Jobs"
              >
                <ArrowLeft className="h-3.5 w-3.5 mr-1 text-cursor-body" />
                Back to Jobs
              </Button>
              <Badge
                variant={
                  displayMeta.status_reconciled === 'completed'
                    ? 'success'
                    : displayMeta.status_reconciled === 'running'
                      ? 'primary'
                      : displayMeta.status_reconciled === 'failed'
                        ? 'error'
                        : displayMeta.status_reconciled === 'stopped'
                          ? 'warning'
                          : 'secondary'
                }
                className="flex-none gap-1.5 px-2.5 py-1 text-xs font-semibold uppercase tracking-[0.06em]"
              >
                <StatusDotLarge state={displayMeta.status_reconciled} className="h-2 w-2" />
                {displayJobState(displayMeta.status_reconciled)}
              </Badge>
              <div className="min-w-0 flex-1">
                <h2
                  className="m-0 text-base font-semibold tracking-tight text-cursor-ink truncate"
                  title={jobTitle}
                >
                  {jobTitle}
                </h2>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 1. Top Grid: Jobs Metadata (Left) + Batch Summary (Right) */}
      <div className="grid flex-none grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)] items-stretch gap-3">
        {/* Left: Jobs Metadata Card */}
        <Card className="rounded-lg border-cursor-hairline bg-cursor-surface-card shadow-none p-3.5 flex flex-col">
          <div className="flex items-center justify-between pb-2 border-b border-cursor-hairline-soft mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <BrainCircuit className="h-4 w-4 text-cursor-primary flex-none" />
              <CardTitle className="font-semibold text-base text-cursor-ink">Job Metadata</CardTitle>
            </div>
          </div>

          {/* Lazy upload progress (Server target + Local inputs) */}
          {String(job?.target) === 'Server' && (
            <LazyUploadProgress
              jobId={String(job?.job_id || '')}
              remoteJobDir={String(job?.remote_job_dir || job?.job_dir || '')}
            />
          )}

          {/* Lazy download progress (Server target) */}
          {String(job?.target) === 'Server' && (
            <LazyDownloadProgress
              jobId={String(job?.job_id || '')}
              remoteJobDir={String(job?.remote_job_dir || job?.job_dir || '')}
              onActiveChange={setLazyDownloadActive}
              onStateChange={setLazyDownloadState}
            />
          )}

          {/* Metadata column widths scale with the text; narrow cards can scroll. */}
          {(() => {
            const isCustomMode = String(reqSummary.pipeline_mode || job?.pipeline_mode || '') === 'Custom';
            const neuroflowEnabled =
              reqSummary.neuroflow_enabled !== undefined
                ? Boolean(reqSummary.neuroflow_enabled)
                : reqSummary.neuroflowEnabled !== undefined
                  ? Boolean(reqSummary.neuroflowEnabled)
                  : !isCustomMode;
            const maxConcurrent = Number(
              reqSummary.neuroflow_max_concurrent_tasks ?? reqSummary.neuroflowMaxConcurrentTasks ?? 2,
            );
            const estimationMode = String(
              reqSummary.neuroflow_estimation_mode || reqSummary.neuroflowEstimationMode || 'balanced',
            );
            const warmupEnabled = Boolean(reqSummary.neuroflow_warmup_enabled ?? reqSummary.neuroflowWarmupEnabled);
            const maxRetries = Number(reqSummary.neuroflow_max_retries ?? reqSummary.neuroflowMaxRetries ?? 3);

            const schedulerDisplay =
              neuroflowEnabled && !isCustomMode
                ? 'NeuroFLOW'
                : isCustomMode
                  ? 'Standard Runner (Custom Mode)'
                  : 'Standard Runner';

            const schedulerDetails =
              neuroflowEnabled && !isCustomMode
                ? `${maxConcurrent} tasks · ${estimationMode} · ${warmupEnabled ? 'Warmup: On' : 'Direct'} · ${maxRetries} retries`
                : 'Sequential';

            return (
              <div className="mt-2.5 flex min-w-0 flex-1 flex-col overflow-x-auto rounded-md border border-cursor-hairline bg-cursor-surface-card">
                <table className="w-full min-w-[40em] flex-1 h-full text-xs divide-y divide-cursor-hairline-soft table-fixed border-collapse">
                  <tbody className="divide-y divide-cursor-hairline-soft">
                    {/* Row 1: Started & Preset */}
                    <tr className="divide-x divide-cursor-hairline-soft">
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Started
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body truncate" title={displayMeta.started_at_str}>
                        {displayMeta.started_at_str}
                      </td>
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Preset
                      </td>
                      <td
                        className="py-1.5 px-2.5 text-cursor-body truncate"
                        title={String(reqSummary.pipeline_mode || job?.pipeline_mode || 'Custom')}
                      >
                        {String(reqSummary.pipeline_mode || job?.pipeline_mode || 'Custom')}
                      </td>
                    </tr>

                    {/* Row 2: Process PID & Scheduler */}
                    <tr className="divide-x divide-cursor-hairline-soft">
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Process PID
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body">{String(job?.pid || 'None')}</td>
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Scheduler
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="font-semibold text-cursor-ink truncate">{schedulerDisplay}</span>
                          {neuroflowEnabled && !isCustomMode && (
                            <Badge
                              variant="primary"
                              className="gap-1 px-1.5 py-0.25 text-2xs font-semibold flex-none"
                              title={schedulerDetails}
                            >
                              <Zap className="h-3 w-3" />
                              {maxConcurrent} tasks
                            </Badge>
                          )}
                        </div>
                      </td>
                    </tr>

                    {/* Row 3: Mode / Device & Threads */}
                    <tr className="divide-x divide-cursor-hairline-soft">
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Mode / Device
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body whitespace-nowrap">
                        {String(reqSummary.mode || 'N/A')} / {String(reqSummary.device || 'cpu')}
                      </td>
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Threads
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body whitespace-nowrap">
                        {String(reqSummary.threads || 4)} threads
                      </td>
                    </tr>

                    {/* Row 4: Container & RAM */}
                    <tr className="divide-x divide-cursor-hairline-soft">
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Container
                      </td>
                      <td
                        className="py-1.5 px-2.5 text-cursor-body truncate"
                        title={
                          toolsSummary
                            ? `${jobContainer} • Tools: ${toolsSummary}`
                            : jobContainer
                        }
                      >
                        {jobContainer}
                      </td>
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        RAM
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body whitespace-nowrap">
                        {String(reqSummary.ram_percent || 100)}% RAM
                      </td>
                    </tr>

                    {/* Row 5: Input Path & Output Path */}
                    <tr className="divide-x divide-cursor-hairline-soft">
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Input Path
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body min-w-0">
                        <div className="flex items-center justify-between gap-1.5 min-w-0 w-full">
                          <span
                            className="text-xs text-cursor-body truncate flex-1"
                            title={displayMeta.input_path_str}
                          >
                            {displayMeta.input_path_str}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy('input', displayMeta.input_path_str)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-cursor-muted hover:text-cursor-ink hover:bg-cursor-canvas flex-none border border-cursor-hairline transition-colors cursor-pointer"
                            title="Copy Input Path"
                          >
                            {copiedField === 'input' ? (
                              <>
                                <Check className="h-3 w-3 text-cursor-semantic-success" />
                                <span className="text-cursor-semantic-success font-medium">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="w-[9em] py-1.5 px-2.5 font-medium text-cursor-ink bg-cursor-canvas-soft whitespace-nowrap">
                        Output Path
                      </td>
                      <td className="py-1.5 px-2.5 text-cursor-body min-w-0">
                        <div className="flex items-center justify-between gap-1.5 min-w-0 w-full">
                          <span
                            className="text-xs text-cursor-body truncate flex-1"
                            title={displayMeta.output_dir_str}
                          >
                            {displayMeta.output_dir_str}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy('output', displayMeta.output_dir_str)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-cursor-muted hover:text-cursor-ink hover:bg-cursor-canvas flex-none border border-cursor-hairline transition-colors cursor-pointer"
                            title="Copy Output Path"
                          >
                            {copiedField === 'output' ? (
                              <>
                                <Check className="h-3 w-3 text-cursor-semantic-success" />
                                <span className="text-cursor-semantic-success font-medium">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            );
          })()}
        </Card>

        {/* Right: Batch Summary / Actions Card */}
        {job ? (
          <Card className="rounded-lg border-cursor-hairline bg-cursor-surface-card shadow-none p-3.5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between pb-2 border-b border-cursor-hairline-soft mb-2.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Layers className="h-4 w-4 text-cursor-primary" />
                  <CardTitle className="font-semibold text-base text-cursor-ink">Batch Summary</CardTitle>
                </div>
              </div>

              {/* Solid Pie Chart (Left) + Vertically Aligned Legends (Right) */}
              <div className="flex items-center gap-4 py-1 mb-3">
                <BatchPieChart
                  success={batchSummary.success}
                  failed={batchSummary.failed}
                  interrupted={batchSummary.stopped || batchSummary.interrupted || 0}
                  running={batchSummary.running}
                  pending={batchSummary.pending}
                  total={batchSummary.total}
                />
                <div className="flex-1 flex flex-col justify-center gap-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-2.5 w-2.5 rounded-full bg-cursor-semantic-success flex-none" />
                      <span className="text-cursor-ink text-xs font-medium">Success</span>
                    </div>
                    <span className="font-semibold text-cursor-ink">{batchSummary.success}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-2.5 w-2.5 rounded-full bg-cursor-semantic-error flex-none" />
                      <span className="text-cursor-ink text-xs font-medium">Failed</span>
                    </div>
                    <span className="font-semibold text-cursor-ink">{batchSummary.failed}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-2.5 w-2.5 rounded-full bg-cursor-semantic-warn flex-none" />
                      <span className="text-cursor-ink text-xs font-medium">Stopped</span>
                    </div>
                    <span className="font-semibold text-cursor-ink">{batchSummary.stopped ?? batchSummary.interrupted ?? 0}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-2.5 w-2.5 rounded-full bg-cursor-primary flex-none" />
                      <span className="text-cursor-ink text-xs font-medium">Running</span>
                    </div>
                    <span className="font-semibold text-cursor-ink">{batchSummary.running}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-2.5 w-2.5 rounded-full bg-cursor-hairline-strong flex-none" />
                      <span className="text-cursor-muted text-xs font-medium">Pending</span>
                    </div>
                    <span className="font-semibold text-cursor-muted">{batchSummary.pending}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-col gap-1.5">
              {isTerminal && isServerJob ? (
                <Button
                  variant="default"
                  onClick={handleDownloadClick}
                  disabled={downloadRunning || lazyDownloadActive || serverDownloadBlockedReason !== null}
                  title={
                    lazyDownloadActive
                      ? 'Lazy download is actively downloading outputs for this job'
                      : serverDownloadBlockedReason || undefined
                  }
                  className="w-full h-8 bg-cursor-primary hover:bg-cursor-primary-active text-white font-medium text-xs shadow-none cursor-pointer disabled:bg-cursor-canvas-soft disabled:text-cursor-muted disabled:border disabled:border-cursor-hairline"
                >
                  <Download className="h-3.5 w-3.5 mr-1.5" />{' '}
                  {lazyDownloadActive ? 'Auto-downloading...' : 'Download Outputs'}
                </Button>
              ) : !isTerminal ? (
                <Button
                  id="refreshJobsButton"
                  variant="default"
                  onClick={() => void refreshJobs({force: true})}
                  disabled={busy.refreshJobs}
                  className="w-full h-8 bg-cursor-primary hover:bg-cursor-primary-active text-white font-medium text-xs shadow-none cursor-pointer"
                >
                  {busy.refreshJobs ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> Refreshing...
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Refresh Job
                    </>
                  )}
                </Button>
              ) : null}

              {!isTerminal && (
                <Button
                  onClick={handleStopJob}
                  disabled={!job || normState !== 'running' || isTerminal || stoppingJob || stopBlockedReason !== null}
                  title={stopBlockedReason || undefined}
                  className="w-full h-8 border-cursor-semantic-error text-cursor-semantic-error bg-cursor-surface-card hover:bg-cursor-semantic-error/5 font-medium text-xs cursor-pointer"
                >
                  {stoppingJob ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <Square className="h-3.5 w-3.5 mr-1.5" />
                  )}{' '}
                  {stoppingJob ? 'Stopping...' : 'Stop Job'}
                </Button>
              )}

              {isTerminal ? (
                <Button
                  id="deleteJobButton"
                  variant="outline"
                  onClick={() => job && handleDeleteJob(job)}
                  disabled={!job || deletingJobId !== null || actionBlockedReason(isServerJob) !== null}
                  title={actionBlockedReason(isServerJob) || 'Delete job'}
                  className="w-full h-8 border-cursor-hairline text-cursor-semantic-error hover:bg-cursor-semantic-error/10 hover:text-cursor-semantic-error font-medium text-xs cursor-pointer"
                >
                  {deletingJobId === String(job?.job_id) ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> Deleting...
                    </>
                  ) : (
                    <>
                      <Trash2 className="h-3.5 w-3.5 mr-1.5" /> Delete Job
                    </>
                  )}
                </Button>
              ) : isServerJob ? (
                <Button
                  variant="ghost"
                  onClick={handleDownloadClick}
                  disabled={!job || !isTerminal || downloadRunning || lazyDownloadActive || serverDownloadBlockedReason !== null}
                  title={
                    lazyDownloadActive
                      ? 'Lazy download is actively downloading outputs for this job'
                      : serverDownloadBlockedReason || undefined
                  }
                  className="w-full h-8 border-cursor-hairline text-cursor-body bg-cursor-surface-card hover:bg-cursor-canvas-soft font-medium text-xs cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5 mr-1.5" />{' '}
                  {lazyDownloadActive ? 'Auto-downloading...' : 'Download Outputs'}
                </Button>
              ) : null}
            </div>
          </Card>
        ) : (
          <Card className="rounded-lg border-cursor-hairline bg-cursor-surface-card shadow-none p-3.5 flex items-center justify-center text-cursor-muted text-xs italic">
            No active batch job
          </Card>
        )}
      </div>

      {/* 1.5. Failure Log Card (shown when job failed) */}
      {job && displayMeta.status_reconciled === 'failed' && (() => {
        const jobError = String(job?.error || '').trim();
        const exitCode = job?.exit_code;
        const hasExitCode = exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0;
        const copyPayload = [
          jobError ? `Error: ${jobError}` : '',
          failedEventErrors.length > 0 ? failedEventErrors.join('\n') : '',
          outputText ? outputText : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        return (
          <Card className="flex-none rounded-lg border-cursor-semantic-error/40 bg-cursor-surface-card p-3.5 shadow-none">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={failureLogExpanded}
                onClick={() => setFailureLogExpanded((prev) => !prev)}
                className="flex items-center gap-1.5 bg-transparent border-none p-0 text-left cursor-pointer"
              >
                <ChevronRight
                  className={`h-4 w-4 text-cursor-muted transition-transform ${
                    failureLogExpanded ? 'rotate-90' : ''
                  }`}
                />
                <AlertTriangle className="h-4 w-4 text-cursor-semantic-error flex-none" />
                <CardTitle className="font-semibold text-sm text-cursor-ink">Failure Log</CardTitle>
                {hasExitCode && (
                  <Badge variant="error" className="ml-1 px-1.5 py-0 text-2xs font-semibold">
                    Exit code: {String(exitCode)}
                  </Badge>
                )}
              </button>
              <div className="flex items-center gap-1.5 flex-none">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleCopy('failureLog', copyPayload)}
                  disabled={!copyPayload}
                  className="h-7 px-2 text-xs text-cursor-body hover:text-cursor-ink cursor-pointer"
                  title="Copy failure log"
                >
                  {copiedField === 'failureLog' ? (
                    <>
                      <Check className="h-3.5 w-3.5 mr-1 text-cursor-semantic-success" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 mr-1" /> Copy
                    </>
                  )}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => selectedJobId && void fetchFailureLog(selectedJobId, job)}
                  disabled={isLoadingFailureLog || !selectedJobId}
                  className="h-7 px-2 text-xs text-cursor-body hover:text-cursor-ink cursor-pointer"
                  title="Refresh failure log"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 mr-1 ${isLoadingFailureLog ? 'animate-spin' : ''}`}
                  />
                  Refresh
                </Button>
              </div>
            </div>

            {failureLogExpanded && (
              <div className="mt-2.5 flex flex-col gap-2">
                {jobError && (
                  <div className="rounded-md border border-cursor-semantic-error/30 bg-cursor-semantic-error/10 px-3 py-2 text-xs text-cursor-semantic-error break-words">
                    {jobError}
                  </div>
                )}
                {failedEventErrors.length > 0 && !outputText.trim() && (
                  <div className="rounded-md border border-cursor-semantic-error/25 bg-cursor-semantic-error/5 px-3 py-2 text-xs text-cursor-ink space-y-1">
                    {failedEventErrors.map((msg, idx) => (
                      <div key={idx} className="break-words">
                        • {msg}
                      </div>
                    ))}
                  </div>
                )}
                <pre
                  ref={failureLogPreRef}
                  className="m-0 max-h-72 overflow-auto rounded-md border border-cursor-hairline bg-cursor-canvas-soft p-3 font-mono text-2xs leading-relaxed text-cursor-ink whitespace-pre-wrap break-words"
                >
                  {isLoadingFailureLog && !outputText
                    ? 'Loading failure log...'
                    : failureLogError && !outputText
                      ? `Could not load job log: ${failureLogError}`
                      : outputText
                        ? outputText
                        : 'No job log output recorded (run.log / launcher.log not found or empty).'}
                </pre>
              </div>
            )}
          </Card>
        );
      })()}

      {/* 2. Batch Subjects Card */}
      {job ? (
        <Card className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border-cursor-hairline bg-cursor-surface-card p-0 shadow-none">
          {/* Header */}
          <div className="border-b border-cursor-hairline bg-cursor-surface-card px-3.5 py-2.5 flex-none">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Layers className="h-4 w-4 text-cursor-primary flex-none" />
                <CardTitle className="font-semibold text-base text-cursor-ink">
                  Batch Subjects ({batchImages.length})
                </CardTitle>
                <UpdatedAtLabel timestamp={lastDetailRefreshAt} className="ml-1" />
              </div>
              <div className="flex items-center gap-1 flex-none">
                <button
                  type="button"
                  onClick={() => setSubjectViewMode('grid')}
                  className={`inline-flex items-center justify-center h-7 w-7 rounded-md border transition-colors cursor-pointer ${
                    subjectViewMode === 'grid'
                      ? 'border-cursor-hairline-strong bg-cursor-surface-card text-cursor-ink'
                      : 'border-transparent text-cursor-muted hover:text-cursor-ink'
                  }`}
                  aria-label="Grid view"
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setSubjectViewMode('list')}
                  className={`inline-flex items-center justify-center h-7 w-7 rounded-md border transition-colors cursor-pointer ${
                    subjectViewMode === 'list'
                      ? 'border-cursor-hairline-strong bg-cursor-surface-card text-cursor-ink'
                      : 'border-transparent text-cursor-muted hover:text-cursor-ink'
                  }`}
                  aria-label="List view"
                >
                  <List className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Interior: Search + Filter + Grid */}
          <div className="flex min-h-0 flex-1 flex-col bg-cursor-surface-card p-3.5 overflow-hidden">
            {/* Job Data Notice: info only (e.g. no metric file). Error/warning
                lines are intentionally never shown here — connection problems
                already surface in the global status line above the footer. */}
            {detailsNotice?.type === 'info' && (
              <div className="mb-2.5 flex-none rounded-md border border-cursor-hairline bg-cursor-canvas-soft px-3 py-2 text-xs leading-relaxed text-cursor-body">
                {detailsNotice.message}
              </div>
            )}
            {/* Search & Filter Toolbar */}
            <div className="mb-3 flex flex-wrap items-center justify-start gap-3 flex-none">
              <label className="relative m-0 block w-[min(18rem,100%)]">
                <input
                  type="search"
                  placeholder="Search subject ID or #..."
                  value={subjectSearchQuery}
                  onChange={(e) => setSubjectSearchQuery(e.target.value)}
                  className="w-full rounded-md border border-cursor-hairline bg-cursor-surface-card px-2.5 py-1 pr-8 text-xs text-cursor-ink placeholder:text-cursor-muted-soft outline-none focus:border-cursor-hairline-strong focus:ring-1 focus:ring-cursor-primary/30 h-8"
                />
                <Search className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cursor-muted" />
              </label>
              <div className="hidden sm:block h-4 w-px bg-cursor-hairline flex-none" />
              <div className="flex flex-wrap items-center gap-1.5">
                {(['all', 'success', 'running', 'stopped', 'failed', 'pending'] as const).map((st) => {
                  const label =
                    st === 'all'
                      ? 'ALL'
                      : st === 'success'
                        ? 'SUCCESS'
                        : st === 'running'
                          ? 'RUNNING'
                          : st === 'stopped'
                            ? 'STOPPED'
                            : st === 'failed'
                              ? 'FAILED'
                              : 'PENDING';

                  const count =
                    st === 'all'
                      ? batchImages.length
                      : st === 'success'
                        ? batchSummary.success
                        : st === 'running'
                          ? batchSummary.running
                          : st === 'stopped'
                            ? batchSummary.stopped ?? batchSummary.interrupted ?? 0
                            : st === 'failed'
                              ? batchSummary.failed
                              : batchSummary.pending;

                  const isSelected = subjectStatusFilter === st;

                  // Compute semantic badge styling for each filter
                  let filterStyle = 'border border-cursor-hairline bg-cursor-surface-card text-cursor-ink hover:bg-cursor-canvas-soft';
                  if (st === 'all') {
                    filterStyle = isSelected
                      ? 'border-cursor-hairline-strong bg-cursor-canvas text-cursor-ink font-semibold ring-1 ring-cursor-ink/20'
                      : 'border-cursor-hairline bg-cursor-surface-card text-cursor-body hover:text-cursor-ink hover:bg-cursor-canvas-soft';
                  } else if (st === 'success') {
                    filterStyle = isSelected
                      ? 'border-cursor-semantic-success/30 bg-cursor-semantic-success/15 text-cursor-semantic-success font-semibold ring-1 ring-cursor-semantic-success/30'
                      : 'border-cursor-semantic-success/20 bg-cursor-semantic-success/5 text-cursor-semantic-success hover:bg-cursor-semantic-success/10';
                  } else if (st === 'running') {
                    filterStyle = isSelected
                      ? 'border-cursor-primary/30 bg-cursor-primary/15 text-cursor-primary font-semibold ring-1 ring-cursor-primary/30'
                      : 'border-cursor-primary/20 bg-cursor-primary/5 text-cursor-primary hover:bg-cursor-primary/10';
                  } else if (st === 'stopped') {
                    filterStyle = isSelected
                      ? 'border-cursor-semantic-warn/30 bg-cursor-semantic-warn/15 text-cursor-semantic-warn font-semibold ring-1 ring-cursor-semantic-warn/30'
                      : 'border-cursor-semantic-warn/20 bg-cursor-semantic-warn/5 text-cursor-semantic-warn hover:bg-cursor-semantic-warn/10';
                  } else if (st === 'failed') {
                    filterStyle = isSelected
                      ? 'border-cursor-semantic-error/30 bg-cursor-semantic-error/15 text-cursor-semantic-error font-semibold ring-1 ring-cursor-semantic-error/30'
                      : 'border-cursor-semantic-error/20 bg-cursor-semantic-error/5 text-cursor-semantic-error hover:bg-cursor-semantic-error/10';
                  } else if (st === 'pending') {
                    filterStyle = isSelected
                      ? 'border-cursor-hairline-strong bg-cursor-surface-strong/80 text-cursor-ink font-semibold ring-1 ring-cursor-ink/20'
                      : 'border-cursor-hairline bg-cursor-canvas-soft text-cursor-muted hover:text-cursor-ink hover:bg-cursor-surface-strong/50';
                  }

                  return (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setSubjectStatusFilter(st)}
                      className={`inline-flex items-center rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${filterStyle}`}
                    >
                      <span>
                        {label} ({count})
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="hidden sm:block h-4 w-px bg-cursor-hairline flex-none" />
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Subject sort order">
                {(
                  [
                    {value: 'start-time', label: 'Run order'},
                    {value: 'input-order', label: 'Input order'},
                  ] as const
                ).map((opt) => {
                  const isSelected = subjectSortMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setSubjectSortMode(opt.value)}
                      title={opt.value === 'start-time' ? 'Sort by actual start time' : 'Sort by input queue number'}
                      className={`inline-flex items-center rounded px-2.5 py-1 text-xs font-medium cursor-pointer border ${
                        isSelected
                          ? 'border-cursor-hairline-strong bg-cursor-canvas text-cursor-ink font-semibold ring-1 ring-cursor-ink/20'
                          : 'border-cursor-hairline bg-cursor-surface-card text-cursor-body hover:text-cursor-ink hover:bg-cursor-canvas-soft'
                      }`}
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Subject Grid or List */}
            {isLoadingDetails && safeEvents.length === 0 ? (
              <div className="flex min-h-[14rem] flex-1 flex-col items-center justify-center rounded-lg border border-cursor-hairline bg-cursor-surface-card p-6 text-center">
                <Loader2 className="h-7 w-7 animate-spin text-cursor-primary mb-2" />
                <p className="m-0 text-xs text-cursor-muted">Loading batch subjects...</p>
              </div>
            ) : subjectViewMode === 'grid' ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] content-start gap-3 overflow-y-auto flex-1 min-h-0 p-0.5">
                {(() => {
                  if (filteredBatchImages.length === 0) {
                    return (
                      <div className="col-span-full flex min-h-[10rem] flex-col items-center justify-center rounded-lg border border-dashed border-cursor-hairline bg-cursor-surface-card p-5 text-center">
                        <ImageIcon className="h-6 w-6 text-cursor-muted-soft mb-2" />
                        <h4 className="m-0 text-sm font-semibold text-cursor-ink mb-0.5">
                          {batchImages.length === 0 ? 'No subject events yet' : 'No subjects match these filters'}
                        </h4>
                        <p className="m-0 text-xs text-cursor-body">
                          {batchImages.length === 0
                            ? 'Subjects will appear as the pipeline processes images.'
                            : 'Try a different status filter or search term.'}
                        </p>
                      </div>
                    );
                  }
                  return filteredBatchImages.map((img) => {
                    const stageInfo = getSubjectStageInfo(img);
                    const statusVariant =
                      img.status === 'success'
                        ? 'success'
                        : img.status === 'failed'
                          ? 'error'
                          : img.status === 'stopped' || (img.status as string) === 'interrupted'
                            ? 'warning'
                            : img.status === 'running'
                              ? 'primary'
                              : 'secondary';

                    const dotClass =
                      stageInfo.status === 'success'
                        ? 'bg-cursor-semantic-success ring-2 ring-cursor-semantic-success/20'
                        : stageInfo.status === 'running'
                          ? 'bg-cursor-primary animate-pulse ring-4 ring-cursor-primary/20'
                          : stageInfo.status === 'failed'
                            ? 'bg-cursor-semantic-error ring-2 ring-cursor-semantic-error/20'
                            : stageInfo.status === 'stopped'
                              ? stageInfo.isBeforeStart
                                ? 'bg-cursor-muted/40'
                                : 'bg-cursor-semantic-warn ring-2 ring-cursor-semantic-warn/20'
                              : 'bg-cursor-surface-card border border-cursor-muted-soft';

                    const textClass =
                      stageInfo.status === 'running'
                        ? 'text-cursor-primary font-semibold'
                        : stageInfo.status === 'success'
                          ? 'text-cursor-semantic-success font-medium'
                          : stageInfo.status === 'failed'
                            ? 'text-cursor-semantic-error font-medium'
                            : stageInfo.status === 'stopped'
                              ? stageInfo.isBeforeStart
                                ? 'text-cursor-muted italic'
                                : 'text-cursor-semantic-warn font-medium'
                              : 'text-cursor-muted font-medium';

                    return (
                      <div
                        key={img.input_file}
                        role="button"
                        tabIndex={0}
                        onClick={() => setActiveModalSubjectFile(img.input_file)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setActiveModalSubjectFile(img.input_file);
                          }
                        }}
                        className="group flex cursor-pointer flex-col justify-between overflow-hidden rounded-lg border border-cursor-hairline bg-cursor-surface-card p-3.5 text-left hover:border-cursor-primary hover:bg-cursor-canvas-soft hover:shadow-xs focus:outline-none focus:ring-1 focus:ring-cursor-primary/30 min-h-[100px]"
                      >
                        {/* Card Header: Index Text & Status Badge */}
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <span
                            className="text-xs font-semibold text-cursor-muted tracking-tight truncate"
                            title={img.started_at ? `Started ${new Date(img.started_at * 1000).toLocaleString()}` : 'Not started yet'}
                          >
                            #{String(img.idx).padStart(3, '0')}
                            <span className="font-normal"> · {formatClockTime(img.started_at)}</span>
                          </span>
                          <Badge variant={statusVariant} className="flex-none">
                            {img.status === 'success' ? 'SUCCESS' : (img.status === 'stopped' || (img.status as string) === 'interrupted') ? 'STOPPED' : img.status.toUpperCase()}
                          </Badge>
                        </div>

                        {/* Card Body: Subject ID with max 2 lines */}
                        <div className="my-2 min-w-0">
                          <h4
                            className="text-xs font-bold leading-snug text-cursor-ink group-hover:text-cursor-primary line-clamp-2 break-all"
                            title={img.subject_id}
                          >
                            {img.subject_id}
                          </h4>
                        </div>

                        {/* Card Footer: Text-Only Current Step with Status Color + Circular Dot */}
                        <div className="pt-2 border-t border-cursor-hairline-soft w-full min-w-0 flex items-center justify-between text-xs">
                          <div
                            className={`flex items-center gap-1.5 min-w-0 flex-1 ${textClass}`}
                            title={stageInfo.label}
                          >
                            <span className="flex h-3.5 w-3.5 items-center justify-center flex-none">
                              <span className={`h-2 w-2 rounded-full flex-none ${dotClass}`} />
                            </span>
                            <span className="truncate">{stageInfo.label}</span>
                          </div>
                          <ChevronRight className="h-3.5 w-3.5 text-cursor-muted group-hover:text-cursor-primary flex-none ml-1" />
                        </div>

                        {renderSubjectDownloadStrip(lazyDownloadBySubject.get(img.subject_id))}
                      </div>
                    );
                  });
                })()}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 overflow-y-auto flex-1 min-h-0 p-0.5">
                {(() => {
                  if (filteredBatchImages.length === 0) {
                    return (
                      <div className="flex min-h-[10rem] flex-col items-center justify-center rounded-lg border border-dashed border-cursor-hairline bg-cursor-surface-card p-5 text-center">
                        <ImageIcon className="h-6 w-6 text-cursor-muted-soft mb-2" />
                        <h4 className="m-0 text-sm font-semibold text-cursor-ink mb-0.5">
                          {batchImages.length === 0 ? 'No subject events yet' : 'No subjects match these filters'}
                        </h4>
                        <p className="m-0 text-xs text-cursor-body">
                          {batchImages.length === 0
                            ? 'Subjects will appear as the pipeline processes images.'
                            : 'Try a different status filter or search term.'}
                        </p>
                      </div>
                    );
                  }
                  return filteredBatchImages.map((img) => {
                    const stageInfo = getSubjectStageInfo(img);
                    const statusVariant =
                      img.status === 'success'
                        ? 'success'
                        : img.status === 'failed'
                          ? 'error'
                          : img.status === 'stopped' || (img.status as string) === 'interrupted'
                            ? 'warning'
                            : img.status === 'running'
                              ? 'primary'
                              : 'secondary';

                    const dotClass =
                      stageInfo.status === 'success'
                        ? 'bg-cursor-semantic-success ring-2 ring-cursor-semantic-success/20'
                        : stageInfo.status === 'running'
                          ? 'bg-cursor-primary animate-pulse ring-4 ring-cursor-primary/20'
                          : stageInfo.status === 'failed'
                            ? 'bg-cursor-semantic-error ring-2 ring-cursor-semantic-error/20'
                            : stageInfo.status === 'stopped'
                              ? stageInfo.isBeforeStart
                                ? 'bg-cursor-muted/40'
                                : 'bg-cursor-semantic-warn ring-2 ring-cursor-semantic-warn/20'
                              : 'bg-cursor-surface-card border border-cursor-muted-soft';

                    const textClass =
                      stageInfo.status === 'running'
                        ? 'text-cursor-primary font-semibold'
                        : stageInfo.status === 'success'
                          ? 'text-cursor-semantic-success font-medium'
                          : stageInfo.status === 'failed'
                            ? 'text-cursor-semantic-error font-medium'
                            : stageInfo.status === 'stopped'
                              ? stageInfo.isBeforeStart
                                ? 'text-cursor-muted italic'
                                : 'text-cursor-semantic-warn font-medium'
                              : 'text-cursor-muted font-medium';

                    return (
                      <div
                        key={img.input_file}
                        role="button"
                        tabIndex={0}
                        onClick={() => setActiveModalSubjectFile(img.input_file)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setActiveModalSubjectFile(img.input_file);
                          }
                        }}
                        className="group flex items-center gap-3 cursor-pointer rounded-md border border-cursor-hairline bg-cursor-surface-card px-3 py-2 text-left hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft focus:outline-none focus:ring-1 focus:ring-cursor-primary/30"
                      >
                        <span className="text-xs font-semibold text-cursor-muted flex-none w-10">
                          #{String(img.idx).padStart(3, '0')}
                        </span>
                        <div className="flex flex-col min-w-0 flex-1">
                          <span className="truncate text-sm font-bold text-cursor-ink group-hover:text-cursor-primary">
                            {img.subject_id}
                          </span>
                        </div>
                        <div className="flex items-center gap-4 flex-none">
                          {renderSubjectDownloadStrip(lazyDownloadBySubject.get(img.subject_id), true)}
                          <div className="flex items-center gap-1.5">
                            <span className="text-3xs uppercase tracking-[0.06em] text-cursor-muted font-medium">Started:</span>
                            <span
                              className="text-xs text-cursor-body font-medium tabular-nums"
                              title={img.started_at ? new Date(img.started_at * 1000).toLocaleString() : 'Not started yet'}
                            >
                              {formatClockTime(img.started_at)}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-3xs uppercase tracking-[0.06em] text-cursor-muted font-medium">Stage:</span>
                            <span
                              className={`inline-flex items-center gap-1.5 text-xs ${textClass}`}
                              title={stageInfo.label}
                            >
                              <span className="flex h-3.5 w-3.5 items-center justify-center flex-none">
                                <span className={`h-2 w-2 rounded-full flex-none ${dotClass}`} />
                              </span>
                              <span>{stageInfo.label}</span>
                            </span>
                          </div>
                          <Badge variant={statusVariant} className="min-w-[3.5rem] justify-center">
                            {img.status === 'success' ? 'SUCCESS' : (img.status === 'stopped' || (img.status as string) === 'interrupted') ? 'STOPPED' : img.status.toUpperCase()}
                          </Badge>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </Card>
      ) : (
        <Card className="p-6 text-center text-cursor-body bg-cursor-surface-card border-cursor-hairline rounded-lg shadow-none">
          <BrainCircuit className="mx-auto mb-2 h-6 w-6 text-cursor-muted" />
          <h3 className="m-0 text-sm font-semibold text-cursor-ink mb-1">No Job Selected</h3>
          <p className="m-0 text-xs text-cursor-muted max-w-sm mx-auto mb-3">
            {jobsList.length === 0
              ? 'There are no active or recent pipeline jobs. Run a pipeline from the Configuration tab or refresh jobs.'
              : 'Select a job from the jobs list above to view its execution progress and details.'}
          </p>
          <Button
            variant="default"
            onClick={() => void refreshJobs({force: true})}
            disabled={busy.refreshJobs}
            className="bg-cursor-primary hover:bg-cursor-primary-active text-white h-8 text-xs"
          >
            <RefreshCw className="h-3 w-3 mr-1" /> Refresh Jobs List
          </Button>
        </Card>
      )}

      {/* 3. Subject Detail Modal Overlay */}
      {modalSubject && (
        <ModalPortal>
        <div
          role="presentation"
          className="fixed inset-0 z-50 bg-cursor-ink/35 backdrop-blur-[2px] flex items-center justify-center p-3"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeSubjectModal();
          }}
        >
          <div
            className="relative bg-cursor-canvas border border-cursor-hairline rounded-xl w-[min(1360px,calc(100vw-1.5rem))] max-h-[92vh] flex flex-col shadow-none overflow-hidden"
          >
            {/* Modal Header: [status badge] [#idx + subject name] */}
            <div className="flex items-center justify-between border-b border-cursor-hairline px-4 py-3 bg-cursor-canvas flex-none">
              <div className="flex items-center gap-2.5 min-w-0 flex-1 mr-3">
                <Badge
                  variant={
                    modalSubject.status === 'success'
                      ? 'success'
                      : modalSubject.status === 'failed'
                        ? 'error'
                        : modalSubject.status === 'stopped' || (modalSubject.status as string) === 'interrupted'
                          ? 'warning'
                          : modalSubject.status === 'running'
                            ? 'primary'
                            : 'secondary'
                  }
                  className="flex-none"
                >
                  {modalSubject.status === 'success'
                    ? 'SUCCESS'
                    : modalSubject.status === 'stopped' || (modalSubject.status as string) === 'interrupted'
                      ? 'STOPPED'
                      : modalSubject.status.toUpperCase()}
                </Badge>
                <div className="min-w-0 flex-1">
                  <h3
                    className="m-0 text-base font-semibold leading-tight tracking-tight text-cursor-ink truncate"
                    title={`[#${modalSubject.idx}] ${modalSubject.subject_id}`}
                  >
                    <span className="text-cursor-muted font-medium">#{modalSubject.idx}</span>{' '}
                    {modalSubject.subject_id}
                  </h3>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-none">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={closeSubjectModal}
                  className="h-7 w-7 p-0 rounded text-cursor-muted hover:text-cursor-ink hover:bg-cursor-canvas-soft"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {/* Modal Body: Two-Column Grid */}
            <div className="grid flex-1 min-h-0 gap-3 overflow-hidden p-3.5 bg-cursor-canvas grid-cols-[minmax(0,1.65fr)_minmax(380px,0.85fr)]">
              {/* Left Column: Pipeline Stages */}
              <div className="bg-cursor-surface-card border border-cursor-hairline rounded-lg p-3.5 shadow-none min-h-0 flex flex-col overflow-hidden">
                <div className="p-0 pb-2 flex flex-row items-start justify-between border-b border-cursor-hairline-soft mb-2.5 flex-none">
                  <div className="flex flex-col min-w-0">
                    <h3 className="m-0 text-base font-semibold leading-[1.3] text-cursor-ink">Stage Timeline</h3>
                  </div>
                </div>
                <div className="p-0 flex-1 overflow-auto min-h-0">
                  <div className="space-y-1.5">
                    {visibleModalSteps.map((step, idx) => (
                      <VerticalTimelineStepRow
                        key={step.stage}
                        step={step}
                        isLast={idx === visibleModalSteps.length - 1}
                        toolDisplayNames={toolDisplayNames}
                        lastSyncedAt={lastSyncedAt}
                        isLoadingMetrics={isLoadingModalMetrics}
                      />
                    ))}
                  </div>
                </div>
              </div>

              {/* Right Column: Stacked Cards */}
              <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
                {/* Run Telemetry */}
                <div className="bg-cursor-surface-card border border-cursor-hairline rounded-lg p-3.5 shadow-none flex-none">
                  <div className="p-0 pb-2 flex flex-row items-center justify-between">
                    <h3 className="m-0 text-sm font-semibold leading-[1.3] text-cursor-ink">Run Telemetry</h3>
                  </div>
                  <div className="p-0">
                    <div className="mb-2.5 grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded-md border border-cursor-hairline-soft bg-cursor-canvas-soft px-2.5 py-1.5">
                        <div className="text-3xs uppercase tracking-[0.06em] text-cursor-muted font-medium">Started</div>
                        <div className="text-cursor-ink font-medium tabular-nums" title={modalSubject.started_at ? new Date(modalSubject.started_at * 1000).toLocaleString() : 'Not started yet'}>
                          {modalSubject.started_at ? formatClockTime(modalSubject.started_at) : '—'}
                        </div>
                      </div>
                      <div className="rounded-md border border-cursor-hairline-soft bg-cursor-canvas-soft px-2.5 py-1.5">
                        <div className="text-3xs uppercase tracking-[0.06em] text-cursor-muted font-medium">Finished</div>
                        <div className="text-cursor-ink font-medium tabular-nums" title={modalSubject.finished_at ? new Date(modalSubject.finished_at * 1000).toLocaleString() : 'Not finished yet'}>
                          {modalSubject.finished_at ? formatClockTime(modalSubject.finished_at) : '—'}
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2.5">
                      <MetricSparkline
                        label="CPU Usage"
                        points={modalMetricsSeries.cpuSeries}
                        peak={modalMetricsSeries.peakCpu}
                        unit="%"
                        isLoading={isLoadingModalMetrics}
                      />
                      <MetricSparkline
                        label="RAM Usage"
                        points={modalMetricsSeries.ramSeries}
                        peak={modalMetricsSeries.peakRam}
                        unit="MB"
                        isLoading={isLoadingModalMetrics}
                      />
                    </div>
                    {String(reqSummary.device || job?.device || '').toLowerCase().includes('gpu') && (
                      <div className="mt-2 text-xs text-cursor-muted rounded-md border border-cursor-hairline-soft bg-cursor-canvas-soft px-2.5 py-1.5 flex items-center justify-between">
                        <span>GPU Usage: Active</span>
                        <Badge variant="primary" className="text-2xs font-semibold uppercase tracking-[0.08em]">
                          GPU Mode
                        </Badge>
                      </div>
                    )}
                  </div>
                </div>

                <OperatorConsoleLog
                  key={`${selectedJobId}:${modalSubject.input_file}:${modalSubject.subject_id}`}
                  jobId={String(selectedJobId || job?.job_id || '')}
                  remoteJobDir={String(job?.remote_job_dir || job?.job_dir || canonicalJobId(selectedJobId))}
                  isServer={isServerJob}
                  running={!isTerminal}
                  subjectId={modalSubject.subject_id}
                  inputFile={modalSubject.input_file}
                  remotePayload={buildRemotePayload(formValues)}
                  defaultExpanded={modalSubject.status === 'failed'}
                />
              </div>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* 4. Download Outputs Dialog */}
      <DownloadOutputsDialog
        open={downloadDialogOpen}
        jobId={String(job?.job_id || '')}
        localDir={downloadLocalDir}
        phase={downloadPhase}
        steps={downloadSteps}
        copiedFiles={downloadCopiedFiles}
        totalFiles={downloadTotalFiles}
        speedFilesPerSec={downloadSpeed}
        etaSeconds={downloadEta}
        finalPath={downloadFinalPath}
        errorMessage={downloadError}
        cancelled={downloadCancelled}
        onBrowse={handleBrowseDownloadDir}
        onStart={handleStartServerDownload}
        onResume={handleStartServerDownload}
        onClose={() => {
          setDownloadDialogOpen(false);
        }}
        onStop={() => {
          if (downloadRunning) handleStopServerDownload();
        }}
        canClose={!downloadRunning}
      />

      {/* 5. Delete Job Confirm Dialog */}
      <ConfirmDialog
        open={jobToDelete !== null}
        title="Delete Job"
        entityName={jobToDelete ? jobBasename(jobToDelete.display_name || jobToDelete.job_id) : undefined}
        description="Are you sure you want to delete this job? All associated output files, execution logs, and benchmark records will be permanently removed from disk."
        confirmLabel="Delete Job"
        confirmLoadingLabel="Deleting..."
        isLoading={deletingJobId !== null}
        onConfirm={handleConfirmDeleteJob}
        onClose={() => {
          if (deletingJobId === null) setJobToDelete(null);
        }}
      />

      {/* 6. Stop Job Confirm Dialog */}
      <ConfirmDialog
        open={showStopConfirm}
        title="Stop Job"
        entityName={job ? jobBasename(job.display_name || job.job_id) : undefined}
        description="Are you sure you want to stop this running pipeline job? Current active processing stages will be cancelled immediately."
        confirmLabel="Stop Job"
        confirmLoadingLabel="Stopping..."
        isLoading={stoppingJob}
        onConfirm={handleConfirmStopJob}
        onClose={() => {
          if (!stoppingJob) setShowStopConfirm(false);
        }}
      />
    </div>
  );
}

function formatMetricValue(value: number | undefined, suffix: string, fractionDigits = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'Not reported';
  return `${value.toFixed(fractionDigits)}${suffix}`;
}


function formatElapsed(seconds: number | undefined) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 'Waiting';
  const rounded = Math.round(seconds);
  if (rounded >= 60) return `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
  return `${rounded}s`;
}

function StageStatusPill({status}: {status: string}) {
  const isSkipped = status === 'not_scheduled' || status === 'skipped';
  const cls =
    status === 'success'
      ? 'bg-cursor-semantic-success/10 text-cursor-semantic-success'
      : status === 'running'
        ? 'bg-cursor-primary/10 text-cursor-primary'
        : status === 'failed'
          ? 'bg-cursor-semantic-error/10 text-cursor-semantic-error'
          : status === 'stopped' || status === 'interrupted'
            ? 'bg-cursor-semantic-warn/10 text-cursor-semantic-warn'
            : isSkipped
              ? 'bg-cursor-canvas-soft text-cursor-muted-soft'
              : 'bg-cursor-surface-strong/70 text-cursor-muted';
  const label =
    status === 'success'
      ? 'SUCCESS'
      : status === 'running'
        ? 'RUNNING'
        : status === 'failed'
          ? 'FAIL'
          : status === 'stopped' || status === 'interrupted'
            ? 'STOPPED'
            : isSkipped
              ? 'SKIPPED'
              : 'PENDING';
  return (
    <span
      className={`inline-flex items-center rounded px-2 py-0.5 text-2xs font-semibold uppercase tracking-[0.06em] flex-none ${cls}`}
    >
      {label}
    </span>
  );
}

function StageMetric({
  label,
  value,
  isLoading = false,
}: {
  label: string;
  value: string;
  isLoading?: boolean;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-cursor-muted font-normal">{label}:</span>
      {isLoading ? (
        <Loader2 className="h-3 w-3 animate-spin text-cursor-primary" />
      ) : (
        <span className="font-semibold text-cursor-ink">{value}</span>
      )}
    </div>
  );
}

function LiveStepElapsed({
  elapsed_sec,
  isRunning,
  lastSyncedAt,
}: {
  elapsed_sec?: number | undefined;
  isRunning: boolean;
  lastSyncedAt?: number | undefined;
}) {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isRunning || elapsed_sec === undefined) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [isRunning, elapsed_sec]);

  const delta =
    isRunning && elapsed_sec !== undefined && lastSyncedAt
      ? Math.max(0, Math.floor((now - lastSyncedAt) / 1000))
      : 0;
  const effective = elapsed_sec !== undefined ? elapsed_sec + delta : undefined;

  return <StageMetric label="Elapsed" value={formatElapsed(effective)} />;
}

function VerticalTimelineStepRow({
  step,
  isLast,
  toolDisplayNames,
  lastSyncedAt,
  isLoadingMetrics = false,
}: {
  step: StageStepDetail;
  isLast: boolean;
  toolDisplayNames: Record<string, string>;
  lastSyncedAt?: number;
  isLoadingMetrics?: boolean;
}) {
  const isSkipped = step?.status === 'not_scheduled' || step?.status === 'skipped';
  const isFastSuccess =
    step?.status === 'success' &&
    (typeof step?.elapsed_sec !== 'number' || step.elapsed_sec <= 5);
  const isCpuLoading =
    isLoadingMetrics &&
    !isFastSuccess &&
    step?.status !== 'pending' &&
    (typeof step?.cpu_pct !== 'number' || step.cpu_pct <= 0);
  const isRamLoading =
    isLoadingMetrics &&
    !isFastSuccess &&
    step?.status !== 'pending' &&
    (typeof step?.ram_bytes !== 'number' || step.ram_bytes <= 0);

  const rowClass =
    step?.status === 'running'
      ? 'border-cursor-primary/40 bg-cursor-canvas-soft'
      : step?.status === 'failed'
        ? 'border-cursor-semantic-error/20 bg-cursor-canvas-soft'
        : (step?.status as string) === 'stopped' || (step?.status as string) === 'interrupted'
          ? 'border-cursor-semantic-warn/30 bg-cursor-canvas-soft'
          : isSkipped
            ? 'border-cursor-hairline-soft bg-cursor-canvas-soft/50 opacity-60'
            : 'border-cursor-hairline bg-cursor-surface-card';

  const dotClass =
    step?.status === 'success'
      ? 'bg-cursor-semantic-success ring-2 ring-cursor-semantic-success/15'
      : step?.status === 'running'
        ? 'bg-cursor-primary animate-pulse ring-4 ring-cursor-primary/15'
        : step?.status === 'failed'
          ? 'bg-cursor-semantic-error ring-2 ring-cursor-semantic-error/15'
          : (step?.status as string) === 'stopped' || (step?.status as string) === 'interrupted'
            ? 'bg-cursor-semantic-warn ring-2 ring-cursor-semantic-warn/15'
            : isSkipped
              ? 'bg-cursor-hairline-strong'
              : 'bg-cursor-surface-card border-2 border-cursor-muted-soft';

  const displayTool = step?.tool ? toolDisplayNames[step.tool] || step.tool : '';
  const toolLabel = isSkipped ? 'Not available' : displayTool || 'Not available';

  return (
    <div className="relative grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2.5">
      <div className="relative flex justify-center pt-3">
        {!isLast && <span className="absolute top-6 bottom-[-0.75rem] w-px bg-cursor-hairline" />}
        <span className={`h-2.5 w-2.5 rounded-full flex-none transition-colors ${dotClass}`} />
      </div>
      <div className={`rounded-md border p-2.5 transition-colors ${rowClass}`}>
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4
                className={`m-0 text-sm font-semibold leading-[1.3] ${isSkipped ? 'text-cursor-muted' : 'text-cursor-ink'}`}
              >
                {step?.label || step?.stage}
              </h4>
              <StageStatusPill status={step?.status || 'pending'} />
            </div>
            <p
              className={`m-0 mt-0.5 text-xs leading-[1.3] ${isSkipped ? 'text-cursor-muted-soft' : 'text-cursor-body'}`}
            >
              {toolLabel}
            </p>
          </div>
          {!isSkipped && step?.status !== 'not_scheduled' && (
            <div className="flex flex-wrap items-center justify-end overflow-hidden rounded-md border border-cursor-hairline bg-cursor-canvas-soft px-2.5 py-1 text-xs gap-1.5 shadow-2xs">
              <LiveStepElapsed
                elapsed_sec={step?.elapsed_sec}
                isRunning={step?.status === 'running'}
                lastSyncedAt={lastSyncedAt}
              />
              <span className="h-3.5 w-px bg-cursor-hairline mx-0.5" />
              <StageMetric
                label="CPU"
                value={formatStepCpu(step, 1)}
                isLoading={isCpuLoading}
              />
              <span className="h-3.5 w-px bg-cursor-hairline mx-0.5" />
              <StageMetric
                label="RAM"
                value={formatStepRam(step)}
                isLoading={isRamLoading}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function MetricSparkline({
  label,
  points,
  peak,
  unit = '%',
  isLoading = false,
}: {
  label: string;
  points: number[];
  peak?: number | undefined;
  unit?: string;
  isLoading?: boolean;
}) {
  const safePoints = (Array.isArray(points) ? points : []).filter((v) => typeof v === 'number' && Number.isFinite(v));

  const formatValue = (v: number) => {
    if (unit === 'MB' && v >= 1024) return `${(v / 1024).toFixed(1)} GB`;
    if (unit === '%' && v > 100) return `${v.toFixed(1)}% (${(v / 100).toFixed(1)} cores)`;
    return `${v.toFixed(1)}${unit}`;
  };

  const width = 320;
  const height = 110;

  if (safePoints.length === 0) {
    return (
      <div className="flex flex-col justify-between gap-1 rounded-lg border border-cursor-hairline-soft bg-cursor-canvas-soft p-3">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-cursor-ink">{label}</span>
          <span className="text-xs text-cursor-muted">{isLoading ? 'Connecting...' : 'Not reported'}</span>
        </div>
        <div className="flex items-center justify-center h-28 text-xs text-cursor-muted gap-2">
          {isLoading ? (
            <Loader2 className="h-4 w-4 animate-spin text-cursor-primary" />
          ) : (
            <span>No telemetry recorded for this subject</span>
          )}
        </div>
      </div>
    );
  }

  const effectivePeak = typeof peak === 'number' && Number.isFinite(peak) ? peak : 0;
  const currentVal = safePoints[safePoints.length - 1] ?? 0;
  const peakVal = Math.max(effectivePeak, ...safePoints);

  const minPoint = Math.min(...safePoints);
  const maxPoint = Math.max(effectivePeak, ...safePoints);
  const padding = Math.max((maxPoint - minPoint) * 0.12, maxPoint === minPoint ? Math.max(maxPoint * 0.1, 1) : 1);
  const yMin = Math.max(0, minPoint - padding);
  const yMax = maxPoint + padding;
  const range = yMax - yMin || 1;

  const pointsStr = safePoints
    .map((val, idx) => {
      const x = (idx / Math.max(safePoints.length - 1, 1)) * width;
      const y = height - 6 - ((val - yMin) / range) * (height - 12);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const firstX = 0;
  const lastX = safePoints.length > 1 ? width : 0;
  const baselineY = height - 6;
  const areaPoints = `${firstX},${baselineY} ${pointsStr} ${lastX},${baselineY}`;

  const lastPoint = safePoints[safePoints.length - 1] ?? 0;
  const lastXPos = safePoints.length > 1 ? width : 0;
  const lastYPos = height - 6 - ((lastPoint - yMin) / range) * (height - 12);

  const gridLines = [0, 0.5, 1].map((pct) => {
    const y = height - 6 - pct * (height - 12);
    const val = yMin + pct * range;
    return {y, val};
  });

  return (
    <div className="flex flex-col justify-between gap-1 rounded-lg border border-cursor-hairline-soft bg-cursor-canvas-soft p-3">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-cursor-ink">{label}</span>
        <span className="text-cursor-primary font-semibold text-xs">
          {formatValue(currentVal)}{' '}
          <span className="text-2xs text-cursor-muted font-normal">(peak: {formatValue(peakVal)})</span>
        </span>
      </div>
      <div className="relative">
        <svg className="h-28 w-full overflow-visible" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          {gridLines.map((g) => (
            <line
              key={g.y}
              x1="0"
              y1={g.y}
              x2={width}
              y2={g.y}
              className="stroke-cursor-hairline-soft"
              strokeWidth="1"
            />
          ))}
          {safePoints.length === 1 ? (
            <>
              <line
                x1="0"
                y1={lastYPos}
                x2={width}
                y2={lastYPos}
                className="stroke-cursor-primary/50"
                strokeWidth="1.5"
                strokeDasharray="4 4"
              />
              <circle cx={width / 2} cy={lastYPos} r="4" className="fill-white stroke-cursor-primary stroke-2" />
            </>
          ) : (
            <>
              <polygon className="fill-cursor-primary/10" points={areaPoints} />
              <polyline className="fill-none stroke-cursor-primary stroke-2" points={pointsStr} />
              <circle cx={lastXPos} cy={lastYPos} r="3" className="fill-white stroke-cursor-primary stroke-2" />
            </>
          )}
        </svg>
      </div>
    </div>
  );
}
