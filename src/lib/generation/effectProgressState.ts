import type {
  EffectValidation,
  EffectArtifactUrls,
  EffectPipelineMode,
  NormalizedBoundingBox,
  PrepareValidation,
  RouteGOrientationCheck,
  RouteGRenderSpec,
} from "@/lib/types";

export type EffectProgressStage =
  | "analyzing"
  | "reconstructing"
  | "preparing"
  | "awaiting_client_render"
  | "rendering"
  | "compositing"
  | "refining"
  | "generating"
  | "done";

export interface EffectGenerationParams {
  started_at?: string;
  pipeline?: string;
  pipeline_mode?: EffectPipelineMode | "route_f" | "route_g";
  maskUrl?: string | null;
  prompt?: string | null;
  productDescription?: string | null;
  model?: string | null;
  roughPreviewUrl?: string | null;
  failed_at?: string;
  processingTimeMs?: number;
  fallback_reason?: string | null;
  preprocess_fallback_reason?: string | null;
  calibration_accuracy?: number | null;
  client_render_required?: boolean;
  render_spec?: RouteGRenderSpec | null;
  artifact_urls?: EffectArtifactUrls | null;
  main_subject_bbox?: NormalizedBoundingBox | null;
  orientationCheck?: RouteGOrientationCheck | null;
  prepareValidation?: PrepareValidation | null;
  effectValidation?: EffectValidation | null;
  progress?: {
    stage: EffectProgressStage;
    message?: string;
    currentItem?: string;
    currentIndex?: number;
    totalItems?: number;
    previewUrl?: string | null;
  };
}

export function mergeEffectGenerationParams(
  currentParams: EffectGenerationParams | null | undefined,
  payload: {
    progress?: EffectGenerationParams["progress"];
    extraParams?: Partial<EffectGenerationParams>;
  },
) {
  const nextParams: EffectGenerationParams = {
    ...(currentParams ?? {}),
    ...(payload.extraParams ?? {}),
  };

  if (payload.extraParams?.artifact_urls) {
    nextParams.artifact_urls = {
      ...(currentParams?.artifact_urls ?? {}),
      ...payload.extraParams.artifact_urls,
    };
  }

  if (payload.progress) {
    nextParams.progress = payload.progress;
  }

  return nextParams;
}
