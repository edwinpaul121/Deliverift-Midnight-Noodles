/* ============================================================
   Rapier physics: the ground, the city, and the car.

   The car is one dynamic rigid body carried by Rapier's raycast vehicle
   controller: each wheel is a ray, a spring and a tyre, so the body pitches,
   rolls, squats and lands for real, and hits the world as a solid object.

   Everything else in the game reads the car through V (position, yaw,
   velocities, revs, slip), so this file writes V back after every step and
   the HUD, camera, drift scoring and jobs need no changes. The engine and
   gearbox are shared with the fallback model through updateEngine().

   If Rapier is not available (WebAssembly blocked, or the headless tests),
   PHYS.ok stays false and stepPhysics() runs the original hand-written model.
   ============================================================ */
const PHYS = {
  ok: false, world: null, events: null,
  body: null, vc: null, chassis: null, carSpec: null,
  ground: [], groundHandles: new Set(), statics: [], byHandle: new Map(), hit: null,
  cells: new Map(), live: new Set(), cellKey: null,
  wheels: [],                      // { idx, front, side, rest, conn }
  qPrev: null, qNow: null,
  last: { x: NaN, z: NaN, yaw: NaN },
  vPrev: { x: 0, y: 0, z: 0 }, crashT: 0, idleHold: 0, pedal: 0
};

function physicsAvailable() {
  return typeof RAPIER !== 'undefined' && !!RAPIER && typeof RAPIER.World === 'function';
}

/* ---------- world ---------- */
function initPhysicsWorld() {
  if (!physicsAvailable()) return false;
  PHYS.world = new RAPIER.World({ x: 0, y: -TUNE.car.gravity, z: 0 });
  PHYS.world.timestep = 1 / 120;
  PHYS.events = new RAPIER.EventQueue(true);
  PHYS.qPrev = { x: 0, y: 0, z: 0, w: 1 };
  PHYS.qNow = { x: 0, y: 0, z: 0, w: 1 };
  buildGroundColliders();
  buildStaticColliders();
  buildBoundaryWalls();
  PHYS.ok = true;
  return true;
}

/* Ground: the terrain function sampled into heightfields, 256 m on a side.
   Open ground and the city plate are flat enough for a 4 m grid; chunks that
   touch the mountain get 2 m so the switchbacks keep their shape. Neighbouring
   chunks sample the same edge points, so there is no seam to catch a wheel.
   A heightfield is one height per point, which matches terrainH(): the old
   model drove on exactly this surface. */
const HF_SIZE = 256;
function buildGroundColliders() {
  const W = PHYS.world;
  PHYS.ground.forEach(c => W.removeCollider(c, false));
  PHYS.ground = [];
  PHYS.groundHandles.clear();
  const pad = 24;
  const mx0 = MTN.x - MTN.r - pad, mx1 = MTN.x + MTN.r + pad;
  const mz0 = MTN.z - MTN.r - pad, mz1 = MTN.z + MTN.r + pad;
  for (let x0 = -BOUND_X - 16; x0 < BOUND_X + 16; x0 += HF_SIZE) {
    for (let z0 = -BOUND_Z - 16; z0 < BOUND_Z + 16; z0 += HF_SIZE) {
      const x1 = x0 + HF_SIZE, z1 = z0 + HF_SIZE;
      const fine = x1 > mx0 && x0 < mx1 && z1 > mz0 && z0 < mz1;
      const n = fine ? 128 : 64;              // cells per side
      const stepM = HF_SIZE / n;
      const h = new Float32Array((n + 1) * (n + 1));
      // rows run along z, columns along x; stored column by column
      for (let j = 0; j <= n; j++) {
        const x = x0 + j * stepM;
        for (let i = 0; i <= n; i++) h[i + j * (n + 1)] = terrainH(x, z0 + i * stepM);
      }
      const desc = RAPIER.ColliderDesc.heightfield(n, n, h, { x: HF_SIZE, y: 1, z: HF_SIZE })
        .setTranslation(x0 + HF_SIZE / 2, 0, z0 + HF_SIZE / 2)
        .setFriction(1);
      const col = W.createCollider(desc);
      PHYS.ground.push(col);
      PHYS.groundHandles.add(col.handle);
    }
  }
}

/* Buildings, rails, posts and trees, from the same collider list the old
   model used. Buildings use their true rotated footprint. Trees, bushes and
   lamp posts are sensors: they scrub speed and lamp posts fall over, but
   nothing small enough to drive through ever stops the car dead. */
function buildStaticColliders() {
  const W = PHYS.world;
  PHYS.statics.forEach(c => { if (W.getCollider(c.handle)) W.removeCollider(c, false); });
  PHYS.statics = [];
  PHYS.byHandle.clear();
  PHYS.cells.clear();
  for (const c of colliders) {
    if (c.broken) continue;
    const base = c.y0 !== undefined ? c.y0 : Math.min(0, terrainH(c.x, c.z)) - 1;
    const top = c.h !== undefined ? Math.max(c.h, base + 0.6) : base + 30;
    const hh = (top - base) / 2;
    let desc;
    if (c.bw !== undefined) {
      desc = RAPIER.ColliderDesc.cuboid(c.bw, hh, c.bd).setRotation(carYawQuat(c.rot || 0));
    } else {
      desc = RAPIER.ColliderDesc.cuboid(c.hw, hh, c.hd);
    }
    desc.setTranslation(c.x, base + hh, c.z).setFriction(0.35).setRestitution(0.05);
    if (c.soft) desc.setSensor(true);
    if (c.soft || c.rail) desc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    const col = W.createCollider(desc);
    col.setEnabled(false);                  // streamed in near the car
    c.phys = col;
    PHYS.statics.push(col);
    PHYS.byHandle.set(col.handle, c);
    const k = streamKey(Math.floor(c.x / STREAM_CELL), Math.floor(c.z / STREAM_CELL));
    let cell = PHYS.cells.get(k);
    if (!cell) PHYS.cells.set(k, cell = []);
    cell.push(col);
  }
  PHYS.live.clear(); PHYS.cellKey = null;
  physStream(true);
}

/* Collider streaming. The map has over ten thousand trees, posts and
   buildings; Rapier pays for every one of them on every step, mostly for the
   thousands of sensor trees testing themselves against the ground. Only the
   cells around the car are switched on: a 5 x 5 block of 64 m cells, so there
   is always at least 128 m of solid world ahead. Switching happens only when
   the car crosses into a new cell. */
const STREAM_CELL = 64, STREAM_R = 2;
function streamKey(cx, cz) { return cx * 4096 + cz; }
function physStream(force) {
  if (!PHYS.world) return;
  // around whoever the player is: the courier on foot, the car otherwise
  const me = typeof PED !== 'undefined' && PED.active ? PED : V;
  const cx = Math.floor(me.x / STREAM_CELL), cz = Math.floor(me.z / STREAM_CELL);
  const key = streamKey(cx, cz);
  if (!force && key === PHYS.cellKey) return;
  PHYS.cellKey = key;
  const want = new Set();
  for (let i = -STREAM_R; i <= STREAM_R; i++) for (let j = -STREAM_R; j <= STREAM_R; j++) {
    const k = streamKey(cx + i, cz + j);
    if (PHYS.cells.has(k)) want.add(k);
  }
  PHYS.live.forEach(k => { if (!want.has(k)) PHYS.cells.get(k).forEach(c => { if (!c.__retired) c.setEnabled(false); }); });
  want.forEach(k => { if (!PHYS.live.has(k)) PHYS.cells.get(k).forEach(c => { if (!c.__retired) c.setEnabled(true); }); });
  PHYS.live = want;
}

function buildBoundaryWalls() {
  const W = PHYS.world, t = 4, h = 400;
  [[0, -BOUND_Z - t, BOUND_X + 40, t], [0, BOUND_Z + t, BOUND_X + 40, t],
   [-BOUND_X - t, 0, t, BOUND_Z + 40], [BOUND_X + t, 0, t, BOUND_Z + 40]].forEach(([x, z, hx, hz]) => {
    W.createCollider(RAPIER.ColliderDesc.cuboid(hx, h, hz).setTranslation(x, h - 50, z).setFriction(0.2));
  });
}

/* A rail or post that gave way: its collider goes with it. */
function physRetire(c) {
  if (!PHYS.ok || !c || !c.phys) return;
  c.phys.__retired = true;               // streaming must never re-enable it
  if (PHYS.world.getCollider(c.phys.handle)) PHYS.world.removeCollider(c.phys, false);
  PHYS.byHandle.delete(c.phys.handle);
  c.phys = null;
}

/* The mountain editor reshapes the ground; the colliders follow. */
function physRebuildWorld() {
  if (!PHYS.ok) return;
  buildGroundColliders();
  buildStaticColliders();
}

/* ---------- handling ----------
   Two setups, picked in the garage (G). Realistic is plain tyre physics at
   about 1 g of grip: the car slides only when you make it. Drift lowers the
   rear grip, adds steering lock and turns on the drift controller, so a slide
   started with the handbrake or a flick can be held on the throttle and
   steered. Each preset only writes these fields; the tuning panel (T) can
   still change anything afterwards. */
const HANDLING = {
  // plain tyre physics at about 1 g; the assists only stop a spin
  grip: {
    car: { gripFront: 1.25, gripRear: 1.35, handGrip: 0.55, handSide: 0.3, slideHold: 0.55, slideGrip: 1, driftMomentum: 0,
      spinLoss: 0.35, yawCap: 1, looseness: 0, counterLock: 0.6, slideCarry: 2.2, yawAssist: 2.4, spinCatch: 2.6,
      driftAssist: 0, driftKick: 0, driftEnter: 0.26 },
    steer: { lockLow: 0.46, lockHigh: 0.24 }
  },
  /* traction control off on a damp road: the rear is a little looser than
     the front, a spinning rear loses its sideways grip, a sliding one grips
     a bit less than a rolling one, and opposite lock goes as far as the slide
     needs. A flick, a lift or the throttle starts a slide without the
     handbrake; lifting and straightening brings it back over about a second.
     The drift controller is light and only helps while on the power. */
  drift: {
    car: { gripFront: 1.0, gripRear: 0.65, handGrip: 0.45, handSide: 0.25, slideHold: 0.85, slideGrip: 0.82, driftMomentum: 0.85,
      spinLoss: 0.95, yawCap: 0.4, looseness: 0.5, counterLock: 0.95, slideCarry: 0.8, yawAssist: 1.6, spinCatch: 2.6,
      driftAssist: 0.35, driftKick: 4, driftEnter: 0.2 },
    steer: { lockLow: 0.7, lockHigh: 0.4 }
  }
};
const HANDLING_KEY = 'midnight-noodles-handling';
function applyHandling(mode, save) {
  const h = HANDLING[mode] || HANDLING.grip;
  S.handling = HANDLING[mode] ? mode : 'grip';
  Object.assign(TUNE.car, h.car);
  Object.assign(TUNE.steer, h.steer);
  if (save) { try { localStorage.setItem(HANDLING_KEY, S.handling); } catch (e) { } }
}
function savedHandling() {
  try { return localStorage.getItem(HANDLING_KEY) || 'grip'; } catch (e) { return 'grip'; }
}

/* ---------- the car ---------- */
function carYawQuat(yaw) {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}

/* Build (or rebuild, when the car or its size changes) the chassis and its
   four raycast wheels. The body's origin is the model's origin: the ground
   point between the wheels, with the car at rest on its springs. */
function physBuildCar() {
  if (!PHYS.ok) return;
  const W = PHYS.world, C = TUNE.car;
  let lin = { x: 0, y: 0, z: 0 }, ang = { x: 0, y: 0, z: 0 };
  let pos = { x: V.x, y: terrainH(V.x, V.z) + 0.2, z: V.z }, rot = carYawQuat(V.yaw);
  if (PHYS.body) {
    lin = PHYS.body.linvel(); ang = PHYS.body.angvel();
    pos = PHYS.body.translation(); rot = PHYS.body.rotation();
    W.removeVehicleController(PHYS.vc);
    W.removeRigidBody(PHYS.body);
  }
  const s = spec.shape;
  const wr = s.wr;
  const sag = C.gravity / (4 * C.suspStiff);          // Rapier scales the spring by mass
  const connY = wr + C.suspRest - sag;

  const body = W.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(pos.x, pos.y, pos.z)
    .setRotation(rot)
    .setLinvel(lin.x, lin.y, lin.z)
    .setAngvel(ang)
    .setLinearDamping(0.02)
    .setAngularDamping(0.35)
    .setCcdEnabled(true)
    .setCanSleep(false));

  // A rounded box for the body, sitting clear of the road so only the wheels
  // touch it. Mass and inertia are set by hand: a low centre of mass keeps it
  // on its wheels, and extra roll inertia stops it tipping on a kerb.
  const hx = s.wid * 0.46, hz = s.len * 0.47;
  const hy = Math.max(0.35, (s.hgt + (s.cabH || 0) * 0.6) * 0.5);
  const yC = wr * 0.8 + hy;
  const m = spec.mass;
  const L = s.len, Wd = s.wid, Hh = hy * 2;
  const desc = RAPIER.ColliderDesc.roundCuboid(hx - 0.12, hy - 0.12, hz - 0.12, 0.12)
    .setTranslation(0, yC, 0)
    .setFriction(0.3).setRestitution(0.05)
    .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
    // the centre of mass is given in the collider's own frame, and the
    // collider sits yC above the body origin (the ground): subtract it, or the
    // mass ends up at roof height and every launch lifts the front tyres
    .setMassProperties(m, { x: 0, y: wr * C.comHeight - yC, z: 0 },
      { x: m / 12 * (Hh * Hh + L * L), y: m / 12 * (Wd * Wd + L * L) * 0.9, z: m / 12 * (Wd * Wd + Hh * Hh) * 1.8 },
      { x: 0, y: 0, z: 0, w: 1 });
  const chassis = W.createCollider(desc, body);

  const vc = W.createVehicleController(body);
  vc.indexUpAxis = 1;
  vc.setIndexForwardAxis = 2;
  PHYS.wheels = [];
  [[1, 1], [1, -1], [-1, 1], [-1, -1]].forEach(([fb, side], idx) => {
    const conn = { x: side * s.track / 2, y: connY, z: fb * s.wb / 2 };
    vc.addWheel(conn, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, C.suspRest, wr);
    vc.setWheelSuspensionStiffness(idx, C.suspStiff);
    vc.setWheelSuspensionCompression(idx, C.suspComp);
    vc.setWheelSuspensionRelaxation(idx, C.suspRelax);
    vc.setWheelMaxSuspensionTravel(idx, C.suspTravel);
    vc.setWheelMaxSuspensionForce(idx, m * C.gravity * 4);
    vc.setWheelSideFrictionStiffness(idx, C.sideStiff);
    PHYS.wheels.push({ idx, front: fb > 0, side, conn, rest: C.suspRest });
  });

  PHYS.body = body; PHYS.vc = vc; PHYS.chassis = chassis; PHYS.carKey = physCarKey();
  PHYS.connY = connY; PHYS.sag = sag;
  setQ(PHYS.qNow, rot); setQ(PHYS.qPrev, rot);
  PHYS.last.x = V.x; PHYS.last.z = V.z; PHYS.last.yaw = V.yaw;
}

/* What the chassis was built from: a new car, the size slider or a spring
   setting all mean rebuilding it (the pose and speed carry over). */
function physCarKey() {
  const s = spec.shape, C = TUNE.car;
  return [spec.id, s.len, s.wid, s.wb, s.track, s.wr, spec.mass,
    C.suspStiff, C.suspRest, C.suspTravel, C.suspComp, C.suspRelax, C.comHeight].join('|');
}

/* Something outside the physics moved the car (recover, start of shift,
   a dev teleport): put the body there, level and at rest. */
function physTeleport(x, z, yaw) {
  const b = PHYS.body;
  V.x = x; V.z = z;
  physStream(true);
  const y = terrainH(x, z) + 0.25;
  b.setTranslation({ x, y, z }, true);
  b.setRotation(carYawQuat(yaw), true);
  b.setLinvel({ x: 0, y: 0, z: 0 }, true);
  b.setAngvel({ x: 0, y: 0, z: 0 }, true);
  setQ(PHYS.qNow, carYawQuat(yaw)); setQ(PHYS.qPrev, PHYS.qNow);
  PHYS.pedal = 0;
}

function setQ(dst, q) { dst.x = q.x; dst.y = q.y; dst.z = q.z; dst.w = q.w; return dst; }
/* Rotate a vector by a unit quaternion (v' = q v q*), without three.js. */
function qRotate(q, x, y, z) {
  const ix = q.w * x + q.y * z - q.z * y, iy = q.w * y + q.z * x - q.x * z;
  const iz = q.w * z + q.x * y - q.y * x, iw = -q.x * x - q.y * y - q.z * z;
  return {
    x: ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y,
    y: iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z,
    z: iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x
  };
}
let _lastVLong = 0, _lastVLat = 0;

function stepPhysicsRapier(dt) {
  const C = TUNE.car;
  if (!PHYS.vc || PHYS.carKey !== physCarKey()) physBuildCar();
  // anything that wrote V directly since our last step is a teleport
  if (Math.abs(V.x - PHYS.last.x) > 0.01 || Math.abs(V.z - PHYS.last.z) > 0.01 ||
      Math.abs(wrapYaw(V.yaw - PHYS.last.yaw)) > 0.001) physTeleport(V.x, V.z, V.yaw);
  if (PHYS.world.gravity.y !== -C.gravity) PHYS.world.gravity = { x: 0, y: -C.gravity, z: 0 };

  const b = PHYS.body, vc = PHYS.vc;
  const _upv = qRotate(b.rotation(), 0, 1, 0);
  const lv = b.linvel();
  const fx = Math.sin(V.yaw), fz = Math.cos(V.yaw);
  V.vLong = lv.x * fx + lv.z * fz;
  V.vLat = lv.x * fz - lv.z * fx;
  const speed = Math.hypot(lv.x, lv.z);

  /* GTA-style automatic reverse: hold brake at a standstill and the box drops
     into reverse; touch the throttle and it goes back to first. The pedals
     swap while reversing, so S drives backwards and W brakes. */
  const pedals = { thr: input.thr, brk: input.brk };
  if (autoBox) {
    if (V.gear > 0 && input.brk > 0.1 && input.thr < 0.05 && V.vLong < 0.8) V.gear = -1;
    else if (V.gear < 0 && input.thr > 0.1 && V.vLong > -0.8) V.gear = 1;
    if (V.gear < 0) { input.thr = pedals.brk; input.brk = pedals.thr; }
  }
  /* Throttle travel. A key is on or off; a pedal is not. The throttle opens
     over pedalRise seconds and closes over pedalFall, so a tap on W gives
     part throttle. That is what lets a drift be balanced on a keyboard: full
     power and none at all are both wrong mid-slide. */
  const want = input.thr;
  const rateT = want > PHYS.pedal ? 1 / Math.max(C.pedalRise, 0.001) : 1 / Math.max(C.pedalFall, 0.001);
  PHYS.pedal += clamp(want - PHYS.pedal, -rateT * dt, rateT * dt);
  input.thr = PHYS.pedal;

  // steering: same lock-versus-speed curve and rates as before
  const s0 = spec.shape0 || spec.shape;
  const lockMax = TUNE.steer.lockLow * (s0.angle || 1);
  const lock = lerp(lockMax, TUNE.steer.lockHigh, clamp(speed / TUNE.steer.lockFade, 0, 1));
  const cmd = input.left - input.right;
  const rate = (Math.sign(cmd) !== Math.sign(V.steerCmd) && cmd !== 0) ? TUNE.steer.counterRate : TUNE.steer.rate;
  V.steerCmd = lerp(V.steerCmd, cmd, clamp(dt * rate, 0, 1));
  /* Opposite lock. Lock is cut back at speed for stability, but a slide is
     caught by steering into it, and a driver winds on as much as the slide
     needs (a real car's wheels also self-align toward the direction of
     travel). Steering into a slide may use up to the slide angle plus a
     margin, capped at counterLock. */
  let lockEff = lock;
  // counter-steer: in a slide to the left the car moves to its own right
  // (vLat < 0) and the correction is steering right, so the signs MATCH
  if (speed > 4 && V.steerCmd !== 0 && Math.sign(V.steerCmd) === Math.sign(V.vLat)) {
    const slideAng = Math.abs(Math.atan2(V.vLat, Math.max(Math.abs(V.vLong), 0.5)));
    lockEff = Math.max(lock, Math.min(slideAng + 0.12, C.counterLock));
  }
  V.steer = V.steerCmd * lockEff;

  const surf = surfaceAt(V.x, V.z);
  V.surface = surf;
  const loose = surf === SURF.road ? 1 : Math.min(spec.offroad || 1, 1 / Math.max(surf.grip, 0.01));
  const tyreUp = 1 + 0.035 * upgradeLevel(spec.id, 'tyres');
  const mu = spec.grip * tyreUp * surf.grip * loose * TUNE.surface.road;

  /* Driven-wheel speed for the revs: the car's real travel speed (not just
     the part along the nose, which collapses when sideways) plus the
     wheelspin, as a share of it. Gripping in a straight line this is just
     the road speed; in a powered drift the rears run well ahead of it. */
  {
    const road = Math.max(Math.abs(V.vLong), speed * 0.92);
    const spinV = clamp(V.wheelSpin, 0, 1.4) * C.spinRevs * Math.max(road, 6);
    // Wheelspin alone stops just short of the limiter, where the engine still
    // makes its power; only real road speed reaches the cut (time to shift).
    const gearNow = V.gear === 0 ? 1 : Math.abs(V.gear);
    const spinCap = Math.max(road, rpmToSpeed(spec.redline * 0.985, gearNow));
    /* Throttle pinned in a slide: the rears spin up toward the limiter in
       this gear, if the engine has the torque to do it against the sliding
       grip (last step's figures). A strong car in second does; a small
       engine in fourth cannot, and its revs stay with the road. */
    let wv = road + spinV;
    const slipNow = speed > 3 ? Math.abs(Math.atan2(V.vLat, Math.max(Math.abs(V.vLong), 0.5))) : 0;
    const slideK = smooth(clamp((slipNow - TUNE.drift.slideSlip) / 0.2, 0, 1));
    // needs real torque against the sliding grip, on a steep curve: second
    // gear spins them up to the limiter, a tall gear stays nearer road speed
    const torqueK = Math.pow(clamp((V.rearDrive || 0) / Math.max(1, (V.rearSlideGrip || 1) * 0.8), 0, 1), 2);
    if (V.gear > 0) wv = lerp(wv, Math.max(wv, rpmToSpeed(spec.redline * 0.97, gearNow)), slideK * clamp(input.thr, 0, 1) * torqueK);
    V.wheelV = (V.vLong < -0.5 ? -1 : 1) * Math.min(wv, spinCap);
  }
  const eng = updateEngine(dt);
  let thrust = eng.drive * C.engineScale;
  // engine braking off the throttle
  if (eng.engaged && input.thr < 0.05 && V.gear !== 0) {
    thrust -= Math.sign(V.vLong) * spec.peakTq * 0.009 * Math.abs(gearRatio(V.gear)) * spec.final / wheelRadius();
  }
  input.thr = pedals.thr; input.brk = pedals.brk;

  const hand = input.hand && !eng.launching;
  const awd = spec.drive === 'awd';
  const frontShare = awd ? 0.55 : 0, rearShare = awd ? 0.45 : 1;

  // slip angle before this step, for the drift assists below
  const slipA = speed > 3 ? Math.atan2(V.vLat, Math.max(Math.abs(V.vLong), 0.5)) : 0;
  const sliding = Math.abs(slipA) > TUNE.drift.slideSlip && V.vLong > 4;

  /* Brakes. Rapier takes brake as an impulse per step, so a force is scaled
     by dt. The pedal that opposes travel brakes; at a standstill with nothing
     pressed the brakes hold the car on a hill. */
  const reversing = V.gear < 0;
  const brakePedal = reversing && autoBox ? pedals.thr : input.brk;
  const brakeF = brakePedal * spec.mass * TUNE.power.brakeForce * C.brakeScale * (eng.burnout ? 0.45 : 1) / 4;
  const idleHold = Math.abs(V.vLong) < 0.6 && input.thr < 0.05 && brakePedal < 0.05;

  for (const w of PHYS.wheels) {
    const i = w.idx;
    // positive steer = left (A), the same sense as the game's yaw
    vc.setWheelSteering(i, w.front ? V.steer : 0);
    const share = w.front ? frontShare : rearShare;
    vc.setWheelEngineForce(i, thrust * share / 2);
    let brake = brakeF * (w.front ? 1.2 : 0.8);
    if (hand && !w.front) brake += spec.mass * 3.2 * C.brakeScale;
    if (eng.burnout && !w.front) brake = 0;
    if (idleHold) brake = spec.mass * 2;
    vc.setWheelBrake(i, brake * dt);
    let grip = (w.front ? C.gripFront : C.gripRear) * mu;
    let side = C.sideStiff;
    if (!w.front) {
      // a locked wheel slides the same whatever tyre is fitted: only the surface counts
      if (hand) { grip = C.handGrip * surf.grip; side = C.handSide; }
      else if (sliding) {
        // a sliding tyre grips less than a rolling one (kinetic friction):
        // once the tail is out it stays out until you bring it back
        const k = clamp((Math.abs(slipA) - TUNE.drift.slideSlip) / 0.25, 0, 1);
        side = lerp(C.sideStiff, C.slideHold, k);
        grip *= lerp(1, C.slideGrip, k);
      }
      // traction control off: a spinning rear has little sideways grip left,
      // so throttle alone can step the tail out (spinLoss 0 = always planted)
      if (V.wheelSpin > 0.05) side *= 1 - clamp(V.wheelSpin * C.spinLoss, 0, 0.85);
      // one budget of grip: the share now driving the car forward is not
      // also available to scrub sideways
      if (V.driftAlong) side *= Math.max(0.25, Math.sqrt(1 - V.driftAlong * V.driftAlong));
    }
    vc.setWheelFrictionSlip(i, grip);
    vc.setWheelSideFrictionStiffness(i, side);
  }

  vc.updateVehicle(dt, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);

  let contacts = 0, rearLoad = 0, rearLat = 0;
  for (const w of PHYS.wheels) {
    if (vc.wheelIsInContact(w.idx)) contacts++;
    if (!w.front) {
      rearLoad += vc.wheelSuspensionForce(w.idx) || 0;
      rearLat += Math.abs(vc.wheelSideImpulse(w.idx) || 0) / dt;
    }
  }
  V.airborne = contacts === 0;

  /* Wheelspin, from the friction circle: a tyre has one budget of grip for
     driving and cornering together. Mid-corner most of it is already spent
     sideways, so a little throttle spins the rears; that is how a drift is
     held on the power. Read by spinLoss above, the smoke, skid marks and
     the drift meter. */
  const rearCap = Math.max(1, C.gripRear * mu * rearLoad);
  const driveRoom = Math.sqrt(Math.max(0, rearCap * rearCap - rearLat * rearLat));
  const spinWant = clamp((Math.abs(thrust * rearShare) - driveRoom) / rearCap, 0, 1.4);
  V.wheelSpin = lerp(V.wheelSpin, eng.burnout ? Math.max(spinWant, 0.6 + input.thr * 0.6) : spinWant, clamp(dt * 8, 0, 1));

  /* Drive from spinning rears. A sliding tyre has one budget of grip, and
     it pushes along the direction its contact patch slips over the road: the
     wheel surface running ahead of the ground (spin) against the rear axle
     sliding sideways. The more the rears spin, the more of that budget
     drives the car forward, which is what carries a powered drift and lets
     drifts be linked. The raycast tyre does not do this on its own, so it is
     added here: never more than the engine is delivering to the rears, and
     never more than the sliding grip allows (so it gives less on dirt). */
  V.rearDrive = Math.max(0, thrust * rearShare);
  V.rearSlideGrip = C.gripRear * mu * C.slideGrip * rearLoad;
  V.driftAlong = 0;
  if (!V.airborne && thrust > 0 && V.gear > 0 && Math.abs(V.wheelV) > V.vLong + 0.5 && C.driftDrive > 0) {
    const latRear = Math.abs(V.vLat - V.yawRate * spec.shape.wb / 2);
    const longSlip = Math.max(0, Math.abs(V.wheelV) - V.vLong);
    const slideGrip = V.rearSlideGrip;
    const along = longSlip / Math.hypot(longSlip, latRear + 0.5);
    V.driftAlong = clamp(along * C.driftDrive, 0, 0.95);
    const want = Math.min(thrust * rearShare, slideGrip * along) * C.driftDrive;
    let given = 0;
    for (const w of PHYS.wheels) if (!w.front) given += Math.max(0, vc.wheelForwardImpulse(w.idx) || 0) / dt;
    const extra = Math.max(0, want - given);
    if (extra > 0) {
      const fwdW = qRotate(b.rotation(), 0, 0, 1);
      b.applyImpulse({ x: fwdW.x * extra * dt, y: 0, z: fwdW.z * extra * dt }, true);
    }
    V.driftPush = extra;
  } else V.driftPush = 0;

  /* Arcade assists, applied to the body before the world steps. */
  const lin = b.linvel(), av = b.angvel();
  let nvx = lin.x, nvz = lin.z, yawRate = av.y;
  if (!V.airborne) {
    // downforce: more grip as speed builds
    const dfImp = spec.mass * C.gravity * C.downforce * V.vLong * V.vLong / 1000 * dt;
    b.applyImpulse({ x: -_upv.x * dfImp, y: -_upv.y * dfImp, z: -_upv.z * dfImp }, true);

    if (sliding && V.vLong > 0) {
      // A slide trades sideways speed for forward speed instead of scrubbing
      // it all away, so a drift carries its pace. Never adds speed overall.
      const w = smooth(clamp((Math.abs(slipA) - 0.08) / TUNE.drift.recoverBand, 0, 1));
      const onPower = 0.35 + 0.65 * clamp(PHYS.pedal, 0, 1);
      const turn = Math.min(Math.abs(slipA), C.slideCarry * w * onPower * dt) * Math.sign(slipA);
      const c = Math.cos(turn), sn = Math.sin(turn);
      const vL = V.vLong * c + V.vLat * sn, vT = V.vLat * c - V.vLong * sn;
      nvx = vL * fx + vT * fz; nvz = vL * fz - vT * fx;
      // counter-steer steadies the rotation; past the catch angle it is reined in
      const counter = Math.abs(V.steerCmd) > 0.15 && Math.sign(V.steerCmd) === Math.sign(V.vLat);   // same signs: see opposite lock above
      if (counter) yawRate *= 1 - clamp(C.yawAssist * dt, 0, 0.5);
      if (Math.abs(slipA) > TUNE.drift.catchAngle) {
        const over = clamp((Math.abs(slipA) - TUNE.drift.catchAngle) / 0.5, 0, 1);
        yawRate -= Math.sign(yawRate) * over * C.spinCatch * dt;
      }
    }
    /* Drift controller: the Drift handling setting (driftAssist > 0).
       Raycast tyres alone grip back up the moment the car is sideways, so a
       slide cannot be held. Once past the entry angle, the throttle holds
       the angle and the steering sets where the slide goes: more lock turns
       the line tighter, centred runs it on, opposite lock unwinds it. It
       blends with the tyres by driftAssist, so 0 is pure physics. */
    /* A loose rear under power: with the tyres spinning, the tail wanders a
       little and wants small corrections, the way a car with traction
       control off does on a wet road. Smooth and deterministic (two slow
       sines), and zero whenever the rears are not spinning, so a car that is
       cruising never turns on its own. */
    PHYS.t = (PHYS.t || 0) + dt;
    if (C.looseness > 0 && V.wheelSpin > 0.05 && V.vLong > 3) {
      const wander = Math.sin(PHYS.t * 2.3) + 0.6 * Math.sin(PHYS.t * 5.1 + 1.3);
      yawRate += wander * C.looseness * clamp(V.wheelSpin, 0, 1) * dt;
    }
    const A = C.driftAssist;
    // Drift setup: pulling the handbrake with the wheel turned swings the
    // tail out at once, rather than waiting on the locked rears to give up
    if (hand && C.driftKick > 0 && V.vLong > 6) yawRate += V.steerCmd * C.driftKick * dt;
    if (A > 0 && V.vLong > 6) {
      const spdC = Math.hypot(nvx, nvz);
      const slipC = Math.atan2(nvx * fz - nvz * fx, Math.abs(nvx * fx + nvz * fz));
      V.driftCool = Math.max(0, (V.driftCool || 0) - dt);
      const enter = C.driftEnter * (V.driftCool > 0 ? 1.8 : 1);
      const on = V.driftOn ? Math.abs(slipC) > C.driftEnter * 0.45 : Math.abs(slipC) > enter;
      if (on && !V.driftOn) V.driftDir = -Math.sign(slipC);    // which way the corner goes
      if (!on && V.driftOn) { yawRate *= lerp(1, 0.25, A); V.driftCool = 0.35; }   // tyres bite as it ends (none at low assist)
      V.driftOn = on;
      if (on) {
        const dir = V.driftDir || -Math.sign(slipC);
        const tIn = clamp(V.steerCmd * dir, -1, 1);            // + into the corner, - opposite lock
        const counter = Math.max(0, -tIn);
        const pathRate = dir * Math.max(0, tIn) * C.driftTurn * clamp(spdC / 20, 0.7, 1.3);
        const targetSlip = C.driftAngle * (0.55 + 0.45 * clamp(PHYS.pedal, 0, 1)) * Math.max(0, 1 - counter * 1.6);
        const slipMag = -slipC * dir;
        const bodyTarget = pathRate + dir * C.driftHold * (1 + counter * 1.6) * (targetSlip - slipMag);
        // it only helps while you are on the power: lift off and the tyres
        // alone decide, so the car comes back the way a real one does
        const Ap = A * smooth(clamp((PHYS.pedal - 0.2) / 0.4, 0, 1));
        yawRate = lerp(yawRate, bodyTarget, clamp(dt * 6 * Ap, 0, 1));
        // the line: last step's direction of travel plus the asked-for turn
        const aStart = Math.atan2(lv.x, lv.z), aNow = Math.atan2(nvx, nvz);
        const aNew = aNow + wrapYaw(aStart + pathRate * dt - aNow) * 0.9 * Ap * Ap;
        nvx = spdC * Math.sin(aNew); nvz = spdC * Math.cos(aNew);
      }
    } else V.driftOn = false;
    // never rotate faster than the speed can justify (the old model's cap,
    // same drift sliders): a snap of the wheel is a slide, not a spin
    if (speed > 3.5 && !hand && C.yawCap > 0) {
      const maxYaw = clamp(speed / TUNE.drift.maxYawDiv, TUNE.drift.maxYawFloor, TUNE.drift.maxYawCeil) / C.yawCap;
      yawRate = clamp(yawRate, -maxYaw, maxYaw);
    }
    // reverse is geared short
    if (V.vLong < -TUNE.power.reverseMax) {
      const k = TUNE.power.reverseMax / -V.vLong;
      nvx *= k; nvz *= k;
    }
    // aero drag (Cd over a frontal area of about track x 1.25 m) and rolling
    // resistance off-road: both bleed speed in proportion to how fast you go
    const sp2 = Math.hypot(nvx, nvz);
    const drag = 0.5 * 1.2 * TUNE.power.dragCd * s0.wid * 1.25 * sp2 / spec.mass * dt;
    const roll = (1 - surf.roll) / (spec.offroad || 1) * TUNE.power.rollResist * dt;
    const keep = Math.max(0, 1 - drag - roll);
    nvx *= keep; nvz *= keep;
  } else {
    // in the air: settle pitch and roll so it lands on its wheels
    const d = clamp(C.airDamp * dt, 0, 0.5);
    b.setAngvel({ x: av.x * (1 - d), y: av.y, z: av.z * (1 - d) }, true);
  }
  if (!V.airborne) {
    b.setLinvel({ x: nvx, y: lin.y, z: nvz }, true);
    b.setAngvel({ x: av.x, y: yawRate, z: av.z }, true);
  }

  PHYS.vPrev.x = nvx; PHYS.vPrev.y = lin.y; PHYS.vPrev.z = nvz;
  physStream(false);
  // speed at the top of the step, before the tyres acted: the slide's scrub
  // happens inside updateVehicle, so that is the loss to measure
  const speedBefore = speed;
  PHYS.world.step(PHYS.events);
  handlePhysicsEvents();
  trackImpact(dt);

  /* Drift momentum (Drift handling). Holding a car sideways scrubs off more
     speed than a modest engine can put back, so on pure physics a drift
     bleeds away and cannot be linked into the next. This gives back part of
     what the slide scrubbed this step, only while sideways, on the throttle
     and in a forward gear; never past the top speed of the gear you are in,
     and never during a collision (a wall still stops you). Off in Realistic. */
  if (C.driftMomentum > 0 && !V.airborne && sliding && V.gear > 0 && PHYS.pedal > 0.3 && !PHYS.hit) {
    const v = b.linvel(), s1 = Math.hypot(v.x, v.z), lost = speedBefore - s1;
    if (lost > 0 && s1 > 1) {
      const gearTop = rpmToSpeed(spec.redline, V.gear);
      const target = Math.min(s1 + lost * C.driftMomentum * clamp(PHYS.pedal, 0, 1), Math.max(s1, gearTop));
      const k = target / s1;
      b.setLinvel({ x: v.x * k, y: v.y, z: v.z * k }, true);
    }
  }

  // ---- write the result back into V for everything else ----
  const p = b.translation(), q = b.rotation(), v = b.linvel(), w = b.angvel();
  setQ(PHYS.qPrev, PHYS.qNow);
  setQ(PHYS.qNow, q);
  const _fwd = qRotate(q, 0, 0, 1);
  V.x = p.x; V.y = p.y; V.z = p.z;
  V.yaw = Math.atan2(_fwd.x, _fwd.z);
  V.vx = v.x; V.vz = v.z; V.vy = v.y;
  V.yawRate = w.y;
  const fx2 = Math.sin(V.yaw), fz2 = Math.cos(V.yaw);
  const vLong = v.x * fx2 + v.z * fz2, vLat = v.x * fz2 - v.z * fx2;
  V.aLong = (vLong - _lastVLong) / dt; V.aLat = (vLat - _lastVLat) / dt;
  _lastVLong = vLong; _lastVLat = vLat;
  V.vLong = vLong; V.vLat = vLat;
  const sp = Math.hypot(v.x, v.z);
  V.slip = sp > 2.5 ? Math.abs(Math.atan2(vLat, Math.abs(vLong))) : 0;
  V.driftAngle = V.slip;
  V.driftCtl = sliding || !!V.driftOn;
  // front wheels drawn on opposite lock in a slide, as before
  const slipS = Math.atan2(vLat, Math.max(Math.abs(vLong), 0.5));
  const lockVis = TUNE.steer.lockLow * 1.15;
  const counterVis = clamp(slipS * TUNE.drift.visCounter, -lockVis, lockVis);
  const gate = smooth(clamp((Math.abs(slipS) - 0.1) / 0.22, 0, 1)) * (vLong > 2 ? 1 : 0);
  V.steerVis += (lerp(V.steer, counterVis, gate) - V.steerVis) * clamp(dt * TUNE.drift.visRate, 0, 1);
  PHYS.last.x = V.x; PHYS.last.z = V.z; PHYS.last.yaw = V.yaw;
}

function wrapYaw(a) { return Math.atan2(Math.sin(a), Math.cos(a)); }

/* Collisions: crashes into solid things shake the tray; soft things scrub
   speed and lamp posts fall; a rail hit hard enough gives way. */
function handlePhysicsEvents() {
  const chassisH = PHYS.chassis.handle;
  const b = PHYS.body;
  // An exception thrown inside Rapier's callback vanishes without a trace,
  // and whatever the handler was halfway through (a rail breaking) silently
  // does not happen. Catch it and say so.
  PHYS.events.drainCollisionEvents((h1, h2, started) => {
    try { onCollision(h1, h2, started); }
    catch (e) { console.error('[noodles] collision handler failed', e); }
  });
  function onCollision(h1, h2, started) {
    if (!started) return;
    const other = h1 === chassisH ? h2 : (h2 === chassisH ? h1 : null);
    if (other === null) return;
    const c = PHYS.byHandle.get(other);
    const vp = PHYS.vPrev;
    const spPrev = Math.hypot(vp.x, vp.z);
    if (c && c.soft) {
      const v = b.linvel();
      b.setLinvel({ x: v.x * 0.97, y: v.y, z: v.z * 0.97 }, true);
      if (c.parts && spPrev > 5) { breakProp(c); physRetire(c); }
      if (spPrev > 9 && performance.now() - lastCrash > 320) {
        lastCrash = performance.now();
        sfx.crash(0.25); onImpact(spPrev * 0.35, true);
      }
      return;
    }
    if (c && c.rail) {
      // closing speed toward the rail post
      const dx = c.x - V.x, dz = c.z - V.z, d = Math.hypot(dx, dz) || 1;
      const vn = (vp.x * dx + vp.z * dz) / d;
      if (vn > TUNE.world.railBreak) {
        breakRail(c.seg);
        c.seg.cols.forEach(physRetire);
        b.setLinvel({ x: vp.x * 0.72, y: vp.y, z: vp.z * 0.72 }, true);
        onImpact(vn * 0.6, false);
        return;
      }
    }
    // solid: start measuring the hit (see trackImpact)
    if (PHYS.groundHandles.has(other)) return;
    if (!PHYS.hit) PHYS.hit = { t: 0.25, acc: 0, done: false };
  }
}

/* A contact starts before the solver has taken the speed off, so a crash is
   judged over the quarter-second after first touch: the horizontal speed the
   world removed, step by step. Tyre forces are applied before the step and
   are not counted, so braking hard never reads as a crash. */
function trackImpact(dt) {
  const h = PHYS.hit;
  if (!h) return;
  const v = PHYS.body.linvel(), vp = PHYS.vPrev;
  h.acc += Math.hypot(vp.x - v.x, vp.z - v.z);
  h.t -= dt;
  if (!h.done && h.acc > 5 && performance.now() - lastCrash > 180) {
    h.done = true;
    lastCrash = performance.now();
    sfx.crash(clamp(h.acc / 26, 0.15, 1));
    onImpact(h.acc, false);
  }
  if (h.t <= 0) PHYS.hit = null;
}

/* Suspension travel for the drawn wheels: how far each wheel sits from where
   the model puts it at rest. Positive = wheel pushed up into the arch. */
function physWheelOffset(front, side) {
  if (!PHYS.ok || !PHYS.vc) return 0;
  const w = PHYS.wheels.find(w => w.front === front && w.side === side);
  if (!w) return 0;
  const len = PHYS.vc.wheelSuspensionLength(w.idx);
  if (len === null || len === undefined || !isFinite(len)) return 0;
  return clamp((w.rest - PHYS.sag) - len, -TUNE.car.suspTravel, TUNE.car.suspTravel);
}
