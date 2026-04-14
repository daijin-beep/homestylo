import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const {
  analyzeImageMock,
  runPredictionWithRetryMock,
  downloadModelOutputMock,
  uploadToR2Mock,
} = vi.hoisted(() => ({
  analyzeImageMock: vi.fn(),
  runPredictionWithRetryMock: vi.fn(),
  downloadModelOutputMock: vi.fn(),
  uploadToR2Mock: vi.fn(),
}));

vi.mock("@/lib/api/claude", () => ({
  analyzeImage: analyzeImageMock,
}));

vi.mock("@/lib/api/replicate", () => ({
  runPredictionWithRetry: runPredictionWithRetryMock,
}));

vi.mock("@/lib/api/replicateUtils", () => ({
  downloadModelOutput: downloadModelOutputMock,
}));

vi.mock("@/lib/api/r2", () => ({
  uploadToR2: uploadToR2Mock,
}));

vi.mock("server-only", () => ({}));

import { preprocessProductImage } from "../productImagePreprocessor";

async function createProductBuffer() {
  const base = sharp({
    create: {
      width: 200,
      height: 120,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });

  return base
    .composite([
      {
        input: Buffer.from(
          `<svg width="200" height="120" xmlns="http://www.w3.org/2000/svg">
            <rect x="20" y="28" width="102" height="62" rx="10" fill="#f4f4f4" />
            <rect x="150" y="18" width="18" height="84" rx="4" fill="#d9d1c7" />
            <circle cx="159" cy="14" r="13" fill="#ece4db" />
          </svg>`,
        ),
      },
    ])
    .png()
    .toBuffer();
}

async function createPeripheralAccessoryBuffer() {
  const base = sharp({
    create: {
      width: 200,
      height: 120,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });

  return base
    .composite([
      {
        input: Buffer.from(
          `<svg width="200" height="120" xmlns="http://www.w3.org/2000/svg">
            <rect x="34" y="36" width="96" height="52" rx="10" fill="#f4f4f4" />
            <rect x="160" y="8" width="28" height="104" rx="4" fill="#d9d1c7" />
            <circle cx="174" cy="12" r="20" fill="#ece4db" />
          </svg>`,
        ),
      },
    ])
    .png()
    .toBuffer();
}

describe("productImagePreprocessor", () => {
  const uploadedArtifacts: Array<{ key: string; buffer: Buffer }> = [];
  const originalFetch = global.fetch;

  beforeEach(() => {
    uploadedArtifacts.length = 0;
    analyzeImageMock.mockReset();
    runPredictionWithRetryMock.mockReset();
    downloadModelOutputMock.mockReset();
    uploadToR2Mock.mockReset();

    uploadToR2Mock.mockImplementation(async (buffer: Buffer, key: string) => {
      uploadedArtifacts.push({
        key,
        buffer: Buffer.from(buffer),
      });
      return `https://cdn.example.com/${uploadedArtifacts.length}.png`;
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test("crops to the primary furniture subject and invalidates stale 3D cache", async () => {
    const sourceBuffer = await createProductBuffer();
    const extractedBuffer = await createProductBuffer();
    const staleExtractedBuffer = Buffer.from(
      await sharp(extractedBuffer)
        .resize({ width: 220, height: 132 })
        .png()
        .toBuffer(),
    );

    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("existing.png")) {
        return new Response(staleExtractedBuffer, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }

      return new Response(sourceBuffer, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    analyzeImageMock
      .mockResolvedValueOnce(
        JSON.stringify({
          type: "white_bg",
          description: "white sofa with an extra floor lamp on the right",
          product_position: "center",
          front_view_region: null,
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          single_subject: false,
          primary_item: "white sofa",
          extra_objects: ["floor lamp"],
          bounding_box: { x: 0.08, y: 0.18, width: 0.58, height: 0.66 },
        }),
      );
    runPredictionWithRetryMock.mockResolvedValue({ output: "ok" });
    downloadModelOutputMock.mockResolvedValue({
      buffer: extractedBuffer,
      mimeType: "image/png",
    });

    const result = await preprocessProductImage(
      "https://example.com/source.png",
      "plan-1",
      {
        category: "sofa",
        existingExtractedImageUrl: "https://example.com/existing.png",
      },
    );

    expect(result.success).toBe(true);
    expect(result.cropApplied).toBe(true);
    expect(result.invalidatesModel3dCache).toBe(true);
    expect(result.mainSubjectBbox).not.toBeNull();
    expect(result.fallbackReason).toBe("prepare_validation_fallback_used");
    expect(result.prepareValidation).toEqual({
      singleSubject: false,
      cropApplied: true,
      fallbackUsed: true,
      claudeVisionAvailable: true,
    });

    const finalUpload = uploadedArtifacts[uploadedArtifacts.length - 1];
    const finalMetadata = await sharp(finalUpload?.buffer).metadata();

    expect(finalUpload?.key).toContain("extracted-");
    expect(finalMetadata.width).toBeLessThan(140);
    expect(finalMetadata.height).toBeLessThan(100);
  });

  test("falls back to periphery crop when Claude Vision is unavailable", async () => {
    const sourceBuffer = await createPeripheralAccessoryBuffer();
    const extractedBuffer = await createPeripheralAccessoryBuffer();

    global.fetch = vi.fn(async () => new Response(sourceBuffer, {
      status: 200,
      headers: { "content-type": "image/png" },
    })) as typeof fetch;

    analyzeImageMock
      .mockResolvedValueOnce(
        JSON.stringify({
          type: "white_bg",
          description: "white sofa with accessory lamp",
          product_position: "center",
          front_view_region: null,
        }),
      );
    analyzeImageMock.mockRejectedValueOnce(new Error("Overloaded"));
    runPredictionWithRetryMock.mockResolvedValue({ output: "ok" });
    downloadModelOutputMock.mockResolvedValue({
      buffer: extractedBuffer,
      mimeType: "image/png",
    });

    const result = await preprocessProductImage(
      "https://example.com/source.png",
      "plan-1",
      {
        category: "sofa",
      },
    );

    expect(result.success).toBe(true);
    expect(result.cropApplied).toBe(true);
    expect(result.invalidatesModel3dCache).toBe(false);
    expect(result.fallbackReason).toBe("prepare_validation_fallback_used");
    expect(result.prepareValidation).toEqual({
      singleSubject: false,
      cropApplied: true,
      fallbackUsed: true,
      claudeVisionAvailable: false,
    });

    const finalUpload = uploadedArtifacts[uploadedArtifacts.length - 1];
    const finalMetadata = await sharp(finalUpload?.buffer).metadata();

    expect(finalMetadata.width).toBe(140);
    expect(finalMetadata.height).toBe(84);
  });
});
