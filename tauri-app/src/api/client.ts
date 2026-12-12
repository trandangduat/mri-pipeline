import type {
  AppMetadata,
  EnvironmentResponse,
  EventsResponse,
  GenericResponse,
  HealthResponse,
  LicenseUploadResponse,
  LocalJobsResponse,
  LogResponse,
  NeuroflowValidationResponse,
  PreparedRunRequest,
  PullImageResponse,
  RemoteBrowseResponse,
  RemoteEnvironmentResponse,
  RemoteJobsResponse,
  RemoteTrustHostResponse,
  RemoteValidateResponse,
  RemoveImageResponse,
  StartJobResponse,
  ToolsImageResponse,
  AtlasStatusResponse,
  AtlasImportResponse,
  AtlasRemoveResponse,
} from '../types/backend';
import {
  appMetadataSchema,
  environmentSchema,
  eventsResponseSchema,
  genericResponseSchema,
  healthSchema,
  licenseUploadResponseSchema,
  localJobsResponseSchema,
  logResponseSchema,
  neuroflowValidationResponseSchema,
  preparedRunRequestSchema,
  pullImageResponseSchema,
  remoteBrowseResponseSchema,
  remoteEnvironmentResponseSchema,
  remoteJobsResponseSchema,
  remoteTrustHostResponseSchema,
  remoteValidateResponseSchema,
  removeImageResponseSchema,
  startJobResponseSchema,
  toolsImageResponseSchema,
  atlasStatusResponseSchema,
  atlasImportResponseSchema,
  atlasRemoveResponseSchema,
} from './schemas';
import type {RemotePayload} from './runConfig';
import {authenticatedBackendHeaders} from './backendToken';

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8765';

const REQUEST_TIMEOUT_MS = 60000;

export type FetchLike = (url: string, options?: RequestInit) => Promise<Response>;

function defaultFetch(url: string, options?: RequestInit): Promise<Response> {
  return globalThis.fetch(url, options);
}

export class BackendClient {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string = DEFAULT_BACKEND_URL, fetchImpl: FetchLike = defaultFetch) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.fetchImpl = fetchImpl;
  }

  async health(): Promise<HealthResponse> {
    return healthSchema.parse(await this.get('/health'));
  }

  async metadata(): Promise<AppMetadata> {
    return appMetadataSchema.parse(await this.get('/metadata'));
  }

  async localEnvironment(): Promise<EnvironmentResponse> {
    return environmentSchema.parse(await this.get('/environment/local'));
  }

  async prepareRunRequest(payload: Record<string, unknown>): Promise<PreparedRunRequest> {
    return preparedRunRequestSchema.parse(await this.post('/run-request/prepare', payload));
  }



  async uploadLicense(file: File): Promise<LicenseUploadResponse> {
    const content = await file.arrayBuffer();
    return licenseUploadResponseSchema.parse(
      await this.post('/licenses/upload', {
        filename: file.name,
        content_base64: arrayBufferToBase64(content),
      }),
    );
  }

  async startLocalJob(runRequest: unknown): Promise<StartJobResponse> {
    return startJobResponseSchema.parse(await this.post('/jobs/local/start', {run_request: runRequest}));
  }

  async listLocalJobs(): Promise<LocalJobsResponse> {
    return localJobsResponseSchema.parse(await this.get('/jobs/local'));
  }

  async readLocalEvents(jobId: string, offset = 0, limit = 500, signal?: AbortSignal): Promise<EventsResponse> {
    return eventsResponseSchema.parse(
      await this.request(
        `/jobs/local/events?job_id=${encodeURIComponent(jobId)}&offset=${offset}&limit=${limit}`,
        {method: 'GET', signal: signal ?? null},
      ),
    );
  }

  async readLocalLog(
    jobId: string,
    offset = 0,
    maxBytes = 65536,
    signal?: AbortSignal,
    tail = false,
  ): Promise<LogResponse> {
    const tailParam = tail ? '&tail=1' : '';
    return logResponseSchema.parse(
      await this.request(
        `/jobs/local/log?job_id=${encodeURIComponent(jobId)}&offset=${offset}&max_bytes=${maxBytes}${tailParam}`,
        {method: 'GET', signal: signal ?? null},
      ),
    );
  }

  async readLocalMetrics(
    jobId: string,
    offset = 0,
    limit = 500,
    filters: {subjectId?: string; inputFile?: string} = {},
    signal?: AbortSignal,
  ): Promise<EventsResponse> {
    return eventsResponseSchema.parse(
      await this.request(
        `/jobs/local/metrics?job_id=${encodeURIComponent(jobId)}&offset=${offset}&limit=${limit}` +
          `&subject_id=${encodeURIComponent(filters.subjectId || '')}&input_file=${encodeURIComponent(filters.inputFile || '')}`,
        {method: 'GET', signal: signal ?? null},
      ),
    );
  }

  async localImageStatus(
    selectedTools: Record<string, unknown>,
    {target = 'Local', remote = null}: {target?: string; remote?: unknown} = {},
  ): Promise<ToolsImageResponse> {
    return toolsImageResponseSchema.parse(
      await this.post('/tools/local/images', {
        target,
        selected_tools: selectedTools,
        remote,
      }),
    );
  }

  async validateRemoteConfig(payload: RemotePayload, timeoutMs = 30_000): Promise<RemoteValidateResponse> {
    return remoteValidateResponseSchema.parse(await this.post('/remote/validate', {...payload}, timeoutMs));
  }

  async approveRemoteHostKey(
    payload: RemotePayload & {fingerprint: string},
    timeoutMs = 30_000,
  ): Promise<RemoteTrustHostResponse> {
    return remoteTrustHostResponseSchema.parse(await this.post('/remote/trust-host', {...payload}, timeoutMs));
  }

  async inspectRemoteEnvironment(payload: RemotePayload, timeoutMs = 30_000): Promise<RemoteEnvironmentResponse> {
    return remoteEnvironmentResponseSchema.parse(await this.post('/remote/environment', {...payload}, timeoutMs));
  }

  async listRemoteJobs(payload: RemotePayload, timeoutMs = 60_000): Promise<RemoteJobsResponse> {
    return remoteJobsResponseSchema.parse(await this.post('/remote/jobs', {...payload}, timeoutMs));
  }

  async readRemoteEvents(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string; offset?: number; limit?: number},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<EventsResponse> {
    return eventsResponseSchema.parse(await this.post('/remote/jobs/events', {...payload}, timeoutMs, signal));
  }

  async readRemoteMetrics(
    payload: RemotePayload & {
      job_id?: string;
      remote_job_dir?: string;
      offset?: number;
      limit?: number;
      subject_id?: string;
      input_file?: string;
    },
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<EventsResponse> {
    return eventsResponseSchema.parse(await this.post('/remote/jobs/metrics', {...payload}, timeoutMs, signal));
  }

  async readRemoteLog(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string; offset?: number; max_bytes?: number; tail?: boolean},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<LogResponse> {
    return logResponseSchema.parse(await this.post('/remote/jobs/log', {...payload}, timeoutMs, signal));
  }

  async fetchUploadState(
    payload: RemotePayload & {job_id: string},
  ): Promise<{ok: boolean; uploads?: Array<{staging_path: string; subject: string; pct: number; state: string; error?: string}>; terminal?: boolean; error?: string}> {
    return (await this.post('/remote/jobs/upload/state', {...payload})) as {
      ok: boolean;
      uploads?: Array<{staging_path: string; subject: string; pct: number; state: string; error?: string}>;
      terminal?: boolean;
      error?: string;
    };
  }

  async cancelUploads(
    payload: RemotePayload & {job_id: string},
  ): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/remote/jobs/upload/cancel', {...payload}));
  }

  async fetchLazyDownloadState(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string},
  ): Promise<{
    ok: boolean;
    job_id?: string;
    remote_job_dir?: string;
    local_output_dir?: string;
    delete_on_server?: boolean;
    delete_staged_input?: boolean;
    active?: boolean;
    terminal?: boolean;
    job_finished?: boolean;
    batch_reports_downloaded?: boolean;
    reports_warning?: string;
    done_count?: number;
    failed_count?: number;
    skipped_count?: number;
    total_count?: number;
    subjects?: Array<{
      subject: string;
      state: string;
      pct: number;
      cleaned: boolean;
      warning?: string;
      error?: string;
    }>;
    error?: string;
  }> {
    return (await this.post('/remote/jobs/lazy-download/state', {...payload})) as {
      ok: boolean;
      job_id?: string;
      remote_job_dir?: string;
      local_output_dir?: string;
      delete_on_server?: boolean;
      delete_staged_input?: boolean;
      active?: boolean;
      terminal?: boolean;
      job_finished?: boolean;
      batch_reports_downloaded?: boolean;
      reports_warning?: string;
      done_count?: number;
      failed_count?: number;
      skipped_count?: number;
      total_count?: number;
      subjects?: Array<{
        subject: string;
        state: string;
        pct: number;
        cleaned: boolean;
        warning?: string;
        error?: string;
      }>;
      error?: string;
    };
  }

  async retryLazyDownload(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string; subject_id?: string},
  ): Promise<GenericResponse & {retried?: string[]}> {
    return genericResponseSchema.passthrough().parse(await this.post('/remote/jobs/lazy-download/retry', {...payload})) as GenericResponse & {retried?: string[]};
  }

  async cancelLazyDownload(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string},
  ): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/remote/jobs/lazy-download/cancel', {...payload}));
  }

  async fetchActiveTransfers(): Promise<{
    ok: boolean;
    active_uploads: number;
    active_downloads: number;
    upload_jobs: string[];
    download_jobs: string[];
  }> {
    return (await this.get('/remote/transfers/active')) as {
      ok: boolean;
      active_uploads: number;
      active_downloads: number;
      upload_jobs: string[];
      download_jobs: string[];
    };
  }

  async uploadStage(
    payload: RemotePayload & {local_path?: string; local_paths?: string[]; remote_path: string},
  ): Promise<GenericResponse & {local_path?: string; local_paths?: string[]; remote_path?: string; uploaded_count?: number}> {
    return genericResponseSchema.passthrough().parse(await this.post('/remote/jobs/upload/stage', {...payload})) as GenericResponse & {local_path?: string; local_paths?: string[]; remote_path?: string; uploaded_count?: number};
  }

  async remoteMkdir(
    payload: RemotePayload & {path: string},
  ): Promise<GenericResponse & {path?: string}> {
    return genericResponseSchema.passthrough().parse(await this.post('/remote/mkdir', {...payload})) as GenericResponse & {path?: string};
  }

  async stopRemoteJob(
    payload: RemotePayload & {job_id?: string; remote_job_dir?: string},
  ): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/remote/jobs/stop', {...payload}, 20_000));
  }

  async stopLocalJob(jobId: string): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/jobs/local/stop', {job_id: jobId}, 10_000));
  }

  async deleteLocalJob(jobId: string): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/jobs/local/delete', {job_id: jobId}));
  }

  async deleteRemoteJob(payload: RemotePayload & {job_id?: string; remote_job_dir?: string}): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/remote/jobs/delete', {...payload}));
  }

  async browseRemotePath(
    payload: RemotePayload & {path?: string; purpose?: string; recursive?: boolean; max_depth?: number},
  ): Promise<RemoteBrowseResponse> {
    return remoteBrowseResponseSchema.parse(await this.post('/remote/browse', {...payload}));
  }

  async browseLocalPath(payload: {
    path: string;
    purpose?: string;
    recursive?: boolean;
    max_depth?: number;
  }): Promise<RemoteBrowseResponse> {
    return remoteBrowseResponseSchema.parse(await this.post('/local/browse', {...payload}));
  }

  async pullImage(image: string, {target = 'Local', remote = null}: {target?: string; remote?: unknown} = {}): Promise<PullImageResponse> {
    return pullImageResponseSchema.parse(await this.post('/tools/local/pull', {image, target, remote}));
  }

  async removeImage(image: string, {target = 'Local', remote = null}: {target?: string; remote?: unknown} = {}): Promise<RemoveImageResponse> {
    return removeImageResponseSchema.parse(await this.post('/tools/local/remove', {image, target, remote}));
  }

  async saveWorkspace(name: string, data: Record<string, unknown>): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/config/workspaces/save', {name, data}));
  }

  async exportConfig(path: string, data: Record<string, unknown>): Promise<GenericResponse> {
    return genericResponseSchema.parse(await this.post('/config/export', {path, data}));
  }

  async validateNeuroflowConfig(payload: {
    path?: string;
    content?: string;
    kind: 'preset' | 'profile';
  }): Promise<NeuroflowValidationResponse> {
    return neuroflowValidationResponseSchema.parse(await this.post('/config/neuroflow/validate', {...payload}));
  }

  async startPipelineStream(
    path: string,
    payload: Record<string, unknown>,
    onEvent: (event: string, data: Record<string, unknown>) => void,
    onError: (error: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      return;
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: await this.requestHeaders({'Content-Type': 'application/json'}),
      body: JSON.stringify(payload),
      signal: signal ?? null,
    });
    if (!response.ok) {
      onError(`HTTP ${response.status}`);
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) {
      onError('No response body');
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      let isComplete = false;
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        let currentEvent = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith('data: ') && currentEvent) {
            try {
              const data = JSON.parse(line.slice(6));
              const ev = currentEvent;
              currentEvent = '';
              onEvent(ev, data);
              if (ev === 'complete') {
                isComplete = true;
                break;
              }
            } catch {
              // skip malformed JSON
            }
          }
        }
        if (isComplete) break;
      }
    } catch (err) {
      // User-initiated abort: the caller already handles UI state, stay silent.
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (signal?.aborted) {
        return;
      }
      onError((err as Error).message || 'Stream error');
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore reader cancellation errors
      }
      reader.releaseLock();
    }
  }

  async startRemoteDownloadStream(
    payload: Record<string, unknown>,
    onEvent: (event: string, data: Record<string, unknown>) => void,
    onError: (error: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.startPipelineStream('/remote/jobs/download/stream', payload, onEvent, onError, signal);
  }

  async cancelRemoteDownload(payload: Record<string, unknown>): Promise<void> {
    try {
      await this.post('/remote/jobs/download/cancel', payload, 10_000);
    } catch {
      // Best effort: the SSE abort alone already unblocks the UI.
    }
  }

  async getAtlasStatus(): Promise<AtlasStatusResponse> {
    const payload = await this.request('/atlases/status', {method: 'GET'});
    return atlasStatusResponseSchema.parse(payload);
  }

  async importAtlas(path: string): Promise<AtlasImportResponse> {
    const payload = await this.request('/atlases/import', {
      method: 'POST',
      body: JSON.stringify({path}),
      headers: {'Content-Type': 'application/json'},
    });
    return atlasImportResponseSchema.parse(payload);
  }

  async removeAtlas(packId: string): Promise<AtlasRemoveResponse> {
    const payload = await this.request('/atlases/remove', {
      method: 'POST',
      body: JSON.stringify({pack_id: packId}),
      headers: {'Content-Type': 'application/json'},
    });
    return atlasRemoveResponseSchema.parse(payload);
  }

  async startAtlasDownloadStream(
    packId: string,
    onEvent: (event: string, data: Record<string, unknown>) => void,
    onError: (error: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.startPipelineStream('/atlases/download/stream', {pack_id: packId}, onEvent, onError, signal);
  }

  async get(path: string): Promise<unknown> {
    return this.request(path, {method: 'GET'});
  }

  async post(path: string, body: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs ?? REQUEST_TIMEOUT_MS);
    const abortExternal = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', abortExternal, {once: true});
    }
    try {
      return await this.request(path, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortExternal);
    }
  }

  async request(path: string, options: RequestInit): Promise<unknown> {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Fetch is not available in this environment.');
    }
    const url = `${this.baseUrl}${path}`;
    const signal = options.signal ?? null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    if (!signal) {
      const controller = new AbortController();
      options = {...options, signal: controller.signal};
      timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    }
    try {
      return await this.performRequest(url, {...options, headers: await this.requestHeaders(options.headers)});
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  private async performRequest(url: string, options: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = error instanceof DOMException && error.name === 'AbortError';
      throw new Error(
        `Cannot reach NeuroFlow backend at ${url}: ${message}${timedOut ? ' (request timed out)' : ''}`,
        {cause: error},
      );
    }
    const payload: unknown = await response.json();
    if (!response.ok) {
      const errorPayload = (payload ?? {}) as {error?: unknown};
      const message = typeof errorPayload.error === 'string' ? errorPayload.error : `HTTP ${response.status}`;
      throw new Error(message);
    }
    return payload;
  }

  private async requestHeaders(headers?: HeadersInit): Promise<Headers> {
    return authenticatedBackendHeaders(headers);
  }
}

export function normalizeBaseUrl(value: string): string {
  const url = String(value || DEFAULT_BACKEND_URL).trim();
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
