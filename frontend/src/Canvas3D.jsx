import React, { Suspense, useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { OrbitControls, useGLTF } from '@react-three/drei';
import * as THREE from 'three';
import {
  buildGeodesicMesh,
  computeLocalHitFrame,
  computeGeodesicDecalGeometry,
} from './utils/geodesicDecal';

const SKIN_BASE_COLOR = '#d4d4d8';
// Real-world anatomical scale calibration (models are ~20.7 units tall for full human body)
// scale=100% -> 3.2 model units (~27 cm); scale=35% (default) -> ~1.12 units (~9.5 cm)
const BASE_UNIT_SIZE_AT_100 = 3.2;

const BodySkinShader = {
  uniforms: {
    uBaseColor: { value: new THREE.Color(SKIN_BASE_COLOR) },
    uLightDir: { value: new THREE.Vector3(1.0, 1.5, 1.0).normalize() },
  },
  vertexShader: `
    varying vec3 vWorldNormal;
    varying vec3 vViewDir;

    void main() {
      vec4 worldPos = modelMatrix * vec4(position, 1.0);
      vWorldNormal = normalize(mat3(modelMatrix) * normal);
      vViewDir = normalize(cameraPosition - worldPos.xyz);
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `,
  fragmentShader: `
    uniform vec3 uBaseColor;
    uniform vec3 uLightDir;

    varying vec3 vWorldNormal;
    varying vec3 vViewDir;

    void main() {
      vec3 norm = normalize(vWorldNormal);
      vec3 light = normalize(uLightDir);
      vec3 viewDir = normalize(vViewDir);

      float diff = max(dot(norm, light), 0.0);
      float fill = max(dot(norm, normalize(vec3(-light.x, 0.25, -light.z))), 0.0) * 0.26;
      float rim = pow(1.0 - max(dot(norm, viewDir), 0.0), 3.0) * 0.10;
      float ambient = 0.40;

      float totalLighting = ambient + diff * 0.68 + fill + rim;
      gl_FragColor = vec4(uBaseColor * totalLighting, 1.0);
      #include <colorspace_fragment>
    }
  `,
};

const TattooDecalShader = {
  vertexShader: `
    attribute vec2 aGeoCoord;

    uniform float uNormalOffset;

    varying vec2 vGeoCoord;
    varying vec3 vWorldNormal;
    varying vec3 vViewDir;

    void main() {
      vec3 displaced = position + normal * uNormalOffset;
      vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
      vGeoCoord = aGeoCoord;
      vWorldNormal = normalize(mat3(modelMatrix) * normal);
      vViewDir = normalize(cameraPosition - worldPos.xyz);
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `,
  fragmentShader: `
    uniform sampler2D uMap;
    uniform vec2 uHalfSize;
    uniform float uRotationDeg;
    uniform float uOpacity;
    uniform vec3 uLightDir;
    uniform vec3 uSkinColor;

    varying vec2 vGeoCoord;
    varying vec3 vWorldNormal;
    varying vec3 vViewDir;

    void main() {
      float rad = radians(uRotationDeg);
      float c = cos(rad);
      float s = sin(rad);

      vec2 rotated = vec2(
        vGeoCoord.x * c - vGeoCoord.y * s,
        vGeoCoord.x * s + vGeoCoord.y * c
      );

      vec2 texUv = (rotated / max(uHalfSize * 2.0, vec2(0.0001))) + vec2(0.5);
      if (texUv.x < 0.0 || texUv.x > 1.0 || texUv.y < 0.0 || texUv.y > 1.0) {
        discard;
      }

      vec4 texColor = texture2D(uMap, texUv);

      // Soft anti-aliased edge feathering to prevent crisp quad border artifacts
      float edgeFade =
        smoothstep(0.0, 0.015, texUv.x) * smoothstep(1.0, 0.985, texUv.x) *
        smoothstep(0.0, 0.015, texUv.y) * smoothstep(1.0, 0.985, texUv.y);

      float alpha = texColor.a * uOpacity * edgeFade;
      if (alpha < 0.01) {
        discard;
      }

      // Exact same studio lighting as BodySkinShader so ink sits seamlessly on skin
      vec3 norm = normalize(vWorldNormal);
      vec3 light = normalize(uLightDir);
      vec3 viewDir = normalize(vViewDir);

      float diff = max(dot(norm, light), 0.0);
      float fill = max(dot(norm, normalize(vec3(-light.x, 0.25, -light.z))), 0.0) * 0.26;
      float rim = pow(1.0 - max(dot(norm, viewDir), 0.0), 3.0) * 0.10;
      float ambient = 0.40;
      float totalLighting = ambient + diff * 0.68 + fill + rim;

      // Subtle ink-under-skin tint so tattoos look naturally inked rather than sticker-flat
      vec3 inkedColor = mix(texColor.rgb, texColor.rgb * (uSkinColor * 1.12), 0.12);

      gl_FragColor = vec4(inkedColor * totalLighting, alpha);
      #include <colorspace_fragment>
    }
  `,
};

function computeHalfSize(scalePct, aspect) {
  const longestSide = (Math.max(5, scalePct) / 100) * BASE_UNIT_SIZE_AT_100;
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  if (safeAspect >= 1) {
    return [longestSide * 0.5, (longestSide / safeAspect) * 0.5];
  }
  return [(longestSide * safeAspect) * 0.5, longestSide * 0.5];
}

function TattooDecalPatch({
  geoMesh,
  meshMatrixProps,
  hitFrame,
  textureEntry,
  scale,
  rotZ,
  opacity,
  lightDir,
  layerIndex = 0,
  isPreview = false,
}) {
  const [halfW, halfH] = computeHalfSize(scale, textureEntry?.aspect ?? 1);
  const neededRadius = Math.hypot(halfW, halfH) * 1.12;

  // Keep a generous cached patch radius so scale slider drags are instant GPU-only updates
  const [patchRadius, setPatchRadius] = useState(() =>
    isPreview ? neededRadius : Math.max(neededRadius * 1.45, 1.8)
  );

  // When hitFrame changes on a placed tattoo, reset/adapt patch radius cleanly
  useEffect(() => {
    if (isPreview) {
      setPatchRadius(neededRadius);
    } else if (neededRadius > patchRadius) {
      setPatchRadius(Math.max(neededRadius * 1.45, patchRadius * 1.5));
    }
  }, [isPreview, neededRadius, patchRadius]);

  const geometry = useMemo(() => {
    if (!geoMesh || !hitFrame) return null;
    const radius = isPreview ? neededRadius : Math.max(patchRadius, neededRadius);
    const arapIterations = isPreview ? 3 : 14;
    return computeGeodesicDecalGeometry(geoMesh, hitFrame, radius, arapIterations);
  }, [geoMesh, hitFrame, isPreview, isPreview ? neededRadius : patchRadius]);

  useEffect(() => {
    return () => {
      if (geometry) geometry.dispose();
    };
  }, [geometry]);

  const material = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: TattooDecalShader.vertexShader,
      fragmentShader: TattooDecalShader.fragmentShader,
      uniforms: {
        uMap: { value: null },
        uHalfSize: { value: new THREE.Vector2(0.5, 0.5) },
        uRotationDeg: { value: 0 },
        uOpacity: { value: 0.92 },
        uNormalOffset: { value: 0.002 },
        uLightDir: { value: new THREE.Vector3(1.0, 1.5, 1.0).normalize() },
        uSkinColor: { value: new THREE.Color(SKIN_BASE_COLOR) },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2 - layerIndex,
      polygonOffsetUnits: -2 - layerIndex,
      side: THREE.FrontSide,
    });
  }, [layerIndex]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  useEffect(() => {
    if (!textureEntry?.texture) return;
    material.uniforms.uMap.value = textureEntry.texture;
    material.uniforms.uHalfSize.value.set(halfW, halfH);
    material.uniforms.uRotationDeg.value = rotZ || 0;
    material.uniforms.uOpacity.value = isPreview ? opacity * 0.72 : opacity;
    material.uniforms.uNormalOffset.value = isPreview
      ? 0.006
      : 0.002 + layerIndex * 0.00045;
    material.uniforms.uLightDir.value.copy(lightDir);
  }, [material, textureEntry, halfW, halfH, rotZ, opacity, isPreview, layerIndex, lightDir]);

  if (!geometry || !textureEntry?.texture) return null;

  return (
    <mesh
      geometry={geometry}
      material={material}
      position={meshMatrixProps.position}
      quaternion={meshMatrixProps.quaternion}
      scale={meshMatrixProps.scale}
      renderOrder={isPreview ? 50 : 10 + layerIndex}
      raycast={() => null}
    />
  );
}

function CameraAutoFramer({ bounds, controlsRef, modelPath }) {
  const { camera } = useThree();

  useEffect(() => {
    if (!bounds) return;
    const { size } = bounds;
    const maxDim = Math.max(size.x, size.y, size.z, 1);
    const fovRad = THREE.MathUtils.degToRad(camera.fov || 45);
    const fitDistance = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.38;

    camera.position.set(0, 0, fitDistance);
    camera.near = Math.max(0.01, fitDistance * 0.005);
    camera.far = Math.max(100, fitDistance * 20);
    camera.updateProjectionMatrix();

    if (controlsRef.current) {
      controlsRef.current.target.set(0, 0, 0);
      controlsRef.current.minDistance = maxDim * 0.25;
      controlsRef.current.maxDistance = maxDim * 4.5;
      controlsRef.current.update();
    }
  }, [bounds, camera, controlsRef, modelPath]);

  return null;
}

function BodyModel({
  modelPath,
  tattoos,
  tattooTransforms,
  selectedTattooId,
  isPlacingMode,
  lightAngle,
  onPlaceTattoo,
  onUpdateTransform,
  onBoundsReady,
}) {
  const { scene } = useGLTF(modelPath);
  const { camera, gl } = useThree();
  const [textures, setTextures] = useState({});
  const [hoverFrame, setHoverFrame] = useState(null);
  const isDraggingTattooRef = useRef(false);
  const lastHoverTsRef = useRef(0);

  // Light direction vector shared between body skin & all tattoo overlays
  const lightDir = useMemo(() => {
    const rad = ((lightAngle || 0) * Math.PI) / 180;
    const lx = Math.sin(rad) * 3.0;
    const lz = Math.cos(rad) * 3.0;
    return new THREE.Vector3(lx, 2.2, lz).normalize();
  }, [lightAngle]);

  // Load & manage tattoo textures with max anisotropic filtering and aspect ratio tracking
  const loadedTexturesRef = useRef({});
  useEffect(() => {
    const loader = new THREE.TextureLoader();
    const maxAnisotropy = gl.capabilities.getMaxAnisotropy();
    const activeIds = new Set(tattoos.map((t) => t.id));

    // Dispose removed tattoo textures
    let changed = false;
    for (const id of Object.keys(loadedTexturesRef.current)) {
      if (!activeIds.has(id)) {
        loadedTexturesRef.current[id]?.texture?.dispose();
        delete loadedTexturesRef.current[id];
        changed = true;
      }
    }
    if (changed) {
      setTextures({ ...loadedTexturesRef.current });
    }

    // Load new tattoo textures
    tattoos.forEach((t) => {
      if (t.url && !loadedTexturesRef.current[t.id]) {
        loadedTexturesRef.current[t.id] = { loading: true };
        loader.load(t.url, (loaded) => {
          loaded.colorSpace = THREE.SRGBColorSpace;
          loaded.anisotropy = maxAnisotropy;
          loaded.wrapS = THREE.ClampToEdgeWrapping;
          loaded.wrapT = THREE.ClampToEdgeWrapping;
          loaded.minFilter = THREE.LinearMipmapLinearFilter;
          loaded.magFilter = THREE.LinearFilter;
          loaded.needsUpdate = true;

          const img = loaded.image;
          const aspect =
            img && img.width && img.height ? img.width / img.height : 1;

          loadedTexturesRef.current[t.id] = { texture: loaded, aspect };
          setTextures({ ...loadedTexturesRef.current });
        });
      }
    });
  }, [tattoos, gl]);

  useEffect(() => {
    return () => {
      for (const entry of Object.values(loadedTexturesRef.current)) {
        entry?.texture?.dispose?.();
      }
      loadedTexturesRef.current = {};
    };
  }, []);

  // Body skin material
  const skinMaterial = useMemo(() => {
    return new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(BodySkinShader.uniforms),
      vertexShader: BodySkinShader.vertexShader,
      fragmentShader: BodySkinShader.fragmentShader,
    });
  }, []);

  useEffect(() => {
    return () => skinMaterial.dispose();
  }, [skinMaterial]);

  useEffect(() => {
    skinMaterial.uniforms.uLightDir.value.copy(lightDir);
  }, [skinMaterial, lightDir]);

  // Precompute welded GeodesicMesh, center offset, and exact mesh local transform ONCE per modelPath
  const modelData = useMemo(() => {
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(scene);
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);

    let primaryMesh = null;
    scene.traverse((child) => {
      if (child.isMesh && !primaryMesh) {
        primaryMesh = child;
      }
    });

    const geoMesh = primaryMesh ? buildGeodesicMesh(primaryMesh.geometry) : null;

    // Capture the mesh's transform relative to the scene root so overlays share the exact frame
    const meshMatrixProps = {
      position: primaryMesh ? primaryMesh.position.clone() : new THREE.Vector3(),
      quaternion: primaryMesh ? primaryMesh.quaternion.clone() : new THREE.Quaternion(),
      scale: primaryMesh ? primaryMesh.scale.clone() : new THREE.Vector3(1, 1, 1),
    };

    return {
      centerOffset: [-center.x, -center.y, -center.z],
      bounds: { center, size },
      primaryMesh,
      geoMesh,
      meshMatrixProps,
    };
  }, [scene]);

  useEffect(() => {
    scene.traverse((child) => {
      if (child.isMesh) {
        child.material = skinMaterial;
      }
    });
  }, [scene, skinMaterial]);

  useEffect(() => {
    if (onBoundsReady && modelData.bounds) {
      onBoundsReady(modelData.bounds);
    }
  }, [modelData.bounds, onBoundsReady]);

  // Clear live hover preview whenever leaving placing mode or switching models
  useEffect(() => {
    if (!isPlacingMode) {
      setHoverFrame(null);
      isDraggingTattooRef.current = false;
    }
  }, [isPlacingMode, modelPath]);

  // Right-click drag rotates the selected tattoo; Ctrl + Middle/Right-click scales (in skin-placement mode)
  const dragStartRef = useRef(null);
  const tattooTransformsRef = useRef(tattooTransforms);
  const onUpdateTransformRef = useRef(onUpdateTransform);
  tattooTransformsRef.current = tattooTransforms;
  onUpdateTransformRef.current = onUpdateTransform;

  useEffect(() => {
    if (!isPlacingMode) return;
    const domElement = gl.domElement;

    const handleCanvasPointerDown = (e) => {
      if (!selectedTattooId) return;
      const isRightClick = e.button === 2;
      const isMiddleClick = e.button === 1;
      if (!isRightClick && !isMiddleClick) return;

      let mode = null;
      if (e.ctrlKey) {
        mode = 'scale';
      } else if (isRightClick || e.shiftKey) {
        mode = 'rotate';
      }
      if (!mode) return;

      const current = tattooTransformsRef.current[selectedTattooId];
      dragStartRef.current = {
        mode,
        x: e.clientX,
        y: e.clientY,
        initScale: current?.scale ?? 35,
        initRot: current?.rotZ ?? 0,
      };
      setHoverFrame(null);
      e.preventDefault();
    };

    const handleGlobalPointerMove = (e) => {
      const drag = dragStartRef.current;
      const updateTransform = onUpdateTransformRef.current;
      if (!drag || !selectedTattooId || !updateTransform) return;

      const deltaX = e.clientX - drag.x;
      const deltaY = drag.y - e.clientY;

      if (drag.mode === 'scale') {
        const newScale = Math.max(
          10,
          Math.min(250, Math.round(drag.initScale + deltaY * 0.8))
        );
        updateTransform('scale', newScale);
      } else if (drag.mode === 'rotate') {
        let newRot = Math.round((drag.initRot + deltaX * 0.9) % 360);
        if (newRot < 0) newRot += 360;
        updateTransform('rotZ', newRot);
      }
    };

    const handleGlobalPointerUp = (e) => {
      if (e.button === 0) {
        isDraggingTattooRef.current = false;
      }
      if (dragStartRef.current && (e.button === 1 || e.button === 2)) {
        dragStartRef.current = null;
      }
    };

    const handleWindowBlur = () => {
      dragStartRef.current = null;
      isDraggingTattooRef.current = false;
    };

    const handleCanvasContextMenu = (e) => {
      if (selectedTattooId) {
        e.preventDefault();
      }
    };

    domElement.addEventListener('pointerdown', handleCanvasPointerDown);
    domElement.addEventListener('contextmenu', handleCanvasContextMenu);
    window.addEventListener('pointermove', handleGlobalPointerMove);
    window.addEventListener('pointerup', handleGlobalPointerUp);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      domElement.removeEventListener('pointerdown', handleCanvasPointerDown);
      domElement.removeEventListener('contextmenu', handleCanvasContextMenu);
      window.removeEventListener('pointermove', handleGlobalPointerMove);
      window.removeEventListener('pointerup', handleGlobalPointerUp);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isPlacingMode, selectedTattooId, gl]);

  const computeHitFromEvent = useCallback(
    (e) => {
      if (!modelData.geoMesh || !e.face) return null;
      return computeLocalHitFrame(
        modelData.geoMesh,
        e.object,
        e.point,
        e.face,
        e.faceIndex
      );
    },
    [modelData.geoMesh]
  );

  const handlePointerDown = (e) => {
    if (!isPlacingMode || e.button !== 0 || !onPlaceTattoo || !selectedTattooId) return;
    e.stopPropagation();

    const hitFrame = computeHitFromEvent(e);
    if (!hitFrame) return;

    isDraggingTattooRef.current = true;
    setHoverFrame(null);
    onPlaceTattoo(hitFrame);
  };

  const handlePointerMove = (e) => {
    if (!isPlacingMode || !selectedTattooId) return;
    if (dragStartRef.current) {
      setHoverFrame(null);
      return;
    }
    e.stopPropagation();

    // Throttle to ~60Hz so high-polling mice don't recompute unnecessarily
    const now = performance.now();
    if (now - lastHoverTsRef.current < 16) return;
    lastHoverTsRef.current = now;

    const hitFrame = computeHitFromEvent(e);
    if (!hitFrame) return;

    if (isDraggingTattooRef.current && onPlaceTattoo) {
      // Smoothly slide the active tattoo directly along the curved skin while dragging
      setHoverFrame(null);
      onPlaceTattoo(hitFrame);
    } else {
      setHoverFrame(hitFrame);
    }
  };

  const handlePointerUp = () => {
    isDraggingTattooRef.current = false;
  };

  const handlePointerLeave = () => {
    setHoverFrame(null);
    isDraggingTattooRef.current = false;
  };

  const activeTransform = (selectedTattooId && tattooTransforms[selectedTattooId]) || {
    scale: 35,
    rotZ: 0,
    opacity: 92,
  };

  return (
    <group position={modelData.centerOffset}>
      <primitive
        object={scene}
        onPointerMove={handlePointerMove}
        onPointerOut={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
      />

      {/* Geodesic surface decals for every placed tattoo */}
      {tattoos.map((tattoo, index) => {
        if (!tattoo.hitFrame || !textures[tattoo.id]?.texture) return null;
        const trans = tattooTransforms[tattoo.id] || {
          scale: 35,
          rotZ: 0,
          opacity: 92,
        };
        return (
          <TattooDecalPatch
            key={tattoo.id}
            geoMesh={modelData.geoMesh}
            meshMatrixProps={modelData.meshMatrixProps}
            hitFrame={tattoo.hitFrame}
            textureEntry={textures[tattoo.id]}
            scale={trans.scale ?? 35}
            rotZ={trans.rotZ ?? 0}
            opacity={(trans.opacity ?? 92) / 100}
            lightDir={lightDir}
            layerIndex={index}
          />
        );
      })}

      {/* Live geodesic stencil preview while hovering in skin-placement mode */}
      {isPlacingMode &&
        hoverFrame &&
        selectedTattooId &&
        textures[selectedTattooId]?.texture && (
          <TattooDecalPatch
            geoMesh={modelData.geoMesh}
            meshMatrixProps={modelData.meshMatrixProps}
            hitFrame={hoverFrame}
            textureEntry={textures[selectedTattooId]}
            scale={activeTransform.scale ?? 35}
            rotZ={activeTransform.rotZ ?? 0}
            opacity={(activeTransform.opacity ?? 92) / 100}
            lightDir={lightDir}
            isPreview
          />
        )}
    </group>
  );
}

export default function Canvas3D({
  modelPath,
  tattoos,
  tattooTransforms,
  selectedTattooId,
  isPlacingMode,
  lightAngle = 45,
  onPlaceTattoo,
  onUpdateTransform,
}) {
  const controlsRef = useRef(null);
  const [modelBounds, setModelBounds] = useState(null);

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        position: 'relative',
        cursor: isPlacingMode ? 'crosshair' : 'grab',
      }}
    >
      <Canvas
        gl={{ alpha: true, antialias: true }}
        camera={{ position: [0, 0, 12], fov: 45 }}
        style={{ background: 'transparent' }}
      >
        <Suspense fallback={null}>
          <BodyModel
            modelPath={modelPath}
            tattoos={tattoos}
            tattooTransforms={tattooTransforms}
            selectedTattooId={selectedTattooId}
            isPlacingMode={isPlacingMode}
            lightAngle={lightAngle}
            onPlaceTattoo={onPlaceTattoo}
            onUpdateTransform={onUpdateTransform}
            onBoundsReady={setModelBounds}
          />
          <CameraAutoFramer
            bounds={modelBounds}
            controlsRef={controlsRef}
            modelPath={modelPath}
          />
        </Suspense>

        <OrbitControls
          ref={controlsRef}
          makeDefault
          enableDamping
          dampingFactor={0.05}
          enableRotate={!isPlacingMode}
          enablePan={!isPlacingMode}
          enableZoom={true}
        />
      </Canvas>
    </div>
  );
}
