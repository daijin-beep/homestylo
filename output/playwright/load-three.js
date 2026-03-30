async (page) => {
  await page.addScriptTag({
    type: 'module',
    content: "import * as THREE from 'http://127.0.0.1:8765/node_modules/three/build/three.module.js'; import { GLTFLoader } from 'http://127.0.0.1:8765/node_modules/three/examples/jsm/loaders/GLTFLoader.js'; window.THREE = THREE; window.GLTFLoader = GLTFLoader; window.__routeGReady = true;"
  });
  await page.waitForFunction(() => Boolean(window.__routeGReady));
}
