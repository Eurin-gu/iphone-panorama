function projectSweepFrame(image, width = image.width, height = image.height, scale = 1) {
  const sw = image.width, sh = image.height, source = image.data;
  const cx = (sw - 1) / 2, cy = (sh - 1) / 2, focal = 0.85 * Math.max(sw, sh);
  const result = new Uint8ClampedArray(width * height * 4);
  for (let x = 0; x < width; x++) {
    const angle = (x / scale - cx) / focal;
    const sx = cx + focal * Math.tan(angle);
    if (sx < 0 || sx >= sw - 1) continue;
    const stretch = 1 / Math.cos(angle), ix = Math.floor(sx), fx = sx - ix;
    for (let y = 0; y < height; y++) {
      const sy = cy + (y / scale - cy) * stretch;
      if (sy < 0 || sy >= sh - 1) continue;
      const iy = Math.floor(sy), fy = sy - iy;
      const a = (iy * sw + ix) * 4, b = a + 4 * sw, p = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const upper = source[a + c] + fx * (source[a + 4 + c] - source[a + c]);
        const lower = source[b + c] + fx * (source[b + 4 + c] - source[b + c]);
        result[p + c] = upper + fy * (lower - upper);
      }
      result[p + 3] = 255;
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

function downsampleTracking({ width, height, gray, mask }) {
  const w = width >> 1, h = height >> 1;
  const small = new Uint8Array(w * h), visible = new Uint8Array(small.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = 2 * (y * width + x), q = y * w + x;
      small[q] = (gray[p] + gray[p + 1] + gray[p + width] + gray[p + width + 1]) >> 2;
      visible[q] = mask[p] && mask[p + 1] && mask[p + width] && mask[p + width + 1];
    }
  }
  return { gray: small, mask: visible, width: w, height: h };
}

function trackingPyramid({ width, height, data }) {
  const gray = new Uint8Array(width * height), mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4;
    gray[i] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
    mask[i] = data[p + 3];
  }
  const half = downsampleTracking({ width, height, gray, mask });
  return {
    full: gradients(gray, mask, width, height),
    half: gradients(half.gray, half.mask, half.width, half.height),
    small: half,
  };
}

function quarterTracking(pyramid) {
  if (!pyramid.quarter) {
    const { gray, mask, width, height } = downsampleTracking(pyramid.small);
    pyramid.quarter = gradients(gray, mask, width, height);
  }
  return pyramid.quarter;
}

function visiblePatch(plane, x, y, size) {
  const { width: w, height: h, mask } = plane;
  const r = size + 1;
  if (x < r || x >= w - r || y < r || y >= h - r) return false;
  return mask[(y - r) * w + x - r] && mask[(y - r) * w + x + r] &&
    mask[(y + r) * w + x - r] && mask[(y + r) * w + x + r];
}

function sweepPoints(plane, cols = 8, rows = 5) {
  const points = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = Math.round((col + 0.5) * plane.width / cols);
      const cy = Math.round((row + 0.5) * plane.height / rows);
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

function searchPatch(from, to, ax, ay, bx, by, sx, sy, radius, bias = 0) {
  if (!visiblePatch(from, ax, ay, radius)) return null;
  let best = null, low = Infinity;
  for (let y = by - sy; y <= by + sy; y++) {
    for (let x = bx - sx; x <= bx + sx; x++) {
      const error = patchError(from, to, ax, ay, x, y, radius);
      const score = bias ? error + bias * (Math.abs(x - bx) + Math.abs(y - by)) : error;
      if (score < low) {
        low = score;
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

function matchSweepPatches(reference, next, points, prediction, refine = false, recover = false) {
  const matches = [];
  const lowReference = recover && quarterTracking(reference), lowNext = recover && quarterTracking(next);
  for (const { x, y, strength } of points) {
    let bx = Math.round((x - prediction[0]) / 2), by = Math.round((y - prediction[1]) / 2);
    if (recover) {
      const rough = searchPatch(lowReference, lowNext, x >> 2, y >> 2, Math.round(bx / 2), Math.round(by / 2), 14, 7, 2);
      if (!rough) continue;
      bx = rough.x * 2 + ((x >> 1) & 1);
      by = rough.y * 2 + ((y >> 1) & 1);
    }
    const coarse = searchPatch(reference.half, next.half, x >> 1, y >> 1,
      bx, by, recover ? 3 : refine ? 10 : 7, recover ? 3 : refine ? 7 : 4, 3);
    if (!coarse) continue;
    const fine = searchPatch(reference.full, next.full, x, y,
      coarse.x * 2 + (x & 1), coarse.y * 2 + (y & 1), 2, 2, 4);
    if (!fine || fine.error > Math.max(13, 0.65 * strength)) continue;
    if (refine || recover) {
      const back = searchPatch(next.full, reference.full, fine.x, fine.y, x, y, 3, 3, 4);
      if (!back || Math.hypot(back.x - x, back.y - y) > 1.5) continue;
    }
    const at = (dx, dy) => patchError(reference.full, next.full, x, y, fine.x + dx, fine.y + dy, 4);
    const subX = centerOffset(at(-1, 0), fine.error, at(1, 0));
    const subY = centerOffset(at(0, -1), fine.error, at(0, 1));
    matches.push({ x, y, dx: x - fine.x - subX, dy: y - fine.y - subY });
  }
  return matches;
}

function estimateSweep(reference, next, points, prediction, recover = false) {
  const matches = matchSweepPatches(reference, next, points, prediction, false, recover);
  if (matches.length < 8) return null;
  const dx = medianSweep(matches.map(p => p.dx)), dy = medianSweep(matches.map(p => p.dy));
  let inliers = matches.filter(p => Math.hypot(p.dx - dx, p.dy - dy) <= 3.5);
  if (recover) {
    for (const point of matches) {
      const nearby = matches.filter(p => Math.hypot(p.dx - point.dx, p.dy - point.dy) <= 3.5);
      if (nearby.length > inliers.length) inliers = nearby;
    }
  }
  const agreement = inliers.length / matches.length;
  if (inliers.length < 7 || agreement < 0.56) return null;
  const [left, top, right, bottom] = extent(inliers.map(p => [p.x, p.y]));
  // 画面上半部全是天空时，下方横向分散的一组匹配也能定位。
  const spread = bottom - top >= 0.24 * next.full.height ||
    (recover && right - left >= 0.36 * next.full.width && inliers.length >= 8 && agreement >= 0.65);
  if (!spread) return null;
  return { dx: medianSweep(inliers.map(p => p.dx)), dy: medianSweep(inliers.map(p => p.dy)),
    agreement };
}

class CameraSweep {
  constructor() {
    this.base = [0, 0];
    this.extremes = [0, 0];
    this.position = [0, 0];
    this.velocity = [0, 0];
    this.misses = 0;
  }

  moveReference(pyramid, position) {
    const sparse = sweepPoints(pyramid.full);
    const points = sparse.length >= 12 ? sparse : sweepPoints(pyramid.full, 10, 7);
    if (points.length < 8) return false;
    this.reference = pyramid;
    this.points = points;
    this.base = position;
    this.recoveryPoints = null;
    return true;
  }

  frame(image, finish) {
    const preview = projectSweepFrame(image);
    const pyramid = trackingPyramid(preview);
    if (!this.reference) {
      if (!this.moveReference(pyramid, [0, 0])) return { hint: "对准有清晰纹理的地方，稍等片刻" };
      return { keep: true, position: this.base, preview, hint: "慢慢向左或向右转动手机" };
    }
    const elapsed = this.misses + 1;
    const prediction = this.position.map((v, i) => v - this.base[i] + this.velocity[i] * Math.min(3, elapsed));
    const valid = motion => motion && Math.abs(motion.dx) <= 0.48 * image.width && Math.abs(motion.dy) <= 0.25 * image.height;
    let motion = estimateSweep(this.reference, pyramid, this.points, prediction);
    if (!valid(motion)) {
      this.recoveryPoints ??= sweepPoints(this.reference.full, 10, 7);
      motion = estimateSweep(this.reference, pyramid, this.recoveryPoints, prediction, true);
    }
    if (!valid(motion)) {
      this.misses++;
      return { hint: this.misses < 3 ? "正在重新对齐，请稍微放慢" : "跟踪中断，慢慢转回刚才的画面" };
    }
    const position = [this.base[0] + motion.dx, this.base[1] + motion.dy];
    this.velocity = position.map((v, i) => (v - this.position[i]) / elapsed);
    this.position = position;
    this.misses = 0;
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

function similarityFor(points) {
  const avg = key => points.reduce((sum, p) => sum + p[key], 0) / points.length;
  const x = avg("x"), y = avg("y"), u = x - avg("dx"), v = y - avg("dy");
  let dot = 0, cross = 0, length = 0;
  for (const p of points) {
    const ax = p.x - p.dx - u, ay = p.y - p.dy - v;
    const bx = p.x - x, by = p.y - y;
    dot += ax * bx + ay * by;
    cross += ax * by - ay * bx;
    length += ax * ax + ay * ay;
  }
  const a = dot / length, b = cross / length;
  return [a, -b, x - a * u + b * v, b, a, y - b * u - a * v, 0, 0, 1];
}

function fitSweepPair(reference, next, prediction) {
  const [dx, dy] = prediction;
  const initial = [1, 0, dx, 0, 1, dy, 0, 0, 1];
  const matches = matchSweepPatches(reference, next, sweepPoints(reference.full, 12, 8), prediction, true);
  if (matches.length < 8) return initial;
  const { width, height } = reference.full;
  const inlierError = (p, m) => {
    const u = p.x - p.dx, v = p.y - p.dy;
    return Math.hypot(m[0] * u + m[1] * v + m[2] - p.x, m[3] * u + m[4] * v + m[5] - p.y);
  };
  const reasonable = m => {
    const scale = Math.hypot(m[0], m[3]);
    if (scale < 0.95 || scale > 1.05 || Math.abs(Math.atan2(m[3], m[0])) > 0.11) return false;
    const x = width / 2, y = height / 2;
    return Math.hypot(m[0] * x + m[1] * y + m[2] - x - dx,
      m[3] * x + m[4] * y + m[5] - y - dy) < 24;
  };
  let best = matches.filter(p => inlierError(p, initial) <= 2.6);
  let bestError = best.reduce((sum, p) => sum + inlierError(p, initial), 0);
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      const a = matches[i], b = matches[j];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 42) continue;
      const candidate = similarityFor([a, b]);
      if (!reasonable(candidate)) continue;
      const inside = [];
      let error = 0;
      for (const p of matches) {
        const e = inlierError(p, candidate);
        if (e <= 2.6) { inside.push(p); error += e; }
      }
      if (inside.length > best.length || (inside.length === best.length && error < bestError)) {
        best = inside;
        bestError = error;
      }
    }
  }
  if (best.length < Math.max(7, matches.length * 0.4)) return initial;
  const [l, t, r, b] = extent(best.map(p => [p.x, p.y]));
  if (r - l < width * 0.12 || b - t < height * 0.24) return initial;
  const refined = similarityFor(best);
  return reasonable(refined) ? refined : initial;
}

function projectRegisteredSweep(image, width, height, scale, left, top, pose, registration, registeredSize) {
  const sw = image.width, sh = image.height, source = image.data;
  const dest = new Uint8ClampedArray(width * height * 4);
  const crop = corners(pose, registeredSize);
  const [minX, minY, maxX, maxY] = extent(crop);
  const x0 = Math.max(0, Math.floor((minX - left) * scale));
  const x1 = Math.min(width, Math.ceil((maxX - left) * scale));
  const y0 = Math.max(0, Math.floor((minY - top) * scale));
  const y1 = Math.min(height, Math.ceil((maxY - top) * scale));
  const cx = (sw - 1) / 2, cy = (sh - 1) / 2, focal = 0.85 * Math.max(sw, sh);
  const xs = new Float32Array(sw), stretch = new Float32Array(sw);
  for (let x = 0; x < sw; x++) {
    const angle = (x - cx) / focal;
    xs[x] = cx + focal * Math.tan(angle);
    stretch[x] = 1 / Math.cos(angle);
  }
  const [a, , tx, b, , ty] = pose;
  const determinant = (a * a + b * b) * registration;
  const dx = a / (scale * determinant), dy = -b / (scale * determinant);
  for (let y = y0; y < y1; y++) {
    const v = y / scale + top - ty, u = x0 / scale + left - tx;
    let cylX = (a * u + b * v) / determinant, cylY = (a * v - b * u) / determinant;
    for (let x = x0; x < x1; x++, cylX += dx, cylY += dy) {
      if (cylX < 0 || cylX >= sw - 1) continue;
      const base = Math.floor(cylX), frac = cylX - base;
      const sx = xs[base] + frac * (xs[base + 1] - xs[base]);
      const sy = cy + (cylY - cy) * (stretch[base] + frac * (stretch[base + 1] - stretch[base]));
      if (sx < 0 || sx >= sw - 1 || sy < 0 || sy >= sh - 1) continue;
      const ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
      const p = (iy * sw + ix) * 4, q = p + 4 * sw, target = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const upper = source[p + c] + fx * (source[p + c + 4] - source[p + c]);
        const lower = source[q + c] + fx * (source[q + c + 4] - source[q + c]);
        dest[target + c] = upper + fy * (lower - upper);
      }
      dest[target + 3] = Math.min(255, 3 * Math.min(sx + 1, sw - sx, sy + 1, sh - sy));
    }
  }
  return dest;
}

async function refineSweep(frames, report, pause) {
  const { width, height, sampleWidth, sampleHeight } = frames[0];
  const scale = Math.min(1, 440 / Math.max(width, height));
  const size = { width: Math.ceil(width * scale), height: Math.ceil(height * scale) };
  const ordered = frames.map(frame => ({
    frame,
    pos: [frame.position[0] * width * scale / sampleWidth, frame.position[1] * height * scale / sampleHeight],
    pyramid: trackingPyramid(projectSweepFrame(frame, size.width, size.height, scale)),
  })).sort((a, b) => a.pos[0] - b.pos[0]);
  const center = Math.floor(ordered.length / 2);
  const known = new Map([[center, identity]]);
  for (const direction of [-1, 1]) {
    for (let i = center + direction; i >= 0 && i < ordered.length; i += direction) {
      const j = i - direction;
      const guess = ordered[i].pos.map((v, k) => v - ordered[j].pos[k]);
      const local = fitSweepPair(ordered[j].pyramid, ordered[i].pyramid, guess);
      known.set(i, multiply(known.get(j), local));
      report("refine", known.size - 1, ordered.length - 1);
      if (pause) await pause();
    }
  }
  return { scale, size, layers: [...known].map(([i, pose]) => ({ image: ordered[i].frame, pose })) };
}

function sweepOverlapPlane(pixels, width, w, h, scale) {
  const gray = new Uint8Array(w * h), mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const k = (Math.floor(y / scale) * width + Math.floor(x / scale)) * 4;
      gray[p] = (77 * pixels[k] + 150 * pixels[k + 1] + 29 * pixels[k + 2]) >> 8;
      mask[p] = pixels[k + 3] >= 100 ? 255 : 0;
    }
  }
  return gradients(gray, mask, w, h);
}

function sweepSeamCenter(seam, y) {
  const i = Math.floor(y / seam.step), next = Math.min(i + 1, seam.path.length - 1);
  return seam.path[i] + (seam.path[next] - seam.path[i]) * (y / seam.step - i);
}

function sweepLocalShift(reference, next, center, y) {
  const shifts = [];
  for (let d = -20; d <= 20; d += 10) {
    const x = center + d;
    if (!visiblePatch(reference, x, y, 5) || !visiblePatch(next, x, y, 5)) continue;
    const before = patchError(reference, next, x, y, x, y, 5);
    if (before < 6) continue;
    const best = searchPatch(reference, next, x, y, x, y, 6, 6, 5, 0.16);
    const dx = best.x - x, dy = best.y - y;
    if (Math.hypot(dx, dy) > 6 || best.error > 18 || best.error > before * 0.63) continue;
    const back = searchPatch(next, reference, best.x, best.y, x, y, 3, 3, 5, 0.16);
    if (Math.hypot(back.x - x, back.y - y) <= 1.5) shifts.push({ dx, dy });
  }
  if (shifts.length < 2) return [0, 0];
  const dx = medianSweep(shifts.map(p => p.dx)), dy = medianSweep(shifts.map(p => p.dy));
  return shifts.filter(p => Math.hypot(p.dx - dx, p.dy - dy) <= 1.6).length >= Math.max(2, shifts.length * 0.67)
    ? [dx, dy] : [0, 0];
}

function alignSweepOverlap(output, pixels, width, height, seam) {
  const scale = Math.min(1, 720 / Math.max(width, height));
  const w = Math.floor(width * scale), h = Math.floor(height * scale);
  const reference = sweepOverlapPlane(output, width, w, h, scale);
  const next = sweepOverlapPlane(pixels, width, w, h, scale);
  const spacing = 14, offsets = [[0, 0]];
  for (let y = spacing; y < h; y += spacing) {
    const center = Math.round(sweepSeamCenter(seam, y / scale) * scale);
    offsets.push(sweepLocalShift(reference, next, center, y));
  }
  offsets.push([0, 0]);
  if (!offsets.some(([x, y]) => x || y)) return pixels;
  const radius = 42 / scale, aligned = pixels.slice();
  // 只在接缝附近逐渐加入小幅位移，画面其它地方继续用原来的投影。
  for (let y = 1; y < height - 1; y++) {
    const pos = Math.min(offsets.length - 1, y * scale / spacing);
    const i = Math.min(offsets.length - 2, Math.floor(pos)), f = pos - i;
    const dx = (offsets[i][0] * (1 - f) + offsets[i + 1][0] * f) / scale;
    const dy = (offsets[i][1] * (1 - f) + offsets[i + 1][1] * f) / scale;
    if (Math.abs(dx) + Math.abs(dy) < 0.05) continue;
    const center = sweepSeamCenter(seam, y);
    for (let x = Math.max(1, Math.ceil(center - radius)); x < Math.min(width - 1, center + radius); x++) {
      const t = Math.min(1, 1.32 * (1 - Math.abs(x - center) / radius));
      const weight = t * t * (3 - 2 * t);
      const sx = x + dx * weight, sy = y + dy * weight;
      if (sx < 0 || sy < 0 || sx >= width - 1 || sy >= height - 1) continue;
      const ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
      const k = (iy * width + ix) * 4, q = k + width * 4, p = (y * width + x) * 4;
      if (!pixels[p + 3] || Math.min(pixels[k + 3], pixels[k + 7], pixels[q + 3], pixels[q + 7]) < 100) continue;
      for (let c = 0; c < 3; c++) {
        const top = pixels[k + c] + (pixels[k + c + 4] - pixels[k + c]) * fx;
        const bottom = pixels[q + c] + (pixels[q + c + 4] - pixels[q + c]) * fx;
        aligned[p + c] = top + (bottom - top) * fy;
      }
    }
  }
  return aligned;
}

async function finishCameraSweep(frames, report, pause) {
  const { scale: registration, size, layers } = await refineSweep(frames, report, pause);
  // 用各帧旋转角的中位数来摆正输出，减小某一帧略倾造成的边缘裁剪。
  const angle = medianSweep(layers.map(({ pose }) => Math.atan2(pose[3], pose[0])));
  const a = Math.cos(angle), b = Math.sin(angle);
  const level = [a, b, 0, -b, a, 0, 0, 0, 1];
  for (const layer of layers) layer.pose = multiply(level, layer.pose);
  const [minX, minY, maxX, maxY] = extent(layers.flatMap(({ pose }) => corners(pose, size)));
  const spanX = maxX - minX, spanY = maxY - minY;
  const scale = Math.min(1 / registration, 3600 / Math.max(spanX, spanY), Math.sqrt(3600000 / (spanX * spanY)));
  const w = Math.ceil(spanX * scale), h = Math.ceil(spanY * scale);
  const output = new Uint8ClampedArray(w * h * 4), coverage = new Uint8Array(w * h);
  for (const [i, { image, pose }] of layers.entries()) {
    const pixels = projectRegisteredSweep(image, w, h, scale, minX, minY, pose, registration, size);
    mergeLayer(output, coverage, pixels, w, h, i > 0, alignSweepOverlap);
    report("blend", i + 1, layers.length);
    if (pause) await pause();
  }
  return cropBorders(output, coverage, w, h);
}
