/* Falling Notes: 3D hands that play along.
   Two rigged hand models (Meta's "generic-hand" from the WebXR Input Profiles
   assets, MIT licence, in public/falling-hands/) are drawn with three.js on a
   see-through canvas over the keyboard. The game works out where each hand
   sits and which finger plays which key (stepHands in falling-notes.jsx);
   this file turns that into a natural pianist pose:
   - 24 deg slight top-down pianist perspective (preserves exact X key alignment)
   - Soft subsurface-wrap + Fresnel studio skin with baked anatomical shading
   - Seamless wrist fade-out via depth prepass (no harsh cut-off edge or self-sorting)
   - Zero-shadow-map analytical contact shadows under palms & fingertips (fast on Chromebooks)
   - Expressive finger strikes, black-key forward glide, and thumb-on-keys placement
   three.js only loads when the hands are switched on. */
(function () {
  const FINGERS = ["thumb", "index-finger", "middle-finger", "ring-finger", "pinky-finger"];
  const FINGERS_L = FINGERS.slice().reverse();
  const TILT = 0.42; // ~24 deg slight top-down pianist perspective (keeps exact X alignment)
  const COS_T = Math.cos(TILT);
  const SIN_T = Math.sin(TILT);

  let T = null, loading = null, failed = false, models = null;

  function load() {
    if (loading) return loading;
    loading = Promise.all([import("three"), import("three/examples/jsm/loaders/GLTFLoader.js")])
      .then(([three, L]) => {
        T = three;
        const loader = new L.GLTFLoader();
        const get = (u) => new Promise((res, rej) => loader.load(u, res, undefined, rej));
        return Promise.all([get("falling-hands/left.glb"), get("falling-hands/right.glb")]);
      })
      .then(([l, r]) => { models = { L: l.scene, R: r.scene }; })
      .catch((e) => { failed = true; console.warn("Falling Notes: 3D hands could not load", e); });
    return loading;
  }

  /* Curated skin tones: [base colour, warm subsurface scattering tint] */
  const TONES = [
    ["#f2c4a2", "#e8785a"],
    ["#d89d74", "#d96b48"],
    ["#a76b46", "#b85534"],
    ["#6c4128", "#884024"],
  ];

  /* Pre-baked soft radial shadow texture for analytical contact shadows (zero shadow-map pass!) */
  function makeShadowTexture() {
    const cv = document.createElement("canvas");
    cv.width = 64; cv.height = 64;
    const c = cv.getContext("2d");
    const g = c.createRadialGradient(32, 32, 2, 32, 32, 31);
    g.addColorStop(0, "rgba(0,0,0,0.88)");
    g.addColorStop(0.42, "rgba(0,0,0,0.46)");
    g.addColorStop(0.75, "rgba(0,0,0,0.12)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    c.fillStyle = g;
    c.fillRect(0, 0, 64, 64);
    const tex = new T.CanvasTexture(cv);
    tex.needsUpdate = true;
    return tex;
  }

  /* Lightweight subsurface-wrap + Fresnel skin material with smooth wrist alpha fade.
     Paired with a depth-only prepass mesh so transparency has zero self-sorting artifacts. */
  function makeSkinMaterial() {
    const uniforms = {
      uSssColor: { value: new T.Color(TONES[0][1]) },
      uRimColor: { value: new T.Color(0xcad8ff) },
      uRimStrength: { value: 0.24 },
      uKeyDir: { value: new T.Vector3(-0.18, -0.32, 0.93).normalize() },
    };
    const mat = new T.MeshStandardMaterial({
      color: new T.Color(TONES[0][0]),
      roughness: 0.62,
      metalness: 0.0,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      depthFunc: T.LessEqualDepth,
    });
    mat.userData.skinUniforms = uniforms;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uSssColor = uniforms.uSssColor;
      shader.uniforms.uRimColor = uniforms.uRimColor;
      shader.uniforms.uRimStrength = uniforms.uRimStrength;
      shader.uniforms.uKeyDir = uniforms.uKeyDir;
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
          attribute float aWristFade;
          varying float vWristFade;`
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vWristFade = aWristFade;`
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          uniform vec3 uSssColor;
          uniform vec3 uRimColor;
          uniform float uRimStrength;
          uniform vec3 uKeyDir;
          varying float vWristFade;`
        )
        .replace(
          "#include <dithering_fragment>",
          `{
            vec3 nrm = normalize(vNormal);
            vec3 vdir = normalize(vViewPosition);
            float ndl = dot(nrm, normalize((viewMatrix * vec4(uKeyDir, 0.0)).xyz));
            // Warm subsurface scattering along the light terminator + gentle wrap fill
            float sssBand = smoothstep(-0.48, 0.24, ndl) * (1.0 - smoothstep(0.16, 0.78, ndl));
            float wrapFill = max(0.0, (ndl + 0.55) / 1.55) * 0.14;
            // Velvety Fresnel rim so fingers read crisply over dark or bright keys
            float fresnel = pow(1.0 - clamp(dot(nrm, vdir), 0.0, 1.0), 2.4);
            gl_FragColor.rgb += uSssColor * (sssBand * 0.25 + wrapFill * 0.36);
            gl_FragColor.rgb += mix(uSssColor, uRimColor, 0.62) * (fresnel * uRimStrength);
            // Smooth wrist fade-out so the forearm dissolves organically instead of a hard cut edge
            gl_FragColor.a *= vWristFade;
          }
          #include <dithering_fragment>`
        );
    };
    mat.customProgramCacheKey = () => "fn-skin-sss-fade-v2";
    return mat;
  }

  /* Depth-only prepass material so the skinned hand occludes its own back-faces cleanly */
  function makeDepthPrepassMaterial() {
    return new T.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
    });
  }

  /* One-time per-vertex anatomical shading + smooth wrist fade attribute.
     Computed once on model clone = zero per-frame CPU/GPU cost. */
  function bakeSkinAttributes(mesh, bones, dorsalDir, fwdDir) {
    const geom = mesh.geometry.clone();
    mesh.geometry = geom;
    const pos = geom.attributes.position;
    const nrm = geom.attributes.normal;
    if (!pos) return;
    const count = pos.count;
    const colors = new Float32Array(count * 3);
    const wristFade = new Float32Array(count);

    const wp = (name) => {
      const b = bones[name];
      if (!b) return null;
      const v = new T.Vector3();
      b.getWorldPosition(v);
      mesh.worldToLocal(v);
      return v;
    };

    const prox = FINGERS.slice(1).map((f) => wp(f + "-phalanx-proximal")).filter(Boolean);
    const tips = FINGERS.map((f) => wp(f + "-tip")).filter(Boolean);
    const dists = FINGERS.map((f) => wp(f + "-phalanx-distal")).filter(Boolean);
    const wrist = wp("wrist");
    const midProx = wp("middle-finger-phalanx-proximal");

    const webs = [];
    for (let i = 0; i < prox.length - 1; i++) {
      webs.push(prox[i].clone().lerp(prox[i + 1], 0.5));
    }

    const unit = prox.length >= 2 ? prox[0].distanceTo(prox[1]) : 0.02;
    const vPos = new T.Vector3();
    const vNrm = new T.Vector3();
    const localDorsal = dorsalDir.clone().normalize();
    const localFwd = fwdDir.clone().normalize();

    // Find the back-most projection along fwdDir (wrist cuff edge) and knuckle line
    let minFwd = Infinity;
    for (let i = 0; i < count; i++) {
      vPos.fromBufferAttribute(pos, i);
      const proj = vPos.dot(localFwd);
      if (proj < minFwd) minFwd = proj;
    }
    const knuckleFwd = midProx ? midProx.dot(localFwd) : minFwd + unit * 4.5;
    const fadeStart = minFwd + (knuckleFwd - minFwd) * 0.08;
    const fadeEnd = minFwd + (knuckleFwd - minFwd) * 0.46;

    for (let i = 0; i < count; i++) {
      vPos.fromBufferAttribute(pos, i);
      if (nrm) vNrm.fromBufferAttribute(nrm, i).normalize();
      else vNrm.copy(localDorsal);

      // Smooth wrist fade-out (0 at wrist cuff edge -> 1 well before the knuckles)
      const proj = vPos.dot(localFwd);
      const t = Math.max(0, Math.min(1, (proj - fadeStart) / Math.max(1e-4, fadeEnd - fadeStart)));
      wristFade[i] = t * t * (3 - 2 * t); // smoothstep

      let r = 1.0, g = 1.0, b = 1.0;

      // 1) Warm inter-finger webbing & side crevice ambient occlusion
      let webAO = 0;
      for (let j = 0; j < webs.length; j++) {
        const d = vPos.distanceTo(webs[j]) / (unit * 1.18);
        if (d < 1.0) webAO = Math.max(webAO, (1.0 - d) * (1.0 - d));
      }
      if (webAO > 0) {
        r *= 1.0 - webAO * 0.11;
        g *= 1.0 - webAO * 0.17;
        b *= 1.0 - webAO * 0.21;
      }

      // 2) Subtle warm rosiness near knuckles & fingertips
      let warmth = 0;
      for (let j = 0; j < prox.length; j++) {
        const d = vPos.distanceTo(prox[j]) / (unit * 0.85);
        if (d < 1.0) warmth = Math.max(warmth, (1.0 - d) * 0.55);
      }
      for (let j = 0; j < tips.length; j++) {
        const d = vPos.distanceTo(tips[j]) / (unit * 0.92);
        if (d < 1.0) warmth = Math.max(warmth, (1.0 - d) * 0.72);
      }
      if (warmth > 0) {
        r *= 1.0 + warmth * 0.036;
        g *= 1.0 - warmth * 0.028;
        b *= 1.0 - warmth * 0.038;
      }

      // 3) Subtle dorsal fingernail highlight near the tip of each finger
      const dorsalDot = vNrm.dot(localDorsal);
      if (dorsalDot > 0.52) {
        for (let j = 0; j < tips.length; j++) {
          if (!dists[j]) continue;
          const nailMid = dists[j].clone().lerp(tips[j], 0.58);
          const d = vPos.distanceTo(nailMid) / (unit * 0.42);
          if (d < 1.0) {
            const k = (1.0 - d) * ((dorsalDot - 0.52) / 0.48);
            r = Math.min(1.12, r + k * 0.08);
            g = Math.min(1.10, g + k * 0.06);
            b = Math.min(1.10, b + k * 0.056);
            break;
          }
        }
      }

      // 4) Gentle underside palm shading
      if (dorsalDot < -0.15) {
        const under = Math.min(1.0, (-dorsalDot - 0.15) / 0.85);
        r *= 1.0 - under * 0.09;
        g *= 1.0 - under * 0.13;
        b *= 1.0 - under * 0.16;
      }

      // 5) Subtle wrist darkening to blend into the fade
      if (wrist) {
        const wd = vPos.distanceTo(wrist) / (unit * 2.1);
        if (wd < 1.0) {
          const wShade = (1.0 - wd) * 0.09;
          r *= 1.0 - wShade;
          g *= 1.0 - wShade * 1.1;
          b *= 1.0 - wShade * 1.15;
        }
      }

      colors[i * 3] = Math.max(0.5, Math.min(1.15, r));
      colors[i * 3 + 1] = Math.max(0.5, Math.min(1.15, g));
      colors[i * 3 + 2] = Math.max(0.5, Math.min(1.15, b));
    }

    geom.setAttribute("color", new T.BufferAttribute(colors, 3));
    geom.setAttribute("aWristFade", new T.BufferAttribute(wristFade, 1));
  }

  /* one renderer per overlay canvas */
  function makeView(canvas) {
    const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.shadowMap.enabled = false; // analytical contact shadows = 2x faster on Chromebooks!

    const scene = new T.Scene();
    const cam = new T.OrthographicCamera(0, 100, 0, -100, -4000, 4000);
    // Slight top-down pianist perspective (~24 deg from behind/above)
    cam.position.set(0, -2000 * SIN_T, 2000 * COS_T);
    cam.up.set(0, COS_T, SIN_T);
    cam.lookAt(0, 0, 0);

    // 3-point studio lighting: soft sky + warm bounce, overhead-front key, cool/warm rim
    const hemi = new T.HemisphereLight(0xfff6ee, 0x46322c, 1.08);
    scene.add(hemi);

    const key = new T.DirectionalLight(0xfff4e6, 1.82);
    scene.add(key);
    scene.add(key.target);

    const rim = new T.DirectionalLight(0xcad8ff, 0.78);
    scene.add(rim);
    scene.add(rim.target);

    const shadowTex = makeShadowTexture();
    const shadowGeo = new T.PlaneGeometry(1, 1);

    const v = {
      canvas, renderer, scene, cam, hemi, key, rim, shadowTex, shadowGeo,
      hands: {}, w: 0, h: 0, pr: 0, hitY: -1, kbH: -1, tone: -1, dark: null,
      drawn: false, lastSig: "",
    };
    ["L", "R"].forEach((hd) => { v.hands[hd] = makeHand(hd, scene, shadowTex, shadowGeo); });
    return v;
  }

  /* The model's joints are all children of one armature (as WebXR hands are), so
     bending a finger means moving every joint after the bend ourselves. */
  const CHAINS = {
    thumb: ["metacarpal", "phalanx-proximal", "phalanx-distal", "tip"],
    other: ["metacarpal", "phalanx-proximal", "phalanx-intermediate", "phalanx-distal", "tip"],
  };

  /* Relaxed piano-arch bends per finger — natural curved pianist dome */
  const BASE_BENDS = {
    "thumb":         [[1, 0.10], [2, 0.14]],
    "index-finger":  [[1, 0.22], [2, 0.42], [3, 0.22]],
    "middle-finger": [[1, 0.26], [2, 0.48], [3, 0.26]],
    "ring-finger":   [[1, 0.28], [2, 0.48], [3, 0.26]],
    "pinky-finger":  [[1, 0.22], [2, 0.36], [3, 0.20]],
  };

  /* a hand: oriented so fingers point up the keyboard (+Y) with back of hand up (+Z) and gentle pianist arch */
  function makeHand(hd, scene, shadowTex, shadowGeo) {
    const src = models[hd];
    const model = src.clone(true);
    const bones = {};
    model.traverse((o) => { if (o.isBone || (o.name && !o.isMesh)) bones[o.name] = o; });
    let mesh = null;
    model.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });

    const mat = makeSkinMaterial();
    let depthMesh = null;
    if (mesh) {
      const sk = mesh.skeleton, nb = sk.bones.map((b) => bones[b.name] || b);
      const newSkel = new T.Skeleton(nb, sk.boneInverses);
      mesh.bind(newSkel, mesh.bindMatrix);
      mesh.material = mat;
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
    }

    const orient = new T.Group(), arch = new T.Group(), root = new T.Group();
    orient.add(model);
    arch.add(orient);
    root.add(arch);
    scene.add(root);

    const restNames = [];
    const restP = {}, restQ = {};
    Object.keys(bones).forEach((n) => {
      if (bones[n].isBone) {
        restNames.push(n);
        restP[n] = bones[n].position.clone();
        restQ[n] = bones[n].quaternion.clone();
      }
    });

    const B = (f, j) => bones[f + "-" + j];
    const _tmpV = new T.Vector3();
    const wp = (o, out) => {
      const target = out || _tmpV;
      o.getWorldPosition(target);
      return target;
    };

    model.updateMatrixWorld(true);
    const wrist = wp(bones.wrist, new T.Vector3());
    const midTip = wp(B("middle-finger", "tip"), new T.Vector3());
    const idxK = wp(B("index-finger", "phalanx-proximal"), new T.Vector3());
    const pinK = wp(B("pinky-finger", "phalanx-proximal"), new T.Vector3());

    const fwd = midTip.clone().sub(wrist).normalize();
    const across = idxK.clone().sub(pinK);
    across.sub(fwd.clone().multiplyScalar(across.dot(fwd))).normalize();
    const nrm = new T.Vector3().crossVectors(across, fwd).normalize();

    // Bake anatomical vertex shading + wrist fade using model-local dorsal & forward axes
    if (mesh) {
      const dorsalWorld = nrm.clone().multiplyScalar(hd === "R" ? -1 : 1);
      const invMat = new T.Matrix3().getNormalMatrix(mesh.matrixWorld).invert();
      const dorsalLocal = dorsalWorld.clone().applyMatrix3(invMat).normalize();
      const fwdLocal = fwd.clone().applyMatrix3(invMat).normalize();
      bakeSkinAttributes(mesh, bones, dorsalLocal, fwdLocal);

      // Depth-only prepass clone sharing the exact same skeleton & geometry (prevents self-sorting!)
      depthMesh = new T.SkinnedMesh(mesh.geometry, makeDepthPrepassMaterial());
      depthMesh.bind(mesh.skeleton, mesh.bindMatrix);
      depthMesh.frustumCulled = false;
      depthMesh.renderOrder = 1;
      mesh.parent.add(depthMesh);
    }

    const M = new T.Matrix4().makeBasis(across, fwd, nrm);
    const sx = hd === "R" ? -1 : 1;
    const W = new T.Matrix4().makeBasis(new T.Vector3(sx, 0, 0), new T.Vector3(0, 1, 0), new T.Vector3(0, 0, sx));
    const R = W.multiply(M.clone().invert());
    orient.quaternion.setFromRotationMatrix(R);
    arch.rotation.set(-0.14, 0, 0);
    root.updateMatrixWorld(true);

    const chains = {};
    FINGERS.forEach((f) => {
      const list = f === "thumb" ? CHAINS.thumb : CHAINS.other;
      chains[f] = list.map((j) => B(f, j));
    });

    // Analytical contact shadows on the key surface (Z = 0): 1 soft palm shadow + 5 fingertip shadows
    const shadowGroup = new T.Group();
    const mkShadow = () => {
      const m = new T.Mesh(shadowGeo, new T.MeshBasicMaterial({
        map: shadowTex, transparent: true, opacity: 0.25, depthWrite: false,
      }));
      m.renderOrder = 0;
      shadowGroup.add(m);
      return m;
    };
    const palmShadow = mkShadow();
    const tipShadows = [mkShadow(), mkShadow(), mkShadow(), mkShadow(), mkShadow()];
    scene.add(shadowGroup);

    const span = idxK.distanceTo(pinK) / 3;
    const h = {
      hd, model, orient, arch, root, bones, restNames, restP, restQ, chains, B, mesh, depthMesh, mat, span,
      shadowGroup, palmShadow, tipShadows,
      curl: 1, side: 1, sideT: 1, wp,
      _q: new T.Quaternion(), _q2: new T.Quaternion(), _aq: new T.Quaternion(), _qw: new T.Quaternion(),
      _qa: new T.Quaternion(), _ax: new T.Vector3(), _d: new T.Vector3(), _p: new T.Vector3(),
      _v0: new T.Vector3(), _v1: new T.Vector3(), _have: new T.Vector3(), _want: new T.Vector3(),
      _sway: [0, 0, 0, 0, 0], _xs: [0, 0, 0, 0, 0],
      _zeroF: [{ pr: 0, bl: 0 }, { pr: 0, bl: 0 }, { pr: 0, bl: 0 }, { pr: 0, bl: 0 }, { pr: 0, bl: 0 }],
      midRest: new T.Vector3(),
    };

    calibrate(h);
    pose(h, h._zeroF, null);
    root.position.set(0, 0, 0);
    root.scale.setScalar(1);
    root.updateMatrixWorld(true);
    wp(B("middle-finger", "tip"), h.midRest);
    return h;
  }

  function resetPose(h) {
    const names = h.restNames, bones = h.bones, rp = h.restP, rq = h.restQ;
    for (let i = 0; i < names.length; i++) {
      const n = names[i], b = bones[n];
      b.position.copy(rp[n]);
      b.quaternion.copy(rq[n]);
    }
  }

  function bend(h, fname, k, curl, sway, thumb) {
    const chain = h.chains[fname];
    const j = chain[k];
    if (!j) return;
    const q = h._q, q2 = h._q2, ax = h._ax, d = h._d, p = h._p;
    q.identity();
    if (sway) {
      ax.set(0, 1, 0).applyQuaternion(j.quaternion);
      q2.setFromAxisAngle(ax, sway * (thumb ? h.sideT : h.side));
      q.premultiply(q2);
    }
    if (curl) {
      ax.set(1, 0, 0).applyQuaternion(j.quaternion);
      q2.setFromAxisAngle(ax, curl * h.curl);
      q.premultiply(q2);
    }
    p.copy(j.position);
    for (let i = k; i < chain.length; i++) {
      const b = chain[i];
      if (!b) continue;
      if (i > k) {
        d.copy(b.position).sub(p).applyQuaternion(q);
        b.position.copy(p).add(d);
      }
      b.quaternion.premultiply(q);
    }
  }

  function turnChain(h, fname, k, q) {
    const chain = h.chains[fname];
    const j = chain[k];
    if (!j) return;
    const p = h._p.copy(j.position), d = h._d;
    for (let i = k; i < chain.length; i++) {
      const b = chain[i];
      if (!b) continue;
      if (i > k) {
        d.copy(b.position).sub(p).applyQuaternion(q);
        b.position.copy(p).add(d);
      }
      b.quaternion.premultiply(q);
    }
  }

  function calibrate(h) {
    const tip = h.B("index-finger", "tip");
    const p0 = new T.Vector3(), p1 = new T.Vector3(), p2 = new T.Vector3(), t0 = new T.Vector3(), t1 = new T.Vector3();
    resetPose(h); h.root.updateMatrixWorld(true);
    h.wp(tip, p0);
    bend(h, "index-finger", 1, 0.5, 0, false); h.root.updateMatrixWorld(true);
    h.wp(tip, p1);
    h.curl *= p1.z < p0.z ? 1 : -1;
    resetPose(h); bend(h, "index-finger", 1, 0, 0.2, false); h.root.updateMatrixWorld(true);
    h.wp(tip, p2);
    h.side *= p2.x > p0.x ? 1 : -1;
    const tt = h.B("thumb", "tip");
    resetPose(h); h.root.updateMatrixWorld(true);
    h.wp(tt, t0);
    bend(h, "thumb", 0, 0, 0.2, true); h.root.updateMatrixWorld(true);
    h.wp(tt, t1);
    h.sideT *= t1.x > t0.x ? 1 : -1;
    resetPose(h); h.root.updateMatrixWorld(true);
  }

  function pose(h, fingers, sway) {
    resetPose(h);
    const order = h.hd === "R" ? FINGERS : FINGERS_L;
    for (let i = 0; i < 5; i++) {
      const fname = order[i];
      const f = fingers[i];
      const pr = f.pr || 0;
      const bl = f.bl || 0;
      const thumb = fname === "thumb";

      let nbrPr = 0;
      if (i > 0) nbrPr = Math.max(nbrPr, fingers[i - 1].pr || 0);
      if (i < 4) nbrPr = Math.max(nbrPr, fingers[i + 1].pr || 0);
      const lift = (1 - pr) * nbrPr * 0.09;

      const bends = BASE_BENDS[fname];
      for (let n = 0; n < bends.length; n++) {
        const k = bends[n][0];
        let a = bends[n][1];
        if (thumb) {
          a += pr * (n === 0 ? 0.22 : 0.14);
        } else {
          if (n === 0) {
            a += pr * 0.38 - lift - bl * 0.08;
          } else if (n === 1) {
            a += -pr * 0.11 - bl * 0.16;
          } else {
            a += pr * 0.06 - bl * 0.04;
          }
        }
        bend(h, fname, k, a, n === 0 && sway ? sway[i] : 0, thumb);
      }
    }
  }

  function aim(h, s, xs, thumbWorldY, u, shadowScale, topClipY) {
    const order = h.hd === "R" ? FINGERS : FINGERS_L;
    const sway = h._sway;
    pose(h, s.f, null);
    h.root.updateMatrixWorld(true);

    const vBase = h._v0, vTip = h._v1;
    for (let i = 0; i < 5; i++) {
      const fname = order[i], thumb = fname === "thumb";
      const ch = h.chains[fname];
      h.wp(ch[thumb ? 0 : 1], vBase);
      h.wp(ch[ch.length - 1], vTip);
      const len = Math.max(1, Math.hypot(vTip.x - vBase.x, vTip.y - vBase.y));
      const ratio = Math.max(-0.92, Math.min(0.92, (xs[i] - vTip.x) / len));
      sway[i] = Math.max(-0.55, Math.min(0.55, Math.asin(ratio)));
    }

    pose(h, s.f, sway);
    h.root.updateMatrixWorld(true);

    // Thumb: swing cleanly onto the front edge of the white keys, dropping down when pressing
    const ti = h.hd === "R" ? 0 : 4;
    const tPr = s.f[ti].pr || 0;
    const tBl = s.f[ti].bl || 0;
    h.wp(h.chains.thumb[0], vBase);
    h.wp(h.chains.thumb[3], vTip);

    const have = h._have.copy(vTip).sub(vBase).normalize();
    const out = (h.hd === "R" ? -1 : 1) * 0.22 * u * (1 - 0.85 * tPr);
    const targetZ = (0.38 - 0.33 * tPr + 0.24 * tBl) * u;
    const targetY = thumbWorldY + tBl * (0.55 * u) / COS_T;
    const want = h._want.set(xs[ti] + out - vBase.x, targetY - vBase.y, targetZ - vBase.z).normalize();

    const arm = h.bones.Armature || h.model;
    arm.getWorldQuaternion(h._aq);
    h._qw.setFromUnitVectors(have, want);
    h._qa.copy(h._aq).invert().multiply(h._qw).multiply(h._aq);
    turnChain(h, "thumb", 0, h._qa);
    h.root.updateMatrixWorld(true);

    // Position analytical contact shadows directly beneath each fingertip & palm on Z = 0
    const fade = Math.max(0, 1 - s.drop * 1.4);
    for (let i = 0; i < 5; i++) {
      const fname = order[i];
      const ch = h.chains[fname];
      h.wp(ch[ch.length - 1], vTip);
      const sh = h.tipShadows[i];
      const pr = s.f[i].pr || 0;
      const heightRatio = Math.max(0, Math.min(1, vTip.z / Math.max(1, u * 1.4)));
      const radX = u * (0.85 + heightRatio * 0.45 - pr * 0.22);
      const radY = u * (1.25 + heightRatio * 0.55 - pr * 0.28);
      const sy = Math.min(topClipY, vTip.y - u * 0.18);
      sh.position.set(vTip.x + u * 0.06, sy, 0);
      sh.scale.set(radX, radY, 1);
      sh.material.opacity = fade * shadowScale * (0.16 + 0.34 * pr + 0.14 * (1 - heightRatio));
    }

    // Soft diffuse palm shadow grounded over the front keybed
    h.wp(h.B("middle-finger", "phalanx-proximal"), vBase);
    const ps = h.palmShadow;
    ps.position.set(vBase.x + u * 0.12, Math.min(topClipY, vBase.y - u * 1.15), 0);
    ps.scale.set(u * 4.8, u * 4.2, 1);
    ps.material.opacity = fade * shadowScale * 0.34;
  }

  function size(v, w, fullH, hitY, kbH) {
    const pr = Math.min(1.5, window.devicePixelRatio || 1);
    if (v.w === w && v.h === fullH && v.pr === pr && v.hitY === hitY && v.kbH === kbH) return;
    v.w = w; v.h = fullH; v.pr = pr; v.hitY = hitY; v.kbH = kbH;
    v.renderer.setPixelRatio(pr);
    v.renderer.setSize(w, fullH, false);

    v.cam.left = 0; v.cam.right = w; v.cam.top = 0; v.cam.bottom = -fullH;
    v.cam.updateProjectionMatrix();

    const topY = -hitY / COS_T;
    const botY = -fullH / COS_T;
    const stripH = Math.max(40, topY - botY);
    const midY = (topY + botY) * 0.5;

    v.key.position.set(w * 0.42, midY - stripH * 0.45, 760);
    v.key.target.position.set(w * 0.5, midY + stripH * 0.12, 0);
    v.rim.position.set(w * 0.5, topY + stripH * 0.9, 320);
    v.rim.target.position.set(w * 0.5, midY, 0);
    v.lastSig = "";
  }

  /* draw the hands for this frame. Returns false until three.js and the models are ready. */
  function render(canvas, g, geo, fullH, tone, dark) {
    if (!canvas || failed) return false;
    if (!models) { load(); return false; }
    let v = canvas.__hands3d;
    if (!v) {
      try { v = canvas.__hands3d = makeView(canvas); }
      catch (e) { failed = true; console.warn(e); return false; }
    }

    const w = geo.W, hitY = geo.H - geo.kbH, st = g.handSt || {};
    const isDark = dark !== false;
    size(v, w, fullH, hitY, geo.kbH);

    if (v.tone !== tone) {
      v.tone = tone;
      const t = TONES[tone] || TONES[0];
      ["L", "R"].forEach((hd) => {
        const m = v.hands[hd].mat;
        if (m) {
          m.color.set(t[0]);
          m.userData.skinUniforms.uSssColor.value.set(t[1]);
        }
      });
      v.lastSig = "";
    }

    if (v.dark !== isDark) {
      v.dark = isDark;
      v.hemi.intensity = isDark ? 1.06 : 1.24;
      v.key.intensity = isDark ? 1.85 : 1.68;
      v.rim.color.setHex(isDark ? 0xcad8ff : 0xfff8f0);
      v.rim.intensity = isDark ? 0.80 : 0.56;
      ["L", "R"].forEach((hd) => {
        const u = v.hands[hd].mat.userData.skinUniforms;
        u.uRimColor.value.setHex(isDark ? 0xcad8ff : 0xfff3e6);
        u.uRimStrength.value = isDark ? 0.25 : 0.14;
      });
      v.lastSig = "";
    }

    // Dirty check so paused frames do zero GPU work
    let sig = "";
    for (let hi = 0; hi < 2; hi++) {
      const hd = hi === 0 ? "L" : "R", s = st[hd];
      if (!s || !s.on || s.drop > 0.995) { sig += "0|"; continue; }
      sig += Math.round(s.x0 * 4) + "," + Math.round(s.sp * 4) + "," + Math.round(s.drop * 200);
      for (let i = 0; i < 5; i++) {
        const f = s.f[i];
        sig += "," + Math.round(f.dx * 4) + "," + Math.round(f.pr * 100) + "," + Math.round(f.bl * 100);
      }
      sig += "|";
    }
    if (sig === v.lastSig && v.drawn) return true;
    v.lastSig = sig;

    const u = geo.kw;
    const shadowScale = isDark ? 0.85 : 0.55;
    const topClipY = -(hitY + geo.kbH * 0.14) / COS_T;

    for (let hi = 0; hi < 2; hi++) {
      const hd = hi === 0 ? "L" : "R";
      const h = v.hands[hd], s = st[hd];
      if (!s || !s.on || s.drop > 0.995) {
        h.root.visible = false;
        h.shadowGroup.visible = false;
        continue;
      }
      h.root.visible = true;
      h.shadowGroup.visible = true;

      let maxPr = 0, blackReach = 0, rollBias = 0;
      for (let i = 0; i < 5; i++) {
        const f = s.f[i];
        if (f.pr > maxPr) maxPr = f.pr;
        const bWeight = f.bl * (0.35 + 0.65 * f.pr);
        if (bWeight > blackReach) blackReach = bWeight;
        rollBias += (i - 2) * f.pr;
      }

      const scale = (u * 0.98) / h.span;
      h.root.scale.setScalar(scale);

      // Natural pianist bridge + subtle forearm roll toward the active finger
      h.arch.rotation.set(-0.14 - 0.04 * maxPr + 0.05 * blackReach, -rollBias * 0.045, 0);

      // Middle fingertip sits higher over the keys (like Pianote/TikTok reference), glides up onto black keys
      const tipScreenY = hitY + geo.kbH * 0.58 - blackReach * geo.kbH * 0.22;
      const yo = s.drop * (fullH - tipScreenY) * 0.95;
      const worldTipY = -(tipScreenY + yo) / COS_T;
      const tipWorldZ = u * (0.35 - 0.08 * maxPr + 0.22 * blackReach);

      const midX = s.x0 + 2 * s.sp;
      h.root.position.set(
        midX - h.midRest.x * scale,
        worldTipY - h.midRest.y * scale,
        tipWorldZ - h.midRest.z * scale
      );

      for (let i = 0; i < 5; i++) {
        h._xs[i] = s.x0 + i * s.sp + s.f[i].dx;
      }
      const thumbScreenY = Math.min(hitY + geo.kbH * 0.88, tipScreenY + geo.kbH * 0.23) + yo;
      aim(h, s, h._xs, -thumbScreenY / COS_T, u, shadowScale, topClipY);
    }

    const any = v.hands.L.root.visible || v.hands.R.root.visible;
    if (any || v.drawn) v.renderer.render(v.scene, v.cam);
    v.drawn = any;
    return true;
  }

  window.FallingHands3D = { load, render, ready: () => !!models, failed: () => failed };
})();
