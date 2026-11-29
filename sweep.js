function projectSweepFrame(image, width = image.width, height = image.height,
  scale = 1, left = 0, top = 0, feather = false) {
  const sw = image.width, sh = image.height, source = image.data;
  const cx = (sw - 1) / 2, cy = (sh - 1) / 2, focal = 0.85 * Math.max(sw, sh);
  const result = new Uint8ClampedArray(width * height * 4);
  const x0 = Math.max(0, Math.ceil(left)), x1 = Math.min(width, Math.ceil(left + sw * scale));
  const y0 = Math.max(0, Math.ceil(top)), y1 = Math.min(height, Math.ceil(top + sh * scale));
  for (let x = x0; x < x1; x++) {
    const angle = ((x - left) / scale - cx) / focal;
    const sx = cx + focal * Math.tan(angle);
    if (sx < 0 || sx >= sw - 1) continue;
    const stretch = 1 / Math.cos(angle), ix = Math.floor(sx), fx = sx - ix;
    for (let y = y0; y < y1; y++) {
      const sy = cy + ((y - top) / scale - cy) * stretch;
      if (sy < 0 || sy >= sh - 1) continue;
      const iy = Math.floor(sy), fy = sy - iy;
      const a = (iy * sw + ix) * 4, b = a + 4 * sw, p = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const upper = source[a + c] + fx * (source[a + 4 + c] - source[a + c]);
        const lower = source[b + c] + fx * (source[b + 4 + c] - source[b + c]);
        result[p + c] = upper + fy * (lower - upper);
      }
      result[p + 3] = feather ? Math.min(255, 3 * Math.min(sx + 1, sw - sx, sy + 1, sh - sy)) : 255;
    }
  }
  return { width, height, data: result };
}

function gradients(gray, mask, width, height) {
  const x = new Int16Array(gray.length), y = new Int16Array(gray.length);
  for (let row = 1; row < height - 1; row++) {
    for (let col = 1; col < width - 1; col++) {
      const p = row * width + col;
      if (mask[p - 1] && mask[p + 1] && mask[p - width] && mask[p + width]) {
        x[p] = gray[p + 1] - gray[p - 1];
        y[p] = gray[p + width] - gray[p - width];
      }
    }
  }
  return { x, y, mask, width, height };
}

function trackingPyramid({ width, height, data }) {
  const gray = new Uint8Array(width * height), mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4;
    gray[i] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
    mask[i] = data[p + 3];
  }
  const w = width >> 1, h = height >> 1;
  const small = new Uint8Array(w * h), visible = new Uint8Array(small.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = 2 * (y * width + x), q = y * w + x;
      small[q] = (gray[p] + gray[p + 1] + gray[p + width] + gray[p + width + 1]) >> 2;
      visible[q] = mask[p] && mask[p + 1] && mask[p + width] && mask[p + width + 1];
    }
  }
  return { full: gradients(gray, mask, width, height), half: gradients(small, visible, w, h) };
}

function visiblePatch(plane, x, y, size) {
  const { width: w, height: h, mask } = plane;
  const r = size + 1;
  if (x < r || x >= w - r || y < r || y >= h - r) return false;
  return mask[(y - r) * w + x - r] && mask[(y - r) * w + x + r] &&
    mask[(y + r) * w + x - r] && mask[(y + r) * w + x + r];
}

function sweepPoints(plane) {
  const points = [];
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 8; col++) {
      const cx = Math.round((col + 0.5) * plane.width / 8);
      const cy = Math.round((row + 0.5) * plane.height / 5);
      let best, strongest = 10;
      for (let y = cy - 6; y <= cy + 6; y += 6) {
        for (let x = cx - 6; x <= cx + 6; x += 6) {
          if (!visiblePatch(plane, x, y, 6)) continue;
          let sum = 0;
          for (let yy = y - 4; yy <= y + 4; yy++) {
            let i = yy * plane.width + x - 4;
            for (let xx = 0; xx < 9; xx++, i++) sum += Math.abs(plane.x[i]) + Math.abs(plane.y[i]);
          }
          const strength = sum / 81;
          if (strength > strongest) {
            strongest = strength;
            best = { x, y, strength };
          }
        }
      }
      if (best) points.push(best);
    }
  }
  return points;
}

function patchError(from, to, ax, ay, bx, by, radius) {
  if (!visiblePatch(to, bx, by, radius)) return Infinity;
  let error = 0;
  const n = 2 * radius + 1;
  for (let row = -radius; row <= radius; row++) {
    let a = (ay + row) * from.width + ax - radius;
    let b = (by + row) * to.width + bx - radius;
    for (let col = 0; col < n; col++, a++, b++) {
      error += Math.abs(from.x[a] - to.x[b]) + Math.abs(from.y[a] - to.y[b]);
    }
  }
  return error / (n * n);
}

function searchPatch(from, to, ax, ay, bx, by, sx, sy, radius) {
  if (!visiblePatch(from, ax, ay, radius)) return null;
  let best = null, low = Infinity;
  for (let y = by - sy; y <= by + sy; y++) {
    for (let x = bx - sx; x <= bx + sx; x++) {
      const error = patchError(from, to, ax, ay, x, y, radius);
      if (error < low) {
        low = error;
        best = { x, y, error };
      }
    }
  }
  return best;
}

function centerOffset(left, middle, right) {
  const curve = left + right - 2 * middle;
  return Number.isFinite(curve) && curve > 0 ? Math.max(-0.5, Math.min(0.5, (left - right) / (2 * curve))) : 0;
}

function medianSweep(values) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

function estimateSweep(reference, next, points, prediction) {
  const matches = [];
  for (const { x, y, strength } of points) {
    const coarse = searchPatch(reference.half, next.half, x >> 1, y >> 1,
      Math.round((x - prediction[0]) / 2), Math.round((y - prediction[1]) / 2), 7, 4, 3);
    if (!coarse) continue;
    const fine = searchPatch(reference.full, next.full, x, y,
      coarse.x * 2 + (x & 1), coarse.y * 2 + (y & 1), 2, 2, 4);
    if (!fine || fine.error > Math.max(13, 0.65 * strength)) continue;
    const at = (dx, dy) => patchError(reference.full, next.full, x, y, fine.x + dx, fine.y + dy, 4);
    const subX = centerOffset(at(-1, 0), fine.error, at(1, 0));
    const subY = centerOffset(at(0, -1), fine.error, at(0, 1));
    matches.push({ dx: x - fine.x - subX, dy: y - fine.y - subY, y });
  }
  if (matches.length < 8) return null;
  const dx = medianSweep(matches.map(p => p.dx)), dy = medianSweep(matches.map(p => p.dy));
  const inliers = matches.filter(p => Math.hypot(p.dx - dx, p.dy - dy) <= 3.5);
  if (inliers.length < 7 || inliers.length < matches.length * 0.56 ||
      Math.max(...inliers.map(p => p.y)) - Math.min(...inliers.map(p => p.y)) < 0.24 * next.full.height) return null;
  return { dx: medianSweep(inliers.map(p => p.dx)), dy: medianSweep(inliers.map(p => p.dy)),
    agreement: inliers.length / matches.length };
}

class CameraSweep {
  constructor() {
    this.base = [0, 0];
    this.extremes = [0, 0];
    this.motion = [0, 0];
  }

  moveReference(pyramid, position) {
    const points = sweepPoints(pyramid.full);
    if (points.length < (this.reference ? 10 : 12)) return false;
    this.reference = pyramid;
    this.points = points;
    this.base = position;
    this.motion = [0, 0];
    return true;
  }

  frame(image, finish) {
    const preview = projectSweepFrame(image);
    const pyramid = trackingPyramid(preview);
    if (!this.reference) {
      if (!this.moveReference(pyramid, [0, 0])) return { hint: "对准有清晰纹理的地方，稍等片刻" };
      return { keep: true, position: this.base, preview, hint: "慢慢向左或向右转动手机" };
    }
    const motion = estimateSweep(this.reference, pyramid, this.points, this.motion);
    if (!motion || Math.abs(motion.dx) > 0.48 * image.width || Math.abs(motion.dy) > 0.25 * image.height) {
      return { hint: "跟踪中断，慢慢移回刚才的位置" };
    }
    const position = [this.base[0] + motion.dx, this.base[1] + motion.dy];
    this.motion = [motion.dx, motion.dy];
    const distance = Math.max(this.extremes[0] - position[0], position[0] - this.extremes[1]);
    const keep = distance >= (finish ? 0.08 : 0.24) * image.width;
    // 跟踪参照比保存全景帧更新得更勤，避免近景和背景的局部变化积累太多。
    const step = (motion.agreement < 0.78 ? 0.045 : 0.066) * image.width;
    if (keep || Math.hypot(motion.dx, motion.dy) >= step) this.moveReference(pyramid, position);
    if (keep) {
      this.extremes[0] = Math.min(this.extremes[0], position[0]);
      this.extremes[1] = Math.max(this.extremes[1], position[0]);
    }
    const hint = Math.abs(motion.dy) > 0.10 * image.height ? "保持手机水平，慢慢转动"
      : motion.agreement < 0.70 ? "近景和背景错位较大，尽量原地转动"
      : distance < -0.06 * image.width ? "请沿刚才的方向继续扫拍" : "正在跟踪，保持匀速";
    return { keep, position, preview, hint };
  }
}

async function finishCameraSweep(frames, report, pause) {
  const { width, height, sampleWidth, sampleHeight } = frames[0];
  const positions = frames.map(({ position: [x, y] }) => [x * width / sampleWidth, y * height / sampleHeight]);
  const minX = Math.min(...positions.map(p => p[0])), minY = Math.min(...positions.map(p => p[1]));
  const spanX = Math.max(...positions.map(p => p[0])) - minX + width;
  const spanY = Math.max(...positions.map(p => p[1])) - minY + height;
  const scale = Math.min(1, 3600 / Math.max(spanX, spanY), Math.sqrt(3600000 / (spanX * spanY)));
  const w = Math.ceil(spanX * scale), h = Math.ceil(spanY * scale);
  const output = new Uint8ClampedArray(w * h * 4), coverage = new Uint8Array(w * h);
  for (const [i, frame] of frames.entries()) {
    const [x, y] = positions[i];
    const layer = projectSweepFrame(frame, w, h, scale, (x - minX) * scale, (y - minY) * scale, true);
    mergeLayer(output, coverage, layer.data, w, h, i > 0);
    report("blend", i + 1, frames.length);
    if (pause) await pause();
  }
  return cropBorders(output, coverage, w, h);
}
