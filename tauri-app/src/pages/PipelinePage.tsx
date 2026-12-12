import React, {useRef} from 'react';
import {toast} from 'sonner';
import {
  Workflow, FolderInput, FolderOpen, Folder, FolderPlus, Save, Loader2, Upload,
  SlidersHorizontal, Eye, EyeOff, Layers, Plus, Check, X, Search, BarChart3, RefreshCw,
  Info, FileText, Server, ArrowRight, ArrowUp, ArrowDown, ArrowUpDown
} from 'lucide-react';
import {openLocalDialog} from '../lib/localBrowse';
import {Panel, Button, Alert, CustomSelect} from '../components/ui';
import {BADGE, inputCls, labelCls} from '../lib/uiTokens';
import {EMPTY_STAGE_VIOLATIONS, validateStageTools} from '../lib/stageValidation';
import {Tooltip, TooltipTrigger, TooltipContent, TooltipProvider} from '@/components/ui/tooltip';
import {SplitPaneForm} from '../components/SplitPaneForm';
import {RuntimeSection} from '../components/RuntimeSection';
import {ExportNamingSection} from '../components/ExportNamingSection';
import {DualPaneTransferModal} from '../components/DualPaneTransferModal';
import {ServerBrowserModal, WideModalOverlay} from '../components/ServerBrowserModal';
import {ModalPortal} from '../components/ModalPortal';
import {useMetadata, useClient, useEnvironment} from '../query/useEnvironment';
import {useRemoteBrowseMutation, useLocalBrowseMutation} from '../query/useRemote';
import {usePipelineFormStore} from '../stores/pipelineFormStore';
import {useJobsStore} from '../stores/jobsStore';
import {useRemoteStore} from '../stores/remoteStore';
import {buildRemotePayload, type RemotePayload} from '../api/runConfig';
import {namedPipelineModePatch} from '../lib/pipelinePresets';
import {buildPresetPayload, defaultConfigName, saveJsonAsDialog} from '../lib/configExport';
import {currentTargetHardware} from '../lib/runtime';
import {isOutputInsideWorkspace, defaultOutputForWorkspace} from '../lib/serverPaths';
import type {RemoteBrowseEntry, RemoteBrowseResponse} from '../types/backend';


function browseJsonFile(inputRef: React.RefObject<HTMLInputElement | null>) {
  if (inputRef.current) inputRef.current.click();
}

function selectedDialogPath(selected: Awaited<ReturnType<typeof openLocalDialog>>) {
  if (Array.isArray(selected)) return selected[0] || '';
  return selected || '';
}

export function PipelineStepsSection() {
  const {data: metadata, isLoading: metaLoading, isError: metaError} = useMetadata();
  const formValues = usePipelineFormStore((s) => s.formValues);
  const setFormField = usePipelineFormStore((s) => s.setFormField);
  const setFormFields = usePipelineFormStore((s) => s.setFormFields);
  const setSelectedStatsAtlases = usePipelineFormStore((s) => s.setSelectedStatsAtlases);

  const licensePath = usePipelineFormStore((s) => s.formValues.licensePath as string | undefined);
  const [showTools, setShowTools] = React.useState(formValues.pipelineMode === 'Custom');
  const [presetInvalid, setPresetInvalid] = React.useState(false);

  const needsLicense = React.useMemo(() => {
    if (!metadata?.tools) return false;
    const stageKeys = metadata.stage_order || [];
    for (const stage of stageKeys) {
      const toolKey = (formValues as Record<string, unknown>)[`stage_${stage}`] as string | undefined;
      if (toolKey && metadata.tools[toolKey]?.needs_license) return true;
    }
    return false;
  }, [metadata, formValues]);

  const stageViolations = React.useMemo(
    () => (metadata ? validateStageTools(metadata, formValues) : EMPTY_STAGE_VIOLATIONS),
    [metadata, formValues],
  );
  const invalidStageIds = React.useMemo(
    () => new Set(stageViolations.map((violation) => violation.stageId)),
    [stageViolations],
  );

  const presetFileInput = useRef<HTMLInputElement>(null);

  const print = (label: string, payload: unknown) => {
    const output = useJobsStore.getState().appendOutput;
    output(`${label}\n${JSON.stringify(payload, null, 2)}\n\n`);
  };

  const handleSavePreset = async () => {
    const payload = buildPresetPayload(metadata, formValues);
    const selectedTools = payload.selected_tools as Record<string, string>;
    if (!selectedTools || Object.keys(selectedTools).length === 0) {
      print('Save preset', {ok: false, error: 'Select at least one pipeline tool before saving a preset.'});
      return;
    }
    const result = await saveJsonAsDialog(defaultConfigName('neuroflow-preset'), payload);
    if (result.ok) {
      print('Saved preset file', {ok: true, path: result.path});
      toast.success('Preset saved successfully');
    } else if (!result.cancelled) {
      print('Save preset failed', {ok: false, error: result.error});
    }
  };

  const handlePipelineModeChange = (mode: string) => {
    if (mode === 'Custom') {
      setShowTools(true);
    }
    const patch = namedPipelineModePatch(metadata, mode);
    setFormFields(patch.formFields);
    if (patch.atlases) {
      setSelectedStatsAtlases(patch.atlases);
    }
  };

  const handleStageToolChange = (stageId: string, toolKey: string) => {
    setShowTools(true);
    if (formValues.pipelineMode === 'Custom') {
      setFormField(`stage_${stageId}`, toolKey);
      return;
    }
    const preset = metadata?.presets?.[formValues.pipelineMode];
    const presetTool = preset?.tools?.[stageId] || '';
    if (toolKey === presetTool) {
      setFormField(`stage_${stageId}`, toolKey);
      return;
    }
    setFormFields({pipelineMode: 'Custom', [`stage_${stageId}`]: toolKey});
  };

  async function handlePresetFile(file?: File | null) {
    if (!file) return;
    try {
      const content = await file.text();
      const preset = JSON.parse(content) as Record<string, unknown>;
      if (!preset || typeof preset !== 'object' || Array.isArray(preset)) {
        throw new Error('Preset file must contain a JSON object.');
      }
      if (
        !preset.selected_tools ||
        typeof preset.selected_tools !== 'object' ||
        Array.isArray(preset.selected_tools)
      ) {
        throw new Error(`"${file.name}" is not a valid preset file (missing "selected_tools" object).`);
      }
      const formFields: Record<string, unknown> = {pipelineMode: 'Custom'};
      for (const [k, v] of Object.entries(preset.selected_tools)) {
        formFields[`stage_${k}`] = v;
      }
      setFormFields(formFields);
      setShowTools(true);
      print('Loaded preset file', {name: file.name, selected_tools: preset.selected_tools});
      toast.success('Preset loaded successfully');
    } catch {
      setPresetInvalid(true);
    }
  }

  return (
    <Panel
      icon={<Workflow className="h-4 w-4 text-cursor-primary" />}
      title="Pipeline Steps"
      className="min-w-0"
    >
      <div className="mb-2.5 flex flex-wrap items-end gap-2">
        <label className={`${labelCls} min-w-[220px] flex-1`}>
          Pipeline preset
          <CustomSelect
            id="pipelineMode"
            name="pipelineMode"
            value={formValues.pipelineMode}
            onChange={(val) => handlePipelineModeChange(val)}
            options={(metadata?.pipeline_modes || []).map((mode) => ({
              value: mode.id,
              label: mode.id,
            }))}
          />
        </label>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pb-0.5">
          <Button
            variant="ghost"
            icon={showTools ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            onClick={() => setShowTools((prev) => !prev)}
          >
            {showTools ? 'Hide Tools' : 'Show Tools'}
          </Button>
          <Button variant="ghost" icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={() => browseJsonFile(presetFileInput)}>
            Load Preset
          </Button>
          <Button
            variant="ghost"
            icon={<Save className="h-3.5 w-3.5" />}
            onClick={handleSavePreset}
          >
            Save Preset
          </Button>
        </div>
        <input
          ref={presetFileInput}
          className="hidden"
          type="file"
          accept="application/json,.json"
          onChange={(e) => {
            handlePresetFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {metaLoading && (
        <div className="rounded-lg border border-cursor-hairline-soft bg-cursor-canvas-soft px-3 py-4 text-center">
          <span className="text-xs text-cursor-muted">Connecting to backend&hellip;</span>
        </div>
      )}
      {!metaLoading && !metaError && showTools && (() => {
        const isCat12Preset = typeof formValues.pipelineMode === 'string' && formValues.pipelineMode.startsWith('CAT12 +');
        const displayedStages = (metadata?.stages || []).filter((stage) => {
          if (!isCat12Preset) return true;
          return ['segmentation', 'stats_extraction'].includes(stage.id);
        });

        return (
          <div className="grid border border-cursor-hairline rounded-md">
            {displayedStages.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-cursor-muted">No pipeline stages found.</div>
            )}
            {displayedStages.map((stage) => {
              const tools = metadata?.tools_by_stage?.[stage.id] || [];
              const selectedToolKey = ((formValues as Record<string, unknown>)[`stage_${stage.id}`] as string) || '';
              const isUnavailable = selectedToolKey === '';
              const isInvalid = invalidStageIds.has(stage.id);
              const stageLabel = isCat12Preset
                ? stage.id === 'segmentation'
                  ? 'CAT12 Processing'
                  : stage.id === 'stats_extraction'
                    ? 'CAT12 Statistics'
                    : stage.label
                : stage.label;
              return (
                <div
                  key={stage.id}
                  className={`grid items-center gap-x-3 gap-y-1.5 border-b border-cursor-hairline-soft px-3 py-1.5 last:border-b-0 grid-cols-[minmax(11rem,0.5fr)_minmax(13rem,1fr)] ${isInvalid ? 'border-l-2 border-l-cursor-semantic-error bg-cursor-semantic-error/10' : isUnavailable ? 'bg-cursor-canvas-soft/70 border-l-2 border-l-cursor-hairline-strong' : 'bg-cursor-surface-card'}`}
                >
                  <div className="flex min-h-8 items-center">
                    <strong className={`font-medium text-xs leading-none ${isInvalid ? 'text-cursor-semantic-error' : isUnavailable ? 'text-cursor-muted' : 'text-cursor-ink'}`}>{stageLabel}</strong>
                  </div>
                  <CustomSelect
                    name={`stage_${stage.id}`}
                    value={selectedToolKey}
                    onChange={(val) => handleStageToolChange(stage.id, val)}
                    options={[
                      {value: '', label: 'Not available'},
                      ...tools.map((toolKey) => {
                        const tool = metadata?.tools?.[toolKey];
                        return {
                          value: toolKey,
                          label: tool?.display_name || toolKey,
                        };
                      }),
                    ]}
                  />
                </div>
              );
            })}
          </div>
        );
      })()}
      {stageViolations.length > 0 && (
        <Alert severity="error" className="mt-2.5">
          <p className="m-0 font-semibold text-sm">Invalid tool combination</p>
          <ul className="m-0 mt-1 list-disc space-y-1 pl-4 text-sm">
            {stageViolations.map((violation) => {
              const stageLabel = metadata?.stages?.find((stage) => stage.id === violation.stageId)?.label;
              return (
                <li key={`${violation.stageId}:${violation.toolKey}`}>
                  {stageLabel ? `${stageLabel}: ` : ''}
                  {violation.reason}
                </li>
              );
            })}
          </ul>
        </Alert>
      )}
      {needsLicense && (
        <div className="mt-2.5 flex flex-wrap items-end gap-2">
          <label className={`${labelCls} min-w-[min(100%,14rem)] flex-1`}>
            <span className="flex min-h-4 items-center gap-1">
              <span>FreeSurfer license (license.txt)</span>
              <span className="text-cursor-semantic-error font-medium" title="Required">*</span>
            </span>
            <input
              id="licensePath"
              name="licensePath"
              type="text"
              value={licensePath || ''}
              readOnly
              placeholder="Select license.txt via Browse"
              className={`${inputCls} bg-cursor-canvas-soft text-cursor-muted ${
                !licensePath ? 'border-cursor-semantic-error focus:border-cursor-semantic-error' : ''
              }`}
            />
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="ghost"
              icon={<FolderOpen className="h-3.5 w-3.5" />}
              onClick={async () => {
                try {
                  const selected = await openLocalDialog({
                    multiple: false,
                    currentPath: licensePath,
                    filters: [{name: 'License', extensions: ['txt']}],
                  });
                  const path = selectedDialogPath(selected);
                  if (path) {
                    setFormField('licensePath', path);
                  }
                } catch (err: unknown) {
                  print('License browse failed', {error: (err as Error).message});
                }
              }}
            >
              Browse
            </Button>
            {licensePath && (
              <Button
                variant="ghost"
                onClick={() => setFormField('licensePath', '')}
              >
                Clear
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Invalid Preset File Popup */}
      {presetInvalid && (
        <ModalOverlay onClose={() => setPresetInvalid(false)}>
          <h3 className="m-0 mb-1.5 text-sm font-semibold leading-[1.3] text-cursor-semantic-error">
            Invalid preset file
          </h3>
          <p className="m-0 break-words text-xs leading-relaxed text-cursor-body">
            The selected file is not a valid preset file.
          </p>
          <div className="mt-3 flex items-center justify-end">
            <Button variant="primary" onClick={() => setPresetInvalid(false)}>
              OK
            </Button>
          </div>
        </ModalOverlay>
      )}
    </Panel>
  );
}

export function StatsAtlasSection() {
  const {data: metadata} = useMetadata();
  const formValues = usePipelineFormStore((s) => s.formValues);
  const selectedStatsAtlases = usePipelineFormStore((s) => s.selectedStatsAtlases);
  const setSelectedStatsAtlases = usePipelineFormStore((s) => s.setSelectedStatsAtlases);
  const setFormField = usePipelineFormStore((s) => s.setFormField);
  const order = ['subcortical_volume', 'cortical_volume', 'cortical_thickness'];

  const [atlasPickerStatKey, setAtlasPickerStatKey] = React.useState<string | null>(null);
  const [atlasSearch, setAtlasSearch] = React.useState('');

  const isCustomMode = formValues.pipelineMode === 'Custom';
  const stageStatsExtraction = formValues.stage_stats_extraction as string | undefined;
  const isStatsStageAvailable = Boolean(stageStatsExtraction && stageStatsExtraction.trim().length > 0);

  const removeAtlas = (statKey: string, atlasKey: string) => {
    const current = selectedStatsAtlases[statKey] || [];
    const nextList = current.filter((k) => k !== atlasKey);
    const nextMap = {...selectedStatsAtlases, [statKey]: nextList};
    setSelectedStatsAtlases(nextMap);

    if (formValues.pipelineMode && formValues.pipelineMode !== 'Custom') {
      const presetDefaults = metadata?.presets?.[formValues.pipelineMode]?.default_atlases?.[statKey] || [];
      if (presetDefaults.includes(atlasKey)) {
        setFormField('pipelineMode', 'Custom');
      }
    }
  };

  const addAtlas = (statKey: string, atlasKey: string) => {
    const current = selectedStatsAtlases[statKey] || [];
    if (!current.includes(atlasKey)) {
      const nextList = [...current, atlasKey];
      const nextMap = {...selectedStatsAtlases, [statKey]: nextList};
      setSelectedStatsAtlases(nextMap);

      if (formValues.pipelineMode && formValues.pipelineMode !== 'Custom') {
        const presetCovered = metadata?.presets?.[formValues.pipelineMode]?.stats || [];
        if (!presetCovered.includes(statKey)) {
          setFormField('pipelineMode', 'Custom');
        }
      }
    }
  };

  const toggleAtlas = (statKey: string, atlasKey: string) => {
    const current = selectedStatsAtlases[statKey] || [];
    if (current.includes(atlasKey)) {
      removeAtlas(statKey, atlasKey);
    } else {
      addAtlas(statKey, atlasKey);
    }
  };

  return (
    <Panel
      icon={
        <span className="flex h-4 w-4 items-center text-cursor-primary">
          <BarChart3 className="h-4 w-4" />
        </span>
      }
      title="Stats & Atlas Mapping"
      className="min-w-0"
    >
      <div id="statsAtlasGroups" className="divide-y divide-cursor-hairline-soft">
        {order.map((statKey) => {
          const stat = metadata?.stats_vectors?.[statKey];
          const selectedAtlases = selectedStatsAtlases[statKey] || [];
          const statLabel =
            stat?.label ||
            statKey
              .split('_')
              .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
              .join(' ');
          const showUnavailableWarning = isCustomMode && !isStatsStageAvailable && selectedAtlases.length > 0;

          return (
            <div key={statKey} className="py-2.5 first:pt-0 last:pb-0">
              <div className="grid grid-cols-[1fr_auto] items-center gap-x-2.5 gap-y-2">
                <div className="flex min-h-7 items-center gap-2">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-cursor-primary" />
                  <span className="text-sm font-semibold text-cursor-ink">
                    {statLabel} ({selectedAtlases.length})
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setAtlasPickerStatKey(statKey);
                    setAtlasSearch('');
                  }}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-cursor-hairline bg-cursor-surface-card px-2.5 text-xs font-medium text-cursor-ink transition-colors hover:border-cursor-primary hover:text-cursor-primary hover:bg-cursor-canvas-soft active:scale-[0.98]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Atlas</span>
                </button>

                <div className="col-span-2 flex flex-wrap gap-1.5 pl-3">
                  {selectedAtlases.length ? (
                    selectedAtlases.map((atlasKey) => {
                      const atlas = metadata?.atlases?.[atlasKey] || {key: atlasKey, label: atlasKey};
                      return (
                        <span
                          key={atlasKey}
                          className="group/chip inline-flex items-center gap-1.5 rounded-md border border-cursor-hairline bg-cursor-surface-card py-0.5 pl-2.5 pr-1 text-xs font-medium text-cursor-ink transition-colors hover:border-cursor-hairline-strong shadow-2xs"
                        >
                          <span className="truncate max-w-[20rem]">{atlas.label || atlas.key}</span>
                          <button
                            type="button"
                            onClick={() => removeAtlas(statKey, atlas.key)}
                            className="flex h-4.5 w-4.5 items-center justify-center rounded text-cursor-muted hover:bg-cursor-hairline hover:text-cursor-ink transition-colors"
                            aria-label={`Remove atlas ${atlas.label || atlas.key}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })
                  ) : (
                    <span className="text-xs text-cursor-muted italic">
                      No atlases selected for this metric.
                    </span>
                  )}
                </div>

                {showUnavailableWarning && (
                  <div className="col-span-2 mt-1">
                    <Alert severity="warning" size="sm">
                      This stats vector has selected atlases, but Statistics &amp; Atlas mapping is set to Not available.
                    </Alert>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {atlasPickerStatKey && (() => {
        const pickerStat = metadata?.stats_vectors?.[atlasPickerStatKey];
        const pickerAtlasKeys = Array.isArray(pickerStat?.atlases) ? pickerStat.atlases : [];
        const pickerSelectedAtlases = selectedStatsAtlases[atlasPickerStatKey] || [];
        const pickerLabel =
          pickerStat?.label ||
          atlasPickerStatKey
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');
        const filteredAtlasKeys = pickerAtlasKeys.filter((atlasKey) => {
          const atlas = metadata?.atlases?.[atlasKey] || {key: atlasKey, label: atlasKey};
          // Backend already omits missing content from stats_vectors; keep UI fail-closed too.
          if (atlas.available === false) return false;
          const query = atlasSearch.trim().toLowerCase();
          if (!query) return true;
          return `${atlas.label || ''} ${atlas.key || atlasKey}`.toLowerCase().includes(query);
        });

        return (
          <ModalOverlay className="max-w-[42rem]" onClose={() => { setAtlasPickerStatKey(null); setAtlasSearch(''); }}>
            <div className="flex flex-col max-h-[85vh]">
              {/* Modal Header */}
              <div className="flex items-center justify-between gap-3 border-b border-cursor-hairline pb-2.5 flex-none">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="flex h-7 w-7 items-center justify-center rounded-md bg-cursor-primary/10 text-cursor-primary flex-none">
                    <Layers className="h-4 w-4" />
                  </div>
                  <h3 id="atlas-picker-title" className="m-0 text-base font-semibold leading-tight text-cursor-ink">
                    Add Atlas to {pickerLabel}
                  </h3>
                </div>
                <div className="flex items-center gap-1.5 flex-none">
                  <span className="text-base font-semibold text-cursor-ink">
                    {pickerSelectedAtlases.length} selected
                  </span>
                  <button
                    type="button"
                    onClick={() => { setAtlasPickerStatKey(null); setAtlasSearch(''); }}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-cursor-muted hover:bg-cursor-canvas hover:text-cursor-ink transition-colors"
                    aria-label="Close dialog"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Search Bar */}
              <div className="relative my-2.5 flex-none">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cursor-muted" />
                <input
                  type="text"
                  aria-label="Search atlases"
                  value={atlasSearch}
                  onChange={(e) => setAtlasSearch(e.target.value)}
                  placeholder="Search atlases..."
                  className="w-full rounded-md border border-cursor-hairline bg-cursor-canvas-soft h-8 px-2.5 pl-8 pr-8 text-sm text-cursor-ink placeholder:text-cursor-muted focus:border-cursor-primary focus:bg-cursor-surface-card focus:outline-none focus:ring-1 focus:ring-cursor-primary transition-colors"
                />
                {atlasSearch && (
                  <button
                    type="button"
                    onClick={() => setAtlasSearch('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-cursor-muted hover:text-cursor-ink"
                    title="Clear search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {/* Atlases List */}
              <div className="max-h-[30rem] space-y-1.5 overflow-y-auto pr-1">
                {filteredAtlasKeys.length ? (
                  (() => {
                    const pickerSelectedSet = new Set(pickerSelectedAtlases);
                    return filteredAtlasKeys.map((atlasKey) => {
                    const atlas = metadata?.atlases?.[atlasKey] || {key: atlasKey, label: atlasKey};
                    const isSelected = pickerSelectedSet.has(atlasKey);
                    const isUnavailable = atlas.available === false;
                    return (
                      <button
                        key={atlasKey}
                        type="button"
                        disabled={isUnavailable}
                        title={isUnavailable ? atlas.unavailable_reason || 'Atlas content is not installed' : undefined}
                        onClick={() => {
                          if (isUnavailable) return;
                          toggleAtlas(atlasPickerStatKey, atlasKey);
                        }}
                        className={`flex w-full items-center gap-2.5 rounded-md border px-2.5 py-2 text-left transition-colors ${
                          isUnavailable
                            ? 'cursor-not-allowed border-cursor-hairline bg-cursor-canvas-soft/70 text-cursor-muted opacity-70'
                            : isSelected
                              ? 'cursor-pointer border-cursor-primary/50 bg-cursor-primary/[0.04] text-cursor-ink hover:bg-cursor-primary/[0.08]'
                              : 'cursor-pointer border-cursor-hairline bg-cursor-surface-card text-cursor-ink hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div
                            className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded transition-colors ${
                              isSelected
                                ? 'bg-cursor-primary text-white'
                                : 'border border-cursor-hairline-strong bg-cursor-surface-card group-hover:border-cursor-primary'
                            }`}
                          >
                            {isSelected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                          </div>
                          <div className="min-w-0 flex-1">
                            <span
                              className={`block truncate text-sm font-semibold ${
                                isSelected ? 'text-cursor-primary' : 'text-cursor-ink'
                              }`}
                            >
                              {atlas.label || atlas.key}
                            </span>
                            <span className="block truncate text-xs text-cursor-muted">{atlas.key}</span>
                          </div>
                        </div>
                      </button>
                    );
                  });
                  })()
                ) : (
                  <p className="py-6 text-center text-xs italic text-cursor-muted">
                    No atlases match "{atlasSearch}".
                  </p>
                )}
              </div>

              {/* Modal Footer */}
              <div className="mt-3 flex items-center justify-end flex-none">
                <button
                  type="button"
                  onClick={() => { setAtlasPickerStatKey(null); setAtlasSearch(''); }}
                  className="inline-flex h-7.5 items-center justify-center rounded-md bg-cursor-primary px-4 text-xs font-semibold text-white transition-colors hover:bg-cursor-primary-active"
                >
                  Done
                </button>
              </div>
            </div>
          </ModalOverlay>
        );
      })()}
    </Panel>
  );
}

function InfoTooltip({content}: {content: React.ReactNode}) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className="inline-flex items-center justify-center text-cursor-muted hover:text-cursor-ink transition-colors cursor-help p-0.5"
        onClick={(e) => e.stopPropagation()}
      >
        <Info className="h-3 w-3" />
      </TooltipTrigger>
      <TooltipContent side="top" align="center" className="max-w-xs text-xs leading-relaxed font-normal">
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

const NEUROFLOW_POLICIES = [
  { id: 'B6', label: 'Full NeuroFLOW (default)', desc: 'Uses the complete optimizer described in the NeuroFLOW optimizer design document.' },
  { id: 'B0', label: 'Sequential FIFO', desc: 'One task at a time; first-ready, first-added; static profiles; no adaptation; no backfilling.' },
  { id: 'B1', label: 'Parallel FIFO First-Fit', desc: 'Insertion-order ready queue; first feasible configuration; static profiles; no critical-path ranking; no protected backfilling.' },
  { id: 'B2', label: 'Shortest Processing Time First-Fit', desc: 'Tasks are ordered by ascending estimated runtime; uses static profiles and no protected backfilling.' },
  { id: 'B3', label: 'Static Critical-Path First-Fit', desc: 'Upward critical-path rank; static profiles; no adaptation; no aging; no protected backfilling.' },
  { id: 'B4', label: 'Static Critical-Path Protected Backfill', desc: 'Upward critical-path rank; static profiles; protected backfilling; CPU/GPU configuration selection; no adaptive estimates.' },
  { id: 'B5', label: 'Adaptive FIFO Resource Scheduler', desc: 'Adaptive estimates and concurrency; FIFO priority; no protected backfilling.' },
  { id: 'B7', label: 'HEFT (online)', desc: 'Ranks known tasks by mean static cost and places them by earliest finish on this host.' },
] as const;

export function QueuePolicySelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (policyId: string) => void;
}) {
  return (
    <CustomSelect
      value={value}
      onChange={onChange}
      showHoverPreview={true}
      previewPosition="left"
      options={NEUROFLOW_POLICIES.map((p) => ({
        value: p.id,
        label: p.label,
        description: p.desc,
      }))}
    />
  );
}

export function AdvancedSettingsSection() {
  const formValues = usePipelineFormStore((s) => s.formValues);
  const setFormField = usePipelineFormStore((s) => s.setFormField);
  const setFormFields = usePipelineFormStore((s) => s.setFormFields);
  const environment = useEnvironment().data;
  const remoteResult = useRemoteStore();
  const hardware = currentTargetHardware({
    runtimeTarget: formValues.runtimeTarget,
    environment,
    remoteResult,
  });
  const client = useClient();
  const maxTaskCap = hardware.logicalCores || 32;
  const isCustomMode = formValues.pipelineMode === 'Custom';
  const hasCustomNeuroflowConfig = Boolean(
    String(formValues.neuroflowPresetFile || '').trim() && String(formValues.neuroflowProfileFile || '').trim(),
  );
  const neuroflowAvailable = !isCustomMode || hasCustomNeuroflowConfig;
  const neuroflowEnabled = formValues.neuroflowEnabled !== undefined ? Boolean(formValues.neuroflowEnabled) : true;
  const neuroflowWarmupEnabled = Boolean(formValues.neuroflowWarmupEnabled);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [presetInvalid, setPresetInvalid] = React.useState(false);
  const [profileInvalid, setProfileInvalid] = React.useState(false);
  const canShowAdvanced = isCustomMode || (neuroflowEnabled && neuroflowAvailable);

  const browseNeuroflowConfig = async (
    field: 'neuroflowPresetFile' | 'neuroflowProfileFile',
  ) => {
    const kind = field === 'neuroflowPresetFile' ? 'preset' : 'profile';
    try {
      const selected = await openLocalDialog({
        multiple: false,
        currentPath: String(formValues[field] || ''),
        filters: [{name: 'NeuroFLOW configuration', extensions: ['yaml', 'yml', 'json']}],
      });
      const path = selectedDialogPath(selected);
      if (!path) return;
      const res = await client.validateNeuroflowConfig({path, kind});
      if (res.ok) {
        setFormFields({pipelineMode: 'Custom', [field]: path});
      } else {
        if (kind === 'preset') setPresetInvalid(true);
        else setProfileInvalid(true);
      }
    } catch {
      if (kind === 'preset') setPresetInvalid(true);
      else setProfileInvalid(true);
    }
  };

  const currentPolicyId = String(formValues.neuroflowPolicy || 'B6');

  return (
    <Panel
      icon={<SlidersHorizontal className="h-4 w-4 text-cursor-primary" />}
      title="Advanced Settings"
      titleRight={
        canShowAdvanced ? (
          <Button
            variant="ghost"
            icon={showAdvanced ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            onClick={() => setShowAdvanced((prev) => !prev)}
          >
            {showAdvanced ? 'Hide Settings' : 'Show Settings'}
          </Button>
        ) : null
      }
      className="min-w-0"
    >
      <TooltipProvider>
        <div className="grid gap-3">
          <div>
            <label className={`flex cursor-pointer items-center gap-2 ${!neuroflowAvailable ? 'cursor-not-allowed' : ''}`}>
              <input
                type="checkbox"
                checked={neuroflowEnabled && neuroflowAvailable}
                disabled={!neuroflowAvailable}
                onChange={(e) => setFormField('neuroflowEnabled', e.target.checked)}
                className="h-4 w-4 accent-cursor-primary cursor-pointer disabled:cursor-not-allowed"
              />
              <span className="text-sm font-medium text-cursor-ink">Use NeuroFLOW scheduler</span>
              <InfoTooltip content="Optimizes multi-subject pipeline runs with adaptive concurrency, memory forecasting, and automatic fault recovery." />
            </label>
            {isCustomMode && !hasCustomNeuroflowConfig && (
              <p className="mt-2 text-xs text-cursor-muted">
                Select both a NeuroFLOW preset and profile configuration to enable the scheduler for a custom pipeline.
              </p>
            )}
          </div>

          {showAdvanced && canShowAdvanced && (
            <div className="grid gap-3">
              {/* Row 1: Max parallel tasks & Queue Policy */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                <label className={labelCls}>
                  <span className="flex items-center justify-between">
                    <span className="flex items-center gap-1 font-medium text-cursor-ink">
                      <span>Max parallel tasks</span>
                      <InfoTooltip content="Maximum number of parallel pipeline stages running simultaneously across all subjects." />
                    </span>
                    <span className="text-2xs font-normal text-cursor-muted">
                      {hardware.logicalCores ? `Max: ${hardware.logicalCores} cores` : '—'}
                    </span>
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={maxTaskCap}
                    step={1}
                    value={formValues.neuroflowMaxConcurrentTasks ?? 2}
                    onChange={(e) => {
                      const val = Number.parseInt(e.target.value, 10);
                      const maxConcurrent = Number.isFinite(val) ? Math.max(1, Math.min(maxTaskCap, val)) : 1;
                      setFormFields({
                        neuroflowMaxConcurrentTasks: maxConcurrent,
                        neuroflowWarmupInitialConcurrency: Math.min(
                          Number(formValues.neuroflowWarmupInitialConcurrency ?? 2),
                          maxConcurrent,
                        ),
                      });
                    }}
                    onBlur={() => {
                      const current = Number(formValues.neuroflowMaxConcurrentTasks) || 2;
                      const clamped = Math.max(1, Math.min(maxTaskCap, current));
                      if (clamped !== formValues.neuroflowMaxConcurrentTasks) {
                        setFormField('neuroflowMaxConcurrentTasks', clamped);
                      }
                    }}
                    className={inputCls}
                  />
                </label>

                <div className="flex flex-col gap-1">
                  <span className="flex items-center gap-1 font-medium text-cursor-ink text-xs">
                    <span>Queue Policy</span>
                    <InfoTooltip content="Defines task-dispatch order and concurrent-schedule behavior across pipeline stages." />
                  </span>
                  <QueuePolicySelect
                    value={currentPolicyId}
                    onChange={(policyId) => setFormField('neuroflowPolicy', policyId)}
                  />
                </div>
              </div>


              {/* Row 2: Preset configuration & Profile configuration */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className={labelCls}>
                  <span className="flex items-center gap-1 font-medium text-cursor-ink">
                    <span>Preset configuration</span>
                    <InfoTooltip content="Path to the YAML file defining the pipeline directed acyclic graph (DAG) and stage dependencies." />
                  </span>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={formValues.neuroflowPresetFile ?? ''}
                      readOnly
                      placeholder="Select preset YAML/JSON via Browse"
                      className={`${inputCls} flex-1 min-w-0 bg-cursor-canvas-soft text-cursor-muted`}
                    />
                    <Button
                      variant="ghost"
                      icon={<FolderOpen className="h-3.5 w-3.5" />}
                      aria-label="Browse preset configuration"
                      onClick={() => void browseNeuroflowConfig('neuroflowPresetFile')}
                    >
                      Browse
                    </Button>
                  </div>
                </label>

                <label className={labelCls}>
                  <span className="flex items-center gap-1 font-medium text-cursor-ink">
                    <span>Profile configuration</span>
                    <InfoTooltip content="Path to the YAML file containing cold-start resource priors (RAM, CPU, and runtime benchmarks)." />
                  </span>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={formValues.neuroflowProfileFile ?? ''}
                      readOnly
                      placeholder="Select profile YAML/JSON via Browse"
                      className={`${inputCls} flex-1 min-w-0 bg-cursor-canvas-soft text-cursor-muted`}
                    />
                    <Button
                      variant="ghost"
                      icon={<FolderOpen className="h-3.5 w-3.5" />}
                      aria-label="Browse profile configuration"
                      onClick={() => void browseNeuroflowConfig('neuroflowProfileFile')}
                    >
                      Browse
                    </Button>
                  </div>
                </label>
              </div>

              {/* Row 3: Warm-up checkbox */}
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={neuroflowWarmupEnabled}
                  onChange={(e) => setFormField('neuroflowWarmupEnabled', e.target.checked)}
                  className="h-3.5 w-3.5 accent-cursor-primary cursor-pointer"
                />
                <span className="text-xs font-medium text-cursor-ink">Start safely, then scale up</span>
                <InfoTooltip content="Warm-up mode: starts execution conservatively with 1 slot, then automatically scales up concurrency after initial stages complete stably." />
              </label>
            </div>
          )}
        </div>
      </TooltipProvider>

      {/* Invalid NeuroFLOW Preset File Popup */}
      {presetInvalid && (
        <ModalOverlay onClose={() => setPresetInvalid(false)} className="max-w-[24rem]">
          <h3 className="m-0 mb-1.5 text-sm font-semibold leading-[1.3] text-cursor-semantic-error">
            Invalid preset file
          </h3>
          <p className="m-0 break-words text-xs leading-relaxed text-cursor-body">
            The selected file is not a valid NeuroFLOW preset configuration.
          </p>
          <div className="mt-3 flex items-center justify-end">
            <Button variant="primary" onClick={() => setPresetInvalid(false)}>
              OK
            </Button>
          </div>
        </ModalOverlay>
      )}

      {/* Invalid NeuroFLOW Profile File Popup */}
      {profileInvalid && (
        <ModalOverlay onClose={() => setProfileInvalid(false)} className="max-w-[24rem]">
          <h3 className="m-0 mb-1.5 text-sm font-semibold leading-[1.3] text-cursor-semantic-error">
            Invalid profile file
          </h3>
          <p className="m-0 break-words text-xs leading-relaxed text-cursor-body">
            The selected file is not a valid NeuroFLOW profile configuration.
          </p>
          <div className="mt-3 flex items-center justify-end">
            <Button variant="primary" onClick={() => setProfileInvalid(false)}>
              OK
            </Button>
          </div>
        </ModalOverlay>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Shared small components for Input & Output section
// ---------------------------------------------------------------------------

function ModalOverlay({
  onClose,
  children,
  className = 'max-w-[32rem]',
}: {
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <ModalPortal>
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-cursor-ink/35 p-3"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`relative w-full rounded-xl border border-cursor-hairline bg-cursor-surface-card p-4 shadow-none ${className}`}>
        {children}
      </div>
    </div>
    </ModalPortal>
  );
}

// ---------------------------------------------------------------------------
// formatBytes helper
// ---------------------------------------------------------------------------

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Batch Configure Modal — recursive scan with depth controls
// ---------------------------------------------------------------------------

type ScanMode = 'direct' | 'one-level' | 'recursive';

type BatchScanCache = {
  cacheKey: string;
  scanMode: ScanMode;
  entries: RemoteBrowseEntry[];
  selectedPaths: string[];
  status: string;
  hasConflict: boolean;
  subjectCount: number;
  scanned: boolean;
};

const SCAN_MODE_OPTIONS: {value: ScanMode; label: string; hint: string; maxDepth: number}[] = [
  {value: 'direct', label: 'Direct files only', hint: 'Image files immediately in the input folder.', maxDepth: 0},
  {
    value: 'one-level',
    label: 'One level of subfolders',
    hint: 'ADNI-style: one scan file per subject subfolder.',
    maxDepth: 1,
  },
  {value: 'recursive', label: 'Recursive', hint: 'Scan up to 6 levels deep.', maxDepth: 6},
];

function getEntryFormat(entry: RemoteBrowseEntry): string {
  if (entry.is_dicom_series) return 'DICOM';
  const lower = entry.name.toLowerCase();
  if (lower.endsWith('.nii.gz')) return 'NII.GZ';
  if (lower.endsWith('.nii')) return 'NII';
  if (lower.endsWith('.mgz')) return 'MGZ';
  if (lower.endsWith('.mgh')) return 'MGH';
  if (lower.endsWith('.dcm') || lower.endsWith('.dicom')) return 'DICOM';
  return 'OTHER';
}

function getFormatBadgeClass(fmt: string): string {
  switch (fmt) {
    case 'DICOM':
      return `${BADGE.base} ${BADGE.primary}`;
    case 'MGZ':
    case 'MGH':
      return `${BADGE.base} bg-purple-500/10 text-purple-700 dark:text-purple-300`;
    case 'NII.GZ':
      return `${BADGE.base} ${BADGE.success}`;
    case 'NII':
      return `${BADGE.base} ${BADGE.warning}`;
    default:
      return `${BADGE.base} ${BADGE.neutral}`;
  }
}

type BatchSortField = 'subject' | 'format' | 'path' | 'size';
type BatchSortDir = 'asc' | 'desc';

interface BatchColWidths {
  subject: number;
  format: number;
  path: number;
  size: number;
}

function BatchConfigModal({
  inputSource,
  inputPath,
  currentCount,
  onConfirm,
  onClose,
  isConnected,
  remotePayload,
  cacheKey,
  batchScanCache,
  setBatchScanCache,
  initialSelectedPaths,
}: {
  inputSource: string;
  inputPath: string;
  currentCount: number | undefined;
  onConfirm: (count: number, paths?: string[]) => void;
  onClose: () => void;
  isConnected: boolean;
  remotePayload: Record<string, unknown> | RemotePayload;
  cacheKey: string;
  batchScanCache: BatchScanCache | null;
  setBatchScanCache: React.Dispatch<React.SetStateAction<BatchScanCache | null>>;
  initialSelectedPaths?: string[] | undefined;
}) {
  const remoteBrowseMutation = useRemoteBrowseMutation();
  const localBrowseMutation = useLocalBrowseMutation();
  const countRef = React.useRef<number>(currentCount ?? 1);
  const scanActive = React.useRef(true);
  React.useEffect(() => {
    scanActive.current = true;
    return () => { scanActive.current = false; };
  }, []);

  const isServer = inputSource === 'Server';
  const canScan = isServer ? isConnected : !!inputPath;
  const scanPending = isServer ? remoteBrowseMutation.isPending : localBrowseMutation.isPending;
  const cacheMatches = batchScanCache?.cacheKey === cacheKey && batchScanCache?.scanned;

  const [serverEntries, setServerEntries] = React.useState<RemoteBrowseEntry[]>(
    cacheMatches ? batchScanCache!.entries : [],
  );
  const [selectedPaths, setSelectedPaths] = React.useState<Set<string>>(() =>
    cacheMatches
      ? new Set(batchScanCache!.selectedPaths)
      : new Set(initialSelectedPaths ?? []),
  );
  const [scanMode, setScanMode] = React.useState<ScanMode>(cacheMatches ? batchScanCache!.scanMode : 'recursive');
  const scannedRef = React.useRef(cacheMatches ? batchScanCache!.scanned : false);
  const [searchQuery, setSearchQuery] = React.useState('');

  const [colWidths, setColWidths] = React.useState<BatchColWidths>({
    subject: 380,
    format: 85,
    path: 280,
    size: 85,
  });

  const [sortField, setSortField] = React.useState<BatchSortField | null>(null);
  const [sortDir, setSortDir] = React.useState<BatchSortDir>('asc');

  const handleSort = (field: BatchSortField) => {
    if (sortField === field) {
      if (sortDir === 'asc') {
        setSortDir('desc');
      } else {
        setSortField(null);
        setSortDir('asc');
      }
    } else {
      setSortField(field);
      setSortDir('asc');
    }
  };

  const startResize = (col: keyof BatchColWidths, e: React.MouseEvent, minWidth = 70) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = colWidths[col];

    const onMouseMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      const newWidth = Math.max(minWidth, startWidth + delta);
      setColWidths((prev) => ({...prev, [col]: newWidth}));
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const doScan = React.useCallback(
    (mode: ScanMode, force = false) => {
      if (!inputPath) {
        return;
      }
      if (!force && batchScanCache?.cacheKey === cacheKey && batchScanCache?.scanned && batchScanCache?.scanMode === mode) {
        return;
      }
      const modeOpt = SCAN_MODE_OPTIONS.find((o) => o.value === mode)!;
      setServerEntries([]);
      setSelectedPaths(new Set());
      scannedRef.current = false;

      const handleSuccess = (res: RemoteBrowseResponse) => {
        if (!scanActive.current || !res.ok) {
          return;
        }
        const candidates = (res.entries ?? []).filter((e) => e.kind === 'file' && e.selectable);
        setServerEntries(candidates);

        // Auto-select: prioritize initialSelectedPaths if provided, otherwise select all candidate subjects
        const initialSet = new Set(initialSelectedPaths?.map((p) => p.trim()).filter(Boolean) ?? []);
        const autoSelected = new Set<string>();
        if (initialSet.size > 0) {
          for (const e of candidates) {
            if (
              initialSet.has(e.path) ||
              initialSet.has(e.name) ||
              Array.from(initialSet).some((p) => p.endsWith(e.path) || e.path.endsWith(p))
            ) {
              autoSelected.add(e.path);
            }
          }
        } else {
          for (const e of candidates) {
            autoSelected.add(e.path);
          }
        }
        setSelectedPaths(autoSelected);
        countRef.current = autoSelected.size || candidates.length || 1;
        const statusText = candidates.length === 0
          ? 'No image files found in this directory.'
          : `Found ${candidates.length} subject${candidates.length !== 1 ? 's' : ''}.`;
        scannedRef.current = true;
        setBatchScanCache({
          cacheKey,
          scanMode: mode,
          entries: candidates,
          selectedPaths: Array.from(autoSelected),
          status: statusText,
          hasConflict: res.has_multi_subject_conflict ?? false,
          subjectCount: candidates.length,
          scanned: true,
        });
      };

      if (isServer) {
        remoteBrowseMutation.mutate(
          {
            ...remotePayload,
            path: inputPath,
            purpose: 'batch',
            recursive: true,
            max_depth: modeOpt.maxDepth,
          } as Parameters<typeof remoteBrowseMutation.mutate>[0],
          {
            onSuccess: handleSuccess,
            onError: () => undefined,
          },
        );
      } else {
        localBrowseMutation.mutate(
          {path: inputPath, max_depth: modeOpt.maxDepth},
          {
            onSuccess: handleSuccess,
            onError: () => undefined,
          },
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isServer, remoteBrowseMutation, localBrowseMutation, remotePayload, inputPath, cacheKey, batchScanCache],
  );

  // Hydrate from cache or scan on first open
  React.useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active && canScan && inputPath && !cacheMatches) {
        doScan(scanMode, true);
      }
    });
    return () => {
      active = false;
    };
    // This modal is mounted for a single input/cache key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const togglePath = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const filteredEntries = React.useMemo(() => {
    if (!searchQuery.trim()) return serverEntries;
    const q = searchQuery.toLowerCase().trim();
    return serverEntries.filter(
      (e) =>
        (e.subject_label && e.subject_label.toLowerCase().includes(q)) ||
        e.name.toLowerCase().includes(q) ||
        (e.relative_path && e.relative_path.toLowerCase().includes(q)),
    );
  }, [serverEntries, searchQuery]);

  const [firstNCount, setFirstNCount] = React.useState<number>(10);

  const displayedEntries = React.useMemo(() => {
    if (!sortField) return filteredEntries;
    const list = [...filteredEntries];
    list.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'subject') {
        const aVal = a.subject_label || '';
        const bVal = b.subject_label || '';
        cmp = aVal.localeCompare(bVal, undefined, {numeric: true, sensitivity: 'base'});
      } else if (sortField === 'format') {
        const aVal = getEntryFormat(a);
        const bVal = getEntryFormat(b);
        cmp = aVal.localeCompare(bVal);
      } else if (sortField === 'path') {
        const aVal = a.relative_path || a.path;
        const bVal = b.relative_path || b.path;
        cmp = aVal.localeCompare(bVal, undefined, {numeric: true, sensitivity: 'base'});
      } else if (sortField === 'size') {
        cmp = (a.size || 0) - (b.size || 0);
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return list;
  }, [filteredEntries, sortField, sortDir]);

  const handleSelectAllFiltered = () => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      for (const e of displayedEntries) {
        next.add(e.path);
      }
      return next;
    });
  };

  const handleUnselectAllFiltered = () => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      for (const e of displayedEntries) {
        next.delete(e.path);
      }
      return next;
    });
  };

  const handleSelectFirstN = () => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      for (const e of displayedEntries) {
        next.delete(e.path);
      }
      const toSelect = displayedEntries.slice(0, firstNCount);
      for (const e of toSelect) {
        next.add(e.path);
      }
      return next;
    });
  };

  const isAllFilteredSelected =
    displayedEntries.length > 0 && displayedEntries.every((e) => selectedPaths.has(e.path));
  const isNoneFilteredSelected =
    displayedEntries.length === 0 || displayedEntries.every((e) => !selectedPaths.has(e.path));

  const gridColumnsStyle = {
    gridTemplateColumns: `2.25rem ${colWidths.subject}px ${colWidths.format}px ${colWidths.path}px ${colWidths.size}px`,
  };

  return (
    <WideModalOverlay onClose={onClose}>
      {/* Header */}
      <div className="border-b border-cursor-hairline px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded bg-cursor-primary/10 text-cursor-primary">
              <Layers className="h-4 w-4" />
            </span>
            <h3 className="m-0 text-base font-semibold text-cursor-ink">Configure Batch Settings</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-cursor-muted transition-colors hover:bg-cursor-canvas-soft hover:text-cursor-ink cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>
        <p className="mt-1.5 truncate text-sm italic text-cursor-muted" title={inputPath}>
          {isServer && !isConnected
            ? 'Connect to the server first to scan the directory.'
            : inputPath || '(not set)'}
        </p>
      </div>

      {/* Scan controls & search */}
      {canScan && (
        <div className="border-b border-cursor-hairline bg-cursor-surface-card px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="mr-1 text-sm font-medium text-cursor-muted">Scan mode:</span>
              {SCAN_MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setScanMode(opt.value);
                    doScan(opt.value);
                  }}
                  title={opt.hint}
                  className={`h-8 rounded-md border px-3 text-sm font-medium transition-colors ${
                    scanMode === opt.value
                      ? 'border-cursor-primary bg-cursor-primary text-white'
                      : 'border-cursor-hairline bg-cursor-canvas-soft text-cursor-ink hover:border-cursor-hairline-strong'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => doScan(scanMode, true)}
              disabled={scanPending}
              title="Re-scan directory"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cursor-hairline bg-cursor-surface-card px-3 text-sm font-medium text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-canvas-soft disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${scanPending ? 'animate-spin' : ''}`} />
              <span>Re-scan</span>
            </button>
          </div>

          {/* Quick selection action buttons */}
          {serverEntries.length > 0 && !scanPending && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSelectAllFiltered}
                disabled={displayedEntries.length === 0 || isAllFilteredSelected}
                className="h-8 rounded-md border border-cursor-hairline bg-cursor-canvas-soft px-3 text-sm font-medium text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-surface-card disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                Select all{searchQuery.trim() && displayedEntries.length > 0 ? ` (${displayedEntries.length})` : ''}
              </button>
              <button
                type="button"
                onClick={handleUnselectAllFiltered}
                disabled={displayedEntries.length === 0 || isNoneFilteredSelected}
                className="h-8 rounded-md border border-cursor-hairline bg-cursor-canvas-soft px-3 text-sm font-medium text-cursor-ink transition-colors hover:border-cursor-hairline-strong hover:bg-cursor-surface-card disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                Unselect all{searchQuery.trim() && displayedEntries.length > 0 ? ` (${displayedEntries.length})` : ''}
              </button>
              <div className="inline-flex items-center rounded-md border border-cursor-hairline bg-cursor-canvas-soft">
                <button
                  type="button"
                  onClick={handleSelectFirstN}
                  disabled={displayedEntries.length === 0}
                  className="h-8 px-3 text-sm font-medium text-cursor-ink transition-colors hover:bg-cursor-surface-card disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer rounded-l-md"
                >
                  Select first
                </button>
                <input
                  type="number"
                  min={1}
                  max={displayedEntries.length || 1}
                  step={1}
                  value={firstNCount}
                  onChange={(e) => {
                    const val = Number.parseInt(e.target.value, 10);
                    setFirstNCount(Number.isFinite(val) ? Math.max(1, val) : 1);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSelectFirstN();
                    }
                  }}
                  className="h-8 w-14 border-l border-cursor-hairline bg-cursor-surface-card px-2 text-center text-sm font-medium text-cursor-ink outline-none focus:bg-cursor-surface-card rounded-r-md"
                  title="Number of subjects to select"
                />
              </div>
            </div>
          )}

          {/* Filter search bar */}
          {serverEntries.length > 0 && !scanPending && (
            <div className="relative mt-2.5">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-cursor-muted" />
              <input
                type="text"
                aria-label="Filter subjects or paths"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter subjects or paths..."
                className="h-8.5 w-full rounded-md border border-cursor-hairline bg-cursor-canvas-soft pl-9 pr-8 text-sm text-cursor-ink outline-none placeholder:text-cursor-muted focus:border-cursor-hairline-strong focus:bg-cursor-surface-card"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-cursor-muted hover:text-cursor-ink cursor-pointer"
                  aria-label="Clear filter"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Loading state */}
      {scanPending && (
        <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-sm text-cursor-muted">
          <Loader2 className="h-5 w-5 animate-spin text-cursor-primary" />
          <span>Scanning directory...</span>
        </div>
      )}

      {/* Candidate table list */}
      {canScan && !scanPending && serverEntries.length > 0 && (
        <TooltipProvider>
          <div className="max-h-[min(26rem,58vh)] overflow-x-auto overflow-y-auto bg-cursor-canvas-soft">
            <div className="relative min-w-fit">
              {/* Table header */}
              <div
                className="sticky top-0 z-10 grid border-b border-cursor-hairline bg-cursor-surface-card px-4 py-2.5 text-sm font-semibold text-cursor-muted"
                style={gridColumnsStyle}
              >
                <span />
                {/* Column: Subject ID */}
                <div className="flex items-center pr-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleSort('subject')}
                    className={`inline-flex items-center gap-1.5 font-semibold transition-colors hover:text-cursor-ink cursor-pointer select-none truncate ${
                      sortField === 'subject' ? 'text-cursor-primary' : 'text-cursor-muted'
                    }`}
                  >
                    <span className="truncate">Subject ID</span>
                    {sortField === 'subject' ? (
                      sortDir === 'asc' ? <ArrowUp className="h-3.5 w-3.5 flex-none text-cursor-primary" /> : <ArrowDown className="h-3.5 w-3.5 flex-none text-cursor-primary" />
                    ) : (
                      <ArrowUpDown className="h-3.5 w-3.5 flex-none opacity-40 hover:opacity-100" />
                    )}
                  </button>
                </div>

                {/* Column: Format */}
                <div className="flex items-center px-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleSort('format')}
                    className={`inline-flex items-center gap-1.5 font-semibold transition-colors hover:text-cursor-ink cursor-pointer select-none truncate ${
                      sortField === 'format' ? 'text-cursor-primary' : 'text-cursor-muted'
                    }`}
                  >
                    <span className="truncate">Format</span>
                    {sortField === 'format' ? (
                      sortDir === 'asc' ? <ArrowUp className="h-3.5 w-3.5 flex-none text-cursor-primary" /> : <ArrowDown className="h-3.5 w-3.5 flex-none text-cursor-primary" />
                    ) : (
                      <ArrowUpDown className="h-3.5 w-3.5 flex-none opacity-40 hover:opacity-100" />
                    )}
                  </button>
                </div>

                {/* Column: Relative path */}
                <div className="flex items-center px-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleSort('path')}
                    className={`inline-flex items-center gap-1.5 font-semibold transition-colors hover:text-cursor-ink cursor-pointer select-none truncate ${
                      sortField === 'path' ? 'text-cursor-primary' : 'text-cursor-muted'
                    }`}
                  >
                    <span className="truncate">Relative path</span>
                    {sortField === 'path' ? (
                      sortDir === 'asc' ? <ArrowUp className="h-3.5 w-3.5 flex-none text-cursor-primary" /> : <ArrowDown className="h-3.5 w-3.5 flex-none text-cursor-primary" />
                    ) : (
                      <ArrowUpDown className="h-3.5 w-3.5 flex-none opacity-40 hover:opacity-100" />
                    )}
                  </button>
                </div>

                {/* Column: Size */}
                <div className="flex items-center justify-end pl-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleSort('size')}
                    className={`inline-flex items-center gap-1.5 font-semibold transition-colors hover:text-cursor-ink cursor-pointer select-none ${
                      sortField === 'size' ? 'text-cursor-primary' : 'text-cursor-muted'
                    }`}
                  >
                    <span>Size</span>
                    {sortField === 'size' ? (
                      sortDir === 'asc' ? <ArrowUp className="h-3.5 w-3.5 flex-none text-cursor-primary" /> : <ArrowDown className="h-3.5 w-3.5 flex-none text-cursor-primary" />
                    ) : (
                      <ArrowUpDown className="h-3.5 w-3.5 flex-none opacity-40 hover:opacity-100" />
                    )}
                  </button>
                </div>
              </div>

              {/* Full-height vertical divider lines & drag resizers */}
              <div
                role="separator"
                aria-orientation="vertical"
                tabIndex={0}
                onMouseDown={(e) => startResize('subject', e, 160)}
                style={{ left: `calc(1rem + 2.25rem + ${colWidths.subject}px)` }}
                className="group absolute top-0 bottom-0 z-20 w-3 -translate-x-1/2 cursor-col-resize select-none flex items-center justify-center hover:bg-cursor-primary/10 active:bg-cursor-primary/20"
                title="Drag to resize Subject ID column"
              >
                <div className="h-full w-[1px] bg-cursor-hairline group-hover:bg-cursor-primary group-active:bg-cursor-primary transition-colors" />
              </div>

              <div
                role="separator"
                aria-orientation="vertical"
                tabIndex={0}
                onMouseDown={(e) => startResize('format', e, 70)}
                style={{ left: `calc(1rem + 2.25rem + ${colWidths.subject + colWidths.format}px)` }}
                className="group absolute top-0 bottom-0 z-20 w-3 -translate-x-1/2 cursor-col-resize select-none flex items-center justify-center hover:bg-cursor-primary/10 active:bg-cursor-primary/20"
                title="Drag to resize Format column"
              >
                <div className="h-full w-[1px] bg-cursor-hairline group-hover:bg-cursor-primary group-active:bg-cursor-primary transition-colors" />
              </div>

              <div
                role="separator"
                aria-orientation="vertical"
                tabIndex={0}
                onMouseDown={(e) => startResize('path', e, 150)}
                style={{ left: `calc(1rem + 2.25rem + ${colWidths.subject + colWidths.format + colWidths.path}px)` }}
                className="group absolute top-0 bottom-0 z-20 w-3 -translate-x-1/2 cursor-col-resize select-none flex items-center justify-center hover:bg-cursor-primary/10 active:bg-cursor-primary/20"
                title="Drag to resize Relative path column"
              >
                <div className="h-full w-[1px] bg-cursor-hairline group-hover:bg-cursor-primary group-active:bg-cursor-primary transition-colors" />
              </div>

              {displayedEntries.map((entry) => {
                const checked = selectedPaths.has(entry.path);
                const fmt = getEntryFormat(entry);
                return (
                  <div
                    key={entry.path}
                    role="button"
                    tabIndex={0}
                    onClick={() => togglePath(entry.path)}
                    onKeyDown={(e) => {
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        togglePath(entry.path);
                      }
                    }}
                    className={`grid cursor-pointer items-center border-b border-cursor-hairline-soft px-4 py-2.5 text-sm transition-colors ${
                      checked ? 'bg-cursor-primary/5 hover:bg-cursor-primary/10' : 'hover:bg-cursor-surface-card'
                    }`}
                    style={gridColumnsStyle}
                  >
                    <div className="flex items-center">
                      <span
                        aria-hidden="true"
                        className={`flex h-4 w-4 items-center justify-center rounded border transition-colors ${
                          checked
                            ? 'border-cursor-primary bg-cursor-primary text-white'
                            : 'border-cursor-hairline-strong bg-cursor-surface-card'
                        }`}
                      >
                        {checked ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                      </span>
                    </div>
                    <div className="min-w-0 w-full text-left" title={entry.subject_label ?? '-'}>
                      <span className="block truncate pr-3 text-sm font-semibold text-cursor-ink">
                        {entry.subject_label ?? '-'}
                      </span>
                    </div>
                    <div className="px-3">
                      <span className={getFormatBadgeClass(fmt)}>
                        {fmt}
                      </span>
                    </div>
                    <Tooltip>
                      <TooltipTrigger className="min-w-0 w-full text-left block">
                        <span className="block min-w-0 truncate px-3 text-sm text-cursor-muted">
                          {entry.relative_path ?? entry.name}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" align="start" className="max-w-md break-all text-xs">
                        {entry.relative_path ?? entry.path}
                      </TooltipContent>
                    </Tooltip>
                    <span className="pl-3 text-right text-sm text-cursor-muted">{fmtBytes(entry.size)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </TooltipProvider>
      )}

      {/* Empty scanned state */}
      {canScan && !scanPending && serverEntries.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-cursor-muted">
          <FolderOpen className="h-6 w-6 text-cursor-muted/60" />
          <span>No MRI image files found in this directory.</span>
        </div>
      )}

      {/* Sticky footer */}
      <div className="flex items-center justify-between gap-2.5 border-t border-cursor-hairline bg-cursor-surface-card px-4 py-3">
        <div className="text-sm font-medium text-cursor-ink">
          {scanPending ? 'Scanning directory...' : `${selectedPaths.size} of ${serverEntries.length} selected`}
        </div>
        <div className="flex flex-none gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={scanPending || selectedPaths.size === 0}
            onClick={() => {
              const paths = selectedPaths.size > 0 ? Array.from(selectedPaths) : undefined;
              const finalCount = scannedRef.current
                ? selectedPaths.size
                : selectedPaths.size > 0
                  ? selectedPaths.size
                  : countRef.current;
              onConfirm(finalCount, paths);
            }}
          >
            Save selection
          </Button>
        </div>
      </div>
    </WideModalOverlay>
  );
}

// ---------------------------------------------------------------------------
// PathField — input + browse button row
// ---------------------------------------------------------------------------

function PathField({
  id,
  label,
  value,
  placeholder,
  onChange,
  onBrowse,
  browseLabel = 'Browse',
  secondaryBrowse,
  required,
  disabled = false,
  readOnly = true,
  tooltip,
}: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  onChange?: (v: string) => void;
  onBrowse: () => void;
  browseLabel?: string;
  secondaryBrowse?: {
    label: string;
    onClick: () => void;
    title?: string;
  };
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  tooltip?: string;
}) {
  const isRequired = Boolean(required && !disabled);
  const isMissing = isRequired && !value;

  return (
    <label className={`${labelCls} ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}>
      <span className="flex min-h-4 items-center gap-1">
        <span>{label}</span>
        {isRequired && (
          <span className="text-cursor-semantic-error font-medium" title="Required">*</span>
        )}
        {tooltip && (
          <TooltipProvider>
            <InfoTooltip content={tooltip} />
          </TooltipProvider>
        )}
      </span>
      <div className="flex gap-1.5">
        <input
          id={id}
          name={id}
          value={value}
          placeholder={disabled ? 'Connect to server first' : placeholder}
          required={isRequired}
          disabled={disabled}
          readOnly={readOnly}
          onChange={(e) => onChange?.(e.target.value)}
          className={`${inputCls} flex-1 ${
            isMissing ? 'border-cursor-semantic-error focus:border-cursor-semantic-error' : ''
          } ${disabled ? 'cursor-not-allowed bg-cursor-canvas-soft text-cursor-muted border-cursor-hairline-soft' : ''} ${readOnly ? 'bg-cursor-canvas-soft text-cursor-muted' : ''}`}
        />
        <Button
          variant="ghost"
          icon={<FolderOpen className="h-3.5 w-3.5" />}
          onClick={onBrowse}
          title={disabled ? 'Connect to server first' : browseLabel}
          disabled={disabled}
        >
          {browseLabel}
        </Button>
        {secondaryBrowse && (
          <Button
            variant="ghost"
            icon={<FolderOpen className="h-3.5 w-3.5" />}
            onClick={secondaryBrowse.onClick}
            title={disabled ? 'Connect to server first' : (secondaryBrowse.title ?? secondaryBrowse.label)}
            disabled={disabled}
          >
            {secondaryBrowse.label}
          </Button>
        )}
      </div>
    </label>
  );
}

// ---------------------------------------------------------------------------
// Radio group helper
// ---------------------------------------------------------------------------

function RadioCard({
  name,
  label,
  value,
  selectedValue,
  hint,
  disabled = false,
  onChange,
}: {
  name: string;
  label: string;
  value: string;
  selectedValue: string;
  hint?: string | undefined;
  disabled?: boolean | undefined;
  onChange: (v: string) => void;
}) {
  const isSelected = selectedValue === value;
  return (
    <label
      className={`flex h-full min-h-[3.75rem] items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors select-none ${
        disabled
          ? 'border-cursor-hairline-soft bg-cursor-canvas-soft/50 text-cursor-muted opacity-50 cursor-not-allowed'
          : isSelected
            ? 'border-cursor-primary/30 bg-cursor-primary/10 text-cursor-primary cursor-pointer'
            : 'border-cursor-hairline-soft bg-cursor-surface-card text-cursor-ink hover:border-cursor-hairline hover:bg-cursor-canvas-soft cursor-pointer'
      }`}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={isSelected}
        disabled={disabled}
        onChange={() => !disabled && onChange(value)}
        className="mt-0.5 h-3.5 w-3.5 flex-none accent-cursor-primary cursor-pointer"
      />
      <span className="grid gap-0.5 min-w-0">
        <span className={`text-sm font-semibold leading-tight ${isSelected ? 'text-cursor-primary' : 'text-cursor-ink'}`}>
          {label}
        </span>
        {hint && (
          <span className={`text-xs font-normal leading-relaxed ${isSelected ? 'text-cursor-primary/80' : 'text-cursor-muted'}`}>
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}

// ---------------------------------------------------------------------------
// InputOutputSection — main export
// ---------------------------------------------------------------------------

export function InputOutputSection() {
  const {data: metadata} = useMetadata();
  const formValues = usePipelineFormStore((s) => s.formValues);
  const setFormField = usePipelineFormStore((s) => s.setFormField);
  const setFormFields = usePipelineFormStore((s) => s.setFormFields);

  // Remote connection state
  const remoteConnected = useRemoteStore((s) => s.connected);
  const remotePayload = buildRemotePayload(formValues);

  // Derived helpers
  const isLocal = formValues.runtimeTarget === 'Local';
  const isBatch = formValues.pipelineMode === 'Batch' || formValues.inputMode === 'batch_folder';
  const inputSource = formValues.inputSource || 'Local';
  const outputOutsideWorkspace =
    !isLocal &&
    Boolean(formValues.serverOutputDir?.trim()) &&
    Boolean(formValues.workspace?.trim()) &&
    !isOutputInsideWorkspace(formValues.serverOutputDir || '', formValues.workspace || '', formValues.username);

  // Local modals
  const [dualPaneModal, setDualPaneModal] = React.useState(false);
  const [serverInputModal, setServerInputModal] = React.useState(false);
  const [serverInputFoldersOnly, setServerInputFoldersOnly] = React.useState(false);
  const [serverStagingModal, setServerStagingModal] = React.useState(false);
  const [serverOutputModal, setServerOutputModal] = React.useState(false);
  const [batchModal, setBatchModal] = React.useState(false);

  // Batch scan cache — persists across modal open/close
  const [batchScanCache, setBatchScanCache] = React.useState<BatchScanCache | null>(null);
  const batchInputPath = inputSource === 'Server' ? (formValues.inputServerDir || '') : formValues.inputPath;
  const batchCacheKey = `${inputSource}|${formValues.inputMode}|${batchInputPath}|${inputSource === 'Server' ? JSON.stringify(remotePayload) : ''}`;

  React.useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) setBatchScanCache((cache) => cache?.cacheKey === batchCacheKey ? cache : null);
    });
    return () => { active = false; };
  }, [batchCacheKey]);

  // Only force source to Local when runtime target itself is Local.
  // Keep Server selected when runtimeTarget === 'Server' even before SSH connects.
  React.useEffect(() => {
    if (isLocal && inputSource === 'Server') {
      setFormField('inputSource', 'Local');
    }
  }, [isLocal, inputSource, setFormField]);

  // Input Mode radio options — map to existing backend inputMode values
  const inputModeOptions = [
    {label: 'Single input', value: 'file', hint: 'Process one MRI volume file or DICOM series folder.'},
    {label: 'Batch input', value: 'batch_folder', hint: 'Process a folder of images or DICOM series.'},
  ];

  // Source radio options
  const sourceOptions = [
    {
      label: 'Local',
      value: 'Local',
      hint: 'Files on this machine.',
      disabled: false,
    },
    {
      label: 'Server',
      value: 'Server',
      hint: isLocal
        ? 'Available when Runtime target is Server.'
        : !remoteConnected
          ? 'Connect to server first.'
          : 'Files on the remote server.',
      disabled: isLocal || !remoteConnected,
    },
  ];

  const handleLocalBrowseFile = async () => {
    try {
      const selected = await openLocalDialog({
        multiple: false,
        currentPath: String(formValues.inputPath || ''),
        filters: [{name: 'MRI Images', extensions: ['nii', 'nii.gz', 'mgz', 'mgh', 'dcm', 'ima']}],
      });
      const path = selectedDialogPath(selected);
      if (path) {
        setFormFields({inputPath: path, additionalInputPaths: '', batchImageCount: undefined, batchScanMode: undefined});
      }
    } catch {
      // dialog cancelled or unavailable
    }
  };

  const handleLocalBrowseFolder = async () => {
    try {
      const selected = await openLocalDialog({
        directory: true,
        multiple: false,
        currentPath: String(formValues.inputPath || ''),
      });
      const path = selectedDialogPath(selected);
      if (path) {
        setFormFields({inputPath: path, additionalInputPaths: '', batchImageCount: undefined, batchScanMode: undefined});
        if (isBatch) setBatchModal(true);
      }
    } catch {
      // dialog cancelled or unavailable
    }
  };

  const handleInputModeChange = (mode: string) => {
    const nextMode = mode === 'dir' || mode === 'batch_folder' ? 'batch_folder' : 'file';
    const currentMode = isBatch ? 'batch_folder' : 'file';
    if (nextMode === currentMode) return;
    setFormField('inputMode', nextMode);
  };

  const handleLocalBrowseOutputDir = async () => {
    try {
      const selected = await openLocalDialog({
        directory: true,
        multiple: false,
        currentPath: String(formValues.outputDir || ''),
      });
      const path = selectedDialogPath(selected);
      if (path) {
        setFormField('outputDir', path);
      }
    } catch {
      // dialog cancelled or unavailable
    }
  };

  const handleBrowseLazyDownloadDir = async () => {
    try {
      const selected = await openLocalDialog({
        directory: true,
        multiple: false,
        currentPath: String(formValues.lazyDownloadDir || ''),
      });
      const path = selectedDialogPath(selected);
      if (path) {
        setFormField('lazyDownloadDir', path);
      }
    } catch {
      // dialog cancelled or unavailable
    }
  };

  const lazyDownloadBlock = !isLocal ? (
    <TooltipProvider>
      <div className="rounded-md border border-cursor-hairline bg-cursor-canvas-soft/40 p-3 grid gap-2">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            id="lazyDownloadToggle"
            type="checkbox"
            checked={Boolean(formValues.lazyDownload)}
            onChange={(e) => setFormField('lazyDownload', e.target.checked)}
            className="h-4 w-4 accent-cursor-primary cursor-pointer flex-none"
          />
          <span className="text-sm font-medium text-cursor-ink">
            Lazy download outputs to local
          </span>
          <InfoTooltip content="Download each subject to local as soon as it finishes on the server." />
        </label>

        {Boolean(formValues.lazyDownload) && (
          <div className="grid gap-2 pl-6">
            <PathField
              id="lazyDownloadDir"
              label="Output location (local path)"
              value={formValues.lazyDownloadDir || ''}
              placeholder="C:\Users\ADMIN\Outputs\lazy-run"
              onChange={(v) => setFormField('lazyDownloadDir', v)}
              onBrowse={handleBrowseLazyDownloadDir}
              browseLabel="Browse Folder"
              required
            />
            <label className="flex cursor-pointer items-center gap-2">
              <input
                id="lazyDownloadDeleteServer"
                type="checkbox"
                checked={formValues.lazyDownloadDeleteServer !== false}
                onChange={(e) => setFormField('lazyDownloadDeleteServer', e.target.checked)}
                className="h-4 w-4 accent-cursor-primary cursor-pointer flex-none"
              />
              <span className="text-sm font-medium text-cursor-ink">
                Delete subject data on server after download
              </span>
              <InfoTooltip
                content={
                  inputSource === 'Local'
                    ? 'Deletes subject output and staged input on server once verified locally.'
                    : 'Deletes subject output on server once verified locally. Original server input is kept.'
                }
              />
            </label>
          </div>
        )}
      </div>
    </TooltipProvider>
  ) : null;

  return (
    <>
      <Panel icon={<FolderInput className="h-4 w-4 text-cursor-primary" />} title="Input & Output" className="min-w-0">
        <div className="grid gap-4">
          {/* Row 1: Source + Input Mode — Synchronized CSS Grid */}
          <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 items-stretch">
            {/* Headers */}
            <span className="text-sm font-medium leading-[1.3] text-cursor-body">Source Input</span>
            <span className="text-sm font-medium leading-[1.3] text-cursor-body">Input Mode</span>

            {/* Row 1 cards: Local & Single input */}
            <RadioCard
              name="inputSource"
              label={sourceOptions[0]?.label ?? ''}
              value={sourceOptions[0]?.value ?? ''}
              selectedValue={inputSource}
              hint={sourceOptions[0]?.hint}
              disabled={sourceOptions[0]?.disabled}
              onChange={(v) => setFormField('inputSource', v)}
            />
            <RadioCard
              name="inputMode"
              label={inputModeOptions[0]?.label ?? ''}
              value={inputModeOptions[0]?.value ?? ''}
              selectedValue={isBatch ? 'batch_folder' : 'file'}
              hint={inputModeOptions[0]?.hint}
              onChange={(v) => handleInputModeChange(v)}
            />

            {/* Row 2 cards: Server & Batch input */}
            <RadioCard
              name="inputSource"
              label={sourceOptions[1]?.label ?? ''}
              value={sourceOptions[1]?.value ?? ''}
              selectedValue={inputSource}
              hint={sourceOptions[1]?.hint}
              disabled={sourceOptions[1]?.disabled}
              onChange={(v) => setFormField('inputSource', v)}
            />
            <RadioCard
              name="inputMode"
              label={inputModeOptions[1]?.label ?? ''}
              value={inputModeOptions[1]?.value ?? ''}
              selectedValue={isBatch ? 'batch_folder' : 'file'}
              hint={inputModeOptions[1]?.hint}
              onChange={(v) => handleInputModeChange(v)}
            />

            {/* Row 3: Actions row (Aligned) */}
            <div className="min-h-8 flex items-center gap-2">
              {!isLocal && (
                <Button
                  type="button"
                  variant="ghost"
                  icon={<Upload className="h-3.5 w-3.5" />}
                  onClick={() => setDualPaneModal(true)}
                  disabled={!remoteConnected}
                >
                  Upload data to server
                </Button>
              )}
            </div>
            <div className="min-h-8 flex items-center gap-2">
              {isBatch && formValues.batchImageCount !== undefined && (
                <span className="text-xs text-cursor-muted">{formValues.batchImageCount} selected</span>
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="border-t border-cursor-hairline-soft" />

          {/* Row 2: Path fields — Local target, or Server target with lazy upload */}
          {inputSource === 'Local' && !isLocal && (
            <div className="grid gap-3">
              {isBatch ? (
                <PathField
                  id="inputPath"
                  label="Input location (local path)"
                  value={formValues.inputPath}
                  placeholder="/data/batch_subjects_folder"
                  onChange={(v) => setFormField('inputPath', v)}
                  onBrowse={handleLocalBrowseFolder}
                  browseLabel="Browse Folder"
                  required
                />
              ) : (
                <PathField
                  id="inputPath"
                  label="Input location (local path)"
                  value={formValues.inputPath}
                  placeholder="/data/sub-001_T1w.nii.gz or /data/dicom_series_folder"
                  onChange={(v) => setFormField('inputPath', v)}
                  onBrowse={handleLocalBrowseFile}
                  browseLabel="Browse File"
                  secondaryBrowse={{
                    label: 'Folder (DICOM)',
                    title: 'Browse DICOM series folder',
                    onClick: handleLocalBrowseFolder,
                  }}
                  required
                />
              )}
              <PathField
                id="inputServerDir"
                label="Input location (server path)"
                value={formValues.inputServerDir || ''}
                placeholder="~/mri-uploads"
                onChange={(v) => setFormField('inputServerDir', v)}
                onBrowse={() => setServerStagingModal(true)}
                disabled={!remoteConnected}
                tooltip="Server folder where local input files will be uploaded before running."
                required
              />
              <PathField
                id="serverOutputDir"
                label="Output location (server path)"
                value={formValues.serverOutputDir || ''}
                placeholder="/home/user/mri-outputs"
                onChange={(v) => {
                  setFormField('serverOutputDir', v);
                  setFormField('outputDir', v);
                }}
                onBrowse={() => setServerOutputModal(true)}
                disabled={!remoteConnected}
                required
              />
              {outputOutsideWorkspace && (
                <Alert severity="warning" size="sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Output location must be inside Workspace directory (<code className="font-mono">{formValues.workspace}</code>).
                    </span>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        const nextOut = defaultOutputForWorkspace(formValues.workspace || '', '', formValues.username);
                        setFormField('serverOutputDir', nextOut);
                        setFormField('outputDir', nextOut);
                      }}
                    >
                      Move inside Workspace
                    </Button>
                  </div>
                </Alert>
              )}
              {lazyDownloadBlock}
            </div>
          )}

          {/* Row 2: Path fields — Local */}
          {inputSource === 'Local' && isLocal && (
            <div className="grid gap-3">
              {isBatch ? (
                <PathField
                  id="inputPath"
                  label="Input location"
                  value={formValues.inputPath}
                  placeholder="/data/batch_subjects_folder"
                  onChange={(v) => setFormField('inputPath', v)}
                  onBrowse={handleLocalBrowseFolder}
                  browseLabel="Browse Folder"
                  required
                />
              ) : (
                <PathField
                  id="inputPath"
                  label="Input location"
                  value={formValues.inputPath}
                  placeholder="/data/sub-001_T1w.nii.gz or /data/dicom_series_folder"
                  onChange={(v) => setFormField('inputPath', v)}
                  onBrowse={handleLocalBrowseFile}
                  browseLabel="Browse File"
                  secondaryBrowse={{
                    label: 'Folder (DICOM)',
                    title: 'Browse DICOM series folder',
                    onClick: handleLocalBrowseFolder,
                  }}
                  required
                />
              )}
              <PathField
                id="outputDir"
                label="Output location"
                value={formValues.outputDir}
                placeholder="/outputs/project"
                onChange={(v) => setFormField('outputDir', v)}
                onBrowse={handleLocalBrowseOutputDir}
                required
              />
            </div>
          )}

          {/* Row 2: Path fields — Server */}
          {inputSource === 'Server' && (
            <div className="grid gap-3">
              {isBatch ? (
                <PathField
                  id="inputServerDir"
                  label="Input location (server path)"
                  value={formValues.inputServerDir || ''}
                  placeholder="/home/user/batch_subjects_folder"
                  onChange={(v) => setFormField('inputServerDir', v)}
                  onBrowse={() => {
                    setServerInputFoldersOnly(true);
                    setServerInputModal(true);
                  }}
                  browseLabel="Browse Folder"
                  disabled={!remoteConnected}
                  required
                />
              ) : (
                <PathField
                  id="inputServerDir"
                  label="Input location (server path)"
                  value={formValues.inputServerDir || ''}
                  placeholder="/home/user/sub-001_T1w.nii.gz or /home/user/dicom_series_folder"
                  onChange={(v) => setFormField('inputServerDir', v)}
                  onBrowse={() => {
                    setServerInputFoldersOnly(false);
                    setServerInputModal(true);
                  }}
                  browseLabel="Browse File"
                  secondaryBrowse={{
                    label: 'Folder (DICOM)',
                    title: 'Browse DICOM series folder',
                    onClick: () => {
                      setServerInputFoldersOnly(true);
                      setServerInputModal(true);
                    },
                  }}
                  disabled={!remoteConnected}
                  required
                />
              )}
              <PathField
                id="serverOutputDir"
                label="Output location (server path)"
                value={formValues.serverOutputDir || ''}
                placeholder="/home/user/mri-outputs"
                onChange={(v) => {
                  setFormField('serverOutputDir', v);
                  setFormField('outputDir', v);
                }}
                onBrowse={() => setServerOutputModal(true)}
                disabled={!remoteConnected}
                required
              />
              {outputOutsideWorkspace && (
                <Alert severity="warning" size="sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Output location must be inside Workspace directory (<code className="font-mono">{formValues.workspace}</code>).
                    </span>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        const nextOut = defaultOutputForWorkspace(formValues.workspace || '', '', formValues.username);
                        setFormField('serverOutputDir', nextOut);
                        setFormField('outputDir', nextOut);
                      }}
                    >
                      Move inside Workspace
                    </Button>
                  </div>
                </Alert>
              )}
              {lazyDownloadBlock}
            </div>
          )}

          {/* Exported Image Filename & Format Settings */}
          <ExportNamingSection
            metadata={metadata}
            formValues={formValues}
            setFormField={setFormField}
            setFormFields={setFormFields}
          />

        </div>
      </Panel>

      {/* Server staging browse modal (lazy-upload inputs root) */}
      {serverStagingModal && (
        remoteConnected ? (
          <ServerBrowserModal
            title="Input location (server path)"
            initialPath={formValues.inputServerDir || '~'}
            remotePayload={remotePayload}
            foldersOnly={true}
            onConfirm={(p) => {
              setFormField('inputServerDir', p);
              setServerStagingModal(false);
            }}
            onClose={() => setServerStagingModal(false)}
          />
        ) : (
          <ModalPortal>
          <div
            role="presentation"
            className="fixed inset-0 z-50 flex items-center justify-center bg-cursor-ink/30 p-3"
            onMouseDown={() => setServerStagingModal(false)}
          >
            <div className="rounded-xl border border-cursor-hairline bg-cursor-surface-card p-4 max-w-sm w-full">
              <h3 className="m-0 mb-2 text-sm font-semibold text-cursor-ink">SSH not connected</h3>
              <p className="text-xs text-cursor-muted">Connect in the SSH Server card first, then browse.</p>
              <div className="mt-3 flex justify-end">
                <Button variant="ghost" onClick={() => setServerStagingModal(false)}>Close</Button>
              </div>
            </div>
          </div>
          </ModalPortal>
        )
      )}

      {/* Server input browse modal */}
      {serverInputModal && (
        remoteConnected ? (
          <ServerBrowserModal
            title="Input location (server path)"
            initialPath={formValues.inputServerDir || '~'}
            remotePayload={remotePayload}
            foldersOnly={serverInputFoldersOnly}
            onConfirm={(p) => {
              setFormField('inputServerDir', p);
              setServerInputModal(false);
              if (isBatch) setBatchModal(true);
            }}
            onClose={() => setServerInputModal(false)}
          />
        ) : (
          <ModalPortal>
          <div
            role="presentation"
            className="fixed inset-0 z-50 flex items-center justify-center bg-cursor-ink/30 p-3"
            onMouseDown={() => setServerInputModal(false)}
          >
            <div className="rounded-xl border border-cursor-hairline bg-cursor-surface-card p-4 max-w-sm w-full">
              <h3 className="m-0 mb-2 text-sm font-semibold text-cursor-ink">SSH not connected</h3>
              <p className="text-xs text-cursor-muted">Connect in the SSH Server card first, then browse.</p>
              <div className="mt-3 flex justify-end">
                <Button variant="ghost" onClick={() => setServerInputModal(false)}>Close</Button>
              </div>
            </div>
          </div>
          </ModalPortal>
        )
      )}

      {/* Server output browse modal */}
      {serverOutputModal && (
        remoteConnected ? (
          <ServerBrowserModal
            title="Output location (server path)"
            initialPath={
              isOutputInsideWorkspace(formValues.serverOutputDir || '', formValues.workspace || '', formValues.username) && formValues.serverOutputDir
                ? formValues.serverOutputDir
                : (formValues.workspace || '~')
            }
            rootBoundary={formValues.workspace || '~/mri-remote-jobs'}
            remotePayload={remotePayload}
            foldersOnly={true}
            onConfirm={(p) => {
              setFormField('serverOutputDir', p);
              setFormField('outputDir', p);
              setServerOutputModal(false);
            }}
            onClose={() => setServerOutputModal(false)}
          />
        ) : (
          <ModalPortal>
          <div
            role="presentation"
            className="fixed inset-0 z-50 flex items-center justify-center bg-cursor-ink/30 p-3"
            onMouseDown={() => setServerOutputModal(false)}
          >
            <div className="rounded-xl border border-cursor-hairline bg-cursor-surface-card p-4 max-w-sm w-full">
              <h3 className="m-0 mb-2 text-sm font-semibold text-cursor-ink">SSH not connected</h3>
              <p className="text-xs text-cursor-muted">Connect in the SSH Server card first, then browse.</p>
              <div className="mt-3 flex justify-end">
                <Button variant="ghost" onClick={() => setServerOutputModal(false)}>Close</Button>
              </div>
            </div>
          </div>
          </ModalPortal>
        )
      )}

      {/* Batch config modal */}
      {batchModal && (
        <BatchConfigModal
          key={batchCacheKey}
          inputSource={inputSource}
          inputPath={batchInputPath}
          currentCount={formValues.batchImageCount as number | undefined}
          isConnected={remoteConnected}
          remotePayload={remotePayload}
          cacheKey={batchCacheKey}
          batchScanCache={batchScanCache}
          setBatchScanCache={setBatchScanCache}
          initialSelectedPaths={
            formValues.additionalInputPaths
              ? formValues.additionalInputPaths.split(',').map((s) => s.trim()).filter(Boolean)
              : undefined
          }
          onConfirm={(n, paths) => {
            // Update cache with final selections before closing
            setBatchScanCache((prev) =>
              prev ? {...prev, selectedPaths: paths && paths.length > 0 ? paths : prev.selectedPaths} : prev,
            );
            const patch: Record<string, unknown> = {batchImageCount: n};
            if (paths && paths.length > 0) {
              patch.additionalInputPaths = paths.join(',');
            }
            setFormFields(patch);
            setBatchModal(false);
          }}
          onClose={() => setBatchModal(false)}
        />
      )}

      {/* Dual-Pane File Transfer Modal */}
      {dualPaneModal && (
        <DualPaneTransferModal
          onClose={() => setDualPaneModal(false)}
          remotePayload={remotePayload}
          initialLocalPath={formValues.inputPath || ''}
          initialRemotePath={formValues.inputServerDir || formValues.inputPath || '~'}
          onSetInputLocation={(path) => setFormField('inputServerDir', path)}
        />
      )}
    </>
  );
}



export function PipelinePage() {
  return (
    <SplitPaneForm
      initialWidth={47}
      left={
        <div className="grid min-h-0 h-full content-start gap-4 overflow-y-auto pl-4 pt-4 pb-4 pr-3 [scrollbar-gutter:stable]">
          <PipelineStepsSection />
          <StatsAtlasSection />
          <AdvancedSettingsSection />
        </div>
      }
      right={
        <div className="grid min-h-0 h-full content-start gap-4 overflow-y-auto pl-3 pt-4 pb-4 pr-4 [scrollbar-gutter:stable]">
          <InputOutputSection />
          <RuntimeSection />
        </div>
      }
    />
  );
}
