import { describe, expect, test } from "vitest";
import { mergeEffectGenerationParams } from "../effectProgressState";

describe("effectProgress", () => {
  test("merges artifact urls without dropping existing entries", () => {
    const merged = mergeEffectGenerationParams(
      {
        pipeline_mode: "route_g",
        artifact_urls: {
          roomBaseUrl: "https://example.com/room.png",
          eraseMaskUrl: "https://example.com/erase-mask.png",
          furnitureRgbaUrl: "https://example.com/rgba.png",
        },
      },
      {
        extraParams: {
          artifact_urls: {
            compositeUrl: "https://example.com/composite.png",
          },
        },
      },
    );

    expect(merged.artifact_urls?.roomBaseUrl).toBe("https://example.com/room.png");
    expect(merged.artifact_urls?.eraseMaskUrl).toBe("https://example.com/erase-mask.png");
    expect(merged.artifact_urls?.furnitureRgbaUrl).toBe("https://example.com/rgba.png");
    expect(merged.artifact_urls?.compositeUrl).toBe("https://example.com/composite.png");
  });

  test("overrides progress stage when new progress payload arrives", () => {
    const merged = mergeEffectGenerationParams(
      {
        progress: {
          stage: "awaiting_client_render",
          message: "waiting",
        },
      },
      {
        progress: {
          stage: "compositing",
          message: "compositing",
        },
      },
    );

    expect(merged.progress?.stage).toBe("compositing");
    expect(merged.progress?.message).toBe("compositing");
  });

  test("stores validation payloads alongside existing params", () => {
    const merged = mergeEffectGenerationParams(
      {
        pipeline_mode: "route_g",
        prepareValidation: {
          singleSubject: false,
          cropApplied: true,
          fallbackUsed: false,
          claudeVisionAvailable: true,
        },
      },
      {
        extraParams: {
          orientationCheck: {
            varianceAtBaseRotation: 12,
            varianceAtFlippedRotation: 18,
            baseRotationYDeg: 180,
            flippedRotationYDeg: 0,
            chosenRotationYDeg: 0,
          },
          effectValidation: {
            furniturePresent: true,
            positionPlausible: true,
            noMajorArtifacts: false,
            overallPass: false,
            retried: true,
            issues: ["visible seam"],
          },
        },
      },
    );

    expect(merged.prepareValidation?.cropApplied).toBe(true);
    expect(merged.orientationCheck?.chosenRotationYDeg).toBe(0);
    expect(merged.effectValidation?.retried).toBe(true);
    expect(merged.effectValidation?.issues).toEqual(["visible seam"]);
  });
});
