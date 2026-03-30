import "server-only";

import sharp from "sharp";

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

export async function buildRefinementRingMask(
  furnitureMaskBuffer: Buffer,
  dilation = 18,
  blur = 6,
) {
  const { data, info } = await sharp(furnitureMaskBuffer)
    .greyscale()
    .threshold(1)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const dilated = await sharp(furnitureMaskBuffer)
    .greyscale()
    .threshold(1)
    .dilate(dilation)
    .blur(blur)
    .raw()
    .toBuffer();

  const ring = new Uint8Array(info.width * info.height);
  for (let index = 0; index < ring.length; index += 1) {
    const outer = dilated[index] ?? 0;
    const inner = data[index] ?? 0;
    ring[index] = outer > 0 && inner === 0 ? 255 : 0;
  }

  return Buffer.from(
    await sharp(ring, {
      raw: {
        width: info.width,
        height: info.height,
        channels: 1,
      },
    })
      .blur(1.5)
      .png()
      .toBuffer(),
  );
}
