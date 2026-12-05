"""Client-side lazy-download orchestrator for Server-target jobs.

Watches remote ``events.jsonl`` for ``image_done`` events, downloads each
completed subject's output directory into ``<local_output_dir>/<subject_id>.part``,
verifies file sizes, atomically swaps into place, and optionally deletes the
subject's output (and staged input when ``delete_staged_input`` is enabled)
from the server. Persists state per job so reopening the app resumes remaining
downloads automatically.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import shlex
import shutil
import stat
import threading
import time
from pathlib import Path

from .ssh_client import RemoteSSHClient, win_long_path


DOWNLOAD_POLL_INTERVAL_SEC = 2.0
PROGRESS_THROTTLE_SEC = 0.25

TERMINAL_SUBJECT_STATES = {"done", "failed", "skipped", "cancelled"}


def _safe_job_key(raw: str) -> str:
    base = str(raw or "").strip().rstrip("/").split("/")[-1]
    if base.startswith("remote_"):
        base = base[len("remote_"):]
    return re.sub(r"[^A-Za-z0-9._-]+", "_", base) or "job"


def _is_valid_subject_id(subject_id: str) -> bool:
    if not subject_id or subject_id in {".", ".."}:
        return False
    if any(sep in subject_id for sep in ("/", "\\", "\x00")):
        return False
    if ".." in subject_id:
        return False
    return True


def _is_strict_child(path: str, parent: str) -> bool:
    norm_path = posixpath.normpath(path)
    norm_parent = posixpath.normpath(parent).rstrip("/")
    if not norm_parent or norm_parent in {".", "/"}:
        return False
    return norm_path != norm_parent and norm_path.startswith(norm_parent + "/")


class _DownloadHandle:
    def __init__(self) -> None:
        self.cancelled = threading.Event()
        self.thread: threading.Thread | None = None


class LazyDownloadOrchestrator:
    """Drives per-subject lazy downloads and optional server cleanup for one remote job."""

    def __init__(
        self,
        runner,
        *,
        job_id: str,
        remote_job_dir: str,
        remote_output_dir: str,
        remote_workspace: str,
        local_output_dir: str,
        delete_on_server: bool = True,
        delete_staged_input: bool = False,
        staging_job_dir: str = "",
        staged_input_map: dict[str, str] | None = None,
        max_concurrent: int = 2,
        state_file: str | Path | None = None,
        on_log=None,
    ) -> None:
        self._runner = runner
        self._ssh_config = runner.config.ssh
        self.job_id = str(job_id or "")
        self.job_key = _safe_job_key(remote_job_dir or job_id)
        self.remote_job_dir = str(remote_job_dir or "").rstrip("/")
        self.remote_output_dir = str(remote_output_dir or "").rstrip("/")
        self.remote_workspace = str(remote_workspace or "").rstrip("/")
        self.local_output_dir = str(Path(local_output_dir).expanduser())
        self.delete_on_server = bool(delete_on_server)
        self.delete_staged_input = bool(delete_staged_input)
        self.staging_job_dir = str(staging_job_dir or "").rstrip("/")
        self.staged_input_map = dict(staged_input_map or {})
        self.max_concurrent = max(1, int(max_concurrent))
        self.on_log = on_log or (lambda _line: None)
        self._state_file = Path(state_file) if state_file else None

        self._lock = threading.Lock()
        self._cancel_event = threading.Event()
        self._done_event = threading.Event()
        self._semaphore = threading.BoundedSemaphore(self.max_concurrent)
        self._handles: dict[str, _DownloadHandle] = {}

        self._completed_subjects: set[str] = set()
        self._cleaned_subjects: set[str] = set()
        self._subjects: dict[str, dict[str, object]] = {}
        self._batch_reports_downloaded = False
        self._job_finished = False
        self._reports_warning = ""
        self._load_persisted_state()

        self._thread = threading.Thread(target=self._run, name=f"lazy-download-{self.job_key}", daemon=True)

    # ------------------------------------------------------------------ persistence
    def _load_persisted_state(self) -> None:
        if self._state_file is None or not self._state_file.exists():
            return
        try:
            data = json.loads(self._state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        self._completed_subjects = set(str(s) for s in data.get("completed_subjects", []) if s)
        self._cleaned_subjects = set(str(s) for s in data.get("cleaned_subjects", []) if s)
        self._batch_reports_downloaded = bool(data.get("batch_reports_downloaded", False))
        raw_subjects = data.get("subjects")
        if isinstance(raw_subjects, dict):
            for sid, entry in raw_subjects.items():
                if isinstance(entry, dict):
                    state = str(entry.get("state", "pending"))
                    # Interrupted in-flight transfers become pending so recovery retries them.
                    if state in {"downloading", "cleaning"}:
                        state = "pending"
                    self._subjects[str(sid)] = {
                        "subject": str(entry.get("subject") or sid),
                        "state": state,
                        "pct": float(entry.get("pct") or 0.0),
                        "cleaned": bool(entry.get("cleaned", False)),
                        "warning": str(entry.get("warning") or ""),
                        "error": str(entry.get("error") or ""),
                        "input_file": str(entry.get("input_file") or ""),
                    }

    def _persist_state(self) -> None:
        if self._state_file is None:
            return
        with self._lock:
            payload = {
                "job_id": self.job_id,
                "job_key": self.job_key,
                "remote_job_dir": self.remote_job_dir,
                "remote_output_dir": self.remote_output_dir,
                "remote_workspace": self.remote_workspace,
                "local_output_dir": self.local_output_dir,
                "delete_on_server": self.delete_on_server,
                "delete_staged_input": self.delete_staged_input,
                "staging_job_dir": self.staging_job_dir,
                "staged_input_map": self.staged_input_map,
                "completed_subjects": sorted(self._completed_subjects),
                "cleaned_subjects": sorted(self._cleaned_subjects),
                "batch_reports_downloaded": self._batch_reports_downloaded,
                "subjects": dict(self._subjects),
                "host": self._ssh_config.host,
                "port": int(self._ssh_config.port),
                "username": self._ssh_config.username,
                "remote_python": getattr(self._runner.config, "remote_python", "python3"),
                "key_path": self._ssh_config.key_path,
            }
        try:
            self._state_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._state_file.with_name(f"{self._state_file.name}.{threading.get_ident()}.tmp")
            tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            os.replace(tmp, self._state_file)
        except OSError as exc:
            self.on_log(f"Failed to persist lazy download state: {exc}")

    # ------------------------------------------------------------------ public API
    def start(self) -> None:
        self._cleanup_stale_part_dirs()
        self._persist_state()
        self._thread.start()

    def cancel(self) -> None:
        self._cancel_event.set()
        with self._lock:
            handles = list(self._handles.items())
        for _sid, handle in handles:
            handle.cancelled.set()
        for _sid, handle in handles:
            if handle.thread and handle.thread.is_alive():
                handle.thread.join(timeout=5)
        self._cleanup_stale_part_dirs()
        self._done_event.set()

    def retry(self, subject_id: str | None = None) -> list[str]:
        """Retry one failed subject or all failed subjects."""
        targets: list[tuple[str, str]] = []
        with self._lock:
            for sid, entry in self._subjects.items():
                if subject_id and sid != subject_id:
                    continue
                if entry.get("state") == "failed" and sid not in self._handles:
                    entry["state"] = "pending"
                    entry["pct"] = 0.0
                    entry["error"] = ""
                    entry["warning"] = ""
                    targets.append((sid, str(entry.get("input_file") or "")))
        if not targets:
            return []
        self._persist_state()

        def _run_retries() -> None:
            for sid, inp in targets:
                if self._cancel_event.is_set():
                    break
                self._schedule_subject(sid, inp, cleanup_only=False)
            self._wait_for_active_handles()
            if not self._cancel_event.is_set() and self._job_finished:
                self._download_batch_reports()

        threading.Thread(target=_run_retries, daemon=True).start()
        return [sid for sid, _ in targets]

    def is_active(self) -> bool:
        with self._lock:
            if self._handles:
                return True
            if any(e.get("state") in {"pending", "downloading", "cleaning"} for e in self._subjects.values()):
                return True
            return not self._done_event.is_set() and not self._cancel_event.is_set()

    def is_terminal(self) -> bool:
        return not self.is_active()

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            subjects = [
                {
                    "subject": sid,
                    "state": entry["state"],
                    "pct": entry["pct"],
                    "cleaned": entry["cleaned"],
                    "warning": entry["warning"],
                    "error": entry["error"],
                }
                for sid, entry in sorted(self._subjects.items())
            ]
            done_count = sum(1 for s in subjects if s["state"] == "done")
            failed_count = sum(1 for s in subjects if s["state"] == "failed")
            skipped_count = sum(1 for s in subjects if s["state"] == "skipped")
            active_count = sum(1 for s in subjects if s["state"] in {"pending", "downloading", "cleaning"})
            active = bool(self._handles) or active_count > 0 or (
                not self._done_event.is_set() and not self._cancel_event.is_set()
            )
            return {
                "job_id": self.job_id,
                "remote_job_dir": self.remote_job_dir,
                "local_output_dir": self.local_output_dir,
                "delete_on_server": self.delete_on_server,
                "delete_staged_input": self.delete_staged_input,
                "active": active,
                "terminal": not active,
                "job_finished": self._job_finished,
                "batch_reports_downloaded": self._batch_reports_downloaded,
                "reports_warning": self._reports_warning,
                "done_count": done_count,
                "failed_count": failed_count,
                "skipped_count": skipped_count,
                "total_count": len(subjects),
                "subjects": subjects,
            }

    # ------------------------------------------------------------------ loop
    def _cleanup_stale_part_dirs(self) -> None:
        root = Path(self.local_output_dir)
        if not root.is_dir():
            return
        for item in root.iterdir():
            if item.is_dir() and item.name.endswith(".part"):
                try:
                    shutil.rmtree(item, ignore_errors=True)
                except OSError:
                    pass

    def _run(self) -> None:
        offset = 0
        last_progress = 0.0
        try:
            while not self._cancel_event.is_set():
                now = time.monotonic()
                if now - last_progress >= PROGRESS_THROTTLE_SEC:
                    last_progress = now
                    self._drain_finished()
                events, offset = self._read_events(offset)
                for event in events:
                    if self._cancel_event.is_set():
                        break
                    kind = event.get("kind")
                    if kind == "image_done":
                        self._handle_image_done(event)
                    elif kind in {"batch_done", "job_exit"}:
                        with self._lock:
                            self._job_finished = True
                if not self._job_finished and self._check_remote_terminal():
                    with self._lock:
                        self._job_finished = True
                if self._job_finished:
                    # Final drain of events.jsonl so the last image_done event
                    # emitted right before job_status became terminal is never missed.
                    tail_events, offset = self._read_events(offset)
                    for event in tail_events:
                        if self._cancel_event.is_set():
                            break
                        if event.get("kind") == "image_done":
                            self._handle_image_done(event)
                    self._drain_finished()
                    if not self._has_active_handles():
                        self._download_batch_reports()
                        self._persist_state()
                        return
                time.sleep(DOWNLOAD_POLL_INTERVAL_SEC)
        finally:
            self._done_event.set()

    def _read_events(self, offset: int) -> tuple[list[dict], int]:
        try:
            res = self._runner.read_remote_events(offset=offset)
            if isinstance(res, dict):
                return list(res.get("events", [])), int(res.get("next_offset", offset))
        except Exception as exc:
            self.on_log(f"Lazy download event poll failed: {exc}")
        return [], offset

    def _check_remote_terminal(self) -> bool:
        status_fn = getattr(self._runner, "remote_status", None)
        if not callable(status_fn):
            return False
        try:
            st = status_fn()
            state = str((st or {}).get("state", "")).lower()
            return state in {"completed", "failed", "stopped"}
        except Exception:
            return False

    def _handle_image_done(self, event: dict) -> None:
        subject_id = str(event.get("subject_id") or "").strip()
        input_file = str(event.get("input_file") or "").strip()
        if not _is_valid_subject_id(subject_id):
            self.on_log(f"Lazy download skipped invalid subject_id: {subject_id!r}")
            return

        if not bool(event.get("success")):
            with self._lock:
                self._subjects[subject_id] = {
                    "subject": subject_id,
                    "state": "skipped",
                    "pct": 0.0,
                    "cleaned": False,
                    "warning": "Subject did not succeed — kept on server",
                    "error": "",
                    "input_file": input_file,
                }
            self._persist_state()
            return

        local_subject_dir = Path(self.local_output_dir) / subject_id
        already_downloaded = subject_id in self._completed_subjects and local_subject_dir.is_dir()
        already_cleaned = (not self.delete_on_server) or (subject_id in self._cleaned_subjects)

        if already_downloaded and already_cleaned:
            with self._lock:
                self._subjects[subject_id] = {
                    "subject": subject_id,
                    "state": "done",
                    "pct": 100.0,
                    "cleaned": subject_id in self._cleaned_subjects,
                    "warning": "",
                    "error": "",
                    "input_file": input_file,
                }
            return

        self._schedule_subject(subject_id, input_file, cleanup_only=already_downloaded)

    def _schedule_subject(self, subject_id: str, input_file: str, *, cleanup_only: bool) -> None:
        with self._lock:
            if subject_id in self._handles:
                return
            existing = self._subjects.get(subject_id)
            if existing and existing.get("state") in {"done", "downloading", "cleaning"} and not cleanup_only:
                return
            handle = _DownloadHandle()
            self._handles[subject_id] = handle
            self._subjects[subject_id] = {
                "subject": subject_id,
                "state": "cleaning" if cleanup_only else "downloading",
                "pct": 99.5 if cleanup_only else 0.0,
                "cleaned": False,
                "warning": "",
                "error": "",
                "input_file": input_file,
            }
        self._persist_state()
        self._semaphore.acquire()
        if self._cancel_event.is_set():
            self._semaphore.release()
            return
        handle.thread = threading.Thread(
            target=self._download_one,
            args=(subject_id, input_file, handle, cleanup_only),
            daemon=True,
        )
        handle.thread.start()

    def _set_subject_fields(self, subject_id: str, **fields) -> None:
        with self._lock:
            if subject_id in self._subjects:
                self._subjects[subject_id] = {**self._subjects[subject_id], **fields}

    def _download_one(
        self,
        subject_id: str,
        input_file: str,
        handle: _DownloadHandle,
        cleanup_only: bool,
    ) -> None:
        local_root = win_long_path(self.local_output_dir)
        local_final = local_root / subject_id
        local_part = local_root / f"{subject_id}.part"
        local_old = local_root / f"{subject_id}.old"
        warning_msg = ""
        cleaned = False
        try:
            with RemoteSSHClient(self._ssh_config, self.on_log, use_pool=False) as ssh:
                expanded_out = posixpath.normpath(ssh.expand_path(self.remote_output_dir).rstrip("/"))
                expanded_ws = posixpath.normpath(ssh.expand_path(self.remote_workspace).rstrip("/")) if self.remote_workspace else ""
                remote_subject_dir = posixpath.normpath(posixpath.join(expanded_out, subject_id))

                if not cleanup_only:
                    local_root.mkdir(parents=True, exist_ok=True)
                    if local_part.exists():
                        shutil.rmtree(local_part, ignore_errors=True)
                    self._download_subject_dir(ssh, remote_subject_dir, local_part, subject_id, handle)
                    if handle.cancelled.is_set():
                        raise RuntimeError("cancelled")
                    self._atomic_swap(local_part, local_final, local_old, subject_id)
                    with self._lock:
                        self._completed_subjects.add(subject_id)
                    self._persist_state()

                if self.delete_on_server:
                    self._set_subject_fields(subject_id, state="cleaning", pct=99.5)
                    cleaned, warning_msg = self._cleanup_server_subject(
                        ssh,
                        subject_id=subject_id,
                        input_file=input_file,
                        remote_subject_dir=remote_subject_dir,
                        expanded_out=expanded_out,
                        expanded_ws=expanded_ws,
                    )
                    if cleaned:
                        with self._lock:
                            self._cleaned_subjects.add(subject_id)

            self._set_subject_fields(
                subject_id,
                state="done",
                pct=100.0,
                cleaned=cleaned,
                warning=warning_msg,
                error="",
            )
            self._persist_state()
            self.on_log(f"Lazy downloaded subject: {subject_id}" + (" (server cleaned)" if cleaned else ""))
        except Exception as exc:
            if local_part.exists():
                shutil.rmtree(local_part, ignore_errors=True)
            cancelled = handle.cancelled.is_set()
            self._set_subject_fields(
                subject_id,
                state="cancelled" if cancelled else "failed",
                error="" if cancelled else str(exc),
            )
            self._persist_state()
            if not cancelled:
                self.on_log(f"Lazy download FAILED for {subject_id}: {exc}")
        finally:
            self._semaphore.release()

    def _download_subject_dir(
        self,
        ssh: RemoteSSHClient,
        remote_dir: str,
        local_part: Path,
        subject_id: str,
        handle: _DownloadHandle,
    ) -> None:
        files: list[tuple[str, Path, int]] = []

        def _collect(r_dir: str, l_dir: Path) -> None:
            l_dir.mkdir(parents=True, exist_ok=True)
            for item in ssh.sftp.listdir_attr(r_dir):
                if stat.S_ISLNK(item.st_mode):
                    continue
                r_path = posixpath.join(r_dir, item.filename)
                l_path = l_dir / item.filename
                if stat.S_ISDIR(item.st_mode):
                    _collect(r_path, l_path)
                else:
                    files.append((r_path, l_path, int(item.st_size or 0)))

        _collect(remote_dir, local_part)
        total_bytes = sum(size for _r, _l, size in files) or 1
        completed = 0
        for r_path, l_path, expected_size in files:
            if handle.cancelled.is_set():
                raise RuntimeError("cancelled")
            base = completed

            def _progress(transferred: int, _total: int, _base: int = base) -> None:
                pct = round(min((_base + transferred) / total_bytes * 99.0, 99.0), 1)
                self._set_subject_fields(subject_id, pct=pct)

            ssh.download_file_with_progress(r_path, l_path, callback=_progress)
            if l_path.stat().st_size != expected_size:
                raise OSError(
                    f"Size mismatch for {l_path.name}: expected {expected_size}, got {l_path.stat().st_size}"
                )
            completed += expected_size

    def _atomic_swap(self, local_part: Path, local_final: Path, local_old: Path, subject_id: str) -> None:
        if local_old.exists():
            try:
                shutil.rmtree(local_old)
            except PermissionError as exc:
                raise PermissionError(f"Close open files in {subject_id} and retry") from exc
        if local_final.exists():
            try:
                local_final.rename(local_old)
            except PermissionError as exc:
                raise PermissionError(f"Close open files in {subject_id} and retry") from exc
        try:
            local_part.rename(local_final)
        except PermissionError as exc:
            if local_old.exists() and not local_final.exists():
                try:
                    local_old.rename(local_final)
                except OSError:
                    pass
            raise PermissionError(f"Close open files in {subject_id} and retry") from exc
        if local_old.exists():
            shutil.rmtree(local_old, ignore_errors=True)

    def _cleanup_server_subject(
        self,
        ssh: RemoteSSHClient,
        *,
        subject_id: str,
        input_file: str,
        remote_subject_dir: str,
        expanded_out: str,
        expanded_ws: str,
    ) -> tuple[bool, str]:
        warnings: list[str] = []
        # Strict containment: output dir must be a strict child of expanded_out,
        # and if expanded_ws is set, also inside expanded_ws (unless user explicitly placed output outside).
        if not _is_strict_child(remote_subject_dir, expanded_out):
            return False, "Skipped server cleanup: unsafe output path"
        if expanded_ws and expanded_out.startswith(expanded_ws + "/") and not _is_strict_child(remote_subject_dir, expanded_ws):
            return False, "Skipped server cleanup: output outside workspace"

        code = ssh.run(f"rm -rf {shlex.quote(remote_subject_dir)}", check=False)
        if code != 0:
            warnings.append("Saved locally; could not delete output on server (permission denied)")

        if self.delete_staged_input and self.staging_job_dir:
            expanded_staging = posixpath.normpath(ssh.expand_path(self.staging_job_dir).rstrip("/"))
            staged_path = self.staged_input_map.get(subject_id) or input_file
            if staged_path:
                expanded_staged = posixpath.normpath(ssh.expand_path(staged_path).rstrip("/"))
                staged_subject_dir = posixpath.normpath(posixpath.dirname(expanded_staged))
                if _is_strict_child(staged_subject_dir, expanded_staging):
                    in_code = ssh.run(f"rm -rf {shlex.quote(staged_subject_dir)}", check=False)
                    if in_code != 0:
                        warnings.append("Could not delete staged input on server")

        if warnings:
            return False, "; ".join(warnings)
        return True, ""

    def _download_batch_reports(self) -> None:
        if self._batch_reports_downloaded:
            return
        local_root = win_long_path(self.local_output_dir)
        local_root.mkdir(parents=True, exist_ok=True)
        try:
            with RemoteSSHClient(self._ssh_config, self.on_log, use_pool=False) as ssh:
                expanded_out = posixpath.normpath(ssh.expand_path(self.remote_output_dir).rstrip("/"))
                for csv_name in (
                    "stats_vectors_summary.csv",
                    "stats_vectors_wide.csv",
                    "neuroflow_observations.tsv",
                    "neuroflow_observations.jsonl",
                ):
                    ssh.download_file_if_exists(posixpath.join(expanded_out, csv_name), local_root / csv_name)
                if hasattr(self._runner, "_download_job_artifacts"):
                    self._runner._download_job_artifacts(ssh, local_root)
            with self._lock:
                self._batch_reports_downloaded = True
                self._reports_warning = ""
            self._persist_state()
        except Exception as exc:
            with self._lock:
                self._reports_warning = f"Could not download batch reports: {exc}"
            self.on_log(self._reports_warning)

    def _has_active_handles(self) -> bool:
        with self._lock:
            return any(h.thread and h.thread.is_alive() for h in self._handles.values())

    def _wait_for_active_handles(self) -> None:
        while True:
            self._drain_finished()
            with self._lock:
                threads = [h.thread for h in self._handles.values() if h.thread and h.thread.is_alive()]
            if not threads:
                return
            for t in threads:
                t.join(timeout=0.5)

    def _drain_finished(self) -> None:
        with self._lock:
            finished = [
                sid
                for sid, handle in self._handles.items()
                if handle.thread and not handle.thread.is_alive()
            ]
            for sid in finished:
                self._handles.pop(sid, None)
