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
          bbox: { x: 0.08, y: 0.18, w: 0.58, h: 0.66 },
          confidence: 0.91,
          reason: "The sofa body is the main furniture subject.",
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
    expect(result.mainSubjectBbox?.confidence).toBeGreaterThan(0.9);
    expect(result.fallbackReason).toBeNull();

    const finalUpload = uploadedArtifacts[uploadedArtifacts.length - 1];
    const finalMetadata = await sharp(finalUpload?.buffer).metadata();

    expect(finalUpload?.key).toContain("extracted-");
    expect(finalMetadata.width).toBeLessThan(140);
    expect(finalMetadata.height).toBeLessThan(100);
  });

  test("keeps the raw extraction when main subject detection is low confidence", async () => {
    const sourceBuffer = await createProductBuffer();
    const extractedBuffer = await createProductBuffer();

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
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          bbox: null,
          confidence: 0.2,
          reason: "The main subject is ambiguous.",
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
      },
    );

    expect(result.success).toBe(true);
    expect(result.cropApplied).toBe(false);
    expect(result.invalidatesModel3dCache).toBe(false);
    expect(result.fallbackReason).toBe("main_subject_crop_skipped");

    const finalUpload = uploadedArtifacts[uploadedArtifacts.length - 1];
    const finalMetadata = await sharp(finalUpload?.buffer).metadata();

    expect(finalMetadata.width).toBe(200);
    expect(finalMetadata.height).toBe(120);
  });
});
