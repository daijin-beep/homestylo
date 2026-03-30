# Route G 视觉验收修复 — 摆位 + 擦除

始终使用中文回复。

按顺序执行 Task G-V.1 → G-V.4。每个 Task 完成后执行 `npm run lint && npm run build`。全部完成后执行 `npm run lint && npm run build && npm run test`，然后 `git push origin main`。

## 背景

Route G 技术链路已通，但"视觉验收"还有两项未过：

| 检查项 | 状态 | 根因 |
|--------|------|------|
| 主家具裁剪（lamp 排除） | ✅ 通过 | — |
| 透明背景（alpha 通道） | ✅ 通过 | — |
| 亮度（白沙发不发灰） | ✅ 通过 | — |
| **替换摆位（沙发位置/大小）** | ❌ 失败 | 相机 pose 硬编码为地面原点 |
| **旧家具擦除** | ❌ 失败 | 矩形 mask 面积不足，L 形覆盖率差 |

## 测试 Fixture

- User: `e96c45b0`
- Room: `70b92108`（living room，含 spatial analysis，camera calibration focalLengthPx=2304）
- Plan: `ead16dd6`
- Item: `3455e288`（sofa，3302×1560×848mm）

测试前**必须**清除 item 缓存，强制重跑全链路：

```sql
UPDATE furnishing_plan_items
SET model_3d_url = NULL, extracted_image_url = NULL
WHERE id = '3455e288';
```

---

## Task G-V.1 — 相机 pose 重建（核心修复）

### 问题

`resolveRouteGCamera()` 在 `routeGRenderSpec.ts` 里硬编码 `positionMeters = {x:0, y:0, z:0}`，导致 Three.js 相机放在地面原点。大件家具锚定在地面后被相机"仰视"，推到画面顶部且显得过大。

### 修复方案

修改 `resolveRouteGCamera()` 使相机复现室内拍摄视角：

**1. 输入增加 `imageHeight`：**

```typescript
export function resolveRouteGCamera(
  calibration: CameraCalibrationData,
  furnitureBBox: FurnitureBBox3D,
  imageHeight: number,            // ← 新增
): RouteGRenderSpec["camera"]
```

**2. FOV 直接使用 `calibration.fovYDeg`**（已有，保持不变）

**3. 相机位置设为典型室内拍摄高度：**

```typescript
// 典型手持/三脚架拍摄高度 1.2~1.5m
// 如果 calibration 有更精确信息则用它，否则默认 1.3m
const cameraHeightMeters = 1.3;

positionMeters: {
  x: 0,
  y: cameraHeightMeters,  // ← 关键改动：从 0 改为拍摄高度
  z: 0,
}
```

**4. lookAt 指向家具中心的地面投影点，略低于视平线：**

```typescript
const targetDepthMeters = -clamp(furnitureBBox.center.z / 1000, 1.2, 6.5);
// 家具中心高度 ≈ 家具高度的一半（毫米→米）
const furnitureCenterHeightMeters = (furnitureBBox.height / 2) / 1000;
// 相机略微俯视（从拍摄高度看向家具中心）
const lookAtY = furnitureCenterHeightMeters;

targetMeters: {
  x: furnitureBBox.center.x / 1000,   // 家具水平偏移
  y: lookAtY,
  z: targetDepthMeters,
}
```

**5. 同步更新 `buildRouteGRenderSpec()` 调用签名**，传入 `roomImageHeight`。

**6. 同步更新 `routeGClientRenderer.ts` 中 `anchorGroup.position` 的 Y 轴：**

当前代码：
```typescript
anchorGroup.position.set(
  renderSpec.item.anchorPositionMm.x / 1000,
  -renderSpec.item.anchorPositionMm.y / 1000,  // 负号不对
  -renderSpec.item.anchorPositionMm.z / 1000,
);
```

`anchorPositionMm.y` 在当前管线里被 `backprojectToWorld` 设为 0（因为 `resolveRouteGPlacement` 把 y 强制设为 0 表示"地面"）。但是 Three.js 里 Y 轴向上，所以地面就是 y=0，不需要取负。确认此处逻辑：如果 `anchorPositionMm.y` 始终为 0，则无影响；如果未来改为非零值，应改为 `+renderSpec.item.anchorPositionMm.y / 1000`。

### 验收标准

- Three.js 渲染的 RGBA 产物中，沙发应出现在画面中下部（而非顶部）
- 沙发的像素尺寸应与原照片中旧沙发大致相当（±30% 可接受）
- `route-g-rgba-*.png` 中非零 alpha 区域的 bbox 中心 Y 应在图片高度 40%~75% 范围内

### 涉及文件

- `src/lib/generation/routeGRenderSpec.ts` — `resolveRouteGCamera()`, `buildRouteGRenderSpec()`
- `src/lib/generation/routeGPipeline.ts` — 传参处
- `src/lib/generation/routeGClientRenderer.ts` — 确认 anchorGroup Y 轴符号

### Commit

`route-g/visual-fix-1: rebuild camera pose with indoor shooting height`

---

## Task G-V.2 — 诊断旧家具擦除 mask

### 问题

`furnitureEraser.ts` 的 `estimateFurnitureMaskRect()` 用矩形几何估算 mask：
- 宽度 = `estimated_width_mm / roomWidthMm × imageWidth × 1.44`
- 高度 = `estimated_depth_mm / roomDepthMm × imageHeight × 0.72 × 2.45`

对 L 形转角沙发（fixture room 70b92108 的 existing sectional sofa），矩形很可能无法覆盖 L 形的两条臂。

### 诊断步骤

**1. 在 `routeGPipeline.ts` 的擦除步骤后增加 mask 诊断日志：**

在 `buildSelectedExistingFurnitureMask()` 调用后加 `console.log`，输出：

```typescript
// 在 buildSelectedExistingFurnitureMask 调用后
if (existingFurnitureMask) {
  const maskMeta = await sharp(existingFurnitureMask).metadata();
  console.log("[RouteG] Erase mask size:", maskMeta.width, "x", maskMeta.height);

  // 计算白色像素覆盖率
  const { data, info } = await sharp(existingFurnitureMask)
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  const whitePixels = Array.from(data).filter(v => v > 128).length;
  const coverage = whitePixels / (info.width * info.height);
  console.log("[RouteG] Erase mask coverage:", (coverage * 100).toFixed(1) + "%");
}
```

**2. 将 mask 也上传到 R2 以便目视检查（已有 — `eraseMaskUrl` 在 eraseExistingFurniture 里会上传）。确认 `artifact_urls.eraseMaskUrl` 被正确存入 `generation_params`。**

**3. 查询 fixture 的 spatial analysis，打印 `replace_target` 的实际值：**

```typescript
console.log("[RouteG] Replace target:", JSON.stringify(placement.replaceTarget));
```

检查 `estimated_width_mm`、`estimated_depth_mm`、`position.x/y` 是否合理。

### 验收标准

- 在日志中能看到 mask 覆盖率百分比
- 在 R2 能查到 `furniture-erase-mask-*.png` 并目视确认覆盖范围
- 输出 replace target 的原始 spatial analysis 数据

### 涉及文件

- `src/lib/generation/routeGPipeline.ts` — 增加诊断日志

### Commit

`route-g/visual-fix-2: add erase mask diagnostic logging`

---

## Task G-V.3 — 扩大擦除 mask 覆盖率

### 修复方案

根据 G-V.2 的诊断结果，按以下优先级修复 `furnitureEraser.ts`：

**方案 A：提高 replace mode multiplier（快速修复）**

在 `estimateFurnitureMaskRect()` 中，将 replace mode 的参数调大：

```typescript
// 旧值 → 新值
const widthMultiplier = replaceMode ? 1.44 : 1.18;   // → replaceMode ? 2.0 : 1.18
const heightMultiplier = replaceMode ? 2.45 : 1.82;   // → replaceMode ? 3.2 : 1.82
const edgePadding = replaceMode ? 0.04 : 0.015;       // → replaceMode ? 0.06 : 0.015
```

同时提高最大宽高比上限：

```typescript
// 旧值
Math.round(options.imageWidth * 0.94)   // 宽度上限
Math.round(options.imageHeight * 0.56)  // 高度上限

// 新值
Math.round(options.imageWidth * 0.94)   // 宽度上限保持
Math.round(options.imageHeight * 0.65)  // 高度上限从 0.56 → 0.65
```

**方案 B：增加最小面积保底（防止极端小 mask）**

在 `buildSelectedExistingFurnitureMask()` 中，计算一个基于旧家具包络面积的保底值：

```typescript
function buildSelectedExistingFurnitureMask(
  replaceTarget: ExistingFurniture | null,
  imageWidth: number,
  imageHeight: number,
) {
  if (!replaceTarget) {
    return Promise.resolve<Buffer | null>(null);
  }

  // 保底：mask 宽度至少覆盖家具 estimated_width_mm 对应的像素宽度 × 1.6
  // 保底：mask 高度至少为图片高度的 25%
  const minMaskWidthMm = replaceTarget.estimated_width_mm * 1.6;

  return generateFurnitureMask({
    existingFurniture: [replaceTarget],
    imageWidth,
    imageHeight,
    roomWidthMm: Math.max(replaceTarget.estimated_width_mm * 2.6, 2400),
    roomDepthMm: Math.max(replaceTarget.estimated_depth_mm * 4, 2400),
    featherPx: 18,
    maskMode: "replace",
  });
}
```

**先实施方案 A，跑一轮测试看 mask 覆盖率和 clean room 效果。如果覆盖率仍低于 60%，再追加方案 B。**

### 验收标准

- mask 覆盖率（G-V.2 的日志）从当前值提升到 ≥ 8%（整图面积比）
- `route-g-clean-room-*.png` 中旧沙发的主体区域被合理填充（可以有小残影，但大轮廓应消失）

### 涉及文件

- `src/lib/generation/furnitureEraser.ts` — `estimateFurnitureMaskRect()`

### Commit

`route-g/visual-fix-3: increase replace mode mask coverage for L-shaped furniture`

---

## Task G-V.4 — 端到端验证

### 操作

1. 清除缓存（执行上面的 SQL）
2. 触发 Route G 生成
3. 检查以下中间产物和最终结果

### 检查清单

| 产物 | R2 路径模式 | 检查点 |
|------|------------|--------|
| 擦除 mask | `route-e/*/furniture-erase-mask-*.png` | mask 覆盖旧沙发主体区域 |
| clean room | `route-e/*/clean-room-*.png` | 旧沙发大轮廓消失 |
| RGBA 渲染 | `route-g/*/route-g-rgba-*.png` | 沙发在画面中下部，尺寸合理 |
| composite | `route-g/*/composite-*.png` | 沙发位于原沙发位置附近 |
| 最终图 | effect_images.image_url | 沙发和谐地出现在房间中 |

**日志检查**（诊断日志来自 G-V.2）：
- `[RouteG] Erase mask coverage` ≥ 8%
- `[RouteG] Replace target` 的 position.x/y 在 0~1 范围且合理

### 如果仍然失败

- **摆位仍然偏高**：检查 `cameraHeightMeters` 是否生效，打印 renderSpec.camera 确认 positionMeters.y > 0
- **沙发仍然过大**：检查 furnitureBBox.center.z 的值（应为正数，单位 mm，代表家具到相机的距离），以及 fovYDeg 是否从 calibration 正确传入
- **擦除仍有残影**：考虑将 FLUX Fill Pro 的 guidance 从 18 降到 12~14（更自由地重建），或将 steps 从 40 提到 50

### Commit

`route-g/visual-fix-4: end-to-end verification of camera pose and erase mask fixes`

---

## 技术附录

### A. 相机坐标系约定

Three.js 使用右手坐标系：
- **X**: 向右
- **Y**: 向上
- **Z**: 向相机方向（正值 = 靠近相机）

HomeStylo 的 `Vec3mm` 约定（来自 `backprojectToWorld`）：
- **x**: 水平偏移（mm），正值 = 右
- **y**: 垂直偏移（mm），正值 = 下（像素坐标系）→ 在 `resolveRouteGPlacement` 中被强制设为 0（地面）
- **z**: 深度（mm），正值 = 远离相机

Three.js ↔ HomeStylo 坐标映射（`routeGClientRenderer.ts`）：
```
Three.js X = +HomeStylo X / 1000
Three.js Y = -HomeStylo Y / 1000   （翻转：像素向下 → 3D 向上）
Three.js Z = -HomeStylo Z / 1000   （翻转：深度远离 → 3D 远离）
```

### B. backprojectToWorld 公式

```
worldX = (px - cx) × depthMeters × scaleFactor × 1000 / focalLengthPx
worldY = (py - cy) × depthMeters × scaleFactor × 1000 / focalLengthPx
worldZ = depthMeters × scaleFactor × 1000
```

其中 `cx = imageWidth/2`, `cy = imageHeight/2`。

对于 fixture room 70b92108：
- focalLengthPx = 2304
- 如果旧沙发 position = {x: 0.5, y: 0.6}，则像素中心约在 (imageWidth×0.5, imageHeight×0.6)
- 估计深度 ~2.5~3.5m → worldZ ~2500~3500mm

### C. 擦除 mask 面积分析

假设 imageSize = 1024×768，旧沙发 estimated_width_mm=2400, roomWidthMm=6240：
- rectWidth = (2400/6240) × 1024 × 1.44 + 1024 × 0.04 ≈ 567 + 41 ≈ 608px
- 如果 estimated_depth_mm=1200, roomDepthMm=4800：
  - footprintHeight = (1200/4800) × 768 × 0.72 ≈ 138px
  - rectHeight = 138 × 2.45 ≈ 338px（≥ 768×0.18 = 138px → 取 338px）
- mask 面积 = 608 × 338 = 205,504px → 占整图 26%

这个估算看起来覆盖率不低，**但如果 estimated_width_mm 或 estimated_depth_mm 被 spatial analysis 低估了，mask 就会大幅缩小**。所以 G-V.2 的诊断步骤至关重要。