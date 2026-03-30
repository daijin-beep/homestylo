import sharp from "sharp";
import { describe, expect, test, vi } from "vitest";

vi.mock("@/lib/api/replicate", () => ({
  runPredictionWithRetry: vi.fn(),
}));

vi.mock("@/lib/api/r2", () => ({
  uploadToR2: vi.fn(),
}));

import {
  estimateFurnitureMaskRect,
  generateFurnitureMask,
} from "../furnitureEraser";

vi.mock("server-only", () => ({}));

describe("furnitureEraser", () => {
  test("uses a broader mask for replace mode", () => {
    const standardRect = estimateFurnitureMaskRect(
      {
        id: "existing-1",
        category: "sofa",
        estimated_width_mm: 2200,
        estimated_depth_mm: 950,
        position: { x: 0.5, y: 0.7 },
      },
      {
        imageWidth: 1200,
        imageHeight: 800,
        roomWidthMm: 4200,
        roomDepthMm: 3600,
        maskMode: "standard",
      },
    );

    const replaceRect = estimateFurnitureMaskRect(
      {
        id: "existing-1",
        category: "sofa",
        estimated_width_mm: 2200,
        estimated_depth_mm: 950,
        position: { x: 0.5, y: 0.7 },
      },
      {
        imageWidth: 1200,
        imageHeight: 800,
        roomWidthMm: 4200,
        roomDepthMm: 3600,
        maskMode: "replace",
      },
    );

    expect(replaceRect.width).toBeGreaterThan(standardRect.width);
    expect(replaceRect.height).toBeGreaterThan(standardRect.height);
    expect(replaceRect.top).toBeLessThan(standardRect.top);
    expect(replaceRect.width).toBeGreaterThanOrEqual(1100);
    expect(replaceRect.height).toBeGreaterThanOrEqual(297);
  });

  test("generates a replace mask that covers the full target footprint", async () => {
    const mask = await generateFurnitureMask({
      existingFurniture: [
        {
          id: "existing-1",
          category: "sofa",
          estimated_width_mm: 2200,
          estimated_depth_mm: 950,
          position: { x: 0.52, y: 0.72 },
        },
      ],
      imageWidth: 1200,
      imageHeight: 800,
      roomWidthMm: 4200,
      roomDepthMm: 3600,
      maskMode: "replace",
      featherPx: 18,
    });

    expect(mask).not.toBeNull();

    const { data, info } = await sharp(mask as Buffer)
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let minX = info.width;
    let maxX = 0;
    let minY = info.height;
    let maxY = 0;

    for (let y = 0; y < info.height; y += 1) {
      for (let x = 0; x < info.width; x += 1) {
        if ((data[y * info.width + x] ?? 0) <= 16) {
          continue;
        }

        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }

    expect(maxX - minX).toBeGreaterThan(930);
    expect(maxY - minY).toBeGreaterThan(250);
    expect(minY).toBeLessThan(380);
    expect(maxY).toBeGreaterThan(620);
  });
});
