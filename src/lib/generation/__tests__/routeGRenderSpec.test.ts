import { describe, expect, test } from "vitest";
import {
  buildRouteGRenderSpec,
  estimateRouteGReplacementDepthWithoutDepthMap,
  resolveRouteGCamera,
  resolveRouteGLighting,
  resolveRouteGPlacement,
} from "../routeGRenderSpec";

const calibration = {
  K: [[100, 0, 50], [0, 100, 50], [0, 0, 1]],
  scaleFactor: 1,
  focalLengthPx: 100,
  imageWidth: 100,
  imageHeight: 100,
  calibrationSource: "user_wall" as const,
  estimatedAccuracy: 0.8,
  fovYDeg: 53,
  projectToPixel: () => null,
  backprojectToWorld: (px: number, py: number, depthMeters: number) => ({
    x: ((px - 50) * depthMeters * 1000) / 100,
    y: ((py - 50) * depthMeters * 1000) / 100,
    z: depthMeters * 1000,
  }),
};

describe("routeGRenderSpec", () => {
  test("keeps fallback position for add mode", () => {
    const placement = resolveRouteGPlacement({
      placementMode: "add",
      replaceTargetId: null,
      existingFurniture: [],
      imageWidth: 100,
      imageHeight: 100,
      fallbackPosition: { x: 0, y: 0, z: 2000 },
      calibration,
      depthMap: null,
      itemDimensionsMm: {
        width: 2200,
        depth: 950,
        height: 820,
      },
    });

    expect(placement.position).toEqual({ x: 0, y: 0, z: 2000 });
    expect(placement.placementMode).toBe("add");
    expect(placement.replaceTarget).toBeNull();
  });

  test("backprojects replacement target onto the floor", () => {
    const placement = resolveRouteGPlacement({
      placementMode: "replace",
      replaceTargetId: "existing-1",
      existingFurniture: [
        {
          id: "existing-1",
          category: "sofa",
          estimated_width_mm: 2100,
          estimated_depth_mm: 900,
          position: { x: 0.5, y: 0.5 },
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      fallbackPosition: { x: 0, y: 0, z: 1500 },
      calibration,
      depthMap: {
        buffer: Buffer.alloc(100, 0),
        width: 10,
        height: 10,
      },
      itemDimensionsMm: {
        width: 2200,
        depth: 950,
        height: 820,
      },
    });

    expect(placement.placementMode).toBe("replace");
    expect(placement.position.y).toBe(0);
    expect(placement.position.z).toBe(500);
    expect(placement.position).not.toEqual({ x: 0, y: 0, z: 1500 });
    expect(placement.replaceTarget?.id).toBe("existing-1");
  });

  test("estimates replacement depth from target position instead of a fixed screen width", () => {
    const nearPlacementDepth = estimateRouteGReplacementDepthWithoutDepthMap({
      replaceTarget: {
        id: "existing-near",
        category: "sofa",
        estimated_width_mm: 2200,
        estimated_depth_mm: 950,
        position: { x: 0.5, y: 0.84 },
      },
      imageWidth: 100,
      imageHeight: 100,
      calibration,
      itemDimensionsMm: {
        width: 2200,
        depth: 950,
        height: 820,
      },
    });

    const farPlacementDepth = estimateRouteGReplacementDepthWithoutDepthMap({
      replaceTarget: {
        id: "existing-far",
        category: "sofa",
        estimated_width_mm: 2200,
        estimated_depth_mm: 950,
        position: { x: 0.5, y: 0.28 },
      },
      imageWidth: 100,
      imageHeight: 100,
      calibration,
      itemDimensionsMm: {
        width: 2200,
        depth: 950,
        height: 820,
      },
    });

    expect(nearPlacementDepth).toBeLessThan(farPlacementDepth);
    expect(nearPlacementDepth).toBeGreaterThan(1.3);
    expect(farPlacementDepth).toBeLessThan(6.6);
  });

  test("uses a wider low-accuracy fallback depth so large replace items are not pushed too close", () => {
    const depth = estimateRouteGReplacementDepthWithoutDepthMap({
      replaceTarget: {
        id: "existing-room-sofa",
        category: "sectional_sofa",
        estimated_width_mm: 2400,
        estimated_depth_mm: 1600,
        position: { x: 0.45, y: 0.65 },
      },
      imageWidth: 1920,
      imageHeight: 1080,
      calibration: {
        ...calibration,
        K: [[2304, 0, 960], [0, 2304, 540], [0, 0, 1]],
        focalLengthPx: 2304,
        imageWidth: 1920,
        imageHeight: 1080,
        estimatedAccuracy: 0.2,
        fovYDeg: 26.3812214244137,
      },
      itemDimensionsMm: {
        width: 3302,
        depth: 1560,
        height: 848,
      },
    });

    expect(depth).toBeCloseTo(6.91, 2);
  });

  test("builds render spec with lighting and dimensions", () => {
    const renderSpec = buildRouteGRenderSpec({
      effectImageId: "effect-1",
      planId: "plan-1",
      itemId: "item-1",
      itemName: "Walnut Sofa",
      category: "sofa",
      roomImageUrl: "https://example.com/room.png",
      roomImageWidth: 1280,
      roomImageHeight: 960,
      model3dUrl: "https://example.com/model.glb",
      placementMode: "replace",
      replaceTargetId: "existing-1",
      calibration,
      furnitureBBox: {
        center: { x: 100, y: 0, z: 2200 },
        width: 2200,
        depth: 950,
        height: 820,
        rotationY: 15,
      },
      lightingDirection: "natural light from left window",
    });

    expect(resolveRouteGLighting("natural light from left window").directionalPosition.x).toBeLessThan(0);
    expect(renderSpec.lighting.hemisphereIntensity).toBeGreaterThan(1);
    expect(renderSpec.placementMode).toBe("replace");
    expect(renderSpec.item.dimensionsMm.width).toBe(2200);
    expect(renderSpec.camera.fovYDeg).toBe(53);
    expect(renderSpec.camera.positionMeters.y).toBe(1.3);
    expect(renderSpec.camera.targetMeters).toEqual({
      x: 0.1,
      y: 0.41,
      z: -2.2,
    });
  });

  test("uses an indoor shooting height and looks toward the furniture center", () => {
    const camera = resolveRouteGCamera(calibration, {
      center: { x: 240, y: 0, z: 2600 },
      width: 2200,
      depth: 950,
      height: 820,
      rotationY: 0,
    });

    expect(camera.positionMeters).toEqual({ x: 0, y: 1.3, z: 0 });
    expect(camera.targetMeters).toEqual({ x: 0.24, y: 0.41, z: -2.6 });
  });
});
