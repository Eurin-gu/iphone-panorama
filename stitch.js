const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function multiply(a, b) {
  return a.map((_, i) => {
    const r = 3 * Math.floor(i / 3), c = i % 3;
    return a[r] * b[c] + a[r + 1] * b[c + 3] + a[r + 2] * b[c + 6];
  });
}

function corners(h, { width: w, height: t }) {
  const xy = [[0, 0], [w, 0], [w, t], [0, t]];
  const depth = xy.map(([x, y]) => h[6] * x + h[7] * y + h[8]);
  if (depth.some(z => z * depth[0] <= 0) ||
      Math.max(...depth.map(Math.abs)) > 5 * Math.min(...depth.map(Math.abs))) return;
  return xy.map(([x, y], i) => [
    (h[0] * x + h[1] * y + h[2]) / depth[i],
    (h[3] * x + h[4] * y + h[5]) / depth[i],
  ]);
}

function extent(points) {
  const x = points.map(p => p[0]), y = points.map(p => p[1]);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

function featureSet(cv, image, orb, clahe, empty) {
  const rgba = cv.matFromImageData(image), gray = new cv.Mat(), small = new cv.Mat();
  const points = new cv.KeyPointVector(), descriptors = new cv.Mat();
  const scale = Math.min(1, 850 / Math.max(image.width, image.height));
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.resize(gray, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
    clahe.apply(small, small);
    orb.detectAndCompute(small, empty, points, descriptors);
    const coordinates = Array.from({ length: points.size() }, (_, i) => {
      const { x, y } = points.get(i).pt;
      return [x * image.width / small.cols, y * image.height / small.rows];
    });
    return { coordinates, descriptors };
  } finally {
    rgba.delete(); gray.delete(); small.delete(); points.delete();
  }
}

function matchPair(cv, matcher, features, images, i, j, retry) {
  const a = features[i], b = features[j];
  const minimum = retry ? 10 : 12;
  const ratio = retry ? 0.85 : 0.80;
  if (Math.min(a.descriptors.rows, b.descriptors.rows) < minimum) return;
  const pairs = new cv.DMatchVectorVector(), good = new Map();
  try {
    matcher.knnMatch(a.descriptors, b.descriptors, pairs, 2);
    for (let k = 0; k < pairs.size(); k++) {
      const pair = pairs.get(k);
      if (pair.size() === 2) {
        const m = pair.get(0), n = pair.get(1);
        if (m.distance < ratio * n.distance && (!good.has(m.trainIdx) || m.distance < good.get(m.trainIdx).distance)) {
          good.set(m.trainIdx, m);
        }
      }
      pair.delete();
    }
  } finally { pairs.delete(); }
  const matches = [...good.values()];
  if (matches.length < minimum) return;
  const p = matches.map(m => a.coordinates[m.queryIdx]);
  const q = matches.map(m => b.coordinates[m.trainIdx]);
  const from = cv.matFromArray(p.length, 1, cv.CV_32FC2, p.flat());
  const to = cv.matFromArray(p.length, 1, cv.CV_32FC2, q.flat());
  const mask = new cv.Mat();
  const map = cv.findHomography(from, to, cv.RANSAC, 4, mask);
  const inverse = new cv.Mat();
  try {
    const inliers = Array.from(mask.data);
    const count = inliers.filter(Boolean).length;
    // 重叠区小的时候，无关点占比更高。允许比例低一点，但要有更多内点支撑。
    const fraction = count / matches.length;
    const supported = fraction >= 0.25 || (count >= 20 && fraction >= (retry ? 0.16 : 0.18));
    if (map.empty() || count < minimum || !supported) return;
    const spread = (points, image) => {
      const [l, t, r, b] = extent(points.filter((_, k) => inliers[k]));
      return (r - l) * (b - t) / (image.width * image.height);
    };
    if (Math.min(spread(p, images[i]), spread(q, images[j])) < (retry ? 0.015 : 0.025)) return;
    if (!cv.invert(map, inverse, cv.DECOMP_LU)) return;
    const forward = Array.from(map.data64F), backward = Array.from(inverse.data64F);
    if (!corners(forward, images[i]) || !corners(backward, images[j])) return;
    return { i, j, forward, backward, score: count * Math.sqrt(count / matches.length) };
  } finally {
    from.delete(); to.delete(); mask.delete(); map.delete(); inverse.delete();
  }
}

function align(images, edges) {
  const groups = images.map((_, i) => {
    const distance = new Map([[i, 0]]);
    for (const k of distance.keys()) {
      for (const { i: a, j: b } of edges) {
        const next = k === a ? b : k === b ? a : -1;
        if (next >= 0 && !distance.has(next)) distance.set(next, distance.get(k) + 1);
      }
    }
    return { i, count: distance.size, cost: [...distance.values()].reduce((a, b) => a + b, 0) };
  });
  groups.sort((a, b) => b.count - a.count || a.cost - b.cost);
  let best = new Map();
  for (const { i, count } of groups) {
    if (count <= best.size) break;
    const poses = new Map([[i, identity]]);
    const sorted = [...edges].sort((a, b) => b.score - a.score);
    while (poses.size < count) {
      const edge = sorted.find(({ i, j }) => poses.has(i) !== poses.has(j));
      if (!edge) break;
      const from = poses.has(edge.i) ? edge.j : edge.i;
      const to = from === edge.j ? edge.i : edge.j;
      const pose = multiply(poses.get(to), from === edge.j ? edge.backward : edge.forward);
      if (corners(pose, images[from])) poses.set(from, pose);
      else sorted.splice(sorted.indexOf(edge), 1);
    }
    if (poses.size > best.size) best = poses;
    if (poses.size === groups[0].count) break;
  }
  return best;
}

function chooseView(cv, images, poses) {
  let best = poses, bestScore = Infinity;
  for (const candidate of poses.values()) {
    const matrix = cv.matFromArray(3, 3, cv.CV_64F, candidate), inverse = new cv.Mat();
    const valid = cv.invert(matrix, inverse, cv.DECOMP_LU);
    const inv = Array.from(inverse.data64F);
    matrix.delete(); inverse.delete();
    if (!valid) continue;
    const adjusted = new Map([...poses].map(([i, pose]) => [i, multiply(inv, pose)]));
    const projected = [...adjusted].map(([i, pose]) => corners(pose, images[i]));
    if (projected.some(points => !points)) continue;
    const stretch = projected.map(([a, b, c, d]) => {
      const length = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const width = length(a, b) / length(d, c);
      const height = length(a, d) / length(b, c);
      return Math.max(Math.abs(Math.log(width)), Math.abs(Math.log(height)));
    });
    const score = Math.max(...stretch);
    if (score < bestScore) {
      bestScore = score;
      best = adjusted;
    }
  }
  return best;
}

function cropBorders(data, confidence, width, height) {
  const step = 6;
  const cols = Math.floor(width / step), rows = Math.floor(height / step);
  const heights = new Int32Array(cols);
  let best = { area: 0 };
  let covered = 0;
  for (let row = 0; row < rows; row++) {
    const top = row * step * width, bottom = top + (step - 1) * width;
    for (let col = 0; col < cols; col++) {
      const left = col * step, right = left + step - 1;
      const valid = confidence[top + left] && confidence[top + right] &&
        confidence[bottom + left] && confidence[bottom + right];
      heights[col] = valid ? heights[col] + 1 : 0;
      if (valid) covered++;
    }
    const stack = [];
    for (let col = 0; col <= cols; col++) {
      const height = col === cols ? 0 : heights[col];
      while (stack.length && heights[stack.at(-1)] > height) {
        const h = heights[stack.pop()], x = stack.length ? stack.at(-1) + 1 : 0;
        const w = col - x, area = w * h;
        if (area > best.area) best = { x, y: row + 1 - h, w, h, area };
      }
      stack.push(col);
    }
  }
  // 裁切会丢掉太多内容时，保留原来的投影边界。
  if (covered > cols * rows * 0.96 || best.area < covered * 0.43) return { data, width, height };
  const x = best.x * step, y = best.y * step, w = best.w * step, h = best.h * step;
  const cropped = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const offset = ((y + row) * width + x) * 4;
    cropped.set(data.subarray(offset, offset + w * 4), row * w * 4);
  }
  return { width: w, height: h, data: cropped };
}

function colorGap(a, b, offset, gain, row = 0) {
  return (Math.abs(a[offset] - Math.min(255, b[offset] * gain[row])) +
          Math.abs(a[offset + 1] - Math.min(255, b[offset + 1] * gain[row + 1])) +
          Math.abs(a[offset + 2] - Math.min(255, b[offset + 2] * gain[row + 2]))) / 3;
}

function findSeam(output, pixels, coverage, width, height, gain, rowGain) {
  // 缩小后找接缝，只在最后融合时按原尺寸处理像素。
  const step = Math.max(4, Math.ceil(Math.max(width, height) / 320));
  const cols = Math.ceil(width / step), rows = Math.ceil(height / step);
  const cost = new Float32Array(cols * rows).fill(-1);
  const gaps = new Float32Array(cols * rows);
  const edges = rowGain && new Float32Array(cols * rows);
  const half = Math.max(1, Math.floor(step / 2));
  const edgeOffsets = [[half, 0], [0, half]];
  let overlap = 0, fresh = 0, overlapX = 0, overlapY = 0, freshX = 0, freshY = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const px = Math.min(width - 1, x * step), py = Math.min(height - 1, y * step);
      const p = py * width + px, k = p * 4, weight = pixels[k + 3];
      if (!weight) continue;
      if (!coverage[p]) {
        fresh++;
        freshX += x;
        freshY += y;
        continue;
      }
      overlap++;
      overlapX += x;
      overlapY += y;
      let gap = colorGap(output, pixels, k, rowGain || gain, rowGain ? py * 3 : 0), edge = 0;
      for (const [dx, dy] of edgeOffsets) {
        const row = Math.min(height - 1, py + dy);
        const q = row * width + Math.min(width - 1, px + dx);
        const z = q * 4;
        if (!coverage[q] || !pixels[z + 3]) continue;
        gap = Math.max(gap, colorGap(output, pixels, z, rowGain || gain, rowGain ? row * 3 : 0));
        for (let channel = 0; channel < 3; channel++) {
          edge = Math.max(edge, Math.abs(output[k + channel] - output[z + channel]),
            Math.abs(pixels[k + channel] - pixels[z + channel]));
        }
      }
      gaps[y * cols + x] = gap;
      if (edges) edges[y * cols + x] = edge;
      cost[y * cols + x] = 1.7 * gap + 0.55 * edge +
        16 * (1 - Math.min(weight, coverage[p]) / 255);
    }
  }
  if (overlap < 5 || fresh < 5) return null;
  const dx = freshX / fresh - overlapX / overlap, dy = freshY / fresh - overlapY / overlap;
  const vertical = Math.abs(dx) >= Math.abs(dy);
  const direction = Math.sign(vertical ? dx : dy) || 1;
  const lines = vertical ? rows : cols, length = vertical ? cols : rows;
  const cell = (line, x) => vertical ? line * cols + x : x * cols + line;
  const trail = new Int8Array(lines * length);
  const path = new Float32Array(lines), widths = new Float32Array(lines);
  let prior = new Float32Array(length), next = new Float32Array(length);
  let first = -1, last;
  for (let line = 0; line < lines; line++) {
    let left = length, right = -1;
    for (let x = 0; x < length; x++) {
      if (cost[cell(line, x)] >= 0) {
        left = Math.min(left, x);
        right = x;
      }
    }
    if (right < 0 && first < 0) continue;
    if (first < 0) first = line;
    last = line;
    const middle = (left + right) / 2;
    for (let x = 0; x < length; x++) {
      let closest = x, value = prior[x];
      for (let j = Math.max(0, x - 3); j <= Math.min(length - 1, x + 3); j++) {
        const alternative = prior[j] + 5 * Math.abs(x - j);
        if (alternative < value) {
          value = alternative;
          closest = j;
        }
      }
      const energy = cost[cell(line, x)];
      next[x] = value + (right < 0 ? 0 : energy < 0 ? 1800 :
        energy + 42 * Math.abs(x - middle) / Math.max(1, right - left));
      trail[line * length + x] = closest - x;
    }
    [prior, next] = [next, prior];
  }
  let x = prior.indexOf(Math.min(...prior));
  for (let line = last; line >= first; line--) {
    path[line] = x * step;
    // 安静区域过渡宽些，明显有错位的地方少混合，保住物体边缘。
    const gap = gaps[cell(line, x)];
    widths[line] = Math.max(2, (0.45 + 2.8 * Math.max(0, 1 - gap / 28) ** 2) * step);
    if (edges && cost[cell(line, x)] >= 0) {
      let detail = 0, room = 0;
      // 两边都还在重叠区、附近又没有明显边缘时，可以把曝光过渡放宽。
      for (let d = 0; d <= 12 && x - d >= 0 && x + d < length; d++) {
        const a = cell(line, x - d), b = cell(line, x + d);
        if (cost[a] < 0 || cost[b] < 0 || Math.max(edges[a], edges[b]) > 11) break;
        detail = Math.max(detail, edges[a], edges[b]);
        room = d;
      }
      const soft = room * step * Math.max(0, 1 - detail / 14);
      widths[line] = Math.max(widths[line], soft);
    }
    x += trail[line * length + x];
  }
  path.fill(path[first], 0, first);
  widths.fill(widths[first], 0, first);
  return { path, widths, step, direction, vertical };
}

function sweepRowGains(output, confidence, pixels, width, height, gain) {
  const bands = Math.min(10, Math.max(1, Math.round(height / 36)));
  const samples = Array.from({ length: bands }, () => [[], [], []]);
  const spacing = height / bands;
  for (let y = 2; y < height; y += 5) {
    const band = samples[Math.floor(y / spacing)];
    for (let x = y % 13; x < width; x += 13) {
      const p = y * width + x, k = p * 4;
      if (confidence[p] < 100 || pixels[k + 3] < 100) continue;
      for (let c = 0; c < 3; c++) {
        const a = output[k + c], b = pixels[k + c];
        if (Math.min(a, b) > 30 && Math.max(a, b) < 247) band[c].push(a / b);
      }
    }
  }
  const levels = samples.map(band => band.map((values, c) => {
    if (values.length < 18) return gain[c];
    values.sort((a, b) => a - b);
    const center = values[values.length >> 1];
    const spread = values[Math.floor(values.length * 0.8)] - values[Math.floor(values.length * 0.2)];
    const share = Math.max(0, 1 - spread / 0.28);
    const local = Math.min(1.65, gain[c] * 1.28, Math.max(0.60, gain[c] * 0.78, center));
    return gain[c] + (local - gain[c]) * share;
  }));
  const rows = new Float32Array(height * 3);
  for (let y = 0; y < height; y++) {
    const t = Math.max(0, Math.min(bands - 1, (y + 0.5) / spacing - 0.5));
    const i = Math.floor(t), j = Math.min(bands - 1, i + 1), f = t - i;
    for (let c = 0; c < 3; c++) rows[y * 3 + c] = levels[i][c] + f * (levels[j][c] - levels[i][c]);
  }
  return rows;
}

function mergeLayer(output, confidence, pixels, width, height, hasPrior, alignOverlap) {
  const ratios = [[], [], []];
  for (let p = 0; p < confidence.length; p += 53) {
    const k = p * 4;
    if (confidence[p] < 100 || pixels[k + 3] < 100) continue;
    for (let c = 0; c < 3; c++) {
      const a = output[k + c], b = pixels[k + c];
      if (Math.min(a, b) > 30 && Math.max(a, b) < 236) ratios[c].push(a / b);
    }
  }
  // 按颜色通道补偿，兼顾曝光变化和自动白平衡造成的偏色。
  const gain = ratios.map(channel => {
    if (channel.length < 20) return 1;
    channel.sort((a, b) => a - b);
    return Math.min(1.5, Math.max(0.67, channel[channel.length >> 1]));
  });
  const rowGain = hasPrior && alignOverlap ? sweepRowGains(output, confidence, pixels, width, height, gain) : null;
  const seam = hasPrior ? findSeam(output, pixels, confidence, width, height, gain, rowGain) : null;
  if (alignOverlap && seam?.vertical) pixels = alignOverlap(output, pixels, width, height, seam);
  for (let p = 0; p < confidence.length; p++) {
    const k = p * 4, weight = pixels[k + 3], prior = confidence[p];
    if (weight === 0) continue;
    const y = Math.floor(p / width);
    let mix = 1;
    if (prior) {
      if (!seam) continue;
      const x = p % width;
      const line = (seam.vertical ? y : x) / seam.step;
      const index = Math.floor(line), next = Math.min(index + 1, seam.path.length - 1);
      const fraction = line - index;
      const center = seam.path[index] + fraction * (seam.path[next] - seam.path[index]);
      const feather = seam.widths[index] + fraction * (seam.widths[next] - seam.widths[index]);
      const across = seam.vertical ? x : y;
      const t = Math.max(0, Math.min(1, 0.5 + (across - center) * seam.direction / (2 * feather)));
      mix = t * t * (3 - 2 * t);
    }
    const gains = rowGain || gain, row = rowGain ? y * 3 : 0;
    const r = Math.min(255, pixels[k] * gains[row]);
    const g = Math.min(255, pixels[k + 1] * gains[row + 1]);
    const b = Math.min(255, pixels[k + 2] * gains[row + 2]);
    output[k] += (r - output[k]) * mix;
    output[k + 1] += (g - output[k + 1]) * mix;
    output[k + 2] += (b - output[k + 2]) * mix;
    output[k + 3] = 255;
    confidence[p] = Math.round(prior + (weight - prior) * mix);
  }
}

async function blend(cv, images, poses, report, pause) {
  const bounds = extent([...poses].flatMap(([index, pose]) => corners(pose, images[index])));
  const spanX = bounds[2] - bounds[0], spanY = bounds[3] - bounds[1];
  const scale = Math.min(1, 3600 / Math.max(spanX, spanY), Math.sqrt(3600000 / (spanX * spanY)));
  const width = Math.ceil(spanX * scale), height = Math.ceil(spanY * scale);
  const screen = [scale, 0, -bounds[0] * scale, 0, scale, -bounds[1] * scale, 0, 0, 1];
  const output = new Uint8ClampedArray(width * height * 4);
  const confidence = new Uint8Array(width * height);
  let done = 0;
  for (const [index, pose] of poses) {
    const image = images[index];
    const source = cv.matFromImageData(image), warped = new cv.Mat();
    const transform = cv.matFromArray(3, 3, cv.CV_64F, multiply(screen, pose));
    // Alpha 记录离原图边缘的距离，融合时优先取画面中间。
    const sourcePixels = source.data;
    for (let y = 0; y < source.rows; y++) {
      for (let x = 0; x < source.cols; x++) {
        const distance = Math.min(x + 1, source.cols - x, y + 1, source.rows - y);
        const alpha = (y * source.cols + x) * 4 + 3;
        sourcePixels[alpha] = Math.min(sourcePixels[alpha], distance * 3);
      }
    }
    try {
      cv.warpPerspective(source, warped, transform, new cv.Size(width, height),
        cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
      const pixels = warped.data;
      mergeLayer(output, confidence, pixels, width, height, done > 0);
    } finally { source.delete(); warped.delete(); transform.delete(); }
    report("blend", ++done, poses.size);
    if (pause) await pause();
  }
  return { ...cropBorders(output, confidence, width, height), used: [...poses.keys()] };
}

async function matchImages(cv, images, detector, report, pause, connected) {
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const clahe = new cv.CLAHE(2, new cv.Size(8, 8)), empty = new cv.Mat();
  const features = [], edges = [];
  try {
    for (const image of images) {
      features.push(featureSet(cv, image, detector, clahe, empty));
      report("detect", features.length, images.length);
      if (pause) await pause();
    }
    let done = 0;
    for (let i = 0; i < images.length; i++) {
      for (let j = i + 1; j < images.length; j++) {
        if (connected?.has(i) && connected.has(j)) continue;
        let edge = matchPair(cv, matcher, features, images, i, j, !!connected);
        if (!edge && connected) edge = matchPair(cv, matcher, features, images, j, i, true);
        if (edge) edges.push(edge);
        report("match", ++done, images.length * (images.length - 1) / 2);
        if (pause) await pause();
      }
    }
    return edges;
  } finally {
    features.forEach(({ descriptors }) => descriptors.delete());
    detector.delete(); matcher.delete(); clahe.delete(); empty.delete();
  }
}

async function stitchPanorama(cv, images, report = () => {}, pause) {
  const edges = await matchImages(cv, images, new cv.ORB(2600), report, pause);
  let poses = align(images, edges);
  if (poses.size < images.length) {
    // ORB 漏匹配时，用另一种特征补搜缺少的相邻画面。
    report("retry", 0, 1);
    const more = await matchImages(cv, images, new cv.AKAZE(), () => {}, pause, poses);
    edges.push(...more);
    const retry = align(images, edges);
    if (retry.size > poses.size) poses = retry;
  }
  if (poses.size < 2) throw new Error("找不到能对齐的照片。请选同一场景、重叠约三到五成的画面。");
  const skipped = images.flatMap((_, index) => {
    if (poses.has(index)) return [];
    const neighbors = edges.filter(({ i, j }) => i === index || j === index)
      .map(({ i, j }) => i === index ? j : i);
    const reason = neighbors.some(i => poses.has(i))
      ? "接入后画面拉伸过大"
      : neighbors.length ? "和已拼入的画面接不上" : "重叠区域里找不到足够可靠的对应点";
    return [{ index, reason }];
  });
  return { ...await blend(cv, images, chooseView(cv, images, poses), report, pause), skipped };
}

globalThis.stitchPanorama = stitchPanorama;
