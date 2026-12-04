/* Falling Notes: 3D hands that play along.
   Two rigged hand models (Meta's "generic-hand" from the WebXR Input Profiles
   assets, MIT licence, in public/falling-hands/) are drawn with three.js on a
   see-through canvas over the keyboard. The game works out where each hand
   sits and which finger plays which key (stepHands in falling-notes.jsx);
   this file turns that into a pose: the hand glides along the keys, each
   finger curls over its key, and a playing finger reaches for its key and
   presses it. three.js only loads when the hands are switched on. */
(function () {
  const FINGERS = ["thumb", "index-finger", "middle-finger", "ring-finger", "pinky-finger"];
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

  /* skin: base colour, and a warmer tone for the soft sheen */
  const TONES = [["#f5c09c", "#ff8a6a"], ["#dc9e74", "#ef8058"], ["#a96d47", "#d06a45"], ["#6e4329", "#a05434"]];

  /* one renderer per overlay canvas */
  function makeView(canvas) {
    const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    const scene = new T.Scene();
    const cam = new T.OrthographicCamera(0, 100, 0, -100, -4000, 4000);
    cam.position.set(0, 0, 2000); cam.lookAt(0, 0, 0);
    // lights: a soft sky, a key light from above and in front of the player, a cool rim from behind
    scene.add(new T.HemisphereLight(0xfff4ea, 0x40342e, 1.15));
    const key = new T.DirectionalLight(0xffffff, 2.1);
    key.castShadow = true; key.shadow.mapSize.set(512, 512); key.shadow.radius = 6; key.shadow.bias = -0.0008;
    scene.add(key); scene.add(key.target);
    const rim = new T.DirectionalLight(0xc9d6ff, 0.9);
    scene.add(rim); scene.add(rim.target);
    // the keys only catch the hands' shadow
    const floor = new T.Mesh(new T.PlaneGeometry(1, 1), new T.ShadowMaterial({ opacity: 0.3 }));
    floor.receiveShadow = true; scene.add(floor);
    const v = { canvas, renderer, scene, cam, key, rim, floor, hands: {}, w: 0, h: 0, pr: 0, tone: -1 };
    ["L", "R"].forEach((hd) => { v.hands[hd] = makeHand(hd, scene); });
    return v;
  }

  /* a hand: the model turned so its fingers point up the screen with the back of the hand to the camera */
  function makeHand(hd, scene) {
    const src = models[hd];
    const model = src.clone(true);
    // SkeletonUtils-free clone: the skinned mesh must use the cloned bones
    const bones = {};
    model.traverse((o) => { if (o.isBone || (o.name && !o.isMesh)) bones[o.name] = o; });
    let mesh = null;
    model.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });
    if (mesh) {
      const sk = mesh.skeleton, nb = sk.bones.map((b) => bones[b.name] || b);
      mesh.bind(new T.Skeleton(nb, sk.boneInverses), mesh.bindMatrix);
      mesh.material = new T.MeshPhysicalMaterial({ color: 0xe0b090, roughness: 0.62, metalness: 0, sheen: 0.7, sheenRoughness: 0.55, sheenColor: new T.Color(0xff9c80), clearcoat: 0.08, clearcoatRoughness: 0.6 });
      mesh.castShadow = true; mesh.frustumCulled = false;
    }
    const orient = new T.Group(), root = new T.Group();
    orient.add(model); root.add(orient); scene.add(root);
    // rest pose, as loaded
    const restP = {}, restQ = {};
    Object.keys(bones).forEach((n) => { if (bones[n].isBone) { restP[n] = bones[n].position.clone(); restQ[n] = bones[n].quaternion.clone(); } });
    const B = (f, j) => bones[f + "-" + j];
    const wp = (o) => { const p = new T.Vector3(); o.getWorldPosition(p); return p; };
    model.updateMatrixWorld(true);
    // the model's own directions: along the fingers, across the knuckles (pinky -> index), and its size
    const wrist = wp(bones.wrist), midTip = wp(B("middle-finger", "tip"));
    const idxK = wp(B("index-finger", "phalanx-proximal")), pinK = wp(B("pinky-finger", "phalanx-proximal"));
    const fwd = midTip.clone().sub(wrist).normalize();
    const across = idxK.clone().sub(pinK); across.sub(fwd.clone().multiplyScalar(across.dot(fwd))).normalize();
    const nrm = new T.Vector3().crossVectors(across, fwd).normalize();   // right-handed with across and fwd
    const M = new T.Matrix4().makeBasis(across, fwd, nrm);
    // on screen: fingers up (+y); index is left of pinky on the right hand, right of it on the left hand
    const sx = hd === "R" ? -1 : 1;
    const W = new T.Matrix4().makeBasis(new T.Vector3(sx, 0, 0), new T.Vector3(0, 1, 0), new T.Vector3(0, 0, sx));
    const R = W.multiply(M.clone().invert());
    orient.quaternion.setFromRotationMatrix(R);
    orient.updateMatrixWorld(true);
    const span = idxK.distanceTo(pinK) / 3;   // one finger's width, in model units
    const h = { hd, model, orient, root, bones, restP, restQ, B, mesh, span, curl: 1, side: 1, sideT: 1, wp };
    // which way is "curl"? bend the index finger a little and see which way its tip moves
    calibrate(h);
    return h;
  }

  /* The model's joints are all children of one armature (as WebXR hands are), so
     bending a finger means moving every joint after the bend ourselves. */
  const CHAINS = {
    thumb: ["metacarpal", "phalanx-proximal", "phalanx-distal", "tip"],
    other: ["metacarpal", "phalanx-proximal", "phalanx-intermediate", "phalanx-distal", "tip"],
  };
  // which joints bend (index into the chain) and how much, for a relaxed piano hand
  const BENDS = { thumb: [[1, 0.05], [2, 0.08]], other: [[1, 0.22], [2, 0.38], [3, 0.22]] };

  function resetPose(h) {
    Object.keys(h.restP).forEach((n) => { const b = h.bones[n]; b.position.copy(h.restP[n]); b.quaternion.copy(h.restQ[n]); });
  }
  /* bend joint k of a finger chain: curl about the joint's own x axis, sway about its y axis */
  function bend(h, fname, k, curl, sway, thumb) {
    const chain = (fname === "thumb" ? CHAINS.thumb : CHAINS.other).map((j) => h.B(fname, j));
    const j = chain[k]; if (!j) return;
    const q = h._q || (h._q = new T.Quaternion()), q2 = h._q2 || (h._q2 = new T.Quaternion()), ax = h._ax || (h._ax = new T.Vector3()), d = h._d || (h._d = new T.Vector3()), p = h._p || (h._p = new T.Vector3());
    q.identity();
    if (sway) { ax.set(0, 1, 0).applyQuaternion(j.quaternion); q2.setFromAxisAngle(ax, sway * (thumb ? h.sideT : h.side)); q.premultiply(q2); }
    if (curl) { ax.set(1, 0, 0).applyQuaternion(j.quaternion); q2.setFromAxisAngle(ax, curl * h.curl); q.premultiply(q2); }
    p.copy(j.position);
    for (let i = k; i < chain.length; i++) {
      const b = chain[i]; if (!b) continue;
      if (i > k) { d.copy(b.position).sub(p).applyQuaternion(q); b.position.copy(p).add(d); }
      b.quaternion.premultiply(q);
    }
  }

  /* turn a finger chain from joint k about an axis given in armature space */
  function turnChain(h, fname, k, q) {
    const chain = (fname === "thumb" ? CHAINS.thumb : CHAINS.other).map((j) => h.B(fname, j));
    const j = chain[k]; if (!j) return;
    const p = j.position.clone(), d = new T.Vector3();
    for (let i = k; i < chain.length; i++) {
      const b = chain[i]; if (!b) continue;
      if (i > k) { d.copy(b.position).sub(p).applyQuaternion(q); b.position.copy(p).add(d); }
      b.quaternion.premultiply(q);
    }
  }

  function calibrate(h) {
    const { B, wp, root } = h, tip = B("index-finger", "tip");
    resetPose(h); root.updateMatrixWorld(true);
    const p0 = wp(tip);
    bend(h, "index-finger", 1, 0.5, 0); root.updateMatrixWorld(true);
    const p1 = wp(tip);
    h.curl *= p1.z < p0.z ? 1 : -1;     // a curling fingertip goes down into the keys, away from the camera
    resetPose(h); bend(h, "index-finger", 1, 0, 0.2); root.updateMatrixWorld(true);
    const p2 = wp(tip);
    h.side *= p2.x > p0.x ? 1 : -1;     // a positive sway moves the tip to the right on screen
    const tt = B("thumb", "tip");
    resetPose(h); root.updateMatrixWorld(true); const t0 = wp(tt);
    bend(h, "thumb", 0, 0, 0.2, true); root.updateMatrixWorld(true);
    h.sideT *= wp(tt).x > t0.x ? 1 : -1;
    resetPose(h); root.updateMatrixWorld(true);
    h.cal = { curlDz: +(p1.z - p0.z).toFixed(4), curlDy: +(p1.y - p0.y).toFixed(4), curlDx: +(p1.x - p0.x).toFixed(4), swayDx: +(p2.x - p0.x).toFixed(4), swayDz: +(p2.z - p0.z).toFixed(4) };
  }

  /* curl every finger (more for a finger that plays), with sway[i] turning finger i sideways */
  function pose(h, s, sway) {
    resetPose(h);
    const order = h.hd === "R" ? FINGERS : FINGERS.slice().reverse();   // finger i on the keys, left to right
    order.forEach((fname, i) => {
      const press = s.f[i].pr || 0, thumb = fname === "thumb";
      (thumb ? BENDS.thumb : BENDS.other).forEach(([k, a], n) => {
        const extra = press * (n === 0 ? 0.3 : n === 1 ? 0.22 : 0.05);
        bend(h, fname, k, a + extra, n === 0 ? (sway ? sway[i] : 0) : 0, thumb);
      });
    });
  }
  /* pose the hand so each fingertip lands over its key: x = where finger i should be on screen */
  function aim(h, s, xs, thumbY) {
    const order = h.hd === "R" ? FINGERS : FINGERS.slice().reverse();
    pose(h, s, null); h.root.updateMatrixWorld(true);
    const sway = order.map((fname, i) => {
      const thumb = fname === "thumb", ch = thumb ? CHAINS.thumb : CHAINS.other;
      const base = h.wp(h.B(fname, ch[thumb ? 0 : 1])), tip = h.wp(h.B(fname, "tip"));
      const len = Math.max(1, Math.hypot(tip.x - base.x, tip.y - base.y));
      return Math.max(-0.6, Math.min(0.6, Math.asin(Math.max(-1, Math.min(1, (xs[i] - tip.x) / len)))));
    });
    pose(h, s, sway); h.root.updateMatrixWorld(true);
    // the thumb: swing it in the plane of the keys so its tip rests on its key, not out to the side
    const ti = h.hd === "R" ? 0 : 4, base = h.wp(h.B("thumb", "metacarpal")), tip = h.wp(h.B("thumb", "tip"));
    // point it from its base at a spot just above its key (the same turn, written in the armature's own axes)
    const have = tip.clone().sub(base).normalize();
    const u = h.root.scale.x * h.span, out = (h.hd === "R" ? -1 : 1) * 0.45 * u * (1 - 0.6 * (s.f[ti].pr || 0));
    const want = new T.Vector3(xs[ti] + out - base.x, thumbY - base.y, u * 0.35 - base.z).normalize();   // out past the edge of the palm, not under it
        const arm = h.bones.Armature || h.model, aq = new T.Quaternion(); arm.getWorldQuaternion(aq);
    const qw = new T.Quaternion().setFromUnitVectors(have, want);
    const qa = aq.clone().invert().multiply(qw).multiply(aq);
    turnChain(h, "thumb", 0, qa);
    h.root.updateMatrixWorld(true);
  }

  function size(v, w, h) {
    const pr = Math.min(1.25, window.devicePixelRatio || 1);   // hands are soft shapes: a lower resolution keeps Chromebooks smooth
    if (v.w === w && v.h === h && v.pr === pr) return;
    v.w = w; v.h = h; v.pr = pr;
    v.renderer.setPixelRatio(pr); v.renderer.setSize(w, h, false);
    v.cam.left = 0; v.cam.right = w; v.cam.top = 0; v.cam.bottom = -h; v.cam.updateProjectionMatrix();
    v.floor.scale.set(w * 1.4, h * 1.4, 1); v.floor.position.set(w / 2, -h / 2, 0);
    const k = v.key; k.position.set(w * 0.35, h * 0.6, 900); k.target.position.set(w / 2, -h, 0);
    const sc = k.shadow.camera; sc.left = -w; sc.right = w; sc.top = h * 1.2; sc.bottom = -h * 1.2; sc.near = 1; sc.far = 4000; sc.updateProjectionMatrix();
    v.rim.position.set(-w * 0.3, h * 0.4, -300); v.rim.target.position.set(w / 2, -h / 2, 0);
  }

  /* draw the hands for this frame. Returns false until three.js and the models are ready. */
  function render(canvas, g, geo, fullH, tone) {
    if (!canvas || failed) return false;
    if (!models) { load(); return false; }
    let v = canvas.__hands3d;
    if (!v) { try { v = canvas.__hands3d = makeView(canvas); } catch (e) { failed = true; console.warn(e); return false; } }
    const w = geo.W, st = g.handSt || {};
    size(v, w, fullH);
    if (v.tone !== tone) {
      v.tone = tone; const t = TONES[tone] || TONES[0];
      ["L", "R"].forEach((hd) => { const m = v.hands[hd].mesh; if (m) { m.material.color.set(t[0]); m.material.sheenColor.set(t[1]); } });
    }
    const u = geo.kw, hitY = geo.H - geo.kbH;
    ["L", "R"].forEach((hd) => {
      const h = v.hands[hd], s = st[hd];
      if (!s || !s.on || s.drop > 0.995) { h.root.visible = false; return; }
      h.root.visible = true;
      // size: one finger to one white key
      const scale = (u * 1.12) / h.span;
      h.root.scale.setScalar(scale);
      h.root.position.set(0, 0, 0); h.root.updateMatrixWorld(true);
      // relaxed pose first, to find where the middle fingertip lands, then the playing pose
      // place the hand by its relaxed middle fingertip, then aim every fingertip at its key
      pose(h, { f: s.f.map(() => ({ pr: 0 })) }, null);
      h.root.updateMatrixWorld(true);
      const mt = h.wp(h.B("middle-finger", "tip"));
      const mid = s.x0 + 2 * s.sp, tipY = hitY + geo.kbH * 0.62;
      const yo = s.drop * (fullH - tipY) * 0.9;
      h.root.position.set(mid - mt.x, -(tipY + yo) - mt.y, u * 0.25 - mt.z);
      h.root.updateMatrixWorld(true);
      aim(h, s, s.f.map((f, i) => s.x0 + i * s.sp + f.dx), -(tipY + yo + 1.2 * u));
    });
    const any = v.hands.L.root.visible || v.hands.R.root.visible;
    if (any || v.drawn) v.renderer.render(v.scene, v.cam);   // one more frame after both hide, to clear them
    v.drawn = any;
    return true;
  }

  window.FallingHands3D = { load, render, ready: () => !!models, failed: () => failed };
})();
