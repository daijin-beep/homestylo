import type { EffectPipelineMode } from "@/lib/types";

type CalibrationSummary = {
  estimatedAccuracy?: number;
};

export interface EffectPipelineSelectionInput {
  requestedMode?: EffectPipelineMode | null;
  defaultMode?: EffectPipelineMode | null;
  depthMapUrl?: string | null;
  cameraCalibration?: CalibrationSummary | null;
  calibrationAccuracy?: number | null;
}

export interface EffectPipelineSelection {
  requestedMode: EffectPipelineMode;
  resolvedMode: "route_f" | "route_g";
  fallbackReason: string | null;
}

export function normalizeEffectPipelineMode(value: unknown): EffectPipelineMode | null {
  if (value === "auto" || value === "route_f" || value === "route_g") {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "auto" || normalized === "route_f" || normalized === "route_g"
    ? normalized
    : null;
}

export function resolveDefaultEffectPipelineMode(): EffectPipelineMode {
  return normalizeEffectPipelineMode(process.env.DEFAULT_EFFECT_PIPELINE) ?? "route_f";
}

export function getCalibrationAccuracy(
  cameraCalibration?: CalibrationSummary | null,
  calibrationAccuracy?: number | null,
) {
  const value =
    typeof calibrationAccuracy === "number" && Number.isFinite(calibrationAccuracy)
      ? calibrationAccuracy
      : cameraCalibration?.estimatedAccuracy ?? null;

  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isRouteGEligibleForAuto(
  depthMapUrl?: string | null,
  cameraCalibration?: CalibrationSummary | null,
  calibrationAccuracy?: number | null,
) {
  const accuracy = getCalibrationAccuracy(cameraCalibration, calibrationAccuracy);
  return Boolean(depthMapUrl && cameraCalibration && accuracy !== null && accuracy >= 0.4);
}

export function selectEffectPipeline(
  input: EffectPipelineSelectionInput,
): EffectPipelineSelection {
  const requestedMode = input.requestedMode ?? input.defaultMode ?? "route_f";

  if (requestedMode === "route_f") {
    return {
      requestedMode,
      resolvedMode: "route_f",
      fallbackReason: null,
    };
  }

  if (requestedMode === "route_g") {
    return {
      requestedMode,
      resolvedMode: "route_g",
      fallbackReason: null,
    };
  }

  // When DEFAULT_EFFECT_PIPELINE is explicitly route_g, skip eligibility check in auto mode
  const envDefault = resolveDefaultEffectPipelineMode();
  if (envDefault === "route_g") {
    return {
      requestedMode,
      resolvedMode: "route_g",
      fallbackReason: null,
    };
  }

  const routeGEligible = isRouteGEligibleForAuto(
    input.depthMapUrl,
    input.cameraCalibration,
    input.calibrationAccuracy,
  );

  return {
    requestedMode,
    resolvedMode: routeGEligible ? "route_g" : "route_f",
    fallbackReason: routeGEligible
      ? null
      : "Route G requires a stored depth map and camera calibration accuracy >= 0.4.",
  };
}
