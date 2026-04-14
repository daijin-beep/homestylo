"use client";

import type { RouteGRenderSpec } from "@/lib/types";

function normalizeRotationYDeg(rotationYDeg: number) {
  const normalized = rotationYDeg % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

function canvasToBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Failed to export canvas."));
        return;
      }

      resolve(blob);
    }, "image/png");
  });
}

function createMaskCanvas(sourceCanvas: HTMLCanvasElement) {
  const sourceImageCanvas = document.createElement("canvas");
  sourceImageCanvas.width = sourceCanvas.width;
  sourceImageCanvas.height = sourceCanvas.height;

  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = sourceCanvas.width;
  maskCanvas.height = sourceCanvas.height;

  const sourceContext = sourceImageCanvas.getContext("2d");
  const maskContext = maskCanvas.getContext("2d");

  if (!sourceContext || !maskContext) {
    throw new Error("Canvas 2D context is unavailable.");
  }

  sourceContext.drawImage(sourceCanvas, 0, 0);

  const sourceImageData = sourceContext.getImageData(
    0,
    0,
    sourceCanvas.width,
    sourceCanvas.height,
  );
  const maskImageData = maskContext.createImageData(sourceCanvas.width, sourceCanvas.height);

  for (let index = 0; index < sourceImageData.data.length; index += 4) {
    const alpha = sourceImageData.data[index + 3] ?? 0;
    const value = alpha > 8 ? 255 : 0;

    maskImageData.data[index] = value;
    maskImageData.data[index + 1] = value;
    maskImageData.data[index + 2] = value;
    maskImageData.data[index + 3] = 255;
  }

  maskContext.putImageData(maskImageData, 0, 0);
  return maskCanvas;
}

function readCanvasImageData(
  sourceCanvas: HTMLCanvasElement,
  targetCanvas: HTMLCanvasElement,
  targetContext: CanvasRenderingContext2D,
) {
  targetContext.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
  targetContext.drawImage(sourceCanvas, 0, 0);
  return targetContext.getImageData(0, 0, targetCanvas.width, targetCanvas.height);
}

function computePixelVariance(rgbaData: Uint8ClampedArray | Uint8Array) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumR2 = 0;
  let sumG2 = 0;
  let sumB2 = 0;
  let count = 0;

  for (let index = 0; index < rgbaData.length; index += 4) {
    const alpha = rgbaData[index + 3] ?? 0;
    if (alpha < 128) {
      continue;
    }

    const red = rgbaData[index] ?? 0;
    const green = rgbaData[index + 1] ?? 0;
    const blue = rgbaData[index + 2] ?? 0;

    sumR += red;
    sumG += green;
    sumB += blue;
    sumR2 += red * red;
    sumG2 += green * green;
    sumB2 += blue * blue;
    count += 1;
  }

  if (count === 0) {
    return 0;
  }

  const varR = sumR2 / count - (sumR / count) ** 2;
  const varG = sumG2 / count - (sumG / count) ** 2;
  const varB = sumB2 / count - (sumB / count) ** 2;

  return varR + varG + varB;
}

export async function renderRouteGArtifacts(renderSpec: RouteGRenderSpec) {
  const THREE = await import("three");
  const [{ GLTFLoader }, { mergeVertices }] = await Promise.all([
    import("three/examples/jsm/loaders/GLTFLoader.js"),
    import("three/examples/jsm/utils/BufferGeometryUtils.js"),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = renderSpec.roomImageWidth;
  canvas.height = renderSpec.roomImageHeight;

  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    canvas,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  });
  renderer.setSize(renderSpec.roomImageWidth, renderSpec.roomImageHeight, false);
  renderer.setPixelRatio(1);
  renderer.setClearColor(0xffffff, 0);
  renderer.setClearAlpha(0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;

  const scene = new THREE.Scene();
  scene.background = null;
  const camera = new THREE.PerspectiveCamera(
    renderSpec.camera.fovYDeg,
    renderSpec.roomImageWidth / renderSpec.roomImageHeight,
    renderSpec.camera.near,
    renderSpec.camera.far,
  );
  camera.position.set(
    renderSpec.camera.positionMeters.x,
    renderSpec.camera.positionMeters.y,
    renderSpec.camera.positionMeters.z,
  );
  camera.lookAt(
    renderSpec.camera.targetMeters.x,
    renderSpec.camera.targetMeters.y,
    renderSpec.camera.targetMeters.z,
  );

  const ambientLight = new THREE.AmbientLight(
    0xffffff,
    renderSpec.lighting.ambientIntensity,
  );
  scene.add(ambientLight);

  const hemisphereLight = new THREE.HemisphereLight(
    0xffffff,
    0xe2d3c1,
    renderSpec.lighting.hemisphereIntensity,
  );
  scene.add(hemisphereLight);

  const directionalLight = new THREE.DirectionalLight(
    0xffffff,
    renderSpec.lighting.directionalIntensity,
  );
  directionalLight.position.set(
    renderSpec.lighting.directionalPosition.x,
    renderSpec.lighting.directionalPosition.y,
    renderSpec.lighting.directionalPosition.z,
  );
  scene.add(directionalLight);

  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(renderSpec.model3dUrl);
  const model = gltf.scene;
  model.updateMatrixWorld(true);

  model.traverse((node) => {
    if (node instanceof THREE.Mesh && node.geometry?.getAttribute("position")) {
      const smoothedGeometry = mergeVertices(node.geometry.clone());
      smoothedGeometry.computeVertexNormals();
      node.geometry.dispose();
      node.geometry = smoothedGeometry;

      const materials = Array.isArray(node.material) ? node.material : [node.material];
      for (const material of materials) {
        if (!material || !("flatShading" in material)) {
          continue;
        }

        material.flatShading = false;
        material.needsUpdate = true;
      }
    }

    node.frustumCulled = false;
  });

  const originalBox = new THREE.Box3().setFromObject(model);
  const originalSize = originalBox.getSize(new THREE.Vector3());
  const targetDimensions = renderSpec.item.dimensionsMm;

  const scaleX =
    originalSize.x > 0 ? targetDimensions.width / 1000 / originalSize.x : 1;
  const scaleY =
    originalSize.y > 0 ? targetDimensions.height / 1000 / originalSize.y : 1;
  const scaleZ =
    originalSize.z > 0 ? targetDimensions.depth / 1000 / originalSize.z : 1;

  model.scale.set(scaleX, scaleY, scaleZ);
  model.position.set(
    -originalBox.getCenter(new THREE.Vector3()).x * scaleX,
    -originalBox.min.y * scaleY,
    -originalBox.getCenter(new THREE.Vector3()).z * scaleZ,
  );

  const anchorGroup = new THREE.Group();
  anchorGroup.add(model);
  anchorGroup.position.set(
    renderSpec.item.anchorPositionMm.x / 1000,
    -renderSpec.item.anchorPositionMm.y / 1000,
    -renderSpec.item.anchorPositionMm.z / 1000,
  );
  scene.add(anchorGroup);
  const analysisCanvas = document.createElement("canvas");
  analysisCanvas.width = canvas.width;
  analysisCanvas.height = canvas.height;
  const analysisContext = analysisCanvas.getContext("2d");
  if (!analysisContext) {
    throw new Error("Canvas 2D context is unavailable for orientation analysis.");
  }

  const baseRotationYDeg = normalizeRotationYDeg(renderSpec.item.rotationYDeg);
  const flippedRotationYDeg = normalizeRotationYDeg(baseRotationYDeg + 180);

  const renderWithRotation = (rotationYDeg: number) => {
    anchorGroup.rotation.y = THREE.MathUtils.degToRad(rotationYDeg);
    anchorGroup.updateMatrixWorld(true);
    renderer.render(scene, camera);
    const imageData = readCanvasImageData(canvas, analysisCanvas, analysisContext);

    return {
      rotationYDeg,
      variance: computePixelVariance(imageData.data),
    };
  };

  const baseCandidate = renderWithRotation(baseRotationYDeg);
  const flippedCandidate = renderWithRotation(flippedRotationYDeg);
  const chosenCandidate =
    flippedCandidate.variance > baseCandidate.variance ? flippedCandidate : baseCandidate;

  console.log(
    `[RouteG] Orientation check: var@${baseCandidate.rotationYDeg}deg=${baseCandidate.variance.toFixed(1)}, `
      + `var@${flippedCandidate.rotationYDeg}deg=${flippedCandidate.variance.toFixed(1)} `
      + `-> using ${chosenCandidate.rotationYDeg}deg`,
  );

  anchorGroup.rotation.y = THREE.MathUtils.degToRad(chosenCandidate.rotationYDeg);
  anchorGroup.updateMatrixWorld(true);
  renderer.render(scene, camera);

  const rgbaBlob = await canvasToBlob(canvas);
  const maskCanvas = createMaskCanvas(canvas);
  const maskBlob = await canvasToBlob(maskCanvas);

  renderer.dispose();

  return {
    rgbaFile: new File([rgbaBlob], "route-g-rgba.png", { type: "image/png" }),
    maskFile: new File([maskBlob], "route-g-mask.png", { type: "image/png" }),
    orientationCheck: {
      varianceAtBaseRotation: baseCandidate.variance,
      varianceAtFlippedRotation: flippedCandidate.variance,
      baseRotationYDeg: baseCandidate.rotationYDeg,
      flippedRotationYDeg: flippedCandidate.rotationYDeg,
      chosenRotationYDeg: chosenCandidate.rotationYDeg,
    },
  };
}
