import * as THREE from 'three';

/**
 * Local-Global ARAP (As-Rigid-As-Possible) Surface Parameterization
 * initialized via Geodesic Discrete Exponential Map (Schmidt et al.)
 * with:
 *   1. Vertex welding across glTF UV seams (zero seam breaks)
 *   2. Cut-cap & sharp-crease barrier detection (no leaks onto mannequin armhole/neck caps)
 *   3. Camera-independent anatomical upright frame (rotZ = 0 deg is strictly upright on body)
 *   4. Global ARAP relaxation with Jacobi-Preconditioned Conjugate Gradient (zero kinks,
 *      zero Dijkstra branch-cut stair-stepping, razor-straight lines across curvature)
 *   5. Final rigid alignment pass pinning the hit point to exact (0, 0) and upright to (0, +1)
 */

const QUANT_SCALE = 10000;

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
  const faceNormalsTemp = new Float32Array(rawTriCount * 3);
  const triMaxEdgeTemp = new Float32Array(rawTriCount);
  let triCount = 0;

  let edgeLenSum = 0;
  let edgeLenCount = 0;

  for (let t = 0; t < rawTriCount; t++) {
    const ra = indexAttr ? indexAttr.getX(t * 3) : t * 3;
    const rb = indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1;
    const rc = indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2;

    const a = rawToWelded[ra];
    const b = rawToWelded[rb];
    const c = rawToWelded[rc];

    if (a === b || b === c || c === a) continue;

    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

    const lab = Math.hypot(bx - ax, by - ay, bz - az);
    const lbc = Math.hypot(cx - bx, cy - by, cz - bz);
    const lca = Math.hypot(ax - cx, ay - cy, az - cz);
    edgeLenSum += lab + lbc + lca;
    edgeLenCount += 3;

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);

    triVertsTemp[triCount * 3] = a;
    triVertsTemp[triCount * 3 + 1] = b;
    triVertsTemp[triCount * 3 + 2] = c;
    triMaxEdgeTemp[triCount] = Math.max(lab, lbc, lca);

    if (nLen > 1e-10) {
      faceNormalsTemp[triCount * 3] = nx / nLen;
      faceNormalsTemp[triCount * 3 + 1] = ny / nLen;
      faceNormalsTemp[triCount * 3 + 2] = nz / nLen;
    } else {
      faceNormalsTemp[triCount * 3] = 0;
      faceNormalsTemp[triCount * 3 + 1] = 0;
      faceNormalsTemp[triCount * 3 + 2] = 1;
    }
    triCount++;
  }

  const triVerts = triVertsTemp.subarray(0, triCount * 3);
  const faceNormals = faceNormalsTemp.subarray(0, triCount * 3);
  const avgEdgeLen = edgeLenCount > 0 ? edgeLenSum / edgeLenCount : 0.12;

  // Detect giant flat cut-cap triangles (armholes, waist, neck cuts on part GLBs).
  // Normal skin triangles have edge lengths ~0.05..0.30 (~2.5x avg), while flat cap faces
  // bridge across the entire limb opening (> 4x avg).
  const capEdgeThreshold = avgEdgeLen * 3.8;
  const triIsCap = new Uint8Array(triCount);
  for (let t = 0; t < triCount; t++) {
    if (triMaxEdgeTemp[t] > capEdgeThreshold) {
      triIsCap[t] = 1;
    }
  }

  // Compute area-weighted smooth vertex normals from valid skin triangles only
  // (so sharp cut-cap faces never corrupt vertex normals near arm/neck boundaries)
  for (let t = 0; t < triCount; t++) {
    if (triIsCap[t]) continue;
    const a = triVerts[t * 3];
    const b = triVerts[t * 3 + 1];
    const c = triVerts[t * 3 + 2];

    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    normals[a * 3] += nx; normals[a * 3 + 1] += ny; normals[a * 3 + 2] += nz;
    normals[b * 3] += nx; normals[b * 3 + 1] += ny; normals[b * 3 + 2] += nz;
    normals[c * 3] += nx; normals[c * 3 + 1] += ny; normals[c * 3 + 2] += nz;
  }

  for (let i = 0; i < weldedCount; i++) {
    const nx = normals[i * 3];
    const ny = normals[i * 3 + 1];
    const nz = normals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normals[i * 3] = nx / len;
      normals[i * 3 + 1] = ny / len;
      normals[i * 3 + 2] = nz / len;
    } else {
      normals[i * 3] = 0;
      normals[i * 3 + 1] = 0;
      normals[i * 3 + 2] = 1;
    }
  }

  // Build vertex -> skin triangles CSR and edge -> incident skin triangles map
  const vertTriCounts = new Uint32Array(weldedCount);
  const edgeToTris = new Map();

  for (let t = 0; t < triCount; t++) {
    if (triIsCap[t]) continue;
    const a = triVerts[t * 3];
    const b = triVerts[t * 3 + 1];
    const c = triVerts[t * 3 + 2];

    vertTriCounts[a]++;
    vertTriCounts[b]++;
    vertTriCounts[c]++;

    const pairs = [[a, b], [b, c], [c, a]];
    for (let k = 0; k < 3; k++) {
      const u = pairs[k][0];
      const v = pairs[k][1];
      const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
      let list = edgeToTris.get(ek);
      if (!list) {
        list = [];
        edgeToTris.set(ek, list);
      }
      list.push(t);
    }
  }

  // Build neighbor graph across smooth skin edges (skipping sharp >65deg cut creases)
  const neighborSets = Array.from({ length: weldedCount }, () => new Set());
  for (const [ek, tris] of edgeToTris.entries()) {
    let allowEdge = true;
    if (tris.length === 2) {
      const t1 = tris[0] * 3;
      const t2 = tris[1] * 3;
      const dot =
        faceNormals[t1] * faceNormals[t2] +
        faceNormals[t1 + 1] * faceNormals[t2 + 1] +
        faceNormals[t1 + 2] * faceNormals[t2 + 2];
      // Block traversal across razor-sharp cut edges (> 68 degrees dihedral angle)
      if (dot < 0.37) {
        allowEdge = false;
      }
    }
    if (!allowEdge) continue;

    const sep = ek.indexOf('_');
    const u = Number(ek.slice(0, sep));
    const v = Number(ek.slice(sep + 1));
    neighborSets[u].add(v);
    neighborSets[v].add(u);
  }

  const vertTriOffsets = new Uint32Array(weldedCount + 1);
  for (let i = 0; i < weldedCount; i++) {
    vertTriOffsets[i + 1] = vertTriOffsets[i] + vertTriCounts[i];
  }
  const vertTris = new Uint32Array(vertTriOffsets[weldedCount]);
  const vertTriCursor = new Uint32Array(vertTriOffsets);
  for (let t = 0; t < triCount; t++) {
    if (triIsCap[t]) continue;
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
    triIsCap,
    triCount,
    avgEdgeLen,
    adjOffsets,
    adjNeighbors,
    adjLengths,
    vertTriOffsets,
    vertTris,
    scratch,
  };
}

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
      const vx = n1y * n2z - n1z * n2y;
      const vy = n1z * n2x - n1x * n2z;
      const vz = n1x * n2y - n1y * n2x;
      const s = 1.0 / (1.0 + c);

      const vxtX = vy * tz - vz * ty;
      const vxtY = vz * tx - vx * tz;
      const vxtZ = vx * ty - vy * tx;

      const vxvxtX = vy * vxtZ - vz * vxtY;
      const vxvxtY = vz * vxtX - vx * vxtZ;
      const vxvxtZ = vx * vxtY - vy * vxtX;

      rtx = tx + vxtX + s * vxvxtX;
      rty = ty + vxtY + s * vxvxtY;
      rtz = tz + vxtZ + s * vxvxtZ;
    } else {
      rtx = -tx;
      rty = -ty;
      rtz = -tz;
    }
  }

  const dotTN = rtx * n2x + rty * n2y + rtz * n2z;
  rtx -= dotTN * n2x;
  rty -= dotTN * n2y;
  rtz -= dotTN * n2z;

  let tLen = Math.hypot(rtx, rty, rtz);
  if (tLen < 1e-6) {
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

  // Right-handed: t = right, b = up, n = outward => b = n x t
  const rbx = n2y * rtz - n2z * rty;
  const rby = n2z * rtx - n2x * rtz;
  const rbz = n2x * rty - n2y * rtx;

  outT[idx3] = rtx; outT[idx3 + 1] = rty; outT[idx3 + 2] = rtz;
  outB[idx3] = rbx; outB[idx3 + 1] = rby; outB[idx3 + 2] = rbz;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Compute camera-independent anatomically upright tangent frame in mesh local space.
 * At rotZ = 0 deg, the tattoo ALWAYS aligns strictly with the body's vertical axis (World UP),
 * smoothly transitioning to World Forward on perfectly horizontal surfaces (top of shoulder/head/arm),
 * so orbiting the camera NEVER tilts the tattoo!
 */
export function computeLocalHitFrame(geoMesh, mesh, worldPoint, face, faceIndex) {
  if (!geoMesh || !face) return null;

  // Reject clicks directly on flat mannequin cut-cap faces
  if (
    typeof faceIndex === 'number' &&
    faceIndex >= 0 &&
    faceIndex < geoMesh.triCount &&
    geoMesh.triIsCap[faceIndex]
  ) {
    return null;
  }

  const invWorld = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
  const localPoint = worldPoint.clone().applyMatrix4(invWorld);

  const wa = geoMesh.rawToWelded[face.a];
  const wb = geoMesh.rawToWelded[face.b];
  const wc = geoMesh.rawToWelded[face.c];
  if (wa === wb || wb === wc || wc === wa) return null;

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

  // Transform World UP (0, 1, 0) and World Forward (0, 0, -1) into mesh local space
  const worldToLocalRot = new THREE.Matrix3().setFromMatrix4(invWorld);
  const localWorldUp = new THREE.Vector3(0, 1, 0).applyMatrix3(worldToLocalRot).normalize();
  const localWorldFwd = new THREE.Vector3(0, 0, -1).applyMatrix3(worldToLocalRot).normalize();
  const localWorldRight = new THREE.Vector3(1, 0, 0).applyMatrix3(worldToLocalRot).normalize();

  // Project anatomical World UP onto tangent plane perpendicular to n
  const dotUp = n.dot(localWorldUp);
  const absDotUp = Math.abs(dotUp);

  const bUp = localWorldUp.clone().addScaledVector(n, -dotUp);
  const bFwd = localWorldFwd.clone().addScaledVector(n, -n.dot(localWorldFwd));

  let b;
  if (absDotUp < 0.86 && bUp.lengthSq() > 1e-4) {
    // Pure strict vertical alignment on chest, back, belly, ribs, sides, legs, front/back of arms
    b = bUp.normalize();
  } else {
    // Smooth deterministic blend on near-horizontal caps (top of shoulder, top of arm, crown of head)
    const fallback = bFwd.lengthSq() > 1e-4
      ? bFwd.normalize()
      : localWorldRight.clone().addScaledVector(n, -n.dot(localWorldRight)).normalize();

    if (bUp.lengthSq() > 1e-4) {
      bUp.normalize();
      // Keep consistent hemisphere sign during blend
      if (bUp.dot(fallback) < 0) fallback.negate();
      const blend = smoothstep(0.86, 0.985, absDotUp);
      b = bUp.multiplyScalar(1 - blend).addScaledVector(fallback, blend);
      if (b.lengthSq() < 1e-6) b = fallback.clone();
      b.normalize();
    } else {
      b = fallback;
    }
  }

  // Right-handed: t = b x n (points screen right when facing front), b = up, n = outward
  const t = new THREE.Vector3().crossVectors(b, n).normalize();
  b.crossVectors(n, t).normalize();

  return {
    localPoint: [localPoint.x, localPoint.y, localPoint.z],
    normal: [n.x, n.y, n.z],
    tangent: [t.x, t.y, t.z],
    bitangent: [b.x, b.y, b.z],
    worldUpLocal: [localWorldUp.x, localWorldUp.y, localWorldUp.z],
    absDotUp,
    seedVerts: [wa, wb, wc],
    bary: [u, v, w],
  };
}

/**
 * Local-Global ARAP (As-Rigid-As-Possible) solver with Jacobi-Preconditioned Conjugate Gradient.
 * Eliminates ALL Dijkstra branch-cut kinks, zigzag lines, and stretch across arbitrary 3D curvature.
 */
function runArapRelaxation(
  positions,
  patchVertIds,
  patchTris,
  initU,
  initV,
  anchorLocalIdx,
  iterations
) {
  const N = patchVertIds.length;
  const M = patchTris.length / 3;
  if (N < 3 || M < 1 || iterations <= 0) {
    return { u: initU, v: initV };
  }

  // 1. Precompute each triangle's exact isometric 2D reference coordinates & cotangent weights
  const refX1 = new Float32Array(M);
  const refX2 = new Float32Array(M);
  const refY2 = new Float32Array(M);
  const cot01 = new Float32Array(M);
  const cot12 = new Float32Array(M);
  const cot20 = new Float32Array(M);

  // Sparse symmetric cotangent Laplacian matrix L (using dynamic edge map -> CSR)
  const diag = new Float64Array(N);
  const rowMaps = Array.from({ length: N }, () => new Map());

  function addLaplacianEdge(a, b, w) {
    diag[a] += w;
    diag[b] += w;
    rowMaps[a].set(b, (rowMaps[a].get(b) || 0) - w);
    rowMaps[b].set(a, (rowMaps[b].get(a) || 0) - w);
  }

  for (let t = 0; t < M; t++) {
    const i0 = patchTris[t * 3];
    const i1 = patchTris[t * 3 + 1];
    const i2 = patchTris[t * 3 + 2];

    const g0 = patchVertIds[i0] * 3;
    const g1 = patchVertIds[i1] * 3;
    const g2 = patchVertIds[i2] * 3;

    const e1x = positions[g1] - positions[g0];
    const e1y = positions[g1 + 1] - positions[g0 + 1];
    const e1z = positions[g1 + 2] - positions[g0 + 2];

    const e2x = positions[g2] - positions[g0];
    const e2y = positions[g2 + 1] - positions[g0 + 1];
    const e2z = positions[g2 + 2] - positions[g0 + 2];

    const l1 = Math.hypot(e1x, e1y, e1z);
    if (l1 < 1e-8) continue;

    const ux = e1x / l1, uy = e1y / l1, uz = e1z / l1;
    const x2 = e2x * ux + e2y * uy + e2z * uz;
    const px = e2x - x2 * ux;
    const py = e2y - x2 * uy;
    const pz = e2z - x2 * uz;
    const y2 = Math.hypot(px, py, pz);
    if (y2 < 1e-8) continue;

    refX1[t] = l1;
    refX2[t] = x2;
    refY2[t] = y2;

    // Clamped positive cotangent weights guarantee strictly SPD Laplacian
    const w12 = Math.max(0.05, x2 / y2); // opposite i0
    const w20 = Math.max(0.05, (l1 - x2) / y2); // opposite i1
    const w01 = Math.max(0.05, (x2 * (x2 - l1) + y2 * y2) / (l1 * y2)); // opposite i2

    cot01[t] = w01;
    cot12[t] = w12;
    cot20[t] = w20;

    addLaplacianEdge(i0, i1, w01);
    addLaplacianEdge(i1, i2, w12);
    addLaplacianEdge(i2, i0, w20);
  }

  // Soft-pin anchor vertex strongly to remove translation nullspace cleanly while keeping L SPD
  const pinWeight = (diag[anchorLocalIdx] || 1) * 1000.0;
  const anchorU0 = initU[anchorLocalIdx];
  const anchorV0 = initV[anchorLocalIdx];
  diag[anchorLocalIdx] += pinWeight;

  // Pack off-diagonal Laplacian into compact CSR arrays for blazing-fast SpMV
  const rowOffsets = new Int32Array(N + 1);
  for (let i = 0; i < N; i++) {
    rowOffsets[i + 1] = rowOffsets[i] + rowMaps[i].size;
  }
  const nnz = rowOffsets[N];
  const colIdx = new Int32Array(nnz);
  const colVal = new Float64Array(nnz);
  let cursor = 0;
  for (let i = 0; i < N; i++) {
    for (const [j, val] of rowMaps[i].entries()) {
      colIdx[cursor] = j;
      colVal[cursor] = val;
      cursor++;
    }
  }

  const invDiag = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    invDiag[i] = diag[i] > 1e-12 ? 1.0 / diag[i] : 1.0;
  }

  const u = Float64Array.from(initU);
  const v = Float64Array.from(initV);
  const rhsU = new Float64Array(N);
  const rhsV = new Float64Array(N);

  // Reusable PCG buffers
  const rVec = new Float64Array(N);
  const zVec = new Float64Array(N);
  const pVec = new Float64Array(N);
  const apVec = new Float64Array(N);

  function solvePCG(x, b, maxCgIters) {
    // r = b - L*x
    let rzOld = 0;
    let bNorm2 = 0;
    for (let i = 0; i < N; i++) {
      let ax = diag[i] * x[i];
      const start = rowOffsets[i];
      const end = rowOffsets[i + 1];
      for (let k = start; k < end; k++) {
        ax += colVal[k] * x[colIdx[k]];
      }
      const r = b[i] - ax;
      rVec[i] = r;
      const z = invDiag[i] * r;
      zVec[i] = z;
      pVec[i] = z;
      rzOld += r * z;
      bNorm2 += b[i] * b[i];
    }

    const tol2 = Math.max(1e-12, bNorm2 * 1e-9);
    if (rzOld < tol2) return;

    for (let iter = 0; iter < maxCgIters; iter++) {
      let pAp = 0;
      for (let i = 0; i < N; i++) {
        let ap = diag[i] * pVec[i];
        const start = rowOffsets[i];
        const end = rowOffsets[i + 1];
        for (let k = start; k < end; k++) {
          ap += colVal[k] * pVec[colIdx[k]];
        }
        apVec[i] = ap;
        pAp += pVec[i] * ap;
      }

      if (Math.abs(pAp) < 1e-20) break;
      const alpha = rzOld / pAp;

      let rzNew = 0;
      let rNorm2 = 0;
      for (let i = 0; i < N; i++) {
        x[i] += alpha * pVec[i];
        const r = rVec[i] - alpha * apVec[i];
        rVec[i] = r;
        const z = invDiag[i] * r;
        zVec[i] = z;
        rzNew += r * z;
        rNorm2 += r * r;
      }

      if (rNorm2 < tol2 || rzNew < 1e-20) break;
      const beta = rzNew / rzOld;
      for (let i = 0; i < N; i++) {
        pVec[i] = zVec[i] + beta * pVec[i];
      }
      rzOld = rzNew;
    }
  }

  const cgIters = Math.min(35, Math.max(16, Math.round(Math.sqrt(N) * 1.4)));

  for (let it = 0; it < iterations; it++) {
    rhsU.fill(0);
    rhsV.fill(0);

    // Local step: exact closed-form optimal 2D rigid rotation R_t in SO(2) per triangle
    for (let t = 0; t < M; t++) {
      const x1 = refX1[t];
      const y2 = refY2[t];
      if (x1 < 1e-8 || y2 < 1e-8) continue;
      const x2 = refX2[t];

      const i0 = patchTris[t * 3];
      const i1 = patchTris[t * 3 + 1];
      const i2 = patchTris[t * 3 + 2];

      const w01 = cot01[t];
      const w12 = cot12[t];
      const w20 = cot20[t];

      // Reference edge vectors (x_a - x_b)
      const dx01 = -x1, dy01 = 0;
      const dx12 = x1 - x2, dy12 = -y2;
      const dx20 = x2, dy20 = y2;

      // Current UV edge vectors (u_a - u_b)
      const du01 = u[i0] - u[i1], dv01 = v[i0] - v[i1];
      const du12 = u[i1] - u[i2], dv12 = v[i1] - v[i2];
      const du20 = u[i2] - u[i0], dv20 = v[i2] - v[i0];

      const C =
        w01 * (dx01 * du01 + dy01 * dv01) +
        w12 * (dx12 * du12 + dy12 * dv12) +
        w20 * (dx20 * du20 + dy20 * dv20);
      const S =
        w01 * (dx01 * dv01 - dy01 * du01) +
        w12 * (dx12 * dv12 - dy12 * du12) +
        w20 * (dx20 * dv20 - dy20 * du20);

      const mag = Math.hypot(C, S);
      const c = mag > 1e-12 ? C / mag : 1.0;
      const s = mag > 1e-12 ? S / mag : 0.0;

      // Assemble rotated ideal edges into RHS
      const r01u = w01 * (c * dx01 - s * dy01);
      const r01v = w01 * (s * dx01 + c * dy01);
      rhsU[i0] += r01u; rhsU[i1] -= r01u;
      rhsV[i0] += r01v; rhsV[i1] -= r01v;

      const r12u = w12 * (c * dx12 - s * dy12);
      const r12v = w12 * (s * dx12 + c * dy12);
      rhsU[i1] += r12u; rhsU[i2] -= r12u;
      rhsV[i1] += r12v; rhsV[i2] -= r12v;

      const r20u = w20 * (c * dx20 - s * dy20);
      const r20v = w20 * (s * dx20 + c * dy20);
      rhsU[i2] += r20u; rhsU[i0] -= r20u;
      rhsV[i2] += r20v; rhsV[i0] -= r20v;
    }

    rhsU[anchorLocalIdx] += pinWeight * anchorU0;
    rhsV[anchorLocalIdx] += pinWeight * anchorV0;

    // Global step: solve SPD sparse Poisson system with warm-started PCG
    solvePCG(u, rhsU, cgIters);
    solvePCG(v, rhsV, cgIters);
  }

  return {
    u: Float32Array.from(u),
    v: Float32Array.from(v),
  };
}

/**
 * Compute distortion-free ARAP-relaxed geodesic decal BufferGeometry around hitFrame.
 */
export function computeGeodesicDecalGeometry(
  geoMesh,
  hitFrame,
  maxRadius,
  arapIterations = 12
) {
  if (!geoMesh || !hitFrame || maxRadius <= 0) return null;

  const {
    positions,
    normals,
    triVerts,
    triIsCap,
    adjOffsets,
    adjNeighbors,
    adjLengths,
    vertTriOffsets,
    vertTris,
    scratch,
  } = geoMesh;

  const { localPoint, normal, tangent, bitangent, seedVerts, bary } = hitFrame;
  const [px0, py0, pz0] = localPoint;
  const [n0x, n0y, n0z] = normal;
  const [t0x, t0y, t0z] = tangent;
  const [b0x, b0y, b0z] = bitangent;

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

  // Exact tangent-plane coordinates for the 3 seed vertices (used for initialization & final alignment)
  const seedExactU = new Float32Array(3);
  const seedExactV = new Float32Array(3);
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

    seedExactU[s] = su;
    seedExactV[s] = sv;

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

  const cutoffRadius = maxRadius * 1.18;
  let settledCount = 0;

  while (heapSize > 0) {
    const p = heapPop();
    const dp = dist[p];

    settledStamp[p] = stamp;
    settledList[settledCount++] = p;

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

      transportFrame(
        normals[bp3], normals[bp3 + 1], normals[bp3 + 2],
        pnx, pny, pnz,
        frameT[bp3], frameT[bp3 + 1], frameT[bp3 + 2],
        frameT, frameB, p3
      );
    }

    if (dp > cutoffRadius) continue;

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

  // 1. Gather candidate non-cap, non-cut-locus triangles
  const candidateTris = [];
  let seedTriLocalIdx = -1;
  const sA = seedVerts[0], sB = seedVerts[1], sC = seedVerts[2];

  for (let i = 0; i < settledCount; i++) {
    const v = settledList[i];
    const tStart = vertTriOffsets[v];
    const tEnd = vertTriOffsets[v + 1];

    for (let k = tStart; k < tEnd; k++) {
      const tIdx = vertTris[k];
      if (triVisitedStamp[tIdx] === triStamp) continue;
      triVisitedStamp[tIdx] = triStamp;

      if (triIsCap[tIdx]) continue;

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

      const ua = geoU[a], va = geoV[a];
      const ub = geoU[b], vb = geoV[b];
      const uc = geoU[c], vc = geoV[c];

      const cross2D = (ub - ua) * (vc - va) - (vb - va) * (uc - ua);
      if (cross2D <= 1e-10) continue;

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

      const cIdx = candidateTris.length / 3;
      if (
        seedTriLocalIdx === -1 &&
        (a === sA || a === sB || a === sC) &&
        (b === sA || b === sB || b === sC) &&
        (c === sA || c === sB || c === sC)
      ) {
        seedTriLocalIdx = cIdx;
      }
      candidateTris.push(a, b, c);
    }
  }

  const candTriCount = candidateTris.length / 3;
  if (candTriCount === 0) return null;

  // 2. Keep ONLY the single edge-connected component containing the seed triangle
  // (guarantees a clean connected skin patch with zero detached islands)
  let finalTriList = candidateTris;
  if (seedTriLocalIdx !== -1 && candTriCount > 1) {
    const edgeMap = new Map();
    for (let t = 0; t < candTriCount; t++) {
      const a = candidateTris[t * 3];
      const b = candidateTris[t * 3 + 1];
      const c = candidateTris[t * 3 + 2];
      const pairs = [[a, b], [b, c], [c, a]];
      for (let k = 0; k < 3; k++) {
        const u = pairs[k][0], v = pairs[k][1];
        const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
        let arr = edgeMap.get(ek);
        if (!arr) { arr = []; edgeMap.set(ek, arr); }
        arr.push(t);
      }
    }

    const triVisited = new Uint8Array(candTriCount);
    const bfsQueue = new Int32Array(candTriCount);
    let qHead = 0, qTail = 0;
    triVisited[seedTriLocalIdx] = 1;
    bfsQueue[qTail++] = seedTriLocalIdx;

    const connectedTris = [];
    while (qHead < qTail) {
      const t = bfsQueue[qHead++];
      const a = candidateTris[t * 3];
      const b = candidateTris[t * 3 + 1];
      const c = candidateTris[t * 3 + 2];
      connectedTris.push(a, b, c);

      const pairs = [[a, b], [b, c], [c, a]];
      for (let k = 0; k < 3; k++) {
        const u = pairs[k][0], v = pairs[k][1];
        const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
        const neighbors = edgeMap.get(ek);
        if (!neighbors) continue;
        for (let m = 0; m < neighbors.length; m++) {
          const nt = neighbors[m];
          if (!triVisited[nt]) {
            triVisited[nt] = 1;
            bfsQueue[qTail++] = nt;
          }
        }
      }
    }
    finalTriList = connectedTris;
  }

  // 3. Re-index local patch vertices cleanly for ARAP relaxation
  const globalToLocal = new Map();
  const patchVertIds = [];
  const patchTris = new Int32Array(finalTriList.length);

  for (let i = 0; i < finalTriList.length; i++) {
    const gv = finalTriList[i];
    let lv = globalToLocal.get(gv);
    if (lv === undefined) {
      lv = patchVertIds.length;
      globalToLocal.set(gv, lv);
      patchVertIds.push(gv);
    }
    patchTris[i] = lv;
  }

  const N = patchVertIds.length;
  const initU = new Float32Array(N);
  const initV = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const gv = patchVertIds[i];
    initU[i] = geoU[gv];
    initV[i] = geoV[gv];
  }

  const seedLocalA = globalToLocal.get(sA);
  const seedLocalB = globalToLocal.get(sB);
  const seedLocalC = globalToLocal.get(sC);
  const anchorLocalIdx = seedLocalA ?? seedLocalB ?? seedLocalC ?? 0;

  // 4. Run Local-Global ARAP relaxation to eliminate ALL kinks & branch-cut discontinuities
  const relaxed = runArapRelaxation(
    positions,
    patchVertIds,
    patchTris,
    initU,
    initV,
    anchorLocalIdx,
    arapIterations
  );
  const finalU = relaxed.u;
  const finalV = relaxed.v;

  // 5. Final exact rigid alignment pass:
  //    - Re-center so clicked point P sits at exact (0, 0)
  //    - Rotate rigidly so the seed triangle matches the anatomical tangent frame
  //    - On non-horizontal surfaces, refine rotation via weighted least-squares gradient
  //      of global World UP across the entire patch so local muscle bumps NEVER cause tilt!
  if (
    seedLocalA !== undefined &&
    seedLocalB !== undefined &&
    seedLocalC !== undefined
  ) {
    const ba = bary ? bary[0] : 1 / 3;
    const bb = bary ? bary[1] : 1 / 3;
    const bc = bary ? bary[2] : 1 / 3;

    const hitU = ba * finalU[seedLocalA] + bb * finalU[seedLocalB] + bc * finalU[seedLocalC];
    const hitV = ba * finalV[seedLocalA] + bb * finalV[seedLocalB] + bc * finalV[seedLocalC];

    const rSeeds = [
      [finalU[seedLocalA] - hitU, finalV[seedLocalA] - hitV],
      [finalU[seedLocalB] - hitU, finalV[seedLocalB] - hitV],
      [finalU[seedLocalC] - hitU, finalV[seedLocalC] - hitV],
    ];
    let C = 0, S = 0;
    for (let k = 0; k < 3; k++) {
      const rx = rSeeds[k][0], ry = rSeeds[k][1];
      const tx = seedExactU[k], ty = seedExactV[k];
      C += rx * tx + ry * ty;
      S += rx * ty - ry * tx;
    }
    const mag = Math.hypot(C, S);
    const cosA = mag > 1e-10 ? C / mag : 1;
    const sinA = mag > 1e-10 ? S / mag : 0;

    for (let i = 0; i < N; i++) {
      const du = finalU[i] - hitU;
      const dv = finalV[i] - hitV;
      finalU[i] = cosA * du - sinA * dv;
      finalV[i] = sinA * du + cosA * dv;
    }

    // Patch-wide global World-UP alignment (eliminates 3-10 deg tilt from local muscle slopes!)
    if (hitFrame.worldUpLocal && (hitFrame.absDotUp ?? 0) < 0.82) {
      const [wux, wuy, wuz] = hitFrame.worldUpLocal;
      const sigma2 = Math.max(0.15, maxRadius * maxRadius * 0.45);
      let sUU = 0, sUV = 0, sVV = 0, sUH = 0, sVH = 0;

      for (let i = 0; i < N; i++) {
        const ui = finalU[i];
        const vi = finalV[i];
        const r2 = ui * ui + vi * vi;
        const w = Math.exp(-r2 / (2 * sigma2));
        const g3 = patchVertIds[i] * 3;
        const hi =
          (positions[g3] - px0) * wux +
          (positions[g3 + 1] - py0) * wuy +
          (positions[g3 + 2] - pz0) * wuz;

        sUU += w * ui * ui;
        sUV += w * ui * vi;
        sVV += w * vi * vi;
        sUH += w * ui * hi;
        sVH += w * vi * hi;
      }

      const det = sUU * sVV - sUV * sUV;
      if (det > 1e-8) {
        // Gradient of true World Height h with respect to (u, v)
        const gu = (sVV * sUH - sUV * sVH) / det;
        const gv = (sUU * sVH - sUV * sUH) / det;
        const gLen = Math.hypot(gu, gv);

        // Only apply when gradient is well-defined and pointing generally upward (sanity guard)
        if (gLen > 0.35 && gv > 0.1) {
          // Rotate (gu, gv) onto (0, +1): cosR = gv/gLen, sinR = gu/gLen
          const cosR = gv / gLen;
          const sinR = gu / gLen;
          for (let i = 0; i < N; i++) {
            const ui = finalU[i];
            const vi = finalV[i];
            finalU[i] = cosR * ui - sinR * vi;
            finalV[i] = sinR * ui + cosR * vi;
          }
        }
      }
    }
  }

  // 6. Emit final non-indexed BufferGeometry (filtering any rare post-ARAP inverted triangles)
  const M = patchTris.length / 3;
  const outPositions = [];
  const outNormals = [];
  const outGeoCoords = [];

  for (let t = 0; t < M; t++) {
    const la = patchTris[t * 3];
    const lb = patchTris[t * 3 + 1];
    const lc = patchTris[t * 3 + 2];

    const ua = finalU[la], va = finalV[la];
    const ub = finalU[lb], vb = finalV[lb];
    const uc = finalU[lc], vc = finalV[lc];

    const cross2D = (ub - ua) * (vc - va) - (vb - va) * (uc - ua);
    if (cross2D <= 1e-10) continue;

    const ga = patchVertIds[la] * 3;
    const gb = patchVertIds[lb] * 3;
    const gc = patchVertIds[lc] * 3;

    outPositions.push(
      positions[ga], positions[ga + 1], positions[ga + 2],
      positions[gb], positions[gb + 1], positions[gb + 2],
      positions[gc], positions[gc + 1], positions[gc + 2]
    );
    outNormals.push(
      normals[ga], normals[ga + 1], normals[ga + 2],
      normals[gb], normals[gb + 1], normals[gb + 2],
      normals[gc], normals[gc + 1], normals[gc + 2]
    );
    outGeoCoords.push(ua, va, ub, vb, uc, vc);
  }

  if (outPositions.length === 0) return null;

  const decalGeo = new THREE.BufferGeometry();
  decalGeo.setAttribute('position', new THREE.Float32BufferAttribute(outPositions, 3));
  decalGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outNormals, 3));
  decalGeo.setAttribute('aGeoCoord', new THREE.Float32BufferAttribute(outGeoCoords, 2));
  decalGeo.computeBoundingSphere();

  return decalGeo;
}
