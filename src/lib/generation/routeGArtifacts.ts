import "server-only";

import sharp from "sharp";

export interface RouteGRefinementMaskConfig {
  refinementDilationPx?: number;
}

export interface RouteGRefinementMaskStats {
  tightCoverageRatio: number;
  dilatedCoverageRatio: number;
  coverageDeltaRatio: number;
  refinementDilationPx: number;
}

export async function normalizePngBuffer(buffer: Buffer) {
  return Buffer.from(await sharp(buffer).png().toBuffer());
}

export async function extractAlphaMask(furnitureRgbaBuffer: Buffer) {
  const { data, info } = await sharp(furnitureRgbaBuffer)
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const mask = new Uint8Array(info.width * info.height);

  for (let index = 0; index < data.length; index += 1) {
    mask[index] = (data[index] ?? 0) > 8 ? 255 : 0;
  }

  return Buffer.from(
    await sharp(mask, {
      raw: {
        width: info.width,
        height: info.height,
        channels: 1,
      },
    })
      .png()
      .toBuffer(),
  );
}

export async function compositeFurnitureOntoRoom(
  roomBuffer: Buffer,
  furnitureRgbaBuffer: Buffer,
) {
  return Buffer.from(
    await sharp(roomBuffer)
      .composite([
        {
          input: furnitureRgbaBuffer,
          left: 0,
          top: 0,
        },
      ])
      .png()
      .toBuffer(),
  );
}

function countMaskCoverage(maskData: Uint8Array | Buffer, threshold = 128) {
  let whitePixels = 0;

  for (const value of maskData) {
    if (value > threshold) {
      whitePixels += 1;
    }
  }

  return whitePixels / Math.max(maskData.length, 1);
}

async function morphBinaryMask(
  maskData: Buffer,
  info: { width: number; height: number },
  operation: "expand" | "shrink",
  size: number,
) {
  const pipeline = sharp(maskData, {
    raw: {
      width: info.width,
      height: info.height,
      channels: 1,
    },
  });

  const transformed = operation === "expand"
    ? pipeline.erode(size)
    : pipeline.dilate(size);

  return Buffer.from(
    await transformed
      .extractChannel(0)
      .raw()
      .toBuffer(),
  );
}

export async function buildRefinementMask(
  furnitureMaskBuffer: Buffer,
  config: RouteGRefinementMaskConfig = {},
) {
  const refinementDilationPx = Math.max(Math.round(config.refinementDilationPx ?? 0), 0);
  const { data, info } = await sharp(furnitureMaskBuffer)
    .greyscale()
    .threshold(128)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const tightMaskData = Buffer.from(data);
  let dilatedMaskData = tightMaskData;
  let finalMaskData = tightMaskData;

  if (refinementDilationPx > 0) {
    dilatedMaskData = await morphBinaryMask(
      tightMaskData,
      info,
      "expand",
      refinementDilationPx,
    );
    const innerCoreMaskData = await morphBinaryMask(
      tightMaskData,
      info,
      "shrink",
      refinementDilationPx,
    );
    const boundaryBand = new Uint8Array(info.width * info.height);

    for (let index = 0; index < boundaryBand.length; index += 1) {
      const outer = dilatedMaskData[index] ?? 0;
      const inner = innerCoreMaskData[index] ?? 0;
      boundaryBand[index] = outer > 128 && inner <= 128 ? 255 : 0;
    }

    finalMaskData = Buffer.from(boundaryBand);
  }

  const maskBuffer = Buffer.from(
    await sharp(finalMaskData, {
      raw: {
        width: info.width,
        height: info.height,
        channels: 1,
      },
    })
      .blur(Math.max(0.8, refinementDilationPx / 6))
      .png()
      .toBuffer(),
  );

  const tightCoverageRatio = countMaskCoverage(tightMaskData);
  const dilatedCoverageRatio = countMaskCoverage(dilatedMaskData);

  return {
    maskBuffer,
    stats: {
      tightCoverageRatio,
      dilatedCoverageRatio,
      coverageDeltaRatio: dilatedCoverageRatio - tightCoverageRatio,
      refinementDilationPx,
    } satisfies RouteGRefinementMaskStats,
  };
}
