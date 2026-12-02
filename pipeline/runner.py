from __future__ import annotations

import logging
import os
import csv
import re
import shutil
import time
from datetime import datetime
from pathlib import Path
from typing import Callable
from .stats import StatsGenerator, StatsResult, VECTOR_SPECS
from .reports import write_batch_reports, BatchReportContext

from .export import _export_stage_outputs, _safe_export_stem
from .config import (
    BatchImageResult,
    EXTERNAL_MNI_VOLUME_ATLASES,
    EXPORT_OUTPUT_ITEMS,
    ExportConfig,
    STAT_VECTOR_DEFS,
    StatsVectorConfig,
    MetricsCallback,
    MNI_ATLAS_DIR,
    PipelineConfig,
    ProgressCallback,
    PROJECT_ROOT,
    StepResult,
    SURFACE_ATLAS_DIR,
    ToolContext,
)
from .registry import (
    STAGE_LABELS,
    STAGE_ORDER,
    TOOL_DEFS,
    is_tool_enabled,
    stage_order_for_tools,
    thickness_atlas_needs_assets,
    tool_display_name,
)
from .docker_ops import require_image
from .executor import ExecutionRequest, LocalDockerExecutor
from .tool_output import create_capture
from .state import PipelineTracker, StageResult
from .discovery import (
    _derive_subject_id,
    _dicom_files_in_series,
    _discover_mri_files,
    _duplicate_basenames,
    _first_dicom_file_in_series,
    build_subject_id_map,
)
from .utils import (
    _safe_container_name,
)
from .workspace import (
    _check_output_workspace,
    _describe_subject_files,
    _find_output_file,
    _organize_output,
    _repair_host_permissions,
)
from .reports import (
    _append_step_log,
    _format_bytes,
    _write_batch_benchmark_reports,
    _write_pipeline_metrics_log,
)
from .hardware import (
    _total_ram_bytes,
)


log = logging.getLogger(__name__)


def _resolve_mni_atlas_dir() -> Path:
    from app_backend.atlases import candidate_mni_atlas_dirs, sync_mni_atlas_luts_to_data_dir
    for cand in candidate_mni_atlas_dirs():
        if cand.is_dir() and any(cand.glob("*.nii*")):
            sync_mni_atlas_luts_to_data_dir(cand)
            return cand
    for cand in candidate_mni_atlas_dirs():
        if cand.is_dir() and any(cand.iterdir()):
            sync_mni_atlas_luts_to_data_dir(cand)
            return cand
    return Path(os.environ.get("MRI_PIPELINE_MNI_ATLAS_DIR", str(MNI_ATLAS_DIR))).expanduser()


def _resolve_surface_atlas_dir() -> Path:
    from app_backend.atlases import candidate_surface_atlas_dirs
    for cand in candidate_surface_atlas_dirs():
        if cand.is_dir() and any(cand.iterdir()):
            return cand
    return Path(os.environ.get("MRI_PIPELINE_SURFACE_ATLAS_DIR", str(SURFACE_ATLAS_DIR))).expanduser()


def _selected_stats_atlases(config: PipelineConfig) -> list[str]:
    return [
        atlas
        for atlases in config.stats_vector_config.atlases.values()
        for atlas in atlases
    ]




def _docker_memory_limit_bytes(ram_percent: int, runtime_ram_bytes: int | None = None) -> int | None:
    pct = max(1, min(int(ram_percent), 100))
    if pct >= 100 and runtime_ram_bytes is None:
        return None
    total = runtime_ram_bytes if runtime_ram_bytes is not None else _total_ram_bytes()
    if not total:
        return None
    return max(1, int(total * pct / 100))


def _resume_exports(config, stage, subject_dir, outputs, tracker, progress, pct=0.0):
    exported, error = _export_stage_outputs(
        subject_dir, stage, outputs, config.export_config,
        license_dir=config.license_dir, only_missing=True,
    )
    tracker.add_exported_outputs(stage, exported, error)
    if error and progress:
        progress(stage, "running", pct, f"Export warning: {error}")


def _build_execution_request(
    *,
    tool_key: str,
    tool: dict,
    config: PipelineConfig,
    subject_dir: str,
    logs_dir: str,
    input_for_next_step: str | None,
    license_mount: list[tuple[str, str]],
    memory_limit_bytes: int | None,
    should_stop: Callable[[], bool] | None = None,
) -> ExecutionRequest:
    if input_for_next_step is None:
        input_abs = Path(config.input_file).expanduser().resolve()
        dicom_files = _dicom_files_in_series(input_abs)
        docker_input_abs = _first_dicom_file_in_series(input_abs) or input_abs
        host_input_dir = str(input_abs.parent)
        input_rel = docker_input_abs.relative_to(input_abs.parent).as_posix()
        input_path = f"/input/{input_rel}"
        dicom_list_path = ""
        if dicom_files:
            dicom_list_file = Path(logs_dir) / "dicom_input_files.txt"
            dicom_list_file.write_text(
                "\n".join(f"/input/{path.relative_to(input_abs.parent).as_posix()}" for path in dicom_files) + "\n",
                encoding="utf-8",
            )
            dicom_list_path = "/work/logs/dicom_input_files.txt"
        mounts: list[tuple[str, str]] = [(host_input_dir, "/input")]
    else:
        rel = Path(os.path.relpath(input_for_next_step, subject_dir)).as_posix()
        input_path = f"/work/{rel}"
        dicom_list_path = ""
        mounts = []

    mounts.append((subject_dir, "/output"))
    mounts.append((subject_dir, "/work"))
    if tool.get("needs_license") and license_mount:
        mounts.extend(license_mount)
    for rel, container in tool.get("extra_mounts", {}).items():
        host = os.path.join(subject_dir, "mri", rel)
        Path(host).mkdir(parents=True, exist_ok=True)
        mounts.append((host, container))
    norm_vol = PROJECT_ROOT / "normalize_volumes.py"
    if not norm_vol.is_file():
        raise RuntimeError(
            "Required application resource normalize_volumes.py is missing. Repair the NeuroFlow installation."
        )
    mounts.append((str(norm_vol), "/app/normalize_volumes.py"))
    for resource_name in ("cat12_tissue_flags.txt", "cat12_roi_mapping.txt"):
        resource = PROJECT_ROOT / "info" / resource_name
        if tool_key in {"cat12_volume_stats_extraction", "cat12_full_stats_extraction"} and not resource.is_file():
            raise RuntimeError(f"Required CAT12 resource {resource_name} is missing.")
        if resource.is_file():
            mounts.append((str(resource), f"/app/info/{resource_name}"))
    selected_atlases = _selected_stats_atlases(config)
    needs_mni_atlas_assets = any(
        atlas in EXTERNAL_MNI_VOLUME_ATLASES and VECTOR_SPECS.get(atlas, {}).get("atlas_nifti")
        for atlas in selected_atlases
    )
    if needs_mni_atlas_assets:
        atlas_dir = _resolve_mni_atlas_dir()
        if not atlas_dir.is_dir():
            raise RuntimeError(
                "The selected MNI atlas content is not installed. Provide the required atlas assets, then retry."
            )
        mounts.append((str(atlas_dir), "/atlases"))
    if any(thickness_atlas_needs_assets(atlas) for atlas in selected_atlases):
        surface_atlas_dir = _resolve_surface_atlas_dir()
        if not surface_atlas_dir.is_dir():
            raise RuntimeError(
                "The selected surface atlas content is not installed. Provide the required atlas assets, then retry."
            )
        mounts.append((str(surface_atlas_dir), "/atlas-assets"))

    args = [
        "--input",
        input_path,
        "--output-dir",
        "/output",
        "--work-dir",
        "/work",
        "--subject-id",
        config.subject_id,
        "--threads",
        str(config.threads),
        "--device",
        config.device,
    ]
    command = tool.get("command")
    if "command_builder" in tool:
        ctx = ToolContext(
            input_path=input_path,
            subject_id=config.subject_id,
            threads=config.threads,
            device=config.device,
            dicom_list_path=dicom_list_path,
            enabled_stats={
                **dict(config.stats_vector_config.enabled_stats),
                "selected_atlases": selected_atlases,
            },
        )
        command = [tool.get("shell", "bash"), "-c", tool["command_builder"](ctx)]
        args = []

    container_parts = ["mri", config.subject_id, tool_key]
    if config.container_name_suffix:
        container_parts.append(config.container_name_suffix)
    return ExecutionRequest(
        image=tool["image"],
        args=args,
        mounts=mounts,
        command=command,
        entrypoint=tool.get("entrypoint"),
        gpus=(config.device == "gpu" or config.device == "cuda"),
        memory_bytes=memory_limit_bytes,
        container_name=_safe_container_name(*container_parts),
        timeout=int(tool.get("timeout", 7200)),
        should_stop=should_stop,
        gpu_device_id=config.gpu_device_id,
        cpu_thread_limit=config.cpu_thread_limit,
        output_capture=create_capture(config, next((s for s, t in config.selected_tools.items() if t == tool_key), tool_key), tool_key),
        image_receipt_path=(str(Path(config.console_job_dir) / 'container_images' /
                                (_safe_container_name(*container_parts) + '.json'))
                            if config.console_job_dir else ''),
    )


def _subject_workspace(config: PipelineConfig) -> tuple[str, str, str, str]:
    subject_dir = os.path.join(os.path.abspath(config.output_dir), config.subject_id)
    mri_dir = os.path.join(subject_dir, "mri")
    stats_dir = os.path.join(subject_dir, "stats")
    logs_dir = os.path.join(subject_dir, "logs")
    for directory in (mri_dir, stats_dir, logs_dir):
        Path(directory).mkdir(parents=True, exist_ok=True)
    return subject_dir, mri_dir, stats_dir, logs_dir


def run_pipeline_stage(
    config: PipelineConfig,
    stage: str,
    input_for_stage: str | None = None,
    on_progress: ProgressCallback | None = None,
    on_build_log: Callable[[str], None] | None = None,
    on_metrics: MetricsCallback | None = None,
    executor: LocalDockerExecutor | None = None,
    tracker: PipelineTracker | None = None,
    stage_idx: int | None = None,
    total_stages: int | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> tuple[StepResult, str | None]:
    """Run one configured pipeline stage and return its next-stage input."""

    def progress(stage_name: str, status: str, pct: float, msg: str) -> None:
        if on_progress:
            on_progress(stage_name, status, pct, msg)
        log.info("[%s] %s (%.0f%%) %s", stage_name, status, pct * 100, msg)

    if stage not in STAGE_ORDER:
        return StepResult(stage=stage, tool="", success=False, duration_sec=0.0, error="unknown stage"), input_for_stage
    tool_key = config.selected_tools.get(stage)
    if not tool_key:
        return StepResult(stage=stage, tool="", success=True, duration_sec=0.0, error="skipped"), input_for_stage
    if tool_key not in TOOL_DEFS:
        return StepResult(stage=stage, tool=tool_key, success=False, duration_sec=0.0, error="unknown tool"), input_for_stage
    if not is_tool_enabled(tool_key):
        return StepResult(stage=stage, tool=tool_key, success=True, duration_sec=0.0, error="tool disabled"), input_for_stage

    subject_dir, _mri_dir, _stats_dir, logs_dir = _subject_workspace(config)
    workspace_ok, workspace_msg = _check_output_workspace(subject_dir, config.input_file)
    if not workspace_ok:
        progress("preflight", "failed", 0, workspace_msg)
        result = StepResult(stage="preflight", tool="output_workspace", success=False, duration_sec=0.0, error=workspace_msg)
        _write_pipeline_metrics_log(logs_dir, config, subject_dir, [result], time.time(), time.time())
        return result, input_for_stage

    tracker = tracker or PipelineTracker(logs_dir, config, subject_dir)
    tool = TOOL_DEFS[tool_key]
    license_mount: list[tuple[str, str]] = []
    if config.license_dir:
        lic_path = Path(config.license_dir).absolute()
        license_mount.append((str(lic_path), "/license/license.txt" if lic_path.is_file() else "/license"))

    total = total_stages or len(STAGE_ORDER)
    index = stage_idx if stage_idx is not None else STAGE_ORDER.index(stage)
    stage_pct = index / total if total else 0.0
    if config.resume:
        resumed_output, resumed_outputs = tracker.resume_output_for_stage(
            subject_dir,
            stage,
            tool_key,
            tool["output_files"],
            tool.get("output_globs"),
        )
        if resumed_output:
            _resume_exports(config, stage, subject_dir, resumed_outputs, tracker, progress, stage_pct)
            tracker.mark_stage_completed(
                StageResult(
                    stage=stage,
                    tool=tool_key,
                    success=True,
                    output_file=resumed_output,
                    outputs_found=resumed_outputs,
                    duration_sec=0.0,
                )
            )
            result = StepResult(
                stage=stage,
                tool=tool_key,
                success=True,
                duration_sec=0.0,
                output_file=resumed_output,
                output_files=tool["output_files"],
                log_text="resumed from verified output files",
            )
            progress(stage, "success", (index + 1) / total if total else 1.0, f"Resume: verified outputs and skipped {STAGE_LABELS[stage]} with {tool_display_name(tool_key)}")
            return result, resumed_output

    progress(stage, "running", stage_pct, f"Starting {STAGE_LABELS[stage]} with {tool_display_name(tool_key)}")
    tracker.mark_stage_running(stage, tool_key)

    ok, err = require_image(tool_key)
    if not ok:
        error = f"Image not available: {err}"
        tracker.mark_stage_completed(StageResult(stage=stage, tool=tool_key, success=False, error=error))
        result = StepResult(stage=stage, tool=tool_key, success=False, duration_sec=0, build_duration_sec=0.0, error=error)
        progress(stage, "failed", (index + 1) / total if total else 1.0, f"{STAGE_LABELS[stage]} FAILED: {err}")
        return result, input_for_stage

    memory_limit_bytes = _docker_memory_limit_bytes(max(1, min(int(config.ram_percent), 100)), config.runtime_ram_bytes)
    req = _build_execution_request(
        tool_key=tool_key,
        tool=tool,
        config=config,
        subject_dir=subject_dir,
        logs_dir=logs_dir,
        input_for_next_step=input_for_stage,
        license_mount=license_mount,
        memory_limit_bytes=memory_limit_bytes,
        should_stop=should_stop,
    )

    def _metrics_relay(cpu_pct, ram_bytes, elapsed, container_name=req.container_name or ""):
        if on_metrics:
            try:
                on_metrics(stage, tool_key, cpu_pct, ram_bytes, elapsed, container_name, subject_id=config.subject_id, input_file=config.input_file)
            except TypeError:
                on_metrics(stage, tool_key, cpu_pct, ram_bytes, elapsed, container_name)

    executor_adapter = executor or LocalDockerExecutor()
    exec_result = executor_adapter.execute(req, on_metrics=_metrics_relay if on_metrics else None)
    metrics = exec_result.metrics
    peak_ram = metrics.peak_ram_bytes if metrics else None
    peak_cpu = metrics.peak_cpu_pct if metrics else None
    duration = exec_result.duration_sec
    success = exec_result.success
    error = exec_result.error
    output = exec_result.output
    _repair_host_permissions(subject_dir, tool["image"])
    _organize_output(subject_dir, preserve_dirs={_safe_export_stem(config.export_config.folder, "exports")})

    if not success and output.strip():
        print(f"\n--- DOCKER ERROR LOG ({tool_key}) ---", flush=True)
        for line in output.strip().splitlines()[-20:]:
            print(line, flush=True)
        print("-" * 40, flush=True)

    output_for_next = input_for_stage
    if success:
        found = _find_output_file(subject_dir, tool["output_files"], tool.get("output_globs", []))
        if found:
            output_for_next = found
        else:
            success = False
            expected = ", ".join(tool["output_files"] + tool.get("output_globs", []))
            output_tail = " | ".join(output.strip().splitlines()[-8:]) if output.strip() else "no docker output captured"
            error = f"missing expected output files/patterns: {expected}. Files found: {_describe_subject_files(subject_dir)}. Docker output tail: {output_tail}"

    outputs_found = tracker.find_existing_outputs(subject_dir, tool["output_files"], tool.get("output_globs", [])) if success else []
    exported_outputs: list[str] = []
    export_error = ""
    if success:
        exported_outputs, export_error = _export_stage_outputs(subject_dir, stage, outputs_found, config.export_config, license_dir=config.license_dir)
        if export_error:
            progress(stage, "running", (index + 1) / total if total else 1.0, f"Export warning: {export_error}")

    tracker.mark_stage_completed(StageResult(
        stage=stage,
        tool=tool_key,
        success=success,
        output_file=output_for_next if success and output_for_next else "",
        outputs_found=outputs_found,
        error=error,
        duration_sec=duration,
    ))
    if success and (exported_outputs or export_error):
        tracker.add_exported_outputs(stage, exported_outputs, export_error)

    metric_lines = [
        f"Stage: {stage}",
        f"Tool: {tool_display_name(tool_key)}",
        f"Duration: {duration:.1f}s",
        f"Build: 0.0s",
        f"Selected CPU threads: {config.threads}",
        f"Docker CPU quota: {req.cpu_thread_limit if req.cpu_thread_limit is not None else 'unlimited'}",
        f"RAM limit: {_format_bytes(memory_limit_bytes)} ({config.ram_percent}%)" if memory_limit_bytes else f"RAM limit: unlimited ({config.ram_percent}%)",
        f"Peak RAM: {_format_bytes(peak_ram)}",
        f"Mean RAM: {_format_bytes(metrics.avg_ram_bytes) if metrics else 'n/a'}",
        f"P95 RAM: {_format_bytes(metrics.p95_ram_bytes) if metrics else 'n/a'}",
        f"Peak CPU: {peak_cpu:.0f}%" if peak_cpu is not None else "Peak CPU: n/a",
        f"Mean CPU: {metrics.avg_cpu_pct:.1f}%" if metrics and metrics.avg_cpu_pct is not None else "Mean CPU: n/a",
        f"P95 CPU: {metrics.p95_cpu_pct:.1f}%" if metrics and metrics.p95_cpu_pct is not None else "P95 CPU: n/a",
        f"Exit code: {exec_result.return_code}",
    ]
    if req.gpus:
        metric_lines.append(f"Peak GPU memory (sampled MiB): {metrics.peak_gpu_memory_mib if metrics else 'n/a'}")
        metric_lines.append(f"GPU telemetry: {metrics.gpu_telemetry if metrics else 'unavailable'}")
    if exported_outputs:
        metric_lines.append("Exported outputs: " + "; ".join(exported_outputs))
    if export_error:
        metric_lines.append("Export warning: " + export_error)
    if output.strip():
        metric_lines.append(f"\n--- Output ---\n{output[-3000:]}")
    _append_step_log(logs_dir, tool_key, metric_lines)

    if req.output_capture:
        req.output_capture.finish(success, error, exec_result.return_code)
    result = StepResult(
        stage=stage,
        tool=tool_key,
        success=success,
        duration_sec=duration,
        output_file=output_for_next if success and output_for_next else "",
        build_duration_sec=0.0,
        peak_ram_bytes=peak_ram,
        avg_ram_bytes=metrics.avg_ram_bytes if metrics else None,
        p95_ram_bytes=metrics.p95_ram_bytes if metrics else None,
        peak_cpu_pct=peak_cpu,
        avg_cpu_pct=metrics.avg_cpu_pct if metrics else None,
        p95_cpu_pct=metrics.p95_cpu_pct if metrics else None,
        log_text=output[-2000:] if output else "",
        output_files=tool["output_files"],
        error=error,
        return_code=exec_result.return_code,
        peak_gpu_memory_mib=metrics.peak_gpu_memory_mib if metrics else None,
        gpu_telemetry=metrics.gpu_telemetry if metrics else None,
        container_name=getattr(exec_result, 'container_name', req.container_name),
        image_identity=getattr(exec_result, 'image_identity', None),
        cpu_sample_count=getattr(metrics, 'cpu_sample_count', None),
        ram_sample_count=getattr(metrics, 'ram_sample_count', None),
    )
    if success:
        msg = f"{STAGE_LABELS[stage]} done in {duration:.0f}s"
        progress(stage, "success", (index + 1) / total if total else 1.0, msg)
    elif error == "stopped by request" or (should_stop and should_stop()):
        progress(stage, "stopped", (index + 1) / total if total else 1.0, f"{STAGE_LABELS[stage]} STOPPED: {error}")
    else:
        progress(stage, "failed", (index + 1) / total if total else 1.0, f"{STAGE_LABELS[stage]} FAILED: {error}")
    return result, output_for_next




































































def run_pipeline(
    config: PipelineConfig,
    on_progress: ProgressCallback | None = None,
    on_build_log: Callable[[str], None] | None = None,
    on_metrics: MetricsCallback | None = None,
    should_stop: Callable[[], bool] | None = None,
    executor=None,
) -> list[StepResult]:
    started_at = time.time()

    def progress(stage: str, status: str, pct: float, msg: str) -> None:
        if on_progress:
            on_progress(stage, status, pct, msg)
        log.info("[%s] %s (%.0f%%) %s", stage, status, pct * 100, msg)

    subject_dir = os.path.join(os.path.abspath(config.output_dir), config.subject_id)
    mri_dir = os.path.join(subject_dir, "mri")
    stats_dir = os.path.join(subject_dir, "stats")
    logs_dir = os.path.join(subject_dir, "logs")
    for d in (mri_dir, stats_dir, logs_dir):
        Path(d).mkdir(parents=True, exist_ok=True)

    workspace_ok, workspace_msg = _check_output_workspace(subject_dir, config.input_file)
    if not workspace_ok:
        progress("preflight", "failed", 0, workspace_msg)
        result = StepResult(stage="preflight", tool="output_workspace", success=False, duration_sec=0.0, error=workspace_msg)
        _write_pipeline_metrics_log(logs_dir, config, subject_dir, [result], started_at, time.time())
        return [result]
    log.info(workspace_msg)

    tracker = PipelineTracker(logs_dir, config, subject_dir)
    tracker.mark_started(config.selected_tools)

    license_mount: list[tuple[str, str]] = []
    if config.license_dir:
        lic_path = Path(config.license_dir).absolute()
        license_mount.append((str(lic_path), "/license/license.txt" if lic_path.is_file() else "/license"))

    results: list[StepResult] = []
    input_for_next_step: str | None = None
    stage_order = stage_order_for_tools(config.selected_tools)
    total_stages = len(stage_order)
    paused = False
    ram_percent = max(1, min(int(config.ram_percent), 100))
    memory_limit_bytes = _docker_memory_limit_bytes(ram_percent, config.runtime_ram_bytes)

    for stage_idx, stage in enumerate(stage_order):
        tool_key = config.selected_tools.get(stage)
        if not tool_key:
            progress(stage, "success", (stage_idx + 1) / total_stages, f"Skipped {STAGE_LABELS[stage]}: no tool selected")
            continue
        if tool_key not in TOOL_DEFS:
            continue
        if not is_tool_enabled(tool_key):
            progress(stage, "success", (stage_idx + 1) / total_stages, f"Skipping disabled tool: {tool_display_name(tool_key)}")
            continue

        tool = TOOL_DEFS[tool_key]
        stage_pct = stage_idx / total_stages

        if config.resume:
            resumed_output, resumed_outputs = tracker.resume_output_for_stage(
                subject_dir,
                stage,
                tool_key,
                tool["output_files"],
                tool.get("output_globs")
            )
            if resumed_output:
                _resume_exports(config, stage, subject_dir, resumed_outputs, tracker, progress, stage_pct)
                input_for_next_step = resumed_output
                from .state import StageResult
                tracker.mark_stage_completed(StageResult(
                    stage=stage,
                    tool=tool_key,
                    success=True,
                    output_file=resumed_output,
                    outputs_found=resumed_outputs,
                    duration_sec=0.0
                ))
                results.append(StepResult(stage=stage, tool=tool_key, success=True, duration_sec=0.0, output_files=tool["output_files"], log_text="resumed from verified output files"))
                progress(stage, "success", (stage_idx + 1) / total_stages, f"Resume: verified outputs and skipped {STAGE_LABELS[stage]} with {tool_display_name(tool_key)}")
                continue

        progress(stage, "running", stage_pct, f"Starting {STAGE_LABELS[stage]} with {tool_display_name(tool_key)}")
        tracker.mark_stage_running(stage, tool_key)

        ok, err = require_image(tool_key)
        if not ok:
            error = f"Image not available: {err}"
            from .state import StageResult
            tracker.mark_stage_completed(StageResult(stage=stage, tool=tool_key, success=False, error=error))
            results.append(StepResult(stage=stage, tool=tool_key, success=False, duration_sec=0, build_duration_sec=0.0, error=error))
            progress(stage, "failed", (stage_idx + 1) / total_stages, f"{STAGE_LABELS[stage]} FAILED: {err}")
            break

        executor_adapter = executor or LocalDockerExecutor()
        req = _build_execution_request(
            tool_key=tool_key,
            tool=tool,
            config=config,
            subject_dir=subject_dir,
            logs_dir=logs_dir,
            input_for_next_step=input_for_next_step,
            license_mount=license_mount,
            memory_limit_bytes=memory_limit_bytes,
            should_stop=should_stop,
        )

        def _metrics_relay(cpu_pct, ram_bytes, elapsed, container_name=req.container_name or ""):
            if on_metrics:
                try:
                    on_metrics(stage, tool_key, cpu_pct, ram_bytes, elapsed, container_name, subject_id=config.subject_id, input_file=config.input_file)
                except TypeError:
                    on_metrics(stage, tool_key, cpu_pct, ram_bytes, elapsed, container_name)

        exec_result = executor_adapter.execute(req, on_metrics=_metrics_relay if on_metrics else None)
        
        peak_ram = exec_result.metrics.peak_ram_bytes if exec_result.metrics else None
        peak_cpu = exec_result.metrics.peak_cpu_pct if exec_result.metrics else None
        duration = exec_result.duration_sec
        metrics = exec_result.metrics
        success = exec_result.success
        error = exec_result.error
        output = exec_result.output
        _repair_host_permissions(subject_dir, tool["image"])
        
        _organize_output(subject_dir, preserve_dirs={_safe_export_stem(config.export_config.folder, "exports")})
        
        if not success and output.strip():
            print(f"\n--- DOCKER ERROR LOG ({tool_key}) ---", flush=True)
            for line in output.strip().splitlines()[-20:]:
                print(line, flush=True)
            print("-" * 40, flush=True)

        if success:
            found = _find_output_file(subject_dir, tool["output_files"], tool.get("output_globs", []))
            if found:
                input_for_next_step = found
            else:
                success = False
                expected = ", ".join(tool["output_files"] + tool.get("output_globs", []))
                output_tail = " | ".join(output.strip().splitlines()[-8:]) if output.strip() else "no docker output captured"
                error = f"missing expected output files/patterns: {expected}. Files found: {_describe_subject_files(subject_dir)}. Docker output tail: {output_tail}"

        outputs_found = tracker.find_existing_outputs(subject_dir, tool["output_files"], tool.get("output_globs", [])) if success else []
        exported_outputs: list[str] = []
        export_error = ""
        if success:
            exported_outputs, export_error = _export_stage_outputs(subject_dir, stage, outputs_found, config.export_config, license_dir=config.license_dir)
            if export_error:
                progress(stage, "running", (stage_idx + 1) / total_stages, f"Export warning: {export_error}")
        from .state import StageResult
        result = StageResult(
            stage=stage,
            tool=tool_key,
            success=success,
            output_file=input_for_next_step if success and input_for_next_step else "",
            outputs_found=outputs_found,
            error=error,
            duration_sec=duration
        )
        tracker.mark_stage_completed(result)
        if success and (exported_outputs or export_error):
            tracker.add_exported_outputs(stage, exported_outputs, export_error)

        step_log_lines = [
            f"Stage: {stage}",
            f"Tool: {tool_display_name(tool_key)}",
            f"Duration: {duration:.1f}s",
            f"Build: 0.0s",
            f"RAM limit: {_format_bytes(memory_limit_bytes)} ({ram_percent}%)" if memory_limit_bytes else f"RAM limit: unlimited ({ram_percent}%)",
            f"Peak RAM: {_format_bytes(peak_ram)}",
            f"Mean RAM: {_format_bytes(metrics.avg_ram_bytes)}",
            f"P95 RAM: {_format_bytes(metrics.p95_ram_bytes)}",
            f"Peak CPU: {peak_cpu:.0f}%" if peak_cpu is not None else "Peak CPU: n/a",
            f"Mean CPU: {metrics.avg_cpu_pct:.1f}%" if metrics.avg_cpu_pct is not None else "Mean CPU: n/a",
            f"P95 CPU: {metrics.p95_cpu_pct:.1f}%" if metrics.p95_cpu_pct is not None else "P95 CPU: n/a",
            f"Exit code: {exec_result.return_code}",
        ]
        if exported_outputs:
            step_log_lines.append("Exported outputs: " + "; ".join(exported_outputs))
        if export_error:
            step_log_lines.append("Export warning: " + export_error)
        if output.strip():
            step_log_lines.append(f"\n--- Output ---\n{output[-3000:]}")
        _append_step_log(logs_dir, tool_key, step_log_lines)

        if req.output_capture:
            req.output_capture.finish(success, error, exec_result.return_code)
        results.append(StepResult(stage=stage, tool=tool_key, success=success, duration_sec=duration, build_duration_sec=0.0, peak_ram_bytes=peak_ram, avg_ram_bytes=metrics.avg_ram_bytes, p95_ram_bytes=metrics.p95_ram_bytes, peak_cpu_pct=peak_cpu, avg_cpu_pct=metrics.avg_cpu_pct, p95_cpu_pct=metrics.p95_cpu_pct, log_text=output[-2000:] if output else "", output_files=tool["output_files"], error=error, return_code=exec_result.return_code))

        if success:
            msg = f"{STAGE_LABELS[stage]} done in {duration:.0f}s"
            progress(stage, "success", (stage_idx + 1) / total_stages, msg)
            if should_stop and should_stop():
                paused = True
                tracker.mark_paused(stage)
                progress("pipeline", "paused", (stage_idx + 1) / total_stages, f"Paused after {STAGE_LABELS[stage]}. Resume will verify outputs and continue from the next incomplete stage.")
                break
        else:
            if error == "stopped by request" or (should_stop and should_stop()):
                progress(stage, "stopped", (stage_idx + 1) / total_stages, f"{STAGE_LABELS[stage]} STOPPED: {error}")
            else:
                progress(stage, "failed", (stage_idx + 1) / total_stages, f"{STAGE_LABELS[stage]} FAILED: {error}")
            break

    if paused:
        tracker.mark_paused()
    else:
        success = bool(results and all(r.success for r in results))
        tracker.mark_completed(success)
    generator = StatsGenerator(config.stats_vector_config)
    result = generator.generate(subject_dir, config.subject_id)
    generated_vectors, vector_warnings = result.files, result.warnings
    if generated_vectors or vector_warnings:
        tracker.set_stats_vectors(generated_vectors, vector_warnings)
        if vector_warnings:
            _append_step_log(logs_dir, "stats_vectors", ["Stats vector warnings:", *vector_warnings])
        if generated_vectors:
            _append_step_log(logs_dir, "stats_vectors", ["Generated stats vectors:", *generated_vectors])
    _write_pipeline_metrics_log(logs_dir, config, subject_dir, results, started_at, time.time())
    return results


def _unique_subject_id(input_file: str, used_subject_ids: set[str], dataset_root: str = "", duplicate_basenames: set[str] | None = None) -> str:
    base = _derive_subject_id(input_file, dataset_root, duplicate_basenames)
    subject_id = base
    counter = 2
    while subject_id in used_subject_ids:
        subject_id = f"{base}_{counter}"
        counter += 1
    used_subject_ids.add(subject_id)
    return subject_id


def run_batch_pipeline(
    input_dir: str,
    output_dir: str,
    license_dir: str = "",
    device: str = "cpu",
    threads: int = 4,
    ram_percent: int = 100,
    selected_tools: dict[str, str] | None = None,
    resume: bool = False,
    recursive: bool = True,
    input_files: list[str] | None = None,
    export_config: ExportConfig | None = None,
    stats_vector_config: StatsVectorConfig | None = None,
    subject_id_map: dict[str, str] | None = None,
    on_progress: ProgressCallback | None = None,
    on_build_log: Callable[[str], None] | None = None,
    on_image_done: Callable[[BatchImageResult, int, int], None] | None = None,
    on_image_start: Callable[[str, int, int], None] | None = None,
    on_metrics: MetricsCallback | None = None,
    should_stop: Callable[[], bool] | None = None,
    batch_config: dict | None = None,
    console_job_dir: str = "",
) -> list[BatchImageResult]:
    if input_files is None:
        input_files = _discover_mri_files(input_dir, recursive=recursive)
    used_subject_ids: set[str] = set()
    batch_results: list[BatchImageResult] = []
    total = len(input_files)
    dup_basenames = _duplicate_basenames(input_files)
    dataset_root = str(Path(input_dir).expanduser().resolve())
    benchmark_config = dict(batch_config or {})
    benchmark_config.setdefault("version", 1)
    benchmark_config.setdefault("input_dir", input_dir)
    benchmark_config.setdefault("output_dir", output_dir)
    benchmark_config.setdefault("effective_output_dir", output_dir)
    benchmark_config.setdefault("license_dir", license_dir)
    benchmark_config.setdefault("device", device)
    benchmark_config.setdefault("threads", threads)
    benchmark_config.setdefault("ram_percent", ram_percent)
    benchmark_config.setdefault("selected_tools", selected_tools or PipelineConfig("", "", "").selected_tools)
    benchmark_config.setdefault("export_config", (export_config or ExportConfig()).to_dict())
    benchmark_config.setdefault("stats_vector_config", (stats_vector_config or StatsVectorConfig()).to_dict())
    benchmark_config.setdefault("recursive", recursive)
    benchmark_config.setdefault("input_file_count", total)
    report_stats_config = stats_vector_config or StatsVectorConfig()
    current_input_file = ""
    ctx = BatchReportContext(output_dir=output_dir, input_files=input_files, batch_results=batch_results, subject_id_map=subject_id_map, dataset_root=dataset_root, stats_vector_config=report_stats_config, running_input_file=current_input_file, job_dir=str(console_job_dir or ""))
    write_batch_reports(ctx)

    for idx, input_file in enumerate(input_files, start=1):
        current_input_file = input_file
        if should_stop and should_stop():
            break
        subject_id = (subject_id_map or {}).get(input_file) or (subject_id_map or {}).get(str(Path(input_file).resolve()))
        if subject_id:
            used_subject_ids.add(subject_id)
        else:
            subject_id = _unique_subject_id(input_file, used_subject_ids, dataset_root, dup_basenames)
        subject_dir = os.path.join(os.path.abspath(output_dir), subject_id)
        started_at = time.time()
        if on_image_start:
            on_image_start(input_file, idx, total)
        if on_progress:
            on_progress("batch", "running", (idx - 1) / total if total else 0, f"Starting image {idx}/{total}: {input_file}")
        ctx = BatchReportContext(output_dir=output_dir, input_files=input_files, batch_results=batch_results, subject_id_map=subject_id_map, dataset_root=dataset_root, stats_vector_config=report_stats_config, running_input_file=input_file if 'input_file' in locals() else '', job_dir=str(console_job_dir or ""))
        write_batch_reports(ctx)

        try:
            config = PipelineConfig(input_file=input_file, output_dir=output_dir, subject_id=subject_id, license_dir=license_dir, device=device, threads=threads, ram_percent=ram_percent, resume=resume, export_config=export_config or ExportConfig(), stats_vector_config=stats_vector_config or StatsVectorConfig(), selected_tools=selected_tools or PipelineConfig(input_file, output_dir, subject_id).selected_tools)
            config.runtime_ram_bytes = (batch_config or {}).get("runtime_ram_bytes")
            config.console_job_dir = console_job_dir
            steps = run_pipeline(config, on_progress=on_progress, on_build_log=on_build_log, on_metrics=on_metrics, should_stop=should_stop)
            success = bool(steps) and all(step.success for step in steps)
            if should_stop and should_stop() and not success:
                error = "Job stopped before all pipeline stages completed"
            else:
                error = "" if success else "one or more pipeline steps failed"
        except Exception as exc:
            failed_duration = time.time() - started_at
            success = False
            error = str(exc)
            steps = [StepResult(stage="pipeline", tool="pipeline", success=False, duration_sec=failed_duration, error=error)]
            logs_dir = Path(subject_dir) / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            with open(logs_dir / "pipeline_metrics.log", "w", encoding="utf-8") as f:
                f.write("MRI Pipeline Metrics\n")
                f.write(f"Input file: {os.path.abspath(input_file)}\n")
                f.write(f"Subject ID: {subject_id}\n")
                f.write(f"Subject output: {subject_dir}\n")
                f.write(f"Started: {datetime.fromtimestamp(started_at).isoformat(timespec='seconds')}\n")
                f.write(f"Finished: {datetime.now().isoformat(timespec='seconds')}\n")
                f.write("Status: FAILED\n")
                f.write(f"Error: {error}\n")
            _write_pipeline_metrics_log(str(logs_dir), PipelineConfig(input_file=input_file, output_dir=output_dir, subject_id=subject_id, license_dir=license_dir, device=device, threads=threads, ram_percent=ram_percent, selected_tools=selected_tools or PipelineConfig(input_file, output_dir, subject_id).selected_tools), subject_dir, steps, started_at, time.time())

        image_result = BatchImageResult(input_file=input_file, subject_id=subject_id, subject_dir=subject_dir, success=success, duration_sec=time.time() - started_at, steps=steps, error=error)
        batch_results.append(image_result)
        ctx = BatchReportContext(output_dir=output_dir, input_files=input_files, batch_results=batch_results, subject_id_map=subject_id_map, dataset_root=dataset_root, stats_vector_config=report_stats_config, running_input_file=input_file if 'input_file' in locals() else '', job_dir=str(console_job_dir or ""))
        write_batch_reports(ctx)
        if on_image_done:
            on_image_done(image_result, idx, total)
    if batch_results:
        _write_batch_benchmark_reports(output_dir, batch_results, benchmark_config)
    return batch_results
