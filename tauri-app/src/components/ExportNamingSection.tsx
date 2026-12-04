import React, {useState, useMemo} from 'react';
import {Info, ChevronRight, RotateCcw, X} from 'lucide-react';
import {Tooltip, TooltipTrigger, TooltipContent, TooltipProvider} from '@/components/ui/tooltip';
import {inputCls} from '../lib/uiTokens';
import type {AppMetadata} from '../types/backend';
import type {PipelineFormValues} from '../api/runConfig';
import {selectedToolsFromForm} from '../api/runConfig';

interface ExportItemDef {
  id: string;
  stage: string;
  label: string;
  default_name: string;
}

const FALLBACK_EXPORT_ITEMS: Record<string, ExportItemDef> = {
  'reorientation.primary': {
    id: 'reorientation.primary',
    stage: 'reorientation',
    label: 'Reoriented MRI',
    default_name: '01_reoriented',
  },
  'brain_extraction.primary': {
    id: 'brain_extraction.primary',
    stage: 'brain_extraction',
    label: 'Brain MRI',
    default_name: '02_brain',
  },
  'brain_extraction.mask': {
    id: 'brain_extraction.mask',
    stage: 'brain_extraction',
    label: 'Brain Mask',
    default_name: '02_brain_mask',
  },
  'segmentation.primary': {
    id: 'segmentation.primary',
    stage: 'segmentation',
    label: 'Segmentation',
    default_name: '03_segmentation',
  },
  'template_registration.primary': {
    id: 'template_registration.primary',
    stage: 'template_registration',
    label: 'Registered MRI',
    default_name: '04_registered',
  },
  'template_registration.deformation': {
    id: 'template_registration.deformation',
    stage: 'template_registration',
    label: 'Deformation Field',
    default_name: '04_deformation_field',
  },
  'bias_correction.primary': {
    id: 'bias_correction.primary',
    stage: 'bias_correction',
    label: 'Standardized MRI',
    default_name: '05_standardized',
  },
  'white_matter_segmentation.primary': {
    id: 'white_matter_segmentation.primary',
    stage: 'white_matter_segmentation',
    label: 'White Matter Mask',
    default_name: '06_white_matter_mask',
  },
};

interface ExportNamingSectionProps {
  metadata?: AppMetadata | null | undefined;
  formValues: PipelineFormValues;
  setFormField: (name: string, value: unknown) => void;
  setFormFields: (patch: Record<string, unknown>) => void;
}

export function ExportNamingSection({
  metadata,
  formValues,
  setFormField,
  setFormFields,
}: ExportNamingSectionProps) {
  const [isOpen, setIsOpen] = useState(false);
  const exportEnabled = formValues.exportEnabled ?? false;

  const customNames = useMemo(
    () => (formValues.exportCustomNames as Record<string, string>) || {},
    [formValues.exportCustomNames],
  );

  const pipelineMode = formValues.pipelineMode || 'Custom';
  const isCustom = pipelineMode === 'Custom';

  const effectiveTools = useMemo(() => {
    if (!isCustom && metadata?.presets?.[pipelineMode]?.tools) {
      return metadata.presets[pipelineMode].tools;
    }
    return selectedToolsFromForm(formValues);
  }, [isCustom, pipelineMode, metadata, formValues]);

  const allExportItems: ExportItemDef[] = useMemo(() => {
    const rawItems = metadata?.export_items || FALLBACK_EXPORT_ITEMS;
    return Object.values(rawItems);
  }, [metadata]);

  const activeItems = useMemo(() => {
    return allExportItems.filter((item) => {
      const tool = effectiveTools[item.stage];
      return Boolean(tool && String(tool).trim());
    });
  }, [allExportItems, effectiveTools]);

  const customNamesCount = useMemo(() => {
    return Object.entries(customNames).filter(([key, val]) => {
      const matchesActive = activeItems.some((it) => it.id === key);
      return matchesActive && Boolean(val && val.trim());
    }).length;
  }, [customNames, activeItems]);

  const handleNameChange = (itemId: string, newName: string) => {
    const updated = {...customNames};
    const clean = newName.trim();
    if (!clean) {
      delete updated[itemId];
    } else {
      updated[itemId] = clean;
    }
    setFormField('exportCustomNames', updated);
  };

  const handleResetDefaults = (e: React.MouseEvent) => {
    e.stopPropagation();
    setFormFields({exportCustomNames: {}});
  };

  const exportFolderName = formValues.exportFolder || 'exports';

  return (
    <TooltipProvider>
      <div className="rounded-md border border-cursor-hairline bg-cursor-canvas-soft/40 p-3 grid gap-2">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            id="exportOutputImagesToggle"
            type="checkbox"
            checked={exportEnabled}
            onChange={(e) => setFormField('exportEnabled', e.target.checked)}
            className="h-4 w-4 accent-cursor-primary cursor-pointer flex-none"
          />
          <span className="text-sm font-medium text-cursor-ink">
            Export output images
          </span>
          <Tooltip>
            <TooltipTrigger
              type="button"
              className="inline-flex items-center justify-center text-cursor-muted hover:text-cursor-ink transition-colors cursor-help p-0.5"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              <Info className="h-3 w-3" />
            </TooltipTrigger>
            <TooltipContent side="top" align="center" className="max-w-xs text-xs leading-relaxed font-normal">
              {`Save additional image files in ${exportFolderName}/.`}
            </TooltipContent>
          </Tooltip>
        </label>

        {exportEnabled && (
          <div className="grid gap-2 pl-6">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setIsOpen((prev) => !prev)}
                aria-expanded={isOpen}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-cursor-body hover:text-cursor-ink cursor-pointer transition-colors"
              >
                <ChevronRight
                  className={`h-3.5 w-3.5 text-cursor-muted transition-transform duration-150 ${isOpen ? 'rotate-90' : ''}`}
                />
                <span>Customize filenames</span>
                {customNamesCount > 0 && (
                  <span className="text-cursor-primary font-medium">({customNamesCount} customized)</span>
                )}
              </button>

              {customNamesCount > 0 && (
                <button
                  type="button"
                  onClick={handleResetDefaults}
                  className="inline-flex items-center gap-1 text-xs text-cursor-muted hover:text-cursor-primary cursor-pointer transition-colors"
                  title="Reset all names to default"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>

            {isOpen && (
              <div className="grid gap-2 pt-1.5">
                {activeItems.length === 0 ? (
                  <p className="text-xs text-cursor-muted italic">
                    {isCustom
                      ? 'Select tools in Pipeline Steps above to enable and rename output images.'
                      : 'No exportable output images for this preset.'}
                  </p>
                ) : (
                  activeItems.map((item) => {
                    const currentCustom = customNames[item.id] || '';
                    const ext =
                      (formValues.exportCustomFormats?.[item.id] || formValues.exportDefaultFormat || '.nii.gz') === 'same'
                        ? '(original)'
                        : formValues.exportCustomFormats?.[item.id] || formValues.exportDefaultFormat || '.nii.gz';

                    return (
                      <div key={item.id} className="flex items-center justify-between gap-3">
                        <span className="text-xs font-medium text-cursor-body truncate" title={item.label}>
                          {item.label}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <div className="relative w-48 sm:w-56">
                            <input
                              type="text"
                              value={currentCustom}
                              placeholder={item.default_name}
                              onChange={(e) => handleNameChange(item.id, e.target.value)}
                              className={`${inputCls} h-8 text-xs font-mono pr-6 ${
                                currentCustom ? 'border-cursor-primary/70 text-cursor-ink' : ''
                              }`}
                              title={`Custom filename for ${item.label}`}
                            />
                            {currentCustom && (
                              <button
                                type="button"
                                onClick={() => handleNameChange(item.id, '')}
                                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-cursor-muted hover:text-cursor-ink p-0.5 cursor-pointer"
                                title="Reset to default name"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                          <span className="w-12 text-xs font-mono text-cursor-muted shrink-0 select-none">
                            {ext}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
