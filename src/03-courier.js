/* ============================================================
   The courier: on foot.

   Press F near the car to get out and in. On foot you walk (W/A/S/D,
   relative to the camera) and run (Shift); E picks up the order at the shop
   counter, loads it into the car's boot, takes it back out at the other end
   and hands it over at the door.

   The courier is built here from simple shapes: no downloaded model, no
   licence. Drawn at twice human height to match the cars and the world.
   Movement uses Rapier's character controller on a capsule, so steps,
   slopes, kerbs, walls and the parked car all behave.
   ============================================================ */
const PED = {
  active: false, obj: null, rig: null,
  x: 0, y: 0, z: 0, yaw: 0, vy: 0, speed: 0, grounded: true,
  prev: { x: 0, y: 0, z: 0, yaw: 0 }, phase: 0,
  carrying: false,
  body: null, col: null, ctrl: null,
  camYaw: 0, camPitch: 0.18
};
const PED_SIZE = { radius: 0.55, half: 1.05, height: 3.4 };   // capsule: 2 x (half + radius) + a little
const PED_WALK = 3.2, PED_RUN = 9.5;                           // m/s in this twice-size world

/* ---------- the model ---------- */
function buildCourier() {
  const g = new THREE.Group();
  const M = (color, rough, extra) => new THREE.MeshStandardMaterial(Object.assign({ color, roughness: rough === undefined ? 0.8 : rough }, extra || {}));
  const jacket = M(0xe8622a, 0.7), trousers = M(0x22262d, 0.85), skin = M(0xd9a27c, 0.65);
  const shoe = M(0x15171b, 0.6), cap = M(0x2b3340, 0.6), bagMat = M(0xc8453c, 0.5);
  const stripe = M(0xf2f0ea, 0.4, { emissive: 0xf2f0ea, emissiveIntensity: 0.35 });   // reflective band
  const box = (w, h, d, mat) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.castShadow = true; return m; };
  const limb = (len, thick, mat) => {
    // a limb hangs from its pivot (shoulder, hip, elbow or knee)
    const pivot = new THREE.Group();
    const m = box(thick, len, thick, mat);
    m.position.y = -len / 2;
    pivot.add(m);
    return pivot;
  };
  // proportions for a 3.4 m figure (a 1.7 m person at twice size)
  const hips = new THREE.Group(); hips.position.y = 1.7; g.add(hips);
  const pelvis = box(0.78, 0.32, 0.42, trousers); hips.add(pelvis);
  const torso = new THREE.Group(); torso.position.y = 0.16; hips.add(torso);
  const chest = box(0.86, 0.98, 0.48, jacket); chest.position.y = 0.5; torso.add(chest);
  const band = box(0.88, 0.1, 0.5, stripe); band.position.y = 0.36; torso.add(band);
  const neck = box(0.22, 0.14, 0.22, skin); neck.position.y = 1.05; torso.add(neck);
  const head = new THREE.Group(); head.position.y = 1.12; torso.add(head);
  const skull = box(0.5, 0.56, 0.5, skin); skull.position.y = 0.28; head.add(skull);
  const capTop = box(0.54, 0.2, 0.56, cap); capTop.position.y = 0.6; head.add(capTop);
  const brim = box(0.5, 0.05, 0.3, cap); brim.position.set(0, 0.52, 0.36); head.add(brim);
  // insulated delivery backpack
  const pack = box(0.8, 0.82, 0.5, bagMat); pack.position.set(0, 0.56, -0.5); torso.add(pack);
  const packBand = box(0.82, 0.08, 0.52, stripe); packBand.position.set(0, 0.7, -0.5); torso.add(packBand);

  const arm = side => {
    const shoulder = limb(0.5, 0.2, jacket); shoulder.position.set(side * 0.53, 0.94, 0); torso.add(shoulder);
    const elbow = limb(0.48, 0.17, jacket); elbow.position.y = -0.5; shoulder.add(elbow);
    const hand = box(0.17, 0.18, 0.17, skin); hand.position.y = -0.55; elbow.add(hand);
    return { shoulder, elbow };
  };
  const leg = side => {
    const hip = limb(0.8, 0.27, trousers); hip.position.set(side * 0.22, -0.1, 0); hips.add(hip);
    const knee = limb(0.78, 0.23, trousers); knee.position.y = -0.8; hip.add(knee);
    const foot = box(0.26, 0.14, 0.44, shoe); foot.position.set(0, -0.8, 0.08); knee.add(foot);
    return { hip, knee };
  };
  const armL = arm(1), armR = arm(-1), legL = leg(1), legR = leg(-1);

  // the order, carried in both hands in front
  const carried = new THREE.Group();
  const parcel = box(0.7, 0.5, 0.55, M(0xf3b545, 0.55)); carried.add(parcel);
  const lid = box(0.72, 0.08, 0.57, M(0xc8453c, 0.5)); lid.position.y = 0.28; carried.add(lid);
  carried.position.set(0, 0.25, 0.62);
  carried.visible = false;
  torso.add(carried);

  g.userData.rig = { hips, torso, head, armL, armR, legL, legR, carried };
  g.visible = false;
  return g;
}

/* Walk and run cycle: legs swing from the hip with the knee folding on the
   back swing, arms counter-swing, the body bobs twice a stride and leans
   into a run. Carrying the order, the arms hold it in front instead. */
function animateCourier(dt) {
  const r = PED.rig;
  if (!r) return;
  const run = clamp((PED.speed - PED_WALK) / (PED_RUN - PED_WALK), 0, 1);
  const moving = clamp(PED.speed / PED_WALK, 0, 1);
  // stride length grows with speed, so the cadence does not run away
  PED.phase += dt * PED.speed / lerp(1.5, 2.6, run) * Math.PI;
  const s = Math.sin(PED.phase), c = Math.cos(PED.phase);
  const swing = lerp(0.55, 0.95, run) * moving;
  r.legL.hip.rotation.x = s * swing;
  r.legR.hip.rotation.x = -s * swing;
  r.legL.knee.rotation.x = Math.max(0, -c) * lerp(0.7, 1.5, run) * moving + 0.05;
  r.legR.knee.rotation.x = Math.max(0, c) * lerp(0.7, 1.5, run) * moving + 0.05;
  r.hips.position.y = 1.7 + Math.abs(Math.sin(PED.phase)) * lerp(0.05, 0.14, run) * moving
    + Math.sin(performance.now() * 0.002) * 0.015 * (1 - moving);       // breathing at rest
  r.torso.rotation.x = lerp(0.04, 0.22, run) * moving;
  r.head.rotation.x = -r.torso.rotation.x * 0.6;
  if (PED.carrying) {
    r.armL.shoulder.rotation.x = r.armR.shoulder.rotation.x = -0.85;
    r.armL.elbow.rotation.x = r.armR.elbow.rotation.x = -0.55;
  } else {
    r.armL.shoulder.rotation.x = -s * swing * 0.8;
    r.armR.shoulder.rotation.x = s * swing * 0.8;
    r.armL.elbow.rotation.x = r.armR.elbow.rotation.x = -lerp(0.15, 1.1, run) * moving - 0.08;
  }
  r.carried.visible = PED.carrying;
}

/* ---------- physics ---------- */
function pedEnsurePhysics() {
  if (PED.ctrl || !PHYS.ok) return;
  const W = PHYS.world;
  PED.body = W.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(PED.x, PED.y + PED_SIZE.half + PED_SIZE.radius, PED.z));
  PED.col = W.createCollider(RAPIER.ColliderDesc.capsule(PED_SIZE.half, PED_SIZE.radius).setFriction(0.2), PED.body);
  PED.ctrl = W.createCharacterController(0.05);
  PED.ctrl.enableAutostep(0.6, 0.3, true);        // kerbs and steps up to 0.6 m
  PED.ctrl.enableSnapToGround(0.6);
  PED.ctrl.setMaxSlopeClimbAngle(50 * Math.PI / 180);
  PED.ctrl.setMinSlopeSlideAngle(60 * Math.PI / 180);
  PED.ctrl.setApplyImpulsesToDynamicBodies(true); // walking into the car nudges it, gently
}

/* Called once per physics step while on foot, before the world steps. */
function pedStep(dt) {
  pedEnsurePhysics();
  PED.prev.x = PED.x; PED.prev.y = PED.y; PED.prev.z = PED.z; PED.prev.yaw = PED.yaw;
  const k = PED.input || {};
  // movement is relative to where the camera looks, as in most third-person games
  const fwd = (k.fwd ? 1 : 0) - (k.back ? 1 : 0), side = (k.left ? 1 : 0) - (k.right ? 1 : 0);
  const want = Math.hypot(fwd, side) > 0 ? (k.run ? PED_RUN : PED_WALK) : 0;
  PED.speed += clamp(want - PED.speed, -18 * dt, (k.run ? 14 : 10) * dt);
  if (want > 0) {
    // camera forward is (sin camYaw, cos camYaw); its left is (cos, -sin)
    const cy = PED.camYaw;
    const dx = Math.sin(cy) * fwd + Math.cos(cy) * side, dz = Math.cos(cy) * fwd - Math.sin(cy) * side;
    const target = Math.atan2(dx, dz);
    PED.yaw += wrapYaw(target - PED.yaw) * clamp(dt * 12, 0, 1);     // turn to face the way you walk
  }
  const mx = Math.sin(PED.yaw) * PED.speed * dt, mz = Math.cos(PED.yaw) * PED.speed * dt;
  PED.vy = PED.grounded ? -2 : PED.vy - TUNE.car.gravity * dt;
  if (!PED.ctrl) {                         // no physics (headless tests without Rapier)
    PED.x += mx; PED.z += mz; PED.y = terrainH(PED.x, PED.z);
    return;
  }
  PED.ctrl.computeColliderMovement(PED.col, { x: mx, y: PED.vy * dt, z: mz }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
  const m = PED.ctrl.computedMovement();
  PED.grounded = PED.ctrl.computedGrounded();
  if (PED.grounded && PED.vy < 0) PED.vy = 0;
  const t = PED.body.translation();
  const nx = t.x + m.x, ny = t.y + m.y, nz = t.z + m.z;
  PED.body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
  PED.x = nx; PED.z = nz; PED.y = ny - PED_SIZE.half - PED_SIZE.radius;
  // fell out of the world somehow: put the courier back on the ground
  if (PED.y < terrainH(PED.x, PED.z) - 6) pedPlace(PED.x, PED.z, PED.yaw);
}

function pedPlace(x, z, yaw) {
  PED.x = x; PED.z = z; PED.yaw = yaw; PED.y = terrainH(x, z) + 0.05;
  PED.vy = 0; PED.speed = 0;
  PED.prev.x = x; PED.prev.y = PED.y; PED.prev.z = z; PED.prev.yaw = yaw;
  if (PED.body) PED.body.setTranslation({ x, y: PED.y + PED_SIZE.half + PED_SIZE.radius + 0.05, z }, true);
}

/* ---------- getting out and in ---------- */
const CAR_EXIT_SPEED = 3;              // m/s: you can hop out at a crawl, not at speed
function carSideSpot(side) {
  // the car's left in world space is (cos yaw, -sin yaw); stand clear of the door
  const off = spec.shape.wid / 2 + 1.5;
  return { x: V.x + Math.cos(V.yaw) * off * side + Math.sin(V.yaw) * spec.shape.wb * 0.1,
           z: V.z - Math.sin(V.yaw) * off * side + Math.cos(V.yaw) * spec.shape.wb * 0.1 };
}
function spotIsClear(p) {
  if (!PHYS.ok) return true;
  const shape = new RAPIER.Capsule(PED_SIZE.half, PED_SIZE.radius);
  const pos = { x: p.x, y: terrainH(p.x, p.z) + PED_SIZE.half + PED_SIZE.radius + 0.1, z: p.z };
  let hit = false;
  // anything solid but the ground and the courier's own capsule blocks the spot
  PHYS.world.intersectionsWithShape(pos, { x: 0, y: 0, z: 0, w: 1 }, shape, () => { hit = true; return false; },
    RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, undefined, undefined, undefined,
    c => !PHYS.groundHandles.has(c.handle) && c !== PED.col);
  return !hit;
}
function exitCar() {
  if (PED.active) return false;
  if (Math.hypot(V.vx, V.vz) > CAR_EXIT_SPEED) { toast('Slow down to get out', 'bad'); return false; }
  // driver's door first, then the other side
  let p = carSideSpot(1);
  if (!spotIsClear(p)) { const q = carSideSpot(-1); if (spotIsClear(q)) p = q; }
  pedPlace(p.x, p.z, V.yaw);
  PED.active = true;
  PED.camYaw = V.yaw; PED.camPitch = 0.18;
  if (PED.obj) PED.obj.visible = true;
  if (PED.col) PED.col.setEnabled(true);
  sfx.door && sfx.door();
  return true;
}
const CAR_ENTER_DIST = 6;
function nearCar() { return Math.hypot(PED.x - V.x, PED.z - V.z) < CAR_ENTER_DIST + spec.shape.len * 0.25; }
function enterCar() {
  if (!PED.active || !nearCar()) return false;
  PED.active = false; PED.speed = 0;
  if (PED.obj) PED.obj.visible = false;
  if (PED.col) PED.col.setEnabled(false);     // out of the way of the car
  sfx.door && sfx.door();
  return true;
}

/* The car's boot: behind the rear bumper. */
function bootSpot() {
  const back = spec.shape.len / 2 + 1.2;
  return { x: V.x - Math.sin(V.yaw) * back, z: V.z - Math.cos(V.yaw) * back };
}
function nearBoot() { const b = bootSpot(); return Math.hypot(PED.x - b.x, PED.z - b.z) < 4.5; }

/* ---------- camera ---------- */
function updatePedCamera(dt) {
  const a = VIEW.alpha === undefined ? 1 : VIEW.alpha;
  const px = lerp(PED.prev.x, PED.x, a), py = lerp(PED.prev.y, PED.y, a), pz = lerp(PED.prev.z, PED.z, a);
  // the camera swings round behind you as you walk, unless you are looking around
  if (!CAM.dragging && PED.speed > 0.5) PED.camYaw += wrapYaw(PED.yaw - PED.camYaw) * clamp(dt * 1.6, 0, 1);
  const yaw = PED.camYaw + CAM.orbitYaw, pitch = clamp(PED.camPitch + CAM.orbitPitch, -0.3, 1.2);
  const dist = 8.5 + clamp(PED.speed - PED_WALK, 0, 6) * 0.25;
  const want = new THREE.Vector3(
    px - Math.sin(yaw) * Math.cos(pitch) * dist,
    py + 3.2 + Math.sin(pitch) * dist,
    pz - Math.cos(yaw) * Math.cos(pitch) * dist);
  want.y = Math.max(want.y, terrainH(want.x, want.z) + 1.2);
  /* Camera collision: a ray from the head toward where the camera wants to
     be. Anything solid in between (a wall, the car, a lamp post) pulls the
     camera in front of it, so it never ends up inside a building. */
  if (PHYS.ok) {
    const hx = px, hy = py + 2.9, hz = pz;
    const dx = want.x - hx, dy = want.y - hy, dz = want.z - hz, L = Math.hypot(dx, dy, dz) || 1;
    const ray = new RAPIER.Ray({ x: hx, y: hy, z: hz }, { x: dx / L, y: dy / L, z: dz / L });
    const hit = PHYS.world.castRay(ray, L, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, undefined, PED.col, PED.body);
    if (hit) {
      const t = Math.max(1.2, hit.timeOfImpact - 0.5);
      want.set(hx + dx / L * t, hy + dy / L * t, hz + dz / L * t);
      camera.position.copy(want);                 // snap in: easing through a wall shows the inside
    }
  }
  camera.position.lerp(want, clamp(dt * 9, 0, 1));
  CAM.look.lerp(new THREE.Vector3(px, py + 2.9, pz), clamp(dt * 12, 0, 1));
  camera.lookAt(CAM.look);
  camera.fov = lerp(camera.fov, 58, clamp(dt * 3, 0, 1));
  camera.updateProjectionMatrix();
  // a drag-orbit folds into the walking camera when released, so it stays put
  if (!CAM.dragging && (CAM.orbitYaw || CAM.orbitPitch)) {
    PED.camYaw += CAM.orbitYaw; PED.camPitch = clamp(PED.camPitch + CAM.orbitPitch, -0.3, 1.2);
    CAM.orbitYaw = 0; CAM.orbitPitch = 0;
  }
}

/* Draw the courier at the interpolated physics pose. */
function syncCourier(dt) {
  if (!PED.obj) return;
  PED.obj.visible = PED.active;
  if (!PED.active) return;
  const a = VIEW.alpha === undefined ? 1 : VIEW.alpha;
  PED.obj.position.set(lerp(PED.prev.x, PED.x, a), lerp(PED.prev.y, PED.y, a), lerp(PED.prev.z, PED.z, a));
  PED.obj.rotation.y = PED.prev.yaw + wrapYaw(PED.yaw - PED.prev.yaw) * a;
  animateCourier(dt);
}

/* Where the player is: the courier on foot, the car otherwise. */
function playerPos() { return PED.active ? PED : V; }
