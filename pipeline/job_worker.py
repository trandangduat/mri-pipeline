from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

from .config import BatchImageResult, ExportConfig, PipelineConfig, StatsVectorConfig
from .jobs import read_json, write_json
from .discovery import _derive_subject_id, _discover_mri_files, build_subject_id_map
from .presets import (
    PIPELINE_MODE_ALIASES,
    PRESET_CONFIGS,
    infer_pipeline_mode_from_tools,
    normalize_stats_vector_config_for_pipeline_mode,
)
from .reports import BatchReportContext, cache_subject_stats, write_batch_reports
from .runner import run_batch_pipeline, run_pipeline


def _append_line(path: Path, line: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def _atomic_write_json(path: Path, data: dict) -> None:
    tmp_path = path.with_suffix(f".tmp_{os.getpid()}")
    write_json(tmp_path, data)
    try:
        tmp_path.replace(path)
    except OSError:
        pass


def _save_job_summary(job_dir: Path, total: int, image_states: dict[str, str], state: str = "running") -> dict[str, object]:
    success = sum(s == "success" for s in image_states.values())
    failed = sum(s == "failed" for s in image_states.values())
    running = sum(s == "running" for s in image_states.values()) if state == "running" else 0
    stopped = sum(s == "stopped" for s in image_states.values()) + (max(0, total - len(image_states)) if state == "stopped" else 0)
    if state == "completed" and success == 0 and failed == 0 and stopped == 0:
        success = total
    if state == "stopped" and stopped == 0 and success == 0 and failed == 0:
        stopped = total
    pending = max(0, total - success - failed - running - stopped)
    summary = {
        "total": total,
        "success": success,
        "failed": failed,
        "running": running,
        "stopped": stopped,
        "interrupted": stopped,
        "pending": pending,
        "image_states": dict(image_states),
        "updated_at": time.time(),
    }
    _atomic_write_json(job_dir / "job_summary.json", summary)
    return summary


def _finalize_job_summary(job_dir: Path, state: str) -> None:
    sum_file = job_dir / "job_summary.json"
    if sum_file.exists():
        try:
            data = read_json(sum_file, {})
            if isinstance(data, dict):
                total = int(data.get("total", 0))
                image_states = data.get("image_states") or {}
                _save_job_summary(job_dir, total, image_states, state)
        except Exception:
            pass


def _emit_event(job_dir: Path, kind: str, **payload) -> None:
    event = {"kind": kind, "time": time.time(), **payload}
    _append_line(job_dir / "events.jsonl", json.dumps(event, ensure_ascii=False))


def _emit_metric(job_dir: Path, **payload) -> None:
    event = {"kind": "metrics", "time": time.time(), **payload}
    _append_line(job_dir / "metrics.jsonl", json.dumps(event, ensure_ascii=False))


def _log(job_dir: Path, message: str) -> None:
    ts = time.strftime("%H:%M:%S")
    _append_line(job_dir / "run.log", f"[{ts}] {message}")


def _write_status(job_path: Path, **updates) -> None:
    status_path = job_path / "job_status.json"
    status = read_json(status_path, {})
    status.update(updates)
    status["updated_at"] = time.time()
    write_json(status_path, status)


def _delete_restart_outputs(req: dict, job_dir: Path) -> None:
    output_dir = Path(req.get("effective_output_dir", req["output_dir"])).resolve()
    mode = req.get("mode")
    subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
    subject_ids: list[str]
    if mode == "file":
        subject_ids = [req.get("subject_id") or subject_id_map.get(req["input_file"]) or _derive_subject_id(req["input_file"])]
    elif mode == "files":
        files = req.get("input_files", [])
        subject_id_map = subject_id_map or build_subject_id_map(files, req.get("input_dir", ""))
        subject_ids = [subject_id_map.get(path, _derive_subject_id(path)) for path in files]
    else:
        files = _discover_mri_files(req.get("input_dir", ""), recursive=req.get("recursive", True))
        subject_id_map = subject_id_map or build_subject_id_map(files, req.get("input_dir", ""))
        subject_ids = [subject_id_map.get(path, _derive_subject_id(path)) for path in files]

    for subject_id in subject_ids:
        subject_dir = output_dir / subject_id
        if subject_dir.exists():
            _log(job_dir, f"Restart: removing {subject_dir}")
            shutil.rmtree(subject_dir)


def _run_job(job_dir: Path, req: dict, is_lazy_watch: bool = False) -> int:
    req['console_log_version'] = 1
    stop_file = job_dir / "stop_requested"
    mode = req.get("mode")
    output_dir = req.get("effective_output_dir", req.get("output_dir", ""))
    pipeline_mode = PIPELINE_MODE_ALIASES.get(str(req.get("pipeline_mode") or ""), str(req.get("pipeline_mode") or ""))
    if pipeline_mode == "Custom" and req.get("neuroflow_enabled") and not req.get("neuroflow_preset_file"):
        inferred_mode = infer_pipeline_mode_from_tools(req.get("selected_tools"))
        if inferred_mode != "Custom":
            pipeline_mode = inferred_mode
            req["pipeline_mode"] = inferred_mode
    if pipeline_mode != "Custom" and pipeline_mode in PRESET_CONFIGS:
        selected_tools = dict(PRESET_CONFIGS[pipeline_mode]["tools"])
        req["selected_tools"] = selected_tools
        req["pipeline_mode"] = pipeline_mode
    else:
        selected_tools = req.get("selected_tools", {})
    write_json(job_dir / 'job_config.json', req)
    export_config = ExportConfig.from_dict(req.get("export_config"))
    stats_vector_config = StatsVectorConfig.from_dict(
        normalize_stats_vector_config_for_pipeline_mode(pipeline_mode, req.get("stats_vector_config"))
    )

    image_states: dict[str, str] = {}
    init_files = req.get("input_files", []) if mode == "files" else ([req.get("input_file")] if mode == "file" and req.get("input_file") else [])
    total_images = [max(1 if mode == "file" else 0, len(init_files))]
    _save_job_summary(job_dir, total_images[0], image_states, "running")

    stage_start_times: dict[tuple[str, str], float] = {}

    def progress_cb(stage: str, status: str, pct: float, msg: str) -> None:
        _log(job_dir, f"{status.upper()} {stage}: {msg}")
        subj_match = re.match(r"^\[([^\]]+)\]", msg) if msg else None
        subj_key = subj_match.group(1).strip() if subj_match else ""
        norm_status = status.lower()
        elapsed_sec = None
        if norm_status in ("start", "started", "running"):
            stage_start_times[(subj_key, stage)] = time.time()
        elif norm_status in ("success", "done", "ok", "completed", "failed", "error", "stopped"):
            start_t = stage_start_times.pop((subj_key, stage), None)
            if start_t is not None:
                elapsed_sec = round(max(0.0, time.time() - start_t), 1)
        if elapsed_sec is None and msg:
            match = re.search(r"done in\s+([\d.]+)\s*s", msg, re.I)
            if match:
                try:
                    elapsed_sec = float(match.group(1))
                except Exception:
                    pass
        payload = {"stage": stage, "status": status, "pct": pct, "msg": msg}
        if subj_key:
            payload["subject_id"] = subj_key
        if elapsed_sec is not None:
            payload["elapsed_sec"] = elapsed_sec
        _emit_event(job_dir, "progress", **payload)

    def build_log_cb(msg: str) -> None:
        _log(job_dir, f"DOCKER: {msg}")

    def metrics_cb(stage: str, tool: str, cpu_pct: float | None, ram_bytes: int | None, elapsed: float, container_name: str, subject_id: str | None = None, input_file: str | None = None) -> None:
        payload = {
            "stage": stage,
            "tool": tool,
            "cpu_pct": cpu_pct,
            "ram_bytes": ram_bytes,
            "elapsed": elapsed,
            "container_name": container_name,
            "gpu_pct": 0.0,
        }
        if subject_id:
            payload["subject_id"] = subject_id
        if input_file:
            payload["input_file"] = input_file
        _emit_metric(job_dir, **payload)

    def image_start_cb(input_file: str, idx: int, total: int) -> None:
        _log(job_dir, f"Starting image {idx}/{total}: {input_file}")
        _emit_event(job_dir, "image_start", input_file=input_file, idx=idx, total=total)
        image_states[input_file] = "running"
        total_images[0] = max(total_images[0], total)
        _save_job_summary(job_dir, total_images[0], image_states, "running")

    def image_done_cb(result: BatchImageResult, idx: int, total: int) -> None:
        is_stopped = should_stop() or (bool(result.error) and "stopped" in result.error.lower())
        status = "SUCCESS" if result.success else ("STOPPED" if is_stopped else "FAILED")
        _log(job_dir, f"Done image {idx}/{total}: {result.subject_id} | {status}")

        def _step_tag(step):
            if step.success:
                return "SUCCESS"
            if is_stopped or (bool(step.error) and "stopped" in step.error.lower()):
                return "STOPPED"
            return "FAIL"

        steps_payload = [
            {
                "stage": step.stage,
                "tool": step.tool,
                "status": _step_tag(step).lower(),
                "duration_sec": round(float(step.duration_sec or 0.0), 2),
                **({"peak_cpu_pct": round(float(step.peak_cpu_pct), 2)} if step.peak_cpu_pct is not None else {}),
                **({"peak_ram_bytes": int(step.peak_ram_bytes)} if step.peak_ram_bytes is not None else {}),
                **({"peak_gpu_memory_mib": step.peak_gpu_memory_mib} if step.peak_gpu_memory_mib is not None else {}),
            }
            for step in result.steps
        ]

        status_val = "success" if result.success else ("stopped" if is_stopped else "failed")
        try:
            cache_status = "completed" if result.success else ("interrupted" if is_stopped else "failed")
            cache_subject_stats(job_dir, result.subject_id, result.subject_dir, cache_status)
        except Exception:
            pass
        _emit_event(
            job_dir,
            "image_done",
            steps=steps_payload,
            input_file=result.input_file,
            subject_id=result.subject_id,
            success=result.success,
            duration_sec=result.duration_sec,
            idx=idx,
            total=total,
            status=status_val,
            log_text="\n".join(
                [f"[{step.stage}] {step.tool} - {_step_tag(step)} ({step.duration_sec:.1f}s)" for step in result.steps]
            ),
        )
        image_states[result.input_file] = status_val
        total_images[0] = max(total_images[0], total)
        _save_job_summary(job_dir, total_images[0], image_states, "running")

    def should_stop() -> bool:
        return stop_file.exists()

    if req.get("restart", False):
        _delete_restart_outputs(req, job_dir)

    dataset_root = req.get("input_dir", "")

    if req.get("neuroflow_enabled"):
        from .neuroflow_adapter import is_neuroflow_supported, run_neuroflow_batch

        if is_lazy_watch:
            _log(job_dir, "NeuroFLOW scheduler is not supported for lazy-watch jobs yet.")
            return 1
        lazy_upload = bool(req.get("lazy_upload"))

        def image_awaiting_input_cb(input_file: str, subject_id: str, stage: str) -> None:
            _log(job_dir, f"Awaiting input upload {subject_id} (stage: {stage})")
            _emit_event(job_dir, "image_awaiting_input", input_file=input_file, subject_id=subject_id, stage=stage)

        if not is_neuroflow_supported(req):
            _log(
                job_dir,
                f"Selected pipeline mode '{req.get('pipeline_mode')}' does not have a predefined NeuroFLOW preset; falling back to standard pipeline execution.",
            )
        else:
            if mode == "file":
                files = [req.get("input_file", "")]
                subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
                if req.get("subject_id") and files[0]:
                    subject_id_map = {**subject_id_map, files[0]: req.get("subject_id")}
            elif mode == "files":
                files = list(req.get("input_files", []))
                subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
                if not subject_id_map:
                    subject_id_map = build_subject_id_map(files, req.get("input_dir", ""))
            else:
                files = _discover_mri_files(req.get("input_dir", ""), recursive=bool(req.get("recursive", True)))
                subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
                if not subject_id_map:
                    subject_id_map = build_subject_id_map(files, req.get("input_dir", ""))
            files = [path for path in files if path]
            if not files:
                _log(job_dir, "No MRI files found for NeuroFLOW run.")
                return 1
            _log(job_dir, f"Starting NeuroFLOW scheduled run with {len(files)} image(s).")
            results = run_neuroflow_batch(
                job_dir=job_dir,
                req=req,
                input_files=files,
                subject_id_map=subject_id_map,
                on_progress=progress_cb,
                on_build_log=build_log_cb,
                on_image_start=image_start_cb,
                on_image_awaiting_input=image_awaiting_input_cb if lazy_upload else None,
                on_image_done=image_done_cb,
                on_metrics=metrics_cb,
                should_stop=should_stop,
            )
            failed = [result for result in results if not result.success]
            if should_stop():
                return 0
            return 1 if failed else 0
    
    if is_lazy_watch:
        input_dir = req.get("input_dir", "")
        if not input_dir:
            _log(job_dir, "Lazy watch requires an input_dir.")
            return 1
        _log(job_dir, f"Starting LAZY WATCH on directory: {input_dir}")
        processed_files = set()
        done_marker = Path(input_dir) / ".upload_done"
        
        while not should_stop():
            files = _discover_mri_files(input_dir, recursive=bool(req.get("recursive", True)))
            # Exclude .tmp files from processing
            files = [f for f in files if not f.endswith(".tmp")]
            new_files = [f for f in files if f not in processed_files]
            
            if new_files:
                _log(job_dir, f"Lazy Watch found {len(new_files)} new files to process.")
                subject_id_map = build_subject_id_map(new_files, input_dir)
                results = run_batch_pipeline(
                    console_job_dir=str(job_dir),
                    input_dir=input_dir,
                    output_dir=output_dir,
                    license_dir=req.get("license_dir", ""),
                    device=req.get("device", "cpu"),
                    threads=int(req.get("threads", 4)),
                    ram_percent=int(req.get("ram_percent", 100)),
                    resume=bool(req.get("resume", False)),
                    selected_tools=selected_tools,
                    export_config=export_config,
                    stats_vector_config=stats_vector_config,
                    subject_id_map=subject_id_map,
                    recursive=bool(req.get("recursive", True)),
                    input_files=new_files,
                    on_progress=progress_cb,
                    on_build_log=build_log_cb,
                    on_image_start=image_start_cb,
                    on_image_done=image_done_cb,
                    on_metrics=metrics_cb,
                    should_stop=should_stop,
                    batch_config=req,
                )
                for f in new_files:
                    processed_files.add(f)
            else:
                if done_marker.exists():
                    _log(job_dir, "Lazy Watch: .upload_done marker found and no new files to process. Exiting.")
                    break
                time.sleep(2.0)
        return 0

    if mode == "file":
        input_file = req.get("input_file", "")
        subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
        subject_id = req.get("subject_id") or subject_id_map.get(input_file) or _derive_subject_id(input_file)
        if not input_file:
            _log(job_dir, "No input_file specified for file mode.")
            return 1
        _log(job_dir, f"Running single file: {input_file} (Subject: {subject_id})")
        image_start_cb(input_file, 1, 1)
        config = PipelineConfig(
            console_job_dir=str(job_dir),
            input_file=input_file,
            output_dir=output_dir,
            subject_id=subject_id,
            license_dir=req.get("license_dir", ""),
            device=req.get("device", "cpu"),
            threads=int(req.get("threads", 4)),
            ram_percent=int(req.get("ram_percent", 100)),
            runtime_ram_bytes=req.get("runtime_ram_bytes"),
            resume=bool(req.get("resume", False)),
            export_config=export_config,
            stats_vector_config=stats_vector_config,
            selected_tools=selected_tools,
        )
        results = run_pipeline(config, on_progress=progress_cb, on_build_log=build_log_cb, on_metrics=metrics_cb, should_stop=should_stop)
        success = bool(results) and all(step.success for step in results)
        image_result = BatchImageResult(input_file, subject_id, str(Path(output_dir) / subject_id), success, 0.0, results)
        write_batch_reports(
            BatchReportContext(
                output_dir=output_dir,
                input_files=[input_file],
                batch_results=[image_result],
                subject_id_map={input_file: subject_id},
                dataset_root=dataset_root,
                stats_vector_config=stats_vector_config,
                job_dir=str(job_dir),
            )
        )
        image_done_cb(image_result, 1, 1)
        return 0 if success else 1

    if mode == "files":
        files = list(req.get("input_files", []))
        input_dir = req.get("input_dir", "")
        recursive = True
    else:
        input_dir = req.get("input_dir", "")
        recursive = bool(req.get("recursive", True))
        files = _discover_mri_files(input_dir, recursive=recursive)

    if not files:
        _log(job_dir, f"No MRI files found in: {input_dir}")
        return 1

    _log(job_dir, f"Found {len(files)} MRI files. Running sequentially.")
    subject_id_map = req.get("subject_id_map") if isinstance(req.get("subject_id_map"), dict) else {}
    if not subject_id_map:
        subject_id_map = build_subject_id_map(files, input_dir)
    results = run_batch_pipeline(
        console_job_dir=str(job_dir),
        input_dir=input_dir,
        output_dir=output_dir,
        license_dir=req.get("license_dir", ""),
        device=req.get("device", "cpu"),
        threads=int(req.get("threads", 4)),
        ram_percent=int(req.get("ram_percent", 100)),
        resume=bool(req.get("resume", False)),
        selected_tools=selected_tools,
        export_config=export_config,
        stats_vector_config=stats_vector_config,
        subject_id_map=subject_id_map,
        recursive=recursive,
        input_files=files,
        on_progress=progress_cb,
        on_build_log=build_log_cb,
        on_image_start=image_start_cb,
        on_image_done=image_done_cb,
        on_metrics=metrics_cb,
        should_stop=should_stop,
        batch_config=req,
    )
    failed = [result for result in results if not result.success]
    if should_stop():
        return 0
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run one MRI GUI job in a detached worker process.")
    parser.add_argument("--job-config", required=True)
    parser.add_argument("--lazy-watch", action="store_true", help="Watch input_dir for new files and process them immediately")
    args = parser.parse_args(argv)

    config_path = Path(args.job_config).resolve()
    job_dir = config_path.parent
    req = read_json(config_path, {})
    start = time.time()
    code = 1
    if req.get("run_target") == "Local":
        import psutil
        write_json(job_dir / "worker_identity.json", {
            "pid": os.getpid(), "create_time": psutil.Process().create_time(),
        })
    with open(job_dir / "pid.txt", "w", encoding="utf-8") as f:
        f.write(str(os.getpid()))
    _write_status(job_dir, state="running", pid=os.getpid(), started_at=start, job_dir=str(job_dir), output_dir=req.get("output_dir", ""))
    _log(job_dir, f"Background job started: {job_dir}")
    try:
        from .source_revision import record_job_source
        record_job_source(job_dir)
        code = _run_job(job_dir, req, args.lazy_watch)
        stop_file = job_dir / "stop_requested"
        if stop_file.exists():
            state = "stopped"
            code = 0
        else:
            state = "completed" if code == 0 else "failed"
        _write_status(job_dir, state=state, exit_code=code, finished_at=time.time(), duration_sec=time.time() - start)
        if (job_dir / 'neuroflow_workspace.sqlite').exists():
            from .benchmark_reports import write_scheduler_benchmarks
            write_scheduler_benchmarks(job_dir, req)
        _finalize_job_summary(job_dir, state)
    except Exception as exc:
        stop_file = job_dir / "stop_requested"
        if stop_file.exists():
            state = "stopped"
            code = 0
            _write_status(job_dir, state="stopped", exit_code=0, finished_at=time.time(), duration_sec=time.time() - start)
            _log(job_dir, f"Background job stopped upon request: {exc}")
        else:
            state = "failed"
            code = 1
            _write_status(job_dir, state="failed", exit_code=1, error=f"{type(exc).__name__}: {exc}", finished_at=time.time(), duration_sec=time.time() - start)
            _log(job_dir, f"ERROR: {type(exc).__name__}: {exc}")
        _finalize_job_summary(job_dir, state)
    with open(job_dir / "exit_code.txt", "w", encoding="utf-8") as f:
        f.write(str(code))
    return code


if __name__ == "__main__":
    sys.exit(main())
