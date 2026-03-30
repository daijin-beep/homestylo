"use client";

import type { RouteGRenderSpec } from "@/lib/types";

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

export async function renderRouteGArtifacts(renderSpec: RouteGRenderSpec) {
  const THREE = await import("three");
  const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");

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
  anchorGroup.rotation.y = (renderSpec.item.rotationYDeg * Math.PI) / 180;
  anchorGroup.position.set(
    renderSpec.item.anchorPositionMm.x / 1000,
    -renderSpec.item.anchorPositionMm.y / 1000,
    -renderSpec.item.anchorPositionMm.z / 1000,
  );
  scene.add(anchorGroup);
  anchorGroup.updateMatrixWorld(true);

  renderer.render(scene, camera);

  const rgbaBlob = await canvasToBlob(canvas);
  const maskCanvas = createMaskCanvas(canvas);
  const maskBlob = await canvasToBlob(maskCanvas);

  renderer.dispose();

  return {
    rgbaFile: new File([rgbaBlob], "route-g-rgba.png", { type: "image/png" }),
    maskFile: new File([maskBlob], "route-g-mask.png", { type: "image/png" }),
  };
}
