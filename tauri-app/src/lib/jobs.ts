import {formatTime} from './format';
import {formatDuration, normalizeJobState} from '../jobFormatters';
import type {JobState, LocalJobSummary, PipelineEvent, RemoteJobSummary} from '../types/backend';

export type AnyJob = Partial<LocalJobSummary> & Partial<RemoteJobSummary> & Record<string, unknown>;

export interface BatchImageItem {
  input_file: string;
  subject_id: string;
  idx: number;
  total: number;
  status: 'pending' | 'running' | 'success' | 'failed' | 'stopped';
  duration_sec?: number | undefined;
  /** Wall-clock start/finish (epoch seconds) from image_start/image_done event.time. */
  started_at?: number | undefined;
  finished_at?: number | undefined;
}

/** Extract epoch-seconds timestamp from a pipeline event, if present. */
export function eventTimeSec(event: PipelineEvent): number | undefined {
  const raw = event.time;
  const parsed = typeof raw === 'string' ? Number(raw) : Number(raw as number);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Execution-order comparator: earliest start first; not-started sink to the end. */
export function compareBatchImagesByStartTime(a: BatchImageItem, b: BatchImageItem): number {
  const aStart = a.started_at ?? Number.POSITIVE_INFINITY;
  const bStart = b.started_at ?? Number.POSITIVE_INFINITY;
  if (aStart !== bStart) return aStart - bStart;
  return a.idx - b.idx;
}

export interface BatchSummary {
  total: number;
  success: number;
  failed: number;
  running: number;
  pending: number;
  stopped?: number;
  interrupted?: number;
  completedPercent: number;
}

export interface StageStepDetail {
  stage: string;
  label: string;
  tool: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'stopped' | 'not_scheduled' | 'skipped';
  elapsed_sec?: number;
  cpu_pct?: number;
  ram_bytes?: number;
  gpu_pct?: number;
  container_name?: string;
}

export interface MetricsSeries {
  cpuSeries: number[];
  ramSeries: number[];
  gpuSeries: number[];
  latestContainer: string;
  peakCpu?: number;
  peakRam?: number;
  peakGpu?: number;
}

export function formatCpuMetric(value: number | undefined, fractionDigits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'Not reported';
  if (value > 100) {
    const cores = (value / 100).toFixed(1);
    return `${value.toFixed(fractionDigits)}% (${cores} cores)`;
  }
  return `${value.toFixed(fractionDigits)}%`;
}

export function formatMemory(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return 'Not reported';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

export function formatStepCpu(step: StageStepDetail | undefined, fractionDigits = 1): string {
  if (!step) return 'Not reported';
  if (typeof step.cpu_pct === 'number' && Number.isFinite(step.cpu_pct) && step.cpu_pct > 0) {
    return formatCpuMetric(step.cpu_pct, fractionDigits);
  }
  const isFastSuccess =
    step.status === 'success' &&
    (typeof step.elapsed_sec !== 'number' || step.elapsed_sec <= 5);
  if (isFastSuccess) {
    return '< 1%';
  }
  return 'Not reported';
}

export function formatStepRam(step: StageStepDetail | undefined): string {
  if (!step) return 'Not reported';
  if (typeof step.ram_bytes === 'number' && Number.isFinite(step.ram_bytes) && step.ram_bytes > 0) {
    return formatMemory(step.ram_bytes);
  }
  const isFastSuccess =
    step.status === 'success' &&
    (typeof step.elapsed_sec !== 'number' || step.elapsed_sec <= 5);
  if (isFastSuccess) {
    return '< 50 MB';
  }
  return 'Not reported';
}

export function downsampleSeries(points: number[], maxPoints = 180): number[] {
  if (!Array.isArray(points) || points.length <= maxPoints) return points || [];
  const downsampled: number[] = [];
  const bucketSize = points.length / maxPoints;

  for (let i = 0; i < maxPoints; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.min(points.length, Math.floor((i + 1) * bucketSize));
    let peak = points[start] ?? 0;
    for (let j = start + 1; j < end; j++) {
      const val = points[j];
      if (val !== undefined && val > peak) {
        peak = val;
      }
    }
    downsampled.push(peak);
  }
  return downsampled;
}

export function deriveSubjectLabel(
  filePath: string,
  idx = 1,
  datasetRoot = '',
): {subject_id: string; filename: string} {
  if (!filePath) {
    return {subject_id: `subj_${idx}`, filename: 'file.mgz'};
  }
  const normalizedPath = filePath.replace(/\\/g, '/');
  const parts = normalizedPath.split('/').filter(Boolean);
  const filename = parts[parts.length - 1] || filePath;
  const baseName = filename.replace(/\.(nii|nii\.gz|mgz|dcm|dicom|ima)$/i, '');

  if (datasetRoot) {
    const normalizedRoot = datasetRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalizedPath.startsWith(normalizedRoot)) {
      const rel = normalizedPath.slice(normalizedRoot.length).replace(/^\/+/, '');
      const relParts = rel.split('/').filter(Boolean);
      if (relParts.length > 1) {
        const lastIdx = relParts.length - 1;
        relParts[lastIdx] = (relParts[lastIdx] || '').replace(/\.(nii|nii\.gz|mgz|dcm|dicom|ima)$/i, '');
        return {subject_id: relParts.join('__'), filename};
      }
    }
  }

  const genericNames = ['001', '002', '003', 'orig', 'raw', 't1', 't1w', 't2', 'flair', 'image', 'file', 'input', 'data', 'brain', 'scan'];
  const isGeneric = genericNames.includes(baseName.toLowerCase()) || /^\d{1,6}$/.test(baseName);

  if (isGeneric && parts.length > 1) {
    const parentFolder = parts[parts.length - 2] || '';
    if (parentFolder && ['nifti', 'raw_data', 'mri', 'anat', 'scans', 'inputs'].includes(parentFolder.toLowerCase()) && parts.length > 2) {
      return {subject_id: parts[parts.length - 3] || `subj_${idx}`, filename};
    }
    return {subject_id: parentFolder || `subj_${idx}`, filename};
  }

  return {subject_id: baseName || `subj_${idx}`, filename};
}

export function sanitizeTerminalLog(text: string | null | undefined, showRaw = false): string {
  if (!text) return '';
  if (showRaw) return text;
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('MRI_EVENT {') && !trimmed.startsWith('MRI_EVENT\t{');
    })
    .join('\n');
}

export function filterLogLines(text: string | null | undefined, query: string, showRaw = false): string {
  const sanitized = sanitizeTerminalLog(text, showRaw);
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    return sanitized;
  }
  return sanitized
    .split('\n')
    .filter((line) => line.toLowerCase().includes(q))
    .join('\n');
}

function formatDurationSec(sec: number | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

export function buildSubjectRawDetails(
  subject: BatchImageItem,
  steps: StageStepDetail[],
  timestamps: string[],
  toolDisplayNames?: Record<string, string>,
  extraRawLines?: string[],
  rawSubjectLines?: string[],
): string {
  const scheduledSteps = steps.filter((s) => s.status !== 'not_scheduled' && s.status !== 'skipped');
  const stepList = scheduledSteps.length > 0 ? scheduledSteps : steps;

  const headerLines = [
    '================================================================================',
    `SUBJECT LOG [RAW DETAILS]: #${subject.idx} ${subject.subject_id}`,
    '================================================================================',
    `  • Subject ID:     ${subject.subject_id}`,
    `  • Batch Position: #${subject.idx} (of ${subject.total || '?'})`,
    `  • Input File:     ${subject.input_file}`,
    `  • Overall Status: ${(subject.status || 'unknown').toUpperCase()}`,
    subject.duration_sec !== undefined ? `  • Total Duration: ${formatDurationSec(subject.duration_sec)}` : null,
    subject.started_at
      ? `  • Started At:     ${new Date(subject.started_at * 1000).toLocaleString()}`
      : timestamps[0] && timestamps[0] !== '—'
        ? `  • Started At:     ${timestamps[0]}`
        : null,
    subject.finished_at ? `  • Finished At:    ${new Date(subject.finished_at * 1000).toLocaleString()}` : null,
    `  • Stages Count:   ${stepList.length} configured pipeline stages`,
    '================================================================================',
    '',
  ].filter(Boolean);

  const stepBlocks = stepList.map((step, idx) => {
    const stepNum = idx + 1;
    const toolName = (toolDisplayNames && step.tool ? toolDisplayNames[step.tool] : undefined) || step.tool || 'Not specified';
    const timeStr = timestamps[idx] || '—';
    const elapsedStr = step.elapsed_sec !== undefined ? `${step.elapsed_sec}s` : (step.status === 'success' ? '< 1s' : 'Not recorded');
    const cpuStr = formatStepCpu(step);
    const ramStr = formatStepRam(step);
    const gpuStr = typeof step.gpu_pct === 'number' && step.gpu_pct > 0 ? `${step.gpu_pct}%` : 'N/A (CPU execution)';
    const container = step.container_name || (step.tool ? `mri-${subject.subject_id}-${step.tool}` : '—');
    const cleanLabel = (step.label || step.stage).replace(/^\d+\.\s*/, '');

    return [
      `[STAGE ${stepNum}/${stepList.length}] ${cleanLabel}`,
      `  • Stage Key:    ${step.stage}`,
      `  • Tool:         ${toolName}${step.tool ? ` (${step.tool})` : ''}`,
      `  • Status:       ${(step.status || 'pending').toUpperCase()}`,
      `  • Started at:   ${timeStr}`,
      `  • Duration:     ${elapsedStr}`,
      `  • Peak CPU:     ${cpuStr}`,
      `  • Peak RAM:     ${ramStr}`,
      `  • Peak GPU:     ${gpuStr}`,
      `  • Container:    ${container}`,
      `  • Isolation:    Docker Container`,
      `  • Target File:  ${subject.input_file}`,
    ].join('\n');
  }).join('\n\n');

  let result = `${headerLines.join('\n')}\n${stepBlocks}`;

  const streamLines = rawSubjectLines && rawSubjectLines.length > 0 ? rawSubjectLines : extraRawLines;
  if (streamLines && streamLines.length > 0) {
    result += `\n\n================================================================================\nRAW CONSOLE OUTPUT STREAM [${streamLines.length} lines]:\n================================================================================\n${streamLines.join('\n')}\n================================================================================`;
  }

  return result;
}

export function filterLogForSubject(
  text: string | null | undefined,
  subject: BatchImageItem | null | undefined,
  totalCount = 1,
  steps?: StageStepDetail[],
  showRaw = false,
  toolDisplayNames?: Record<string, string>,
): string {
  if (!text) return '';
  if (!subject) return text;

  const lines = text.split('\n');
  const idx = subject.idx;
  if (!idx || idx <= 0) return text;

  // 1. Identify lines relevant to this subject
  let targetLines: string[] = [];

  // 1a. Detect if log has structured "Starting image X/Y" markers
  const startIndices: {idx: number; lineIndex: number}[] = [];
  lines.forEach((line, i) => {
    const m = line.match(/Starting image (\d+)\/(\d+)/i);
    if (m && m[1]) {
      startIndices.push({idx: parseInt(m[1], 10), lineIndex: i});
    }
  });

  const ourStart = startIndices.find((s) => s.idx === idx);
  if (ourStart) {
    const ourDoneIndex = lines.findIndex(
      (line, i) =>
        i >= ourStart.lineIndex &&
        new RegExp(`Done image ${idx}/`, 'i').test(line),
    );

    const nextStart = startIndices.find((s) => s.idx !== idx && s.lineIndex > ourStart.lineIndex);
    const isSequential =
      !nextStart || ourDoneIndex === -1 || ourDoneIndex <= nextStart.lineIndex;

    if (isSequential) {
      const endLineIndex =
        ourDoneIndex !== -1
          ? ourDoneIndex + 1
          : nextStart
            ? nextStart.lineIndex
            : lines.length;
      targetLines = lines.slice(ourStart.lineIndex, endLineIndex);
    }
  }

  // 1b. Interleaved / Concurrent fallback: match subject keywords
  if (targetLines.length === 0 && totalCount > 1) {
    const subjectId = (subject.subject_id || '').trim();
    const rawFile = (subject.input_file || '').trim();
    const fileBasename = rawFile ? rawFile.split(/[/\\]/).pop() || '' : '';
    const cleanBasename = fileBasename.replace(/\.nii(\.gz)?$|\.mgz$/i, '');

    const genericNames = new Set(['001', 'orig', 't1', 'mri', 'image', 'input', 'raw']);
    const isGeneric = (name: string) => genericNames.has(name.toLowerCase());

    const keywords: string[] = [];
    if (subjectId && subjectId.length >= 3 && !isGeneric(subjectId)) {
      keywords.push(subjectId.toLowerCase());
      keywords.push(subjectId.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase());
      keywords.push(subjectId.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase());
    }
    if (cleanBasename && cleanBasename.length >= 5 && !isGeneric(cleanBasename)) {
      keywords.push(cleanBasename.toLowerCase());
    }
    keywords.push(`image ${idx}/`);
    keywords.push(`image ${idx}:`);

    const uniqueKeywords = Array.from(new Set(keywords.filter(Boolean)));
    if (uniqueKeywords.length > 0) {
      const matched = lines.filter((line) => {
        const lower = line.toLowerCase();
        return uniqueKeywords.some((kw) => lower.includes(kw));
      });
      if (matched.length > 0) {
        targetLines = matched;
      }
    }
  }

  if (targetLines.length === 0) {
    targetLines = lines;
  }

  // Extract timestamps from start lines
  const timestamps: string[] = [];
  const extraLines: string[] = [];
  for (const line of targetLines) {
    const isStart = new RegExp(`Starting image ${idx}/\\d+`, 'i').test(line);
    const isDone = new RegExp(`Done image ${idx}/\\d+`, 'i').test(line);
    if (isStart) {
      const m = line.match(/\[(\d{1,2}:\d{2}:\d{2})\]/);
      timestamps.push(m && m[1] ? m[1] : '—');
    } else if (!isDone && line.trim()) {
      extraLines.push(line);
    }
  }

  // If RAW mode is active and we have steps, construct full technical details
  if (showRaw && steps && steps.length > 0) {
    return buildSubjectRawDetails(subject, steps, timestamps, toolDisplayNames, extraLines, targetLines);
  }

  // Otherwise SANITIZED mode: clean out "Starting image <idx>/<total>"
  const scheduledSteps = steps ? steps.filter((s) => s.status !== 'not_scheduled' && s.status !== 'skipped') : [];
  const stepList = scheduledSteps.length > 0 ? scheduledSteps : (steps || []);
  let counter = 0;

  const sanitizedLines = targetLines
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('MRI_EVENT {') && !trimmed.startsWith('MRI_EVENT\t{');
    })
    .map((line) => {
      const startingRegex = new RegExp(`Starting image ${idx}/\\d+:?\\s*`, 'i');
      if (startingRegex.test(line)) {
        const step = stepList[counter];
        counter++;
        if (step) {
          const cleanLabel = (step.label || step.stage).replace(/^\d+\.\s*/, '');
          const toolStr = (toolDisplayNames && step.tool ? toolDisplayNames[step.tool] : undefined) || step.tool;
          const labelWithTool = toolStr ? `${cleanLabel} - ${toolStr}` : cleanLabel;
          return line.replace(startingRegex, `[${counter}. ${labelWithTool}]: `);
        }
        return line.replace(startingRegex, '');
      }

      const doneRegex = new RegExp(`Done image ${idx}/\\d+:?\\s*`, 'i');
      if (doneRegex.test(line)) {
        return line.replace(doneRegex, 'Done: ');
      }

      return line;
    });

  return sanitizedLines.join('\n');
}

export function displayJobState(state: unknown): string {
  const norm = normalizeJobState(state);
  if (norm === 'running') return 'Running';
  if (norm === 'completed') return 'Success';
  if (norm === 'failed') return 'Failed';
  if (norm === 'stopped') return 'Stopped';
  return 'Unknown';
}

export function jobProgress(state: JobState | string, eventCount: number): number {
  if (state === 'completed') return 100;
  if (state === 'running') return Math.min(90, Math.max(10, eventCount * 15));
  return 0;
}

export function extractOutputFiles(events: PipelineEvent[]): string[] {
  return events.flatMap((event) => (Array.isArray(event.outputs) ? event.outputs : []));
}

export function progressStepEvents(events: PipelineEvent[] | null | undefined): PipelineEvent[] {
  return (events || []).filter((event) => event.stage || event.step || event.kind);
}

export function stepEventState(event: PipelineEvent): string {
  return String(event.state || event.status || event.kind || 'unknown').toLowerCase();
}

export function dotClassForState(state: JobState | string): string {
  const normalized = normalizeJobState(state);
  if (normalized === 'running') return 'h-2 w-2 flex-none rounded-full bg-cursor-timeline-read animate-pulse';
  if (normalized === 'completed') return 'h-2 w-2 flex-none rounded-full bg-cursor-semantic-success';
  if (normalized === 'failed') return 'h-2 w-2 flex-none rounded-full bg-cursor-semantic-error';
  return 'h-2 w-2 flex-none rounded-full bg-cursor-muted';
}

export function sidebarDotClass(job: AnyJob): string {
  return dotClassForState(job.state as string);
}

export function isStepListAllSucceeded(steps: unknown, minStageCount: number = 0): boolean {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  const latestByStage = new Map<string, boolean>();
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const stg = String(s.stage || s.step || '').toLowerCase().trim();
    if (!stg) continue;
    const status = String(s.status || s.state || '').toUpperCase();
    const isSuccess =
      status === 'OK' || status === 'SUCCESS' || s.success === true || s.validation_passed === true;
    latestByStage.set(stg, isSuccess);
  }
  if (latestByStage.size === 0) return false;
  if (minStageCount > 0 && latestByStage.size < minStageCount) return false;
  for (const ok of latestByStage.values()) {
    if (!ok) return false;
  }
  return true;
}

export function isLogTextAllSucceeded(logText: string, minStageCount: number = 0): boolean {
  if (!logText) return false;
  const lines = logText.split('\n');
  const latestByStage = new Map<string, boolean>();
  for (const line of lines) {
    const parsed = line.match(/^\[(.*?)\]\s*(.*?)\s*-\s*(OK|SUCCESS|FAIL|FAILED|STOPPED)/i);
    if (parsed && parsed[1] && parsed[3]) {
      const stg = parsed[1].toLowerCase().trim();
      const res = parsed[3].toUpperCase();
      latestByStage.set(stg, res === 'OK' || res === 'SUCCESS');
    }
  }
  if (latestByStage.size === 0) return false;
  if (minStageCount > 0 && latestByStage.size < minStageCount) return false;
  for (const ok of latestByStage.values()) {
    if (!ok) return false;
  }
  return true;
}

export function deriveBatchImages(events: PipelineEvent[] = [], job: AnyJob = {}): BatchImageItem[] {
  const reqSummary = (job.run_request_summary as Record<string, unknown>) || {};
  const req = (job.run_request as Record<string, unknown>) || {};
  const datasetRoot = String(
    job.dataset_root ||
      job.input_dir ||
      job.input_path ||
      job.effective_input_dir ||
      reqSummary.input_dir ||
      req.input_dir ||
      '',
  );
  let initialFiles: string[] = [];

  if (Array.isArray(job.input_files) && job.input_files.length > 0) {
    initialFiles = job.input_files.map(String);
  } else if (Array.isArray(reqSummary.input_files) && reqSummary.input_files.length > 0) {
    initialFiles = (reqSummary.input_files as unknown[]).map(String);
  } else if (Array.isArray(req.input_files) && req.input_files.length > 0) {
    initialFiles = (req.input_files as unknown[]).map(String);
  } else if (reqSummary.input_file) {
    initialFiles = [String(reqSummary.input_file)];
  } else if (job.input_file) {
    initialFiles = [String(job.input_file)];
  }

  const batchSum = (job.batch_summary as Record<string, unknown>) || {};
  const imageStates = ((batchSum.image_states || {}) as Record<string, string>);
  const stateFiles = Object.keys(imageStates);
  if (initialFiles.length === 0 && stateFiles.length > 0) {
    initialFiles = stateFiles;
  }

  const imagesMap = new Map<string, BatchImageItem>();

  initialFiles.forEach((file, idx) => {
    const {subject_id} = deriveSubjectLabel(file, idx + 1, datasetRoot);
    const initialStatus = (imageStates[file] as BatchImageItem['status']) || 'pending';
    imagesMap.set(file, {
      input_file: file,
      subject_id,
      idx: idx + 1,
      total: initialFiles.length,
      status: initialStatus,
    });
  });

  function findMatchingImage(file: string, idx: number, subjectHint?: string): BatchImageItem | undefined {
    if (file && imagesMap.has(file)) return imagesMap.get(file);
    const {subject_id} = deriveSubjectLabel(file, idx, datasetRoot);
    const targetSubject = subjectHint || subject_id;
    for (const item of imagesMap.values()) {
      if (item.subject_id === targetSubject || item.idx === idx) {
        return item;
      }
    }
    return undefined;
  }

  for (const event of events) {
    const kind = String(event.kind || '');
    if (kind === 'image_start') {
      const file = String(event.input_file || '');
      const idx = Number(event.idx || 1);
      const total = Number(event.total || initialFiles.length || 1);
      const startedAt = eventTimeSec(event);
      const existing = findMatchingImage(file, idx, event.subject_id ? String(event.subject_id) : undefined);
      if (existing) {
        existing.status = 'running';
        existing.idx = idx;
        existing.total = total;
        if (event.subject_id) {
          existing.subject_id = String(event.subject_id);
        }
        if (startedAt !== undefined) {
          existing.started_at = existing.started_at === undefined ? startedAt : Math.min(existing.started_at, startedAt);
        }
      } else if (file) {
        const {subject_id} = deriveSubjectLabel(file, idx, datasetRoot);
        imagesMap.set(file, {
          input_file: file,
          subject_id: event.subject_id ? String(event.subject_id) : subject_id,
          idx,
          total,
          status: 'running',
          started_at: startedAt,
        });
      }
    } else if (kind === 'image_awaiting_input') {
      const file = String(event.input_file || '');
      const subjectId = String(event.subject_id || '');
      if (file && subjectId) {
        const existing = findMatchingImage(file, Number(event.idx || 0), subjectId);
        if (existing) {
          existing.subject_id = subjectId;
        }
      }
    } else if (kind === 'image_done') {
      const file = String(event.input_file || '');
      const idx = Number(event.idx || 1);
      const total = Number(event.total || initialFiles.length || 1);
      let success = Boolean(event.success);
      const duration_sec = typeof event.duration_sec === 'number' ? event.duration_sec : undefined;
      const subject_id = String(event.subject_id || '');
      const existing = findMatchingImage(file, idx, subject_id || undefined);
      const computedSubj = subject_id || deriveSubjectLabel(file, idx, datasetRoot).subject_id;
      const logText = String(event.log_text || '');
      const normJobState = normalizeJobState(job.state);

      const req = ((job?.run_request || job?.run_request_summary || {}) as Record<string, unknown>) || {};
      const tools = ((req.selected_tools || {}) as Record<string, string>) || {};
      const isScheduledTool = (t: unknown) =>
        Boolean(t) && t !== 'none' && t !== 'null' && t !== 'undefined' && t !== 'disabled';
      const scheduledCount = Object.values(tools).filter(isScheduledTool).length;

      let partialRunDetected = false;
      if (success && logText && normJobState === 'failed') {
        if (scheduledCount > 0) {
          const okLines = (logText.match(/\[.*?\]\s*.*?\s*-\s*(OK|SUCCESS)/gi) || []).length;
          if (okLines < scheduledCount) {
            success = false;
            partialRunDetected = true;
          }
        }
      }

      if (!success && !partialRunDetected) {
        if (
          isStepListAllSucceeded(event.steps, scheduledCount) ||
          isLogTextAllSucceeded(logText, scheduledCount)
        ) {
          success = true;
        }
      }

      const eventStatus = String(event.status || '').toLowerCase();
      const finalStatus: BatchImageItem['status'] =
        eventStatus === 'stopped' ? 'stopped' : success ? 'success' : 'failed';

      const finishedAt = eventTimeSec(event);
      if (existing) {
        existing.status = finalStatus;
        if (computedSubj) existing.subject_id = computedSubj;
        if (duration_sec !== undefined) {
          existing.duration_sec = duration_sec;
        }
        if (finishedAt !== undefined) {
          existing.finished_at = existing.finished_at === undefined ? finishedAt : Math.max(existing.finished_at, finishedAt);
          if (existing.duration_sec === undefined && existing.started_at !== undefined) {
            existing.duration_sec = Math.max(0, existing.finished_at - existing.started_at);
          }
        }
      } else if (file) {
        const item: BatchImageItem = {
          input_file: file,
          subject_id: computedSubj,
          idx,
          total,
          status: finalStatus,
          finished_at: finishedAt,
        };
        if (duration_sec !== undefined) {
          item.duration_sec = duration_sec;
        }
        imagesMap.set(file, item);
      }
    }
  }

  // Reconcile status with job.state if terminal
  const normState = normalizeJobState(job.state);
  if (normState === 'completed') {
    imagesMap.forEach((img) => {
      if (img.status === 'running' || img.status === 'pending') {
        img.status = 'success';
      }
    });
  } else if (normState === 'stopped') {
    imagesMap.forEach((img) => {
      if (img.status !== 'success') {
        img.status = 'stopped';
      }
    });
  } else if (normState === 'failed') {
    imagesMap.forEach((img) => {
      if (img.status === 'running' || img.status === 'pending') {
        img.status = 'failed';
      }
    });
  }

  return Array.from(imagesMap.values());
}

export function reduceBatchImages(
  currentImages: BatchImageItem[],
  newEvents: PipelineEvent[],
  job: AnyJob = {},
): BatchImageItem[] {
  if (!currentImages || currentImages.length === 0) {
    return deriveBatchImages(newEvents, job);
  }
  const reqSummary = (job.run_request_summary as Record<string, unknown>) || {};
  const req = (job.run_request as Record<string, unknown>) || {};
  const datasetRoot = String(
    job.dataset_root ||
      job.input_dir ||
      job.input_path ||
      job.effective_input_dir ||
      reqSummary.input_dir ||
      req.input_dir ||
      '',
  );

  const imagesMap = new Map<string, BatchImageItem>();
  for (const img of currentImages) {
    imagesMap.set(img.input_file, {...img});
  }

  if (newEvents && newEvents.length > 0) {
    function findMatchingImage(file: string, idx: number, subjectHint?: string): BatchImageItem | undefined {
      if (file && imagesMap.has(file)) return imagesMap.get(file);
      const {subject_id} = deriveSubjectLabel(file, idx, datasetRoot);
      const targetSubject = subjectHint || subject_id;
      for (const item of imagesMap.values()) {
        if (item.subject_id === targetSubject || item.idx === idx) {
          return item;
        }
      }
      return undefined;
    }

  for (const event of newEvents) {
    const kind = String(event.kind || '');
    if (kind === 'image_start') {
      const file = String(event.input_file || '');
      const idx = Number(event.idx || 1);
      const total = Number(event.total || currentImages.length || 1);
      const startedAt = eventTimeSec(event);
      const existing = findMatchingImage(file, idx, event.subject_id ? String(event.subject_id) : undefined);
      if (existing) {
        existing.status = 'running';
        existing.idx = idx;
        existing.total = total;
        if (event.subject_id) {
          existing.subject_id = String(event.subject_id);
        }
        if (startedAt !== undefined) {
          existing.started_at = existing.started_at === undefined ? startedAt : Math.min(existing.started_at, startedAt);
        }
      } else if (file) {
        const {subject_id} = deriveSubjectLabel(file, idx, datasetRoot);
        imagesMap.set(file, {
          input_file: file,
          subject_id: event.subject_id ? String(event.subject_id) : subject_id,
          idx,
          total,
          status: 'running',
          started_at: startedAt,
        });
      }
    } else if (kind === 'image_awaiting_input') {
      const file = String(event.input_file || '');
      const subjectId = String(event.subject_id || '');
      if (file && subjectId) {
        const existing = findMatchingImage(file, Number(event.idx || 0), subjectId);
        if (existing) {
          existing.subject_id = subjectId;
        }
      }
    } else if (kind === 'image_done') {
      const file = String(event.input_file || '');
      const idx = Number(event.idx || 1);
      const total = Number(event.total || currentImages.length || 1);
      let success = Boolean(event.success);
      const duration_sec = typeof event.duration_sec === 'number' ? event.duration_sec : undefined;
      const subject_id = String(event.subject_id || '');
      const existing = findMatchingImage(file, idx, subject_id || undefined);
      const computedSubj = subject_id || deriveSubjectLabel(file, idx, datasetRoot).subject_id;
      const logText = String(event.log_text || '');
      const normJobState = normalizeJobState(job.state);

      const reqObj = ((job?.run_request || job?.run_request_summary || {}) as Record<string, unknown>) || {};
      const tools = ((reqObj.selected_tools || {}) as Record<string, string>) || {};
      const isScheduledTool = (t: unknown) =>
        Boolean(t) && t !== 'none' && t !== 'null' && t !== 'undefined' && t !== 'disabled';
      const scheduledCount = Object.values(tools).filter(isScheduledTool).length;

      let partialRunDetected = false;
      if (success && logText && normJobState === 'failed') {
        if (scheduledCount > 0) {
          const okLines = (logText.match(/\[.*?\]\s*.*?\s*-\s*(OK|SUCCESS)/gi) || []).length;
          if (okLines < scheduledCount) {
            success = false;
            partialRunDetected = true;
          }
        }
      }

      if (!success && !partialRunDetected) {
        if (
          isStepListAllSucceeded(event.steps, scheduledCount) ||
          isLogTextAllSucceeded(logText, scheduledCount)
        ) {
          success = true;
        }
      }

      const eventStatus = String(event.status || '').toLowerCase();
      const finalStatus: BatchImageItem['status'] =
        eventStatus === 'stopped' ? 'stopped' : success ? 'success' : 'failed';

      const finishedAt = eventTimeSec(event);
      if (existing) {
        existing.status = finalStatus;
        if (computedSubj) existing.subject_id = computedSubj;
        if (duration_sec !== undefined) {
          existing.duration_sec = duration_sec;
        }
        if (finishedAt !== undefined) {
          existing.finished_at = existing.finished_at === undefined ? finishedAt : Math.max(existing.finished_at, finishedAt);
          if (existing.duration_sec === undefined && existing.started_at !== undefined) {
            existing.duration_sec = Math.max(0, existing.finished_at - existing.started_at);
          }
        }
      } else if (file) {
        const item: BatchImageItem = {
          input_file: file,
          subject_id: computedSubj,
          idx,
          total,
          status: finalStatus,
          finished_at: finishedAt,
        };
        if (duration_sec !== undefined) {
          item.duration_sec = duration_sec;
        }
        imagesMap.set(file, item);
      }
    }
  }
  }

  const normState = normalizeJobState(job.state);
  if (normState === 'completed') {
    imagesMap.forEach((img) => {
      if (img.status === 'running' || img.status === 'pending') {
        img.status = 'success';
      }
    });
  } else if (normState === 'stopped') {
    imagesMap.forEach((img) => {
      if (img.status !== 'success') {
        img.status = 'stopped';
      }
    });
  } else if (normState === 'failed') {
    imagesMap.forEach((img) => {
      if (img.status === 'running' || img.status === 'pending') {
        img.status = 'failed';
      }
    });
  }

  return Array.from(imagesMap.values());
}

export function deriveBatchSummary(images: BatchImageItem[], expectedTotal?: number): BatchSummary {
  let success = 0;
  let failed = 0;
  let running = 0;
  let pending = 0;
  let stopped = 0;
  let maxItemTotal = 0;

  for (const img of images) {
    if (img.status === 'success') success++;
    else if (img.status === 'failed') failed++;
    else if (img.status === 'stopped' || (img.status as string) === 'interrupted') stopped++;
    else if (img.status === 'running') running++;
    else pending++;
    if (typeof img.total === 'number' && img.total > maxItemTotal) {
      maxItemTotal = img.total;
    }
  }

  const derivedTotal = Math.max(images.length, maxItemTotal, expectedTotal || 0);
  const remaining = Math.max(0, derivedTotal - success - failed - stopped - running);
  pending = Math.max(pending, remaining);
  const total = success + failed + stopped + running + pending;
  const completed = success + failed + stopped;
  const completedPercent = total > 0 ? Math.round((completed / total) * 100) : 0;

  return {total, success, failed, running, pending, stopped, interrupted: stopped, completedPercent};
}

export const DEFAULT_STAGE_ORDER = [
  'reorientation',
  'brain_extraction',
  'segmentation',
  'template_registration',
  'bias_correction',
  'white_matter_segmentation',
  'surface_reconstruction',
  'surface_registration',
  'stats_extraction',
];

export const DEFAULT_STAGE_LABELS: Record<string, string> = {
  reorientation: 'Reorientation, resize',
  brain_extraction: 'Brain Extraction',
  segmentation: 'Subcortical Segmentation',
  template_registration: 'Template Registration',
  bias_correction: 'Image standardization',
  white_matter_segmentation: 'WM Segmentation',
  surface_reconstruction: 'Surface Reconstruction',
  surface_registration: 'Surface Registration',
  stats_extraction: 'Statistics & Atlas Mapping',
};

const STAGE_KEYWORD_MAP: Record<string, string[]> = {
  reorientation: ['reorientation', 'resize', 'format', 'convert', 'conformed', 'nifti'],
  brain_extraction: ['brain', 'skull', 'extraction', 'bet', 'synthstrip'],
  segmentation: ['subcortical', 'aseg', 'segmentation', 'synthseg', 'fastsurfer'],
  template_registration: ['template', 'registration', 'affine'],
  bias_correction: ['bias', 'standardization', 'nu', 'n3', 'n4', 'conform'],
  white_matter_segmentation: ['wm', 'white_matter', 'white matter', 'fast'],
  surface_reconstruction: ['surface_reconstruction', 'surface reconstruction', 'recon-all', 'cortical', 'surface', 'recon'],
  surface_registration: ['surface_registration', 'surface registration', 'sphere', 'spherical'],
  stats_extraction: ['stat', 'stats', 'atlas', 'parcellation', 'aparc', 'volume', 'thickness', 'report', 'aggregate', 'export'],
};

export function isEventForImage(event: PipelineEvent, image: BatchImageItem | null): boolean {
  if (!image) return false;
  if (event.input_file) return String(event.input_file) === image.input_file;
  if (event.subject_id) {
    const evSubj = String(event.subject_id);
    if (evSubj === image.subject_id) return true;
    if (
      image.subject_id &&
      (evSubj.endsWith(`__${image.subject_id}`) || image.subject_id.endsWith(`__${evSubj}`))
    ) {
      return true;
    }
    return false;
  }
  if (event.container_name) {
    const cName = String(event.container_name);
    if (image.subject_id && cName.includes(image.subject_id)) return true;
    const sanitizedSubj = (image.subject_id || '').replace(/[/\\:]/g, '_');
    if (sanitizedSubj && cName.includes(sanitizedSubj)) return true;
    const sanitizedFile = (image.input_file || '').replace(/[/\\:]/g, '_');
    if (sanitizedFile && cName.includes(sanitizedFile)) return true;
    const parts = (image.input_file || '').split('/').filter(Boolean);
    if (parts.length >= 2) {
      const folderSubj = parts[parts.length - 2] + '__' + parts[parts.length - 1];
      if (cName.includes(folderSubj)) return true;
    }

    // Match truncated container names generated by _safe_container_name(*parts)
    // Docker container name format: mri-<subject_core...>-<uuid8>
    const core = cName.replace(/^mri-/, '').replace(/-[0-9a-fA-F]{8,}$/, '');
    if (core && core.length >= 6) {
      const rawSubj = image.subject_id || '';
      const safeSubj = rawSubj.replace(/[^A-Za-z0-9_.-]+/g, '-');
      if (rawSubj && (rawSubj.startsWith(core) || core.startsWith(rawSubj))) return true;
      if (safeSubj && (safeSubj.startsWith(core) || core.startsWith(safeSubj))) return true;
      if (sanitizedSubj && (sanitizedSubj.startsWith(core) || core.startsWith(sanitizedSubj))) return true;
      // Also match if cName contains a significant prefix of the subject_id (>= 20 chars)
      if (rawSubj.length >= 20 && cName.includes(rawSubj.slice(0, 20))) return true;
      if (safeSubj.length >= 20 && cName.includes(safeSubj.slice(0, 20))) return true;
    }
  }

  const msgText = String(event.msg || event.message || '');
  const prefixMatch = msgText.match(/^\[([^\]]+)\]/);
  if (prefixMatch && prefixMatch[1]) {
    const msgSubj = prefixMatch[1].trim();
    if (image.subject_id) {
      if (image.subject_id === msgSubj) return true;
      const sanitized = image.subject_id.replace(/[/\\:]/g, '_');
      if (sanitized === msgSubj || msgSubj.includes(sanitized) || sanitized.includes(msgSubj)) return true;
    }
    if (image.input_file) {
      const parts = image.input_file.split(/[/\\]/).filter(Boolean);
      const fileName = parts[parts.length - 1] || '';
      if (fileName === msgSubj || image.input_file.includes(msgSubj)) return true;
    }
    return false;
  }

  return false;
}

export function deriveImageSteps(
  events: PipelineEvent[] = [],
  image: BatchImageItem | null,
  selectedTools: Record<string, string> = {},
  stageOrder: string[] = [],
  stageLabels: Record<string, string> = {},
): StageStepDetail[] {
  const steps: StageStepDetail[] = stageOrder.map((stage) => {
    const tool = selectedTools[stage] || '';
    return {
      stage,
      label: stageLabels[stage] || stage,
      tool,
      status: tool ? 'pending' : 'not_scheduled',
    };
  });

  if (!image) return steps;

  const stepMap = new Map<string, StageStepDetail>();
  steps.forEach((s) => stepMap.set(s.stage, s));

  const isUnscheduledStep = (step: StageStepDetail) => !step.tool && (step.status === 'not_scheduled' || step.status === 'skipped');

  let currentActiveFile: string | null = null;

  for (const event of events) {
    const kind = String(event.kind || '');
    if (kind === 'image_start') {
      currentActiveFile = String(event.input_file || '');
    } else if (kind === 'progress' || kind === 'step' || kind === 'stage') {
      const msgText = String(event.msg || event.message || '');
      const hasMsgPrefix = /^\[([^\]]+)\]/.test(msgText);
      const isTargeted = Boolean(event.input_file || event.subject_id || event.container_name || hasMsgPrefix);
      const activeMatch = isTargeted ? isEventForImage(event, image) : (currentActiveFile ? currentActiveFile === image.input_file : true);
      if (activeMatch) {
        const rawStageKey = String(event.stage || event.step || event.message || '').toLowerCase();
        let step = stepMap.get(rawStageKey);

        if (!step && rawStageKey) {
          for (const [stageKey, keywords] of Object.entries(STAGE_KEYWORD_MAP)) {
            if (keywords.some((kw) => rawStageKey.includes(kw))) {
              step = stepMap.get(stageKey);
              if (step) break;
            }
          }
        }

        if (step) {
          const eventTool = event.tool ? String(event.tool) : '';
          if (eventTool) step.tool = eventTool;
          if (isUnscheduledStep(step) && !eventTool) continue;
          const rawStatus = String(event.status || event.state || '').toLowerCase();
          const isStoppedMsg = String(event.msg || event.message || event.error || '').toLowerCase().includes('stopped');
          if (['running', 'start', 'started'].includes(rawStatus)) {
            step.status = 'running';
          } else if (['ok', 'done', 'completed', 'success'].includes(rawStatus)) {
            step.status = 'success';
          } else if (['stopped', 'stop', 'interrupted', 'cancelled'].includes(rawStatus) || isStoppedMsg) {
            step.status = 'stopped';
          } else if (['failed', 'error'].includes(rawStatus)) {
            step.status = 'failed';
          } else if (['skipped', 'skip', 'not_scheduled', 'not scheduled'].includes(rawStatus)) {
            step.status = 'skipped';
          }
          if (typeof event.elapsed_sec === 'number') {
            step.elapsed_sec = event.elapsed_sec;
          } else {
            const msg = String(event.msg || event.message || '');
            const match = msg.match(/done in\s+([\d.]+)\s*s/i);
            if (match && match[1]) {
              step.elapsed_sec = parseFloat(match[1]);
            }
          }
          if (typeof event.pct === 'number' && event.pct === 100) step.status = 'success';
        }
      }
    } else if (kind === 'metrics') {
      const match = isEventForImage(event, image) || (!event.input_file && !event.subject_id && !event.container_name && (currentActiveFile ? currentActiveFile === image.input_file : true));
      if (match) {
        const rawStageKey = String(event.stage || '').toLowerCase();
        let step = stepMap.get(rawStageKey);
        if (!step && rawStageKey) {
          for (const [stageKey, keywords] of Object.entries(STAGE_KEYWORD_MAP)) {
            if (keywords.some((kw) => rawStageKey.includes(kw))) {
              step = stepMap.get(stageKey);
              if (step) break;
            }
          }
        }
        if (step) {
          const eventTool = event.tool ? String(event.tool) : '';
          if (eventTool) step.tool = eventTool;
          if (isUnscheduledStep(step) && !eventTool) continue;
          if (typeof event.cpu_pct === 'number') step.cpu_pct = Math.max(step.cpu_pct || 0, event.cpu_pct);
          if (typeof event.ram_bytes === 'number') step.ram_bytes = Math.max(step.ram_bytes || 0, event.ram_bytes);
          if (typeof event.gpu_pct === 'number') step.gpu_pct = Math.max(step.gpu_pct || 0, event.gpu_pct);
          if (typeof event.elapsed === 'number') step.elapsed_sec = Math.max(step.elapsed_sec || 0, event.elapsed);
          if (event.container_name) step.container_name = String(event.container_name);
          if (step.status === 'pending' || step.status === 'not_scheduled') {
            step.status = 'running';
          }
        }
      }
    } else if (kind === 'image_done') {
      const doneFile = String(event.input_file || '');
      const match = doneFile === image.input_file || (event.subject_id && String(event.subject_id) === image.subject_id);
      if (match) {
        const logText = String(event.log_text || '');
        if (logText) {
          const lines = logText.split('\n');
          for (const line of lines) {
            const parsed = line.match(/^\[(.*?)\]\s*(.*?)\s*-\s*(OK|SUCCESS|FAIL|FAILED|STOPPED)(?:\s*\(([\d.]+)\s*s\))?/i);
            if (parsed && parsed[1] && parsed[3]) {
              const stg = parsed[1].toLowerCase();
              const res = parsed[3].toUpperCase();
              let step = stepMap.get(stg);
              if (!step) {
                for (const [stageKey, keywords] of Object.entries(STAGE_KEYWORD_MAP)) {
                  if (keywords.some((kw) => stg.includes(kw))) {
                    step = stepMap.get(stageKey);
                    if (step) break;
                  }
                }
              }
              if (step) {
                const toolName = (parsed[2] || '').trim();
                if (toolName) step.tool = toolName;
                if (isUnscheduledStep(step) && !toolName) continue;
                if (parsed[4]) {
                  step.elapsed_sec = parseFloat(parsed[4]);
                }
                if (res === 'OK' || res === 'SUCCESS') {
                  step.status = 'success';
                } else if (res === 'STOPPED') {
                  step.status = 'stopped';
                } else {
                  step.status = 'failed';
                }
              }
            }
          }
        }
        if (Array.isArray(event.steps)) {
          for (const rawStep of event.steps) {
            if (!rawStep || typeof rawStep !== 'object') continue;
            const s = rawStep as Record<string, unknown>;
            const stg = String(s.stage || '').toLowerCase();
            if (!stg) continue;
            let step = stepMap.get(stg);
            if (!step) {
              for (const [stageKey, keywords] of Object.entries(STAGE_KEYWORD_MAP)) {
                if (keywords.some((kw) => stg.includes(kw))) {
                  step = stepMap.get(stageKey);
                  if (step) break;
                }
              }
            }
            if (step) {
              const toolName = String(s.tool || '').trim();
              if (toolName) step.tool = toolName;
              if (isUnscheduledStep(step) && !toolName) continue;
              if (typeof s.duration_sec === 'number' && Number.isFinite(s.duration_sec)) {
                step.elapsed_sec = Math.max(step.elapsed_sec || 0, s.duration_sec);
              }
              if (typeof s.peak_cpu_pct === 'number' && Number.isFinite(s.peak_cpu_pct) && s.peak_cpu_pct > 0) {
                step.cpu_pct = Math.max(step.cpu_pct || 0, s.peak_cpu_pct);
              }
              if (typeof s.peak_ram_bytes === 'number' && Number.isFinite(s.peak_ram_bytes) && s.peak_ram_bytes > 0) {
                step.ram_bytes = Math.max(step.ram_bytes || 0, s.peak_ram_bytes);
              }
              const res = String(s.status || '').toUpperCase();
              if (res === 'OK' || res === 'SUCCESS') {
                step.status = 'success';
              } else if (res === 'STOPPED') {
                step.status = 'stopped';
              } else if (res === 'FAIL' || res === 'FAILED' || res === 'ERROR') {
                step.status = 'failed';
              }
            }
          }
        }
      }
    }
  }

  // Final reconcile based on image status
  if (image.status === 'success') {
    stepMap.forEach((s) => {
      if (s.tool && s.status !== 'failed' && s.status !== 'not_scheduled' && s.status !== 'skipped') {
        s.status = 'success';
      }
    });
  } else if (image.status === 'stopped') {
    stepMap.forEach((s) => {
      if (s.tool && s.status !== 'success' && s.status !== 'not_scheduled' && s.status !== 'skipped') {
        s.status = 'stopped';
      }
    });
  } else if (image.status === 'failed') {
    stepMap.forEach((s) => {
      if (s.status === 'running') {
        s.status = 'failed';
      }
    });
  }

  return Array.from(stepMap.values());
}

export function appendModalMetricsEvents(
  current: readonly PipelineEvent[],
  incoming: readonly PipelineEvent[],
  limit: number,
): PipelineEvent[] {
  if (limit <= 0) return [];
  const combined = [...current, ...incoming];
  if (combined.length <= limit) return combined;

  const compactedMap = new Map<string, PipelineEvent>();
  const rawEvents: PipelineEvent[] = [];

  const foldIntoCompacted = (ev: PipelineEvent) => {
    const stageKey = String(ev.stage || ev.step || '').toLowerCase();
    const key = `${String(ev.input_file || '')}::${String(ev.subject_id || '')}::${stageKey}`;
    const prev = compactedMap.get(key);
    const cpu = typeof ev.cpu_pct === 'number' && Number.isFinite(ev.cpu_pct) ? ev.cpu_pct : 0;
    const ram = typeof ev.ram_bytes === 'number' && Number.isFinite(ev.ram_bytes) ? ev.ram_bytes : 0;
    const gpu = typeof ev.gpu_pct === 'number' && Number.isFinite(ev.gpu_pct) ? ev.gpu_pct : 0;
    const elapsed = typeof ev.elapsed === 'number' && Number.isFinite(ev.elapsed) ? ev.elapsed : undefined;

    if (!prev) {
      const summary: PipelineEvent = {
        ...ev,
        kind: 'metrics',
        cpu_pct: cpu,
        ram_bytes: ram,
        gpu_pct: gpu,
        compacted: true,
      };
      if (elapsed !== undefined) summary.elapsed = elapsed;
      compactedMap.set(key, summary);
      return;
    }

    prev.cpu_pct = Math.max(typeof prev.cpu_pct === 'number' ? prev.cpu_pct : 0, cpu);
    prev.ram_bytes = Math.max(typeof prev.ram_bytes === 'number' ? prev.ram_bytes : 0, ram);
    prev.gpu_pct = Math.max(typeof prev.gpu_pct === 'number' ? prev.gpu_pct : 0, gpu);
    if (elapsed !== undefined) {
      prev.elapsed = Math.max(typeof prev.elapsed === 'number' ? prev.elapsed : 0, elapsed);
    }
    if (ev.tool) prev.tool = ev.tool;
    if (ev.container_name) prev.container_name = ev.container_name;
    if (ev.subject_id) prev.subject_id = ev.subject_id;
    if (ev.input_file) prev.input_file = ev.input_file;
  };

  for (const ev of combined) {
    if (ev.compacted) {
      foldIntoCompacted(ev);
    } else {
      rawEvents.push(ev);
    }
  }

  if (rawEvents.length <= limit) {
    return [...compactedMap.values(), ...rawEvents];
  }

  const evictedCount = rawEvents.length - limit;
  for (let i = 0; i < evictedCount; i += 1) {
    const ev = rawEvents[i];
    if (ev) foldIntoCompacted(ev);
  }

  return [...compactedMap.values(), ...rawEvents.slice(evictedCount)];
}

export function deriveMetricsSeries(events: PipelineEvent[] = [], image: BatchImageItem | null = null): MetricsSeries {
  const cpuSeries: number[] = [];
  const ramSeries: number[] = [];
  const gpuSeries: number[] = [];
  let peakCpu = 0;
  let peakRam = 0;
  let peakGpu = 0;
  let latestContainer = 'None';
  let currentActiveFile: string | null = null;

  for (const event of events) {
    const kind = String(event.kind || '');
    if (kind === 'image_start') {
      currentActiveFile = String(event.input_file || '');
    } else if (kind === 'metrics') {
      const activeMatch = image
        ? isEventForImage(event, image) ||
          (!event.input_file &&
            !event.subject_id &&
            !event.container_name &&
            (currentActiveFile ? currentActiveFile === image.input_file : true))
        : true;
      if (activeMatch) {
        const cpu = typeof event.cpu_pct === 'number' ? event.cpu_pct : 0;
        const ram = typeof event.ram_bytes === 'number' ? Math.round(event.ram_bytes / (1024 * 1024)) : 0;
        const gpu = typeof event.gpu_pct === 'number' ? event.gpu_pct : 0;
        peakCpu = Math.max(peakCpu, cpu);
        peakRam = Math.max(peakRam, ram);
        peakGpu = Math.max(peakGpu, gpu);
        if (!event.compacted) {
          cpuSeries.push(cpu);
          ramSeries.push(ram);
          gpuSeries.push(gpu);
        }
        if (event.container_name) {
          latestContainer = String(event.container_name);
        }
      }
    } else if (kind === 'image_done') {
      const doneFile = String(event.input_file || '');
      const match =
        !image ||
        doneFile === image.input_file ||
        Boolean(event.subject_id && String(event.subject_id) === image.subject_id);
      if (match && Array.isArray(event.steps)) {
        for (const rawStep of event.steps) {
          if (!rawStep || typeof rawStep !== 'object') continue;
          const s = rawStep as Record<string, unknown>;
          if (typeof s.peak_cpu_pct === 'number' && Number.isFinite(s.peak_cpu_pct)) {
            peakCpu = Math.max(peakCpu, s.peak_cpu_pct);
          }
          if (typeof s.peak_ram_bytes === 'number' && Number.isFinite(s.peak_ram_bytes)) {
            peakRam = Math.max(peakRam, Math.round(s.peak_ram_bytes / (1024 * 1024)));
          }
        }
      }
      if (currentActiveFile === doneFile) {
        currentActiveFile = null;
      }
    }
  }

  return {
    cpuSeries: downsampleSeries(cpuSeries, 180),
    ramSeries: downsampleSeries(ramSeries, 180),
    gpuSeries: downsampleSeries(gpuSeries, 180),
    latestContainer,
    peakCpu,
    peakRam,
    peakGpu,
  };
}

export interface JobDisplayMetadata {
  started_at_str: string;
  finished_at_str: string;
  duration_str: string;
  input_path_str: string;
  output_dir_str: string;
  status_reconciled: string;
}

export function deriveJobDisplayMetadata(
  job: AnyJob | null,
  events: PipelineEvent[] = [],
  precomputedBatchImages?: BatchImageItem[],
): JobDisplayMetadata {
  const reqSummary = (job?.run_request_summary as Record<string, unknown>) || {};
  const jobStateRaw = String(job?.state || 'unknown');
  const normState = normalizeJobState(jobStateRaw);
  const batchImages = precomputedBatchImages ?? deriveBatchImages(events, job || {});
  const rawSum = (job?.batch_summary as Record<string, unknown>) || {};
  let maxEventTotal = 0;
  for (const ev of events) {
    if (ev.total && Number(ev.total) > maxEventTotal) {
      maxEventTotal = Number(ev.total);
    }
  }
  const expectedTotal = Math.max(
    Number(rawSum.total || reqSummary.batchImageCount || 0),
    maxEventTotal,
    Array.isArray(job?.input_files) ? job.input_files.length : 0,
    batchImages.length > 0 ? (batchImages[0]?.total || 0) : 0,
    1,
  );

  const anyImageRunning = batchImages.some((img) => img.status === 'running');
  const anyImageFailed = batchImages.some((img) => img.status === 'failed');
  const allImagesTerminal =
    batchImages.length >= expectedTotal &&
    batchImages.every((img) => img.status === 'success' || img.status === 'failed');

  let hasTerminalEvent = false;
  let hasFailedEvent = false;
  for (const ev of events) {
    const kind = String(
      ev.kind || (ev as Record<string, unknown>).event || (ev as Record<string, unknown>).type || '',
    );
    if (
      kind === 'pipeline_completed' ||
      kind === 'job_completed' ||
      kind === 'complete' ||
      kind === 'pipeline_success'
    ) {
      hasTerminalEvent = true;
    } else if (
      kind === 'pipeline_failed' ||
      kind === 'job_failed' ||
      kind === 'error' ||
      kind === 'pipeline_error'
    ) {
      hasTerminalEvent = true;
      hasFailedEvent = true;
    }
  }

  let status_reconciled = normState;
  if (normState === 'stopped') {
    status_reconciled = 'stopped';
  } else if (normState === 'failed') {
    status_reconciled = allImagesTerminal && !anyImageFailed ? 'completed' : 'failed';
  } else if (hasTerminalEvent) {
    status_reconciled = hasFailedEvent || anyImageFailed ? 'failed' : 'completed';
  } else if (normState === 'running' || anyImageRunning) {
    if (allImagesTerminal && !anyImageRunning) {
      status_reconciled = anyImageFailed ? 'failed' : 'completed';
    } else {
      status_reconciled = 'running';
    }
  } else if (allImagesTerminal) {
    status_reconciled = anyImageFailed ? 'failed' : 'completed';
  } else if (normState === 'completed') {
    status_reconciled = anyImageFailed ? 'failed' : 'completed';
  }

  const firstEv = events[0];
  const lastEv = events[events.length - 1];
  const firstEventTime = typeof firstEv?.time === 'number' ? (firstEv.time as number) : null;
  const lastEventTime = typeof lastEv?.time === 'number' ? (lastEv.time as number) : null;

  const startedAt = (job?.started_at || job?.created_at || firstEventTime) as string | number | null | undefined;
  const finishedAt = (job?.finished_at || lastEventTime) as string | number | null | undefined;

  const started_at_str = formatTime(startedAt);
  const finished_at_str = formatTime(finishedAt);
  const duration_str = formatDuration(startedAt, finishedAt);

  const input_path_str = String(
    reqSummary.input_file ||
      reqSummary.input_dir ||
      (Array.isArray(job?.input_files) ? job.input_files.join(', ') : '') ||
      job?.input_file ||
      'N/A',
  );

  const output_dir_str = String(
    job?.effective_output_dir || job?.output_dir || job?.remote_job_dir || job?.job_dir || reqSummary.output_dir || 'N/A',
  );

  return {
    started_at_str,
    finished_at_str,
    duration_str,
    input_path_str,
    output_dir_str,
    status_reconciled,
  };
}

export interface SubjectStageInfo {
  label: string;
  status: 'running' | 'success' | 'failed' | 'stopped' | 'pending';
  isBeforeStart?: boolean;
}

export function deriveSubjectStageInfo(
  img: BatchImageItem,
  steps: StageStepDetail[],
): SubjectStageInfo {
  const scheduledSteps = steps.filter((s) => s.status !== 'not_scheduled' && s.status !== 'skipped');
  const activeSteps = scheduledSteps.length > 0 ? scheduledSteps : steps;
  const lastScheduledStep = activeSteps[activeSteps.length - 1];
  const firstScheduledStep = activeSteps[0];

  // 1. If subject completed successfully: show the last successful/scheduled stage
  if (img.status === 'success') {
    const lastSuccess = [...activeSteps].reverse().find((s) => s.status === 'success');
    const targetStep = lastSuccess || lastScheduledStep;
    return {
      label: targetStep ? targetStep.label || targetStep.stage : 'Success',
      status: 'success',
    };
  }

  // 2. If subject is running: find the currently running stage
  const runningStep = activeSteps.find((s) => s.status === 'running');
  if (runningStep) {
    return {
      label: runningStep.label || runningStep.stage,
      status: 'running',
    };
  }

  // 3. If subject failed: show the failed stage
  if (img.status === 'failed') {
    const failedStep = activeSteps.find((s) => s.status === 'failed');
    const targetStep =
      failedStep ||
      [...activeSteps].reverse().find((s) => s.status === 'success') ||
      firstScheduledStep;
    return {
      label: targetStep ? targetStep.label || targetStep.stage : 'Failed',
      status: 'failed',
    };
  }

  // 4. If subject is stopped / interrupted
  if (img.status === 'stopped' || (img.status as string) === 'interrupted') {
    const stoppedStep = activeSteps.find((s) => s.status === 'stopped' || s.status === 'running');
    const lastSuccess = [...activeSteps].reverse().find((s) => s.status === 'success');
    if (stoppedStep) {
      return {
        label: stoppedStep.label || stoppedStep.stage,
        status: 'stopped',
      };
    } else if (lastSuccess) {
      return {
        label: lastSuccess.label || lastSuccess.stage,
        status: 'stopped',
      };
    } else {
      return {
        label: 'Stopped before start',
        status: 'stopped',
        isBeforeStart: true,
      };
    }
  }

  // 5. If subject is pending / queued
  if (img.status === 'pending') {
    return {
      label: firstScheduledStep ? firstScheduledStep.label || firstScheduledStep.stage : 'Queued',
      status: 'pending',
    };
  }

  // 6. Running without explicit running step yet (e.g. between stages in batched execution)
  if (img.status === 'running') {
    const nextPending = activeSteps.find((s) => s.status === 'pending');
    const lastSuccess = [...activeSteps].reverse().find((s) => s.status === 'success');
    if (nextPending) {
      return {
        label: nextPending.label || nextPending.stage,
        status: 'pending',
      };
    } else if (lastSuccess) {
      return {
        label: lastSuccess.label || lastSuccess.stage,
        status: 'success',
      };
    } else {
      return {
        label: firstScheduledStep ? firstScheduledStep.label || firstScheduledStep.stage : 'Processing...',
        status: 'running',
      };
    }
  }

  const lastSuccess = [...activeSteps].reverse().find((s) => s.status === 'success');
  if (lastSuccess) {
    return {
      label: lastSuccess.label || lastSuccess.stage,
      status: 'success',
    };
  }
  return {
    label: firstScheduledStep ? firstScheduledStep.label || firstScheduledStep.stage : 'Processing...',
    status: 'pending',
  };
}

