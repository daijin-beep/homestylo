import { describe, expect, test } from "vitest";
import {
  isRouteGEligibleForAuto,
  normalizeEffectPipelineMode,
  selectEffectPipeline,
} from "../pipelineMode";

describe("pipelineMode", () => {
  test("normalizes supported pipeline modes", () => {
    expect(normalizeEffectPipelineMode("AUTO")).toBe("auto");
    expect(normalizeEffectPipelineMode(" route_g ")).toBe("route_g");
    expect(normalizeEffectPipelineMode("invalid")).toBeNull();
  });

  test("selects route_g when auto prerequisites are present", () => {
    expect(
      isRouteGEligibleForAuto(
        "https://example.com/depth.png",
        {
          K: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
          scaleFactor: 1,
          focalLengthPx: 1000,
          imageWidth: 1200,
          imageHeight: 900,
          calibrationSource: "door",
          estimatedAccuracy: 0.82,
          fovYDeg: 45,
        },
        0.82,
      ),
    ).toBe(true);

    const selection = selectEffectPipeline({
      requestedMode: "auto",
      depthMapUrl: "https://example.com/depth.png",
      cameraCalibration: {
        K: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        scaleFactor: 1,
        focalLengthPx: 1000,
        imageWidth: 1200,
        imageHeight: 900,
        calibrationSource: "door",
        estimatedAccuracy: 0.82,
        fovYDeg: 45,
      },
      calibrationAccuracy: 0.82,
    });

    expect(selection.resolvedMode).toBe("route_g");
    expect(selection.fallbackReason).toBeNull();
  });

  test("falls back to route_f when auto prerequisites are missing", () => {
    const selection = selectEffectPipeline({
      requestedMode: "auto",
      depthMapUrl: null,
      cameraCalibration: null,
      calibrationAccuracy: 0.2,
    });

    expect(selection.resolvedMode).toBe("route_f");
    expect(selection.fallbackReason).toContain("Route G requires");
  });
});
