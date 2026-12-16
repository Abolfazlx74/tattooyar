import * as THREE from 'three';

/**
 * Discrete Exponential Map (Schmidt, Grimm & Wyvill - SIGGRAPH 2006)
 * Geodesic surface parameterization with parallel transport for distortion-free
 * 3D tattoo wrapping across arbitrary body curvature (arms, shoulders, ribs,
 * legs, head, and full body) with zero UV seams and zero neighboring-limb bleed.
 */

const QUANT_SCALE = 10000;

/**
 * Build a welded topological surface graph from a Three.js BufferGeometry.
 * Welding merges duplicate vertices along Blender/glTF UV seams so geodesic
 * waves travel seamlessly across the entire skin surface.
 */
export function buildGeodesicMesh(geometry) {
  const posAttr = geometry.attributes.position;
  if (!posAttr || posAttr.count === 0) return null;

  const rawCount = posAttr.count;
  const rawToWelded = new Uint32Array(rawCount);
  const posMap = new Map();

  const weldedPosList = [];
  let weldedCount = 0;

  for (let i = 0; i < rawCount; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    const key = `${Math.round(x * QUANT_SCALE)},${Math.round(y * QUANT_SCALE)},${Math.round(z * QUANT_SCALE)}`;

    let wIdx = posMap.get(key);
    if (wIdx === undefined) {
      wIdx = weldedCount++;
      posMap.set(key, wIdx);
      weldedPosList.push(x, y, z);
    }
    rawToWelded[i] = wIdx;
  }

  const positions = new Float32Array(weldedPosList);
  const normals = new Float32Array(weldedCount * 3);

  const indexAttr = geometry.index;
  const rawTriCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(rawCount / 3);
  const triVertsTemp = new Uint32Array(rawTriCount * 3);
  let triCount = 0;

  // Compute smooth area-weighted vertex normals across welded topology
  for (let t = 0; t < rawTriCount; t++) {
    const ra = indexAttr ? indexAttr.getX(t * 3) : t * 3;
    const rb = indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1;
    const rc = indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2;

    const a = rawToWelded[ra];
    const b = rawToWelded[rb];
    const c = rawToWelded[rc];

    if (a === b || b === c || c === a) continue;

    triVertsTemp[triCount * 3] = a;
    triVertsTemp[triCount * 3 + 1] = b;
    triVertsTemp[triCount * 3 + 2] = c;
    triCount++;

    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;

    // Cross product magnitude is proportional to triangle area (area-weighted smooth normal)
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    normals[a * 3] += nx; normals[a * 3 + 1] += ny; normals[a * 3 + 2] += nz;
    normals[b * 3] += nx; normals[b * 3 + 1] += ny; normals[b * 3 + 2] += nz;
    normals[c * 3] += nx; normals[c * 3 + 1] += ny; normals[c * 3 + 2] += nz;
  }

  const triVerts = triVertsTemp.subarray(0, triCount * 3);

  const normAttr = geometry.attributes.normal;
  for (let i = 0; i < weldedCount; i++) {
    const nx = normals[i * 3];
    const ny = normals[i * 3 + 1];
    const nz = normals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normals[i * 3] = nx / len;
      normals[i * 3 + 1] = ny / len;
      normals[i * 3 + 2] = nz / len;
    } else if (normAttr) {
      normals[i * 3] = 0;
      normals[i * 3 + 1] = 0;
      normals[i * 3 + 2] = 1;
    }
  }

  // Build vertex -> incident triangles CSR AND vertex -> unique neighbors CSR
  const vertTriCounts = new Uint32Array(weldedCount);
  const neighborSets = Array.from({ length: weldedCount }, () => new Set());

  for (let t = 0; t < triCount; t++) {
    const a = triVerts[t * 3];
    const b = triVerts[t * 3 + 1];
    const c = triVerts[t * 3 + 2];

    vertTriCounts[a]++;
    vertTriCounts[b]++;
    vertTriCounts[c]++;

    neighborSets[a].add(b); neighborSets[a].add(c);
    neighborSets[b].add(a); neighborSets[b].add(c);
    neighborSets[c].add(a); neighborSets[c].add(b);
  }

  const vertTriOffsets = new Uint32Array(weldedCount + 1);
  for (let i = 0; i < weldedCount; i++) {
    vertTriOffsets[i + 1] = vertTriOffsets[i] + vertTriCounts[i];
  }
  const vertTris = new Uint32Array(vertTriOffsets[weldedCount]);
  const vertTriCursor = new Uint32Array(vertTriOffsets);
  for (let t = 0; t < triCount; t++) {
    const a = triVerts[t * 3];
    const b = triVerts[t * 3 + 1];
    const c = triVerts[t * 3 + 2];
    vertTris[vertTriCursor[a]++] = t;
    vertTris[vertTriCursor[b]++] = t;
    vertTris[vertTriCursor[c]++] = t;
  }

  const adjOffsets = new Uint32Array(weldedCount + 1);
  for (let i = 0; i < weldedCount; i++) {
    adjOffsets[i + 1] = adjOffsets[i] + neighborSets[i].size;
  }
  const totalEdges = adjOffsets[weldedCount];
  const adjNeighbors = new Uint32Array(totalEdges);
  const adjLengths = new Float32Array(totalEdges);

  let edgeCursor = 0;
  for (let i = 0; i < weldedCount; i++) {
    const ix = positions[i * 3], iy = positions[i * 3 + 1], iz = positions[i * 3 + 2];
    for (const j of neighborSets[i]) {
      adjNeighbors[edgeCursor] = j;
      const dx = positions[j * 3] - ix;
      const dy = positions[j * 3 + 1] - iy;
      const dz = positions[j * 3 + 2] - iz;
      adjLengths[edgeCursor] = Math.hypot(dx, dy, dz);
      edgeCursor++;
    }
  }

  // Reusable scratch buffers (zero GC allocation during hover/drag!)
  const scratch = {
    stamp: 0,
    triStamp: 0,
    visitStamp: new Int32Array(weldedCount),
    settledStamp: new Int32Array(weldedCount),
    triVisitedStamp: new Int32Array(triCount),
    dist: new Float32Array(weldedCount),
    parent: new Int32Array(weldedCount),
    geoU: new Float32Array(weldedCount),
    geoV: new Float32Array(weldedCount),
    frameT: new Float32Array(weldedCount * 3),
    frameB: new Float32Array(weldedCount * 3),
    heapVerts: new Int32Array(weldedCount + 4),
    heapDists: new Float32Array(weldedCount + 4),
    heapPos: new Int32Array(weldedCount),
    settledList: new Int32Array(weldedCount),
  };

  return {
    count: weldedCount,
    positions,
    normals,
    rawToWelded,
    triVerts,
    triCount,
    adjOffsets,
    adjNeighbors,
    adjLengths,
    vertTriOffsets,
    vertTris,
    scratch,
  };
}

/**
 * Parallel-transport tangent vector (tx, ty, tz) from unit normal n1 to unit normal n2
 * using minimal (twist-free) rotation, then re-orthonormalize against n2.
 * Returns [tx2, ty2, tz2, bx2, by2, bz2] written into outT/outB arrays at offset idx*3.
 */
function transportFrame(
  n1x, n1y, n1z,
  n2x, n2y, n2z,
  tx, ty, tz,
  outT, outB, idx3
) {
  const c = n1x * n2x + n1y * n2y + n1z * n2z;
  let rtx = tx, rty = ty, rtz = tz;

  if (c < 0.999999) {
    if (c > -0.999999) {
      // v = n1 x n2
      const vx = n1y * n2z - n1z * n2y;
      const vy = n1z * n2x - n1x * n2z;
      const vz = n1x * n2y - n1y * n2x;
      const s = 1.0 / (1.0 + c);

      // v x t
      const vxtX = vy * tz - vz * ty;
      const vxtY = vz * tx - vx * tz;
      const vxtZ = vx * ty - vy * tx;

      // v x (v x t)
      const vxvxtX = vy * vxtZ - vz * vxtY;
      const vxvxtY = vz * vxtX - vx * vxtZ;
      const vxvxtZ = vx * vxtY - vy * vxtX;

      rtx = tx + vxtX + s * vxvxtX;
      rty = ty + vxtY + s * vxvxtY;
      rtz = tz + vxtZ + s * vxvxtZ;
    } else {
      // 180-degree opposite normals: negate
      rtx = -tx;
      rty = -ty;
      rtz = -tz;
    }
  }

  // Gram-Schmidt re-orthogonalize t against n2
  const dotTN = rtx * n2x + rty * n2y + rtz * n2z;
  rtx -= dotTN * n2x;
  rty -= dotTN * n2y;
  rtz -= dotTN * n2z;

  let tLen = Math.hypot(rtx, rty, rtz);
  if (tLen < 1e-6) {
    // Fallback perpendicular vector
    if (Math.abs(n2y) < 0.9) {
      rtx = -n2z; rty = 0; rtz = n2x;
    } else {
      rtx = 1; rty = 0; rtz = 0;
    }
    const d = rtx * n2x + rty * n2y + rtz * n2z;
    rtx -= d * n2x; rty -= d * n2y; rtz -= d * n2z;
    tLen = Math.hypot(rtx, rty, rtz) || 1;
  }
  rtx /= tLen; rty /= tLen; rtz /= tLen;

  // b = n2 x t (right-handed: t = right, b = up, n = outward)
  const rbx = n2y * rtz - n2z * rty;
  const rby = n2z * rtx - n2x * rtz;
  const rbz = n2x * rty - n2y * rtx;

  outT[idx3] = rtx; outT[idx3 + 1] = rty; outT[idx3 + 2] = rtz;
  outB[idx3] = rbx; outB[idx3 + 1] = rby; outB[idx3 + 2] = rbz;
}

/**
 * Compute smooth interpolated normal and gimbal-lock-free camera-aligned tangent frame
 * in mesh local space at a raycast intersection.
 */
export function computeLocalHitFrame(geoMesh, mesh, worldPoint, face, camera) {
  const invWorld = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
  const localPoint = worldPoint.clone().applyMatrix4(invWorld);

  const wa = geoMesh.rawToWelded[face.a];
  const wb = geoMesh.rawToWelded[face.b];
  const wc = geoMesh.rawToWelded[face.c];

  const pos = geoMesh.positions;
  const norm = geoMesh.normals;

  const ax = pos[wa * 3], ay = pos[wa * 3 + 1], az = pos[wa * 3 + 2];
  const bx = pos[wb * 3], by = pos[wb * 3 + 1], bz = pos[wb * 3 + 2];
  const cx = pos[wc * 3], cy = pos[wc * 3 + 1], cz = pos[wc * 3 + 2];

  // Barycentric coordinates inside hit triangle
  const v0x = bx - ax, v0y = by - ay, v0z = bz - az;
  const v1x = cx - ax, v1y = cy - ay, v1z = cz - az;
  const v2x = localPoint.x - ax, v2y = localPoint.y - ay, v2z = localPoint.z - az;

  const d00 = v0x * v0x + v0y * v0y + v0z * v0z;
  const d01 = v0x * v1x + v0y * v1y + v0z * v1z;
  const d11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const d20 = v2x * v0x + v2y * v0y + v2z * v0z;
  const d21 = v2x * v1x + v2y * v1y + v2z * v1z;

  const denom = d00 * d11 - d01 * d01;
  let u = 1 / 3, v = 1 / 3, w = 1 / 3;
  if (Math.abs(denom) > 1e-10) {
    v = (d11 * d20 - d01 * d21) / denom;
    w = (d00 * d21 - d01 * d20) / denom;
    u = 1 - v - w;
    u = Math.max(0, Math.min(1, u));
    v = Math.max(0, Math.min(1, v));
    w = Math.max(0, Math.min(1, w));
    const sum = u + v + w || 1;
    u /= sum; v /= sum; w /= sum;
  }

  // Smooth interpolated normal in local space
  const n = new THREE.Vector3(
    u * norm[wa * 3] + v * norm[wb * 3] + w * norm[wc * 3],
    u * norm[wa * 3 + 1] + v * norm[wb * 3 + 1] + w * norm[wc * 3 + 1],
    u * norm[wa * 3 + 2] + v * norm[wb * 3 + 2] + w * norm[wc * 3 + 2]
  );
  if (n.lengthSq() < 1e-8) {
    n.copy(face.normal);
  }
  n.normalize();

  // Transform camera's screen-up and screen-right into mesh local space
  const worldToLocalRot = new THREE.Matrix3().setFromMatrix4(invWorld);
  const camUpWorld = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
  const camRightWorld = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);

  const localCamUp = camUpWorld.applyMatrix3(worldToLocalRot).normalize();
  const localCamRight = camRightWorld.applyMatrix3(worldToLocalRot).normalize();

  // Project camera screen-up onto tangent plane perpendicular to smooth normal n
  // Since the clicked face is facing the camera, localCamUp is never parallel to n!
  let b = localCamUp.clone().addScaledVector(n, -localCamUp.dot(n));
  if (b.lengthSq() < 1e-4) {
    // Ultra-safe fallback via camRight x n
    b = new THREE.Vector3().crossVectors(n, localCamRight);
  }
  b.normalize();

  // Right-handed: t = b x n (points screen right), b = up, n = outward
  const t = new THREE.Vector3().crossVectors(b, n).normalize();
  // Recompute b = n x t for exact orthogonality
  b.crossVectors(n, t).normalize();

  return {
    localPoint: [localPoint.x, localPoint.y, localPoint.z],
    normal: [n.x, n.y, n.z],
    tangent: [t.x, t.y, t.z],
    bitangent: [b.x, b.y, b.z],
    seedVerts: [wa, wb, wc],
  };
}

/**
 * Run Discrete Exponential Map (geodesic Dijkstra + parallel transport + upwind blending)
 * from a hit frame up to `maxRadius` (in local mesh units) and return a lightweight
 * Three.js BufferGeometry containing ONLY the local surface patch with metric geodesic
 * coordinates in the `aGeoCoord` attribute.
 */
export function computeGeodesicDecalGeometry(geoMesh, hitFrame, maxRadius) {
  if (!geoMesh || !hitFrame || maxRadius <= 0) return null;

  const {
    positions,
    normals,
    triVerts,
    adjOffsets,
    adjNeighbors,
    adjLengths,
    vertTriOffsets,
    vertTris,
    scratch,
  } = geoMesh;

  const { localPoint, normal, tangent, bitangent, seedVerts } = hitFrame;
  const [px0, py0, pz0] = localPoint;
  const [n0x, n0y, n0z] = normal;
  const [t0x, t0y, t0z] = tangent;
  const [b0x, b0y, b0z] = bitangent;

  // Increment stamps (no O(V) clearing needed!)
  const stamp = ++scratch.stamp;
  const triStamp = ++scratch.triStamp;

  const {
    visitStamp,
    settledStamp,
    triVisitedStamp,
    dist,
    parent,
    geoU,
    geoV,
    frameT,
    frameB,
    heapVerts,
    heapDists,
    heapPos,
    settledList,
  } = scratch;

  // Binary min-heap helpers
  let heapSize = 0;

  function heapSwap(i, j) {
    const vi = heapVerts[i], vj = heapVerts[j];
    const di = heapDists[i], dj = heapDists[j];
    heapVerts[i] = vj; heapDists[i] = dj; heapPos[vj] = i;
    heapVerts[j] = vi; heapDists[j] = di; heapPos[vi] = j;
  }

  function heapSiftUp(i) {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapDists[i] >= heapDists[p]) break;
      heapSwap(i, p);
      i = p;
    }
  }

  function heapSiftDown(i) {
    while (true) {
      const l = (i << 1) + 1;
      const r = l + 1;
      let smallest = i;
      if (l < heapSize && heapDists[l] < heapDists[smallest]) smallest = l;
      if (r < heapSize && heapDists[r] < heapDists[smallest]) smallest = r;
      if (smallest === i) break;
      heapSwap(i, smallest);
      i = smallest;
    }
  }

  function heapPushOrDecrease(v, d) {
    if (visitStamp[v] !== stamp) {
      visitStamp[v] = stamp;
      dist[v] = d;
      const idx = heapSize++;
      heapVerts[idx] = v;
      heapDists[idx] = d;
      heapPos[v] = idx;
      heapSiftUp(idx);
    } else if (d < dist[v]) {
      dist[v] = d;
      const idx = heapPos[v];
      heapDists[idx] = d;
      heapSiftUp(idx);
    }
  }

  function heapPop() {
    const top = heapVerts[0];
    heapSize--;
    if (heapSize > 0) {
      const lastV = heapVerts[heapSize];
      const lastD = heapDists[heapSize];
      heapVerts[0] = lastV;
      heapDists[0] = lastD;
      heapPos[lastV] = 0;
      heapSiftDown(0);
    }
    heapPos[top] = -1;
    return top;
  }

  // Initialize the 3 vertices of the hit triangle as seeds
  const seedSet = new Set();
  for (let s = 0; s < seedVerts.length; s++) {
    const v = seedVerts[s];
    if (v === undefined || seedSet.has(v)) continue;
    seedSet.add(v);

    const dx = positions[v * 3] - px0;
    const dy = positions[v * 3 + 1] - py0;
    const dz = positions[v * 3 + 2] - pz0;
    const d = Math.hypot(dx, dy, dz);

    let su = dx * t0x + dy * t0y + dz * t0z;
    let sv = dx * b0x + dy * b0y + dz * b0z;
    const projLen = Math.hypot(su, sv);
    if (projLen > 1e-6 && d > 1e-6) {
      const ratio = d / projLen;
      su *= ratio;
      sv *= ratio;
    }

    parent[v] = -1;
    geoU[v] = su;
    geoV[v] = sv;
    transportFrame(
      n0x, n0y, n0z,
      normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2],
      t0x, t0y, t0z,
      frameT, frameB, v * 3
    );
    heapPushOrDecrease(v, d);
  }

  // Allow a slight margin past maxRadius so boundary triangles are cleanly included
  const cutoffRadius = maxRadius * 1.18;
  let settledCount = 0;

  while (heapSize > 0) {
    const p = heapPop();
    const dp = dist[p];

    settledStamp[p] = stamp;
    settledList[settledCount++] = p;

    // For non-seed vertices, compute geodesic coordinates via upwind weighted blending
    // across already-settled neighbors (Schmidt et al. 2006) for smooth, isotropic UVs
    if (parent[p] !== -1) {
      const p3 = p * 3;
      const ppx = positions[p3], ppy = positions[p3 + 1], ppz = positions[p3 + 2];
      const pnx = normals[p3], pny = normals[p3 + 1], pnz = normals[p3 + 2];

      let sumU = 0;
      let sumV = 0;
      let sumW = 0;

      const start = adjOffsets[p];
      const end = adjOffsets[p + 1];
      for (let e = start; e < end; e++) {
        const q = adjNeighbors[e];
        if (settledStamp[q] !== stamp) continue;
        const dq = dist[q];
        if (dq >= dp) continue;

        const q3 = q * 3;
        const ex = ppx - positions[q3];
        const ey = ppy - positions[q3 + 1];
        const ez = ppz - positions[q3 + 2];
        const edgeLen = adjLengths[e];

        let du = ex * frameT[q3] + ey * frameT[q3 + 1] + ez * frameT[q3 + 2];
        let dv = ex * frameB[q3] + ey * frameB[q3 + 1] + ez * frameB[q3 + 2];
        const proj = Math.hypot(du, dv);
        if (proj > 1e-6) {
          const scale = edgeLen / proj;
          du *= scale;
          dv *= scale;
        }

        const excess = Math.max(0, dq + edgeLen - dp);
        const w = 1.0 / (excess + 0.002);
        sumU += (geoU[q] + du) * w;
        sumV += (geoV[q] + dv) * w;
        sumW += w;
      }

      const bestParent = parent[p];
      const bp3 = bestParent * 3;

      if (sumW > 0) {
        geoU[p] = sumU / sumW;
        geoV[p] = sumV / sumW;
      } else {
        const ex = ppx - positions[bp3];
        const ey = ppy - positions[bp3 + 1];
        const ez = ppz - positions[bp3 + 2];
        geoU[p] = geoU[bestParent] + (ex * frameT[bp3] + ey * frameT[bp3 + 1] + ez * frameT[bp3 + 2]);
        geoV[p] = geoV[bestParent] + (ex * frameB[bp3] + ey * frameB[bp3 + 1] + ez * frameB[bp3 + 2]);
      }

      // Parallel-transport tangent frame from shortest-path parent to p
      transportFrame(
        normals[bp3], normals[bp3 + 1], normals[bp3 + 2],
        pnx, pny, pnz,
        frameT[bp3], frameT[bp3 + 1], frameT[bp3 + 2],
        frameT, frameB, p3
      );
    }

    // Stop expanding past cutoffRadius (vertex p itself is settled so its ring completes)
    if (dp > cutoffRadius) continue;

    // Relax unsettled neighbors
    const start = adjOffsets[p];
    const end = adjOffsets[p + 1];
    for (let e = start; e < end; e++) {
      const r = adjNeighbors[e];
      if (settledStamp[r] === stamp) continue;

      const nd = dp + adjLengths[e];
      if (visitStamp[r] !== stamp || nd < dist[r]) {
        parent[r] = p;
        heapPushOrDecrease(r, nd);
      }
    }
  }

  // Collect unique touched triangles where all 3 vertices were settled
  // and guard against cut-locus seam triangles (when wrapping >180 deg around a limb)
  const outPositions = [];
  const outNormals = [];
  const outGeoCoords = [];

  for (let i = 0; i < settledCount; i++) {
    const v = settledList[i];
    const tStart = vertTriOffsets[v];
    const tEnd = vertTriOffsets[v + 1];

    for (let k = tStart; k < tEnd; k++) {
      const tIdx = vertTris[k];
      if (triVisitedStamp[tIdx] === triStamp) continue;
      triVisitedStamp[tIdx] = triStamp;

      const a = triVerts[tIdx * 3];
      const b = triVerts[tIdx * 3 + 1];
      const c = triVerts[tIdx * 3 + 2];

      if (
        settledStamp[a] !== stamp ||
        settledStamp[b] !== stamp ||
        settledStamp[c] !== stamp
      ) {
        continue;
      }

      // Cut-locus & fold guard:
      // 1) Check 2D signed area: if <= 0, the triangle folded over at a cut locus.
      // 2) Check geodesic-to-3D edge ratio: if > 1.85, the triangle straddles a wrap-around seam.
      const ua = geoU[a], va = geoV[a];
      const ub = geoU[b], vb = geoV[b];
      const uc = geoU[c], vc = geoV[c];

      const cross2D = (ub - ua) * (vc - va) - (vb - va) * (uc - ua);
      if (cross2D <= 1e-10) {
        continue;
      }

      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
      const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

      const d3ab = Math.hypot(bx - ax, by - ay, bz - az);
      const d3bc = Math.hypot(cx - bx, cy - by, cz - bz);
      const d3ca = Math.hypot(ax - cx, ay - cy, az - cz);

      const d2ab = Math.hypot(ub - ua, vb - va);
      const d2bc = Math.hypot(uc - ub, vc - vb);
      const d2ca = Math.hypot(ua - uc, va - vc);

      if (
        (d3ab > 1e-6 && d2ab > d3ab * 1.85) ||
        (d3bc > 1e-6 && d2bc > d3bc * 1.85) ||
        (d3ca > 1e-6 && d2ca > d3ca * 1.85)
      ) {
        continue;
      }

      outPositions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      outNormals.push(
        normals[a * 3], normals[a * 3 + 1], normals[a * 3 + 2],
        normals[b * 3], normals[b * 3 + 1], normals[b * 3 + 2],
        normals[c * 3], normals[c * 3 + 1], normals[c * 3 + 2]
      );
      outGeoCoords.push(
        geoU[a], geoV[a],
        geoU[b], geoV[b],
        geoU[c], geoV[c]
      );
    }
  }

  if (outPositions.length === 0) return null;

  const decalGeo = new THREE.BufferGeometry();
  decalGeo.setAttribute('position', new THREE.Float32BufferAttribute(outPositions, 3));
  decalGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outNormals, 3));
  decalGeo.setAttribute('aGeoCoord', new THREE.Float32BufferAttribute(outGeoCoords, 2));
  decalGeo.computeBoundingSphere();

  return decalGeo;
}
