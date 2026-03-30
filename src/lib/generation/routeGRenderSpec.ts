import type {
  CameraCalibrationData,
  ExistingFurniture,
  FurnitureBBox3D,
  PlacementMode,
  RouteGLightingSetup,
  RouteGRenderSpec,
  Vec3mm,
} from "@/lib/types";

interface CameraCalibrationLike extends CameraCalibrationData {
  backprojectToWorld(px: number, py: number, depthMeters: number): Vec3mm;
}

interface DepthMapRawData {
  buffer: Buffer;
  width: number;
  height: number;
}

interface ResolveRouteGPlacementInput {
  placementMode: PlacementMode | null | undefined;
  replaceTargetId: string | null | undefined;
  existingFurniture: ExistingFurniture[];
  imageWidth: number;
  imageHeight: number;
  fallbackPosition: Vec3mm;
  calibration: CameraCalibrationLike;
  depthMap: DepthMapRawData | null;
  itemDimensionsMm: {
    width: number;
    depth: number;
    height: number;
  };
}

export interface RouteGPlacementResult {
  position: Vec3mm;
  placementMode: PlacementMode;
  replaceTarget: ExistingFurniture | null;
}

export interface BuildRouteGRenderSpecInput {
  effectImageId: string;
  planId: string;
  itemId: string;
  itemName: string;
  category: string;
  roomImageUrl: string;
  roomImageWidth: number;
  roomImageHeight: number;
  model3dUrl: string;
  placementMode: PlacementMode;
  replaceTargetId: string | null;
  calibration: CameraCalibrationData;
  furnitureBBox: FurnitureBBox3D;
  lightingDirection: string | null | undefined;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function grayscaleToDepthMeters(value: number) {
  return 0.5 + (clamp(value, 0, 255) / 255) * 5.5;
}

function resolveFocalLengthPx(calibration: CameraCalibrationData, imageWidth: number) {
  return calibration.focalLengthPx ?? calibration.K?.[0]?.[0] ?? imageWidth * 1.2;
}

function estimateProjectedPixelHeight(
  itemHeightMm: number,
  depthMeters: number,
  calibration: CameraCalibrationData,
  imageHeight: number,
) {
  const focalLength = resolveFocalLengthPx(calibration, calibration.imageWidth || imageHeight);
  const projected = (focalLength * Math.max(itemHeightMm, 600) / 1000) / Math.max(depthMeters, 0.5);
  return clamp(projected, imageHeight * 0.12, imageHeight * 0.56);
}

export function estimateRouteGReplacementDepthWithoutDepthMap(input: {
  replaceTarget: ExistingFurniture;
  imageWidth: number;
  imageHeight: number;
  calibration: CameraCalibrationData;
  itemDimensionsMm: {
    width: number;
    depth: number;
    height: number;
  };
}) {
  const focalLength = resolveFocalLengthPx(input.calibration, input.imageWidth);
  const normalizedY = clamp(input.replaceTarget.position.y, 0.18, 0.92);
  const widthMeters = Math.max(
    input.replaceTarget.estimated_width_mm,
    Math.round(input.itemDimensionsMm.width * 0.92),
  ) / 1000;
  const impliedPixelWidth = input.imageWidth * clamp(
    0.12 + normalizedY * 0.2 + (widthMeters - 1.4) * 0.02,
    0.14,
    0.32,
  );
  const widthBasedDepth = (focalLength * widthMeters) / Math.max(impliedPixelWidth, 1);
  const verticalDepth = 5.2 - ((normalizedY - 0.18) / (0.92 - 0.18)) * 3.6;
  const calibrationAccuracy = input.calibration.estimatedAccuracy ?? 0;
  const blendedDepth =
    calibrationAccuracy >= 0.35
      ? widthBasedDepth * 0.62 + verticalDepth * 0.38
      : Math.max(widthBasedDepth * 0.4 + verticalDepth * 0.6, 2.4);
  const maxDepthMeters = calibrationAccuracy >= 0.35 ? 6.5 : 7.5;

  return clamp(blendedDepth, 1.4, maxDepthMeters);
}

function resolveReplacementFloorPixel(input: {
  replaceTarget: ExistingFurniture;
  imageWidth: number;
  imageHeight: number;
  calibration: CameraCalibrationData;
  itemDimensionsMm: {
    width: number;
    depth: number;
    height: number;
  };
  estimatedDepthMeters: number;
}) {
  const pixelX = clamp(input.replaceTarget.position.x, 0, 1) * input.imageWidth;
  const centerY = clamp(input.replaceTarget.position.y, 0, 1) * input.imageHeight;
  const projectedHeight = estimateProjectedPixelHeight(
    input.itemDimensionsMm.height,
    input.estimatedDepthMeters,
    input.calibration,
    input.imageHeight,
  );
  const pixelY = clamp(centerY + projectedHeight * 0.34, 0, input.imageHeight - 1);

  return {
    pixelX,
    pixelY,
  };
}

function backprojectPixelToFloor(
  calibration: CameraCalibrationLike,
  depthMap: DepthMapRawData,
  pixelX: number,
  pixelY: number,
) {
  const centerX = clamp(Math.round(pixelX), 0, depthMap.width - 1);
  const centerY = clamp(Math.round(pixelY), 0, depthMap.height - 1);
  const samples: number[] = [];

  for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
    for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
      const x = clamp(centerX + offsetX, 0, depthMap.width - 1);
      const y = clamp(centerY + offsetY, 0, depthMap.height - 1);
      samples.push(depthMap.buffer[y * depthMap.width + x] ?? 0);
    }
  }

  const averageDepthMeters = grayscaleToDepthMeters(
    samples.reduce((sum, sample) => sum + sample, 0) / Math.max(samples.length, 1),
  );
  const worldPoint = calibration.backprojectToWorld(pixelX, pixelY, averageDepthMeters);

  return {
    ...worldPoint,
    y: 0,
  };
}

export function resolveRouteGLighting(direction: string | null | undefined): RouteGLightingSetup {
  const normalized = direction?.trim().toLowerCase() ?? "";
  const base = {
    ambientIntensity: 1.7,
    hemisphereIntensity: 1.08,
    directionalIntensity: 2.45,
    directionalPosition: { x: 0.75, y: 1.9, z: 1.35 },
  };

  if (!normalized) {
    return base;
  }

  let x = base.directionalPosition.x;
  let y = base.directionalPosition.y;
  let z = base.directionalPosition.z;

  if (normalized.includes("left")) {
    x = -1.1;
  } else if (normalized.includes("right")) {
    x = 1.1;
  }

  if (normalized.includes("back")) {
    z = -0.8;
  } else if (normalized.includes("front")) {
    z = 1.4;
  }

  if (normalized.includes("overhead") || normalized.includes("ceiling")) {
    y = 2.2;
  } else if (normalized.includes("window")) {
    y = 1.4;
  }

  return {
    ambientIntensity: base.ambientIntensity,
    hemisphereIntensity: normalized.includes("window") ? 1.18 : base.hemisphereIntensity,
    directionalIntensity: base.directionalIntensity,
    directionalPosition: { x, y, z },
  };
}

export function resolveRouteGCamera(
  calibration: CameraCalibrationData,
  furnitureBBox: FurnitureBBox3D,
): RouteGRenderSpec["camera"] {
  const cameraHeightMeters = 1.3;
  const maxTargetDepthMeters = (calibration.estimatedAccuracy ?? 0) >= 0.35 ? 6.5 : 7.5;
  const targetDepthMeters = -clamp(furnitureBBox.center.z / 1000, 1.2, maxTargetDepthMeters);
  const lookAtY = furnitureBBox.height / 2000;

  return {
    fovYDeg: calibration.fovYDeg,
    near: 0.01,
    far: 100,
    positionMeters: {
      x: 0,
      y: cameraHeightMeters,
      z: 0,
    },
    targetMeters: {
      x: furnitureBBox.center.x / 1000,
      y: lookAtY,
      z: targetDepthMeters,
    },
  };
}

export function resolveRouteGPlacement(
  input: ResolveRouteGPlacementInput,
): RouteGPlacementResult {
  const placementMode = input.placementMode === "replace" ? "replace" : "add";
  const replaceTarget =
    placementMode === "replace"
      ? input.existingFurniture.find((item) => item.id === input.replaceTargetId) ?? null
      : null;

  if (!replaceTarget) {
    return {
      position: input.fallbackPosition,
      placementMode: "add",
      replaceTarget: null,
    };
  }

  const estimatedDepthMeters = estimateRouteGReplacementDepthWithoutDepthMap({
    replaceTarget,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    calibration: input.calibration,
    itemDimensionsMm: input.itemDimensionsMm,
  });
  const floorPixel = resolveReplacementFloorPixel({
    replaceTarget,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    calibration: input.calibration,
    itemDimensionsMm: input.itemDimensionsMm,
    estimatedDepthMeters,
  });

  if (input.depthMap) {
    return {
      position: backprojectPixelToFloor(
        input.calibration,
        input.depthMap,
        floorPixel.pixelX,
        floorPixel.pixelY,
      ),
      placementMode,
      replaceTarget,
    };
  }

  const worldPoint = input.calibration.backprojectToWorld(
    floorPixel.pixelX,
    floorPixel.pixelY,
    estimatedDepthMeters,
  );

  return {
    position: { x: worldPoint.x, y: 0, z: worldPoint.z },
    placementMode,
    replaceTarget,
  };
}

export function buildRouteGRenderSpec(input: BuildRouteGRenderSpecInput): RouteGRenderSpec {
  return {
    version: 1,
    effectImageId: input.effectImageId,
    planId: input.planId,
    itemId: input.itemId,
    itemName: input.itemName,
    roomImageUrl: input.roomImageUrl,
    roomImageWidth: input.roomImageWidth,
    roomImageHeight: input.roomImageHeight,
    model3dUrl: input.model3dUrl,
    placementMode: input.placementMode,
    replaceTargetId: input.replaceTargetId,
    camera: resolveRouteGCamera(input.calibration, input.furnitureBBox),
    lighting: resolveRouteGLighting(input.lightingDirection),
    item: {
      category: input.category,
      anchorPositionMm: input.furnitureBBox.center,
      rotationYDeg: input.furnitureBBox.rotationY,
      dimensionsMm: {
        width: input.furnitureBBox.width,
        depth: input.furnitureBBox.depth,
        height: input.furnitureBBox.height,
      },
    },
  };
}
