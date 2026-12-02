/* Rapier car checks. Appended to suite.js inside the same eval, so it sees
   the game's own TUNE, V, PHYS, spec and functions; it then loads the real
   Rapier engine and drives the real vehicle code on a flat test ground. */
(async () => {
  let R;
  try { R = require(path.join(root, 'node_modules/@dimforge/rapier3d-compat/rapier.cjs.js')); }
  catch (e) { console.log('--- Rapier car: SKIPPED (npm install first) ---'); return; }
  await R.init();
  global.RAPIER = R;
  if (!world) world = new Obj();           // boot() makes it in the game; run alone, make a stand-in
  console.log('--- Rapier car ---');

  // A flat road everywhere, so results do not depend on where the city put things.
  const realTerrainH = terrainH, realSurfaceAt = surfaceAt;
  terrainH = () => 0;
  surfaceAt = () => SURF.road;
  global.performance = { now: () => (global.__t = (global.__t || 0) + 1000) };
  let impacts = [];
  onImpact = (f) => { impacts.push(f); };

  function freshWorld(extra) {
    PHYS.world = new R.World({ x: 0, y: -TUNE.car.gravity, z: 0 });
    PHYS.world.timestep = 1 / 120;
    PHYS.events = new R.EventQueue(true);
    PHYS.qPrev = { x: 0, y: 0, z: 0, w: 1 }; PHYS.qNow = { x: 0, y: 0, z: 0, w: 1 };
    PHYS.ground = [PHYS.world.createCollider(R.ColliderDesc.cuboid(5000, 1, 5000).setTranslation(0, -1, 0).setFriction(1))];
    PHYS.groundHandles = new Set([PHYS.ground[0].handle]); PHYS.hit = null;
    PHYS.statics = []; PHYS.byHandle.clear();
    PHYS.body = null; PHYS.vc = null; PHYS.carKey = null;
    PHYS.cells.clear(); PHYS.live.clear(); PHYS.cellKey = null;
    PHYS.ok = true;
    (extra || []).forEach(c => {
      const hh = (c.h - (c.y0 || 0)) / 2;
      const d = R.ColliderDesc.cuboid(c.hw, hh, c.hd).setTranslation(c.x, (c.y0 || 0) + hh, c.z);
      if (c.soft) d.setSensor(true);
      if (c.soft || c.rail) d.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
      const col = PHYS.world.createCollider(d);
      c.phys = col; PHYS.byHandle.set(col.handle, c);
    });
    V.x = 0; V.z = 0; V.y = 0; V.yaw = 0; V.gear = 1; V.rpm = spec.idle; V.wheelSpin = 0; V.steerCmd = 0; V.steerVis = 0;
    PHYS.last.x = NaN;                       // forces a teleport onto the start
    impacts = [];
    lastCrash = -1e9;                        // earlier tests ran on the real clock
    for (const k in input) input[k] = typeof input[k] === 'boolean' ? false : 0;
  }
  const H = 1 / 120;
  const drive = (sec, each) => { const n = Math.round(sec / H); for (let i = 0; i < n; i++) { stepPhysics(H); if (each && each(i * H) === false) break; } };
  const kmh = () => V.vLong * 3.6;
  const up = () => qRotate(PHYS.body.rotation(), 0, 1, 0).y;       // 1 = level
  const contacts = () => PHYS.wheels.filter(w => PHYS.vc.wheelIsInContact(w.idx)).length;
  const check = (label, ok, detail) => console.log(`  ${label}: ${ok ? 'PASS' : 'FAIL'}${detail ? ' — ' + detail : ''}`);
  // drive at the size the game uses: earlier sections leave the car scale changed
  TUNE.world.carScale = TUNE_DEFAULTS.world.carScale; applyTune();
  const prevAuto = autoBox;
  autoBox = true;
  selectCar(STARTER);

  // 1. rests on its springs
  freshWorld();
  drive(2);
  check('settles on four wheels', contacts() === 4 && Math.abs(V.y) < 0.25 && up() > 0.999,
    `y ${V.y.toFixed(3)}, ${contacts()} wheels down, level ${up().toFixed(4)}`);
  check('stays put at rest', Math.hypot(V.vx, V.vz) < 0.05, `drift ${Math.hypot(V.x, V.z).toFixed(3)} m`);

  // 2. pulls away and keeps pulling
  freshWorld();
  input.thr = 1;
  let t100 = 0;
  drive(30, t => { if (!t100 && kmh() >= 100) t100 = t; });
  check('0-100 km/h in a sensible time', t100 > 2.5 && t100 < 16, t100 ? t100.toFixed(1) + ' s' : 'never reached');
  check('top speed above 140 km/h', kmh() > 140, kmh().toFixed(0) + ' km/h after 30 s');
  check('drives straight under power', Math.abs(V.x) < 3 && Math.abs(wrapYaw(V.yaw)) < 0.05,
    `${V.x.toFixed(2)} m off line, yaw ${(V.yaw * 57.3).toFixed(1)} deg`);

  // 3. brakes in a straight line
  freshWorld();
  input.thr = 1; drive(30, () => kmh() < 100);
  input.thr = 0; input.brk = 1;
  const z0 = V.z, yaw0 = V.yaw;
  let bt = 0; drive(15, t => { bt = t; return V.vLong > 0.3; });
  check('stops from 100 km/h', V.vLong < 0.5 && bt < 6, `${(V.z - z0).toFixed(1)} m in ${bt.toFixed(1)} s`);
  check('brakes without swerving', Math.abs(wrapYaw(V.yaw - yaw0)) < 0.17, `${(wrapYaw(V.yaw - yaw0) * 57.3).toFixed(1)} deg`);

  // 4. steering turns the way it should, and the car stays upright doing it
  freshWorld();
  input.thr = 1; drive(30, () => kmh() < 60);
  /* Heading is summed step by step, never read once at the end: a long turn
     wraps past 180 degrees, and -201 reads as +159. Facing +z with the camera
     behind, the driver's left is +x, so a left turn also ends up at +x. */
  const turnFor = (sec, key) => {
    input.thr = 0.4; input.left = key === 'A' ? 1 : 0; input.right = key === 'D' ? 1 : 0;
    let turned = 0, prev = V.yaw, minUp = 1;
    const x0 = V.x;
    drive(sec, () => { turned += wrapYaw(V.yaw - prev); prev = V.yaw; minUp = Math.min(minUp, up()); });
    input.left = input.right = 0;
    return { turned, dx: V.x - x0, minUp };
  };
  const tA = turnFor(1.2, 'A');
  check('A turns left', tA.turned > 0.4 && tA.dx > 1, `${(tA.turned * 57.3).toFixed(0)} deg, ${tA.dx.toFixed(1)} m toward the left`);
  check('corners without rolling over', tA.minUp > 0.9, `most tilt ${(Math.acos(Math.min(1, tA.minUp)) * 57.3).toFixed(1)} deg`);
  freshWorld();
  input.thr = 1; drive(30, () => kmh() < 60);
  const tD = turnFor(1.2, 'D');
  check('D turns right', tD.turned < -0.4 && tD.dx < -1, `${(tD.turned * 57.3).toFixed(0)} deg, ${(-tD.dx).toFixed(1)} m toward the right`);

  // 5. handbrake slide, then catch it (110 on this 2x-scale speedo is a real car's 55)
  freshWorld();
  input.thr = 1; drive(40, () => kmh() < 110);
  input.left = 1; input.hand = true; input.thr = 0.6;
  let peak = 0; drive(0.7, () => { peak = Math.max(peak, V.slip); });
  input.hand = false; input.left = 0; input.right = 1; input.thr = 0.7;
  let maxYaw = 0, caught = 0;
  drive(4, t => {
    maxYaw = Math.max(maxYaw, Math.abs(V.yawRate));
    if (V.slip < 0.12 && t > 0.3) { caught = t; input.right = 0; return false; }
  });
  check('handbrake kicks the tail out', peak > 0.3, `peak slip ${(peak * 57.3).toFixed(0)} deg`);
  check('counter-steer catches it', caught > 0 && up() > 0.95, caught ? `straight after ${caught.toFixed(1)} s` : 'never caught');
  check('no spin while catching', maxYaw < 3.2, `peak yaw rate ${maxYaw.toFixed(2)} rad/s`);

  // 6. a wall stops it, and the crash is reported
  const wall = { x: 0, z: 90, hw: 20, hd: 2, h: 10 };
  freshWorld([wall]);
  input.thr = 1;
  let minGap = 1e9;
  drive(12, () => { minGap = Math.min(minGap, (wall.z - wall.hd) - V.z); });
  check('cannot drive through a building', V.z < wall.z - wall.hd, `nose stopped ${minGap.toFixed(2)} m from the wall centre line`);
  check('a crash is reported', impacts.some(f => f > 5), impacts.length ? 'hardest ' + Math.max(...impacts).toFixed(1) : 'none');

  // 7. falls and lands on its wheels
  freshWorld();
  drive(0.1);
  PHYS.body.setTranslation({ x: 0, y: 7, z: 0 }, true);
  PHYS.body.setAngvel({ x: 0.6, y: 0, z: 0.4 }, true);
  let wasAir = false; drive(4, () => { if (V.airborne) wasAir = true; });
  check('lands on its wheels after a drop', wasAir && contacts() === 4 && up() > 0.98, `up ${up().toFixed(3)}`);

  // 8. holding S at a standstill reverses
  freshWorld();
  input.brk = 1; drive(3);
  check('holding brake at a stop reverses', V.gear === -1 && V.vLong < -2, `${(V.vLong * 3.6).toFixed(0)} km/h, gear ${V.gear}`);
  input.brk = 0; input.thr = 1; drive(2);
  check('throttle goes back to first', V.gear >= 1, 'gear ' + V.gear);

  // 9. drives through a bush, losing a little speed
  const bush = { x: 0, z: 70, hw: 0.9, hd: 0.9, h: 5, soft: true };
  freshWorld([bush]);
  input.thr = 1; drive(30, () => V.z < bush.z - 14);
  const vIn = V.vLong; input.thr = 0;
  drive(1.2);
  check('passes through soft props', V.z > bush.z + 3 && V.vLong > vIn * 0.8, `${(V.vLong / vIn * 100).toFixed(0)}% of speed kept`);

  // 10. guard rails: hold a gentle touch, give way to a hard hit
  const mkRail = z => { const seg = { cols: [], parts: [] }; const c = { x: 0, z: z || 60, hw: 3, hd: 0.4, h: 1.2, y0: 0, rail: true, seg }; seg.cols.push(c); return c; };
  let rail = mkRail();
  freshWorld([rail]);
  input.thr = 1; drive(30, () => V.z < rail.z - 26);
  input.thr = 0; input.brk = 0.9; drive(30, () => V.vLong > TUNE.world.railBreak * 0.4);
  input.brk = 0; input.thr = 0.15; drive(4);
  check('a slow touch does not break a rail', !rail.seg.broken && V.z < rail.z, `${V.z.toFixed(1)} m`);
  rail = mkRail(220);                        // far enough to arrive at a real hit speed
  freshWorld([rail]);
  input.thr = 1; drive(30, () => V.z < rail.z - 3);
  drive(1);
  check('a hard hit breaks through a rail', rail.seg.broken && V.z > rail.z, `${V.z.toFixed(1)} m, ${(V.vLong * 3.6).toFixed(0)} km/h after`);

  // 11. anything that moves V directly moves the body too
  freshWorld();
  drive(0.5);
  V.x = 40; V.z = -25; V.yaw = 1.2;
  drive(0.5);
  check('teleports follow V', Math.hypot(V.x - 40, V.z + 25) < 0.5 && Math.abs(wrapYaw(V.yaw - 1.2)) < 0.05,
    `at ${V.x.toFixed(1)}, ${V.z.toFixed(1)}`);

  // 12. the performance ladder: every car pulls, and each upgrade is no slower
  const flatOut = (c, sec, opts) => {
    spec = c; freshWorld();
    if (opts && opts.boost) { upgradesFor(c.id).nitro = 2; V.nitro = 1; input.boost = true; }
    input.thr = 1;
    let t100 = 0, top = 0, maxGear = 1;
    drive(sec, t => { if (!t100 && kmh() >= 100) t100 = t; top = Math.max(top, kmh()); maxGear = Math.max(maxGear, V.gear); });
    return { t100, top, maxGear, kmhNow: kmh(), tank: V.nitro };
  };
  const ladder = CARS.slice().sort((a, b) => a.lvl - b.lvl);
  let prevTop = 0, prevAcc = 99, ladderOk = true, allPull = true;
  console.log('  car                          0-100    top    gears');
  ladder.forEach(c => {
    const r = flatOut(c, 40);
    if (!r.t100 || r.t100 > 16 || r.top < 140) allPull = false;
    if (r.top < prevTop - 8 || (r.t100 && r.t100 > prevAcc + 0.4)) ladderOk = false;
    prevTop = Math.max(prevTop, r.top); prevAcc = r.t100 || 99;
    console.log(`  ${c.name.padEnd(26)} ${r.t100 ? r.t100.toFixed(2) + 's' : ' never'}  ${r.top.toFixed(0).padStart(4)}km/h  ${r.maxGear}/${c.gears}`);
  });
  check('every car reaches 100 km/h and 140+', allPull);
  check('each upgrade is at least as quick as the last', ladderOk);
  spec = CARS[STARTER];

  // 13. nitrous
  const nc = CARS[3];
  const noBoost = flatOut(nc, 8), boost = flatOut(nc, 8, { boost: true });
  check('nitrous makes the car faster', boost.kmhNow > noBoost.kmhNow + 3,
    `${noBoost.kmhNow.toFixed(0)} -> ${boost.kmhNow.toFixed(0)} km/h after 8 s, bottle ${(boost.tank * 100).toFixed(0)}%`);
  check('the bottle drains', boost.tank < 0.9);
  upgradesFor(nc.id).nitro = 0; input.boost = false;
  spec = CARS[STARTER];

  // 14. the tuning sliders reach the Rapier car
  const at5 = () => { freshWorld(); input.thr = 1; drive(5); return kmh(); };
  const base5 = at5();
  TUNE.power.torqueScale = 0.4; const weak5 = at5();
  TUNE.power.torqueScale = 2.0; const strong5 = at5();
  TUNE.power.torqueScale = TUNE_DEFAULTS.power.torqueScale;
  check('torque slider reaches the car', weak5 < base5 && base5 < strong5,
    `${weak5.toFixed(0)} / ${base5.toFixed(0)} / ${strong5.toFixed(0)} km/h after 5 s`);
  const topWith = cd => { TUNE.power.dragCd = cd; freshWorld(); input.thr = 1; drive(40); return kmh(); };
  const lowDrag = topWith(0.2), highDrag = topWith(0.7);
  TUNE.power.dragCd = TUNE_DEFAULTS.power.dragCd;
  check('drag slider changes top speed', highDrag < lowDrag - 10, `${lowDrag.toFixed(0)} vs ${highDrag.toFixed(0)} km/h`);
  const slideWith = g => {
    TUNE.car.gripRear = g; freshWorld();
    input.thr = 1; drive(30, () => kmh() < 70);
    input.left = 1; input.thr = 1;
    let pk = 0; drive(1.5, () => { pk = Math.max(pk, V.slip); });
    return pk;
  };
  const grippy = slideWith(4.5), loose = slideWith(0.7);
  TUNE.car.gripRear = TUNE_DEFAULTS.car.gripRear;
  check('rear grip slider changes how readily it slides', loose > grippy + 0.05,
    `peak slip ${(grippy * 57.3).toFixed(0)} vs ${(loose * 57.3).toFixed(0)} deg`);

  // 15. resizing the car rebuilds the chassis to match
  freshWorld(); drive(0.5);
  const keyBefore = PHYS.carKey, lenBefore = spec.shape.len, scale0 = TUNE.world.carScale;
  TUNE.world.carScale = scale0 > 1.2 ? 1.0 : 1.6; applyTune();
  input.thr = 1; drive(4);
  check('car scale rebuilds the chassis', PHYS.carKey !== keyBefore && Math.abs(spec.shape.len - lenBefore) > 0.5 && kmh() > 20,
    `${lenBefore.toFixed(1)} m -> ${spec.shape.len.toFixed(1)} m, ${kmh().toFixed(0)} km/h after 4 s`);
  TUNE.world.carScale = scale0; applyTune();

  // 16. a rail on the lap above does not stop a car on the lap below
  const high = { x: 0, z: 40, hw: 3, hd: 1.1, h: 60, y0: 58.6, rail: true, seg: { cols: [], parts: [] } };
  high.seg.cols.push(high);
  freshWorld([high]);
  input.thr = 1; drive(6);
  check('drives under a rail on the lap above', V.z > 60 && !high.seg.broken, `${V.z.toFixed(0)} m`);

  // 17. collider streaming: only the world near the car is switched on
  const saved = colliders.splice(0, colliders.length);
  const near = { x: 10, z: 10, hw: 2, hd: 2, h: 5 }, far = { x: 900, z: 400, hw: 2, hd: 2, h: 5 };
  colliders.push(near, far);
  freshWorld();
  buildStaticColliders();
  const nearOn = near.phys.isEnabled(), farOn = far.phys.isEnabled();
  V.x = 900; V.z = 400; physStream(false);
  const swapped = !near.phys.isEnabled() && far.phys.isEnabled();
  check('only nearby colliders are live, and they follow the car', nearOn && !farOn && swapped);
  colliders.splice(0, colliders.length, ...saved);

  // 18. handling. Realistic grips at about 1 g and will not slide by itself.
  //     Drift starts a slide from a flick with no handbrake, a keyboard driver
  //     tapping opposite lock can hold it, it comes back smoothly when you lift
  //     and straighten, and a car cruising hands-off never turns on its own.
  const steerTo = v => { input.left = Math.max(0, v); input.right = Math.max(0, -v); };
  const sgnSlip = () => Math.atan2(V.vLat, Math.max(Math.abs(V.vLong), 0.5));
  const handling = (mode, car) => {
    applyHandling(mode); spec = car || CARS[STARTER];
    const r = {};
    freshWorld(); input.thr = 1; drive(30, () => kmh() < 60);
    input.thr = 0.45; steerTo(1); let lat = 0;
    drive(3, t => { if (t > 1) lat = Math.max(lat, Math.abs(V.yawRate * V.vLong)); });
    r.g = lat / TUNE.car.gravity;
    freshWorld(); input.thr = 1; drive(30, () => kmh() < 60); input.thr = 0.3; steerTo(0);
    const y0 = V.yaw; drive(4); r.cruise = Math.abs(wrapYaw(V.yaw - y0)) * 57.3;
    // flick: right, then left on the throttle; no handbrake anywhere
    // the world is drawn at twice real size, so the speedo reads double what
    // the car feels: 110 km/h here is a real car's 55, a normal flick speed
    freshWorld(); input.thr = 1; drive(40, () => kmh() < 110);
    input.thr = 0.3; steerTo(-1); drive(0.6); steerTo(1); input.thr = 1;
    let pk = 0; drive(1.2, () => { pk = Math.max(pk, V.slip); }); r.flick = pk * 57.3;
    // keyboard driver: every key fully on or off, tapping opposite lock
    let held = 0, spun = false;
    drive(5, () => {
      const sl = sgnSlip(), err = Math.abs(sl) - 0.52, into = Math.sign(-sl);
      steerTo(err > 0 ? -into : (err < -0.22 ? into : 0));
      input.thr = err < 0.1 ? 1 : 0;
      if (V.slip > 0.26 && V.slip < 1.05) held += H;
      if (V.slip > 1.6) { spun = true; return false; }
    });
    r.held = held; r.spun = spun;
    // lift and straighten
    const dir = Math.sign(sgnSlip()); input.thr = 0.15; steerTo(0);
    let t5 = null, t = 0, over = 0;
    drive(3, () => { t += H; const a = Math.abs(sgnSlip()) * 57.3; if (t5 === null && a < 5) t5 = t;
      if (Math.sign(sgnSlip()) === -dir) over = Math.max(over, a); });
    r.recover = t5; r.overshoot = over; r.upright = up() > 0.95;
    return r;
  };
  const real = handling('grip');
  check('Realistic grips at about 1 g', real.g > 0.85 && real.g < 1.25, real.g.toFixed(2) + ' g');
  check('Realistic does not slide from a flick', real.flick < 10, real.flick.toFixed(0) + ' deg');
  check('Realistic never turns on its own', real.cruise < 1, real.cruise.toFixed(2) + ' deg in 4 s');
  [CARS[STARTER], CARS.find(c => c.drive === 'awd'), CARS.slice().sort((a, b) => b.lvl - a.lvl)[0]].forEach(car => {
    const d = handling('drift', car);
    const tag = car.name.split(' ')[0];
    check(`Drift (${tag}): a flick starts a slide, no handbrake`, d.flick > 15, d.flick.toFixed(0) + ' deg');
    check(`Drift (${tag}): held on keyboard taps`, d.held > 3.5 && !d.spun, d.held.toFixed(1) + ' s of 5' + (d.spun ? ', spun' : ''));
    check(`Drift (${tag}): comes back smoothly when you lift`, d.recover !== null && d.recover > 0.3 && d.recover < 3 && d.overshoot < 10 && d.upright,
      d.recover === null ? 'never' : d.recover.toFixed(2) + ' s, ' + d.overshoot.toFixed(0) + ' deg past straight');
    check(`Drift (${tag}): never turns on its own`, d.cruise < 1, d.cruise.toFixed(2) + ' deg in 4 s');
  });
  spec = CARS[STARTER];
  applyHandling('grip');
  check('presets restore cleanly', TUNE.car.driftAssist === 0 && TUNE.car.gripRear === TUNE_DEFAULTS.car.gripRear &&
    TUNE.car.spinLoss === TUNE_DEFAULTS.car.spinLoss && TUNE.car.counterLock === TUNE_DEFAULTS.car.counterLock);

  // 20. a powered drift keeps its revs: they come from the spinning rears,
  //     the automatic box kicks down and holds the gear, and more power or a
  //     lower gear sits nearer the limiter
  const driftRevs = (car, gearLock) => {
    applyHandling('drift'); spec = car; freshWorld();
    input.thr = 1; drive(40, () => kmh() < 110);
    steerTo(-1); input.thr = 0.3; drive(0.6); steerTo(1); input.thr = 1; drive(1.2);
    if (gearLock) { autoBox = false; V.gear = gearLock; }
    let sum = 0, n = 0, shifts = 0, g = V.gear;
    drive(4, () => {
      const sl = sgnSlip(), err = Math.abs(sl) - 0.52, into = Math.sign(-sl);
      steerTo(err > 0 ? -into : (err < -0.22 ? into : 0)); input.thr = err < 0.1 ? 1 : 0;
      if (V.slip > 0.26) { sum += V.rpm / spec.redline; n++; }
      if (V.gear !== g) { shifts++; g = V.gear; }
    });
    autoBox = true;
    return { avg: n ? sum / n : 0, shifts };
  };
  const dk = driftRevs(CARS[STARTER]);
  check('revs stay up through a powered drift', dk.avg > 0.75, `${(dk.avg * 100).toFixed(0)}% of redline on average`);
  check('the automatic box holds its gear mid-drift', dk.shifts <= 1, dk.shifts + ' shifts');
  const in2nd = driftRevs(CARS[STARTER], 2), in4th = driftRevs(CARS[STARTER], 4);
  check('a lower gear drifts at higher revs', in2nd.avg > in4th.avg + 0.1, `2nd ${(in2nd.avg * 100).toFixed(0)}% vs 4th ${(in4th.avg * 100).toFixed(0)}%`);
  // a powered drift keeps its momentum in Drift mode, so drifts can be linked
  const carry = mode => {
    applyHandling(mode); spec = CARS[STARTER]; freshWorld();
    input.thr = 1; drive(40, () => kmh() < 90);
    steerTo(-1); input.thr = 0.3; drive(0.6); steerTo(1); input.thr = 1; drive(1.0);
    const k0 = Math.hypot(V.vx, V.vz);
    drive(5, () => { const sl = sgnSlip(), err = Math.abs(sl) - 0.52, into = Math.sign(-sl);
      steerTo(err > 0 ? -into : (err < -0.22 ? into : 0)); input.thr = err < 0.1 ? 1 : 0; });
    return Math.hypot(V.vx, V.vz) / k0;
  };
  const keptDrift = carry('drift');
  check('a powered drift keeps its momentum (Drift)', keptDrift > 0.88, `${(keptDrift * 100).toFixed(0)}% of entry speed after 5 s`);
  spec = CARS[STARTER]; applyHandling('grip');

  // 19. on foot: walking, running, walls, kerbs, and the doors
  const pedReset = () => { PED.body = null; PED.col = null; PED.ctrl = null; PED.active = false; PED.carrying = false; };
  const foot = (sec, k) => { PED.input = k; drive(sec); PED.input = {}; };
  freshWorld(); pedReset(); applyHandling('grip'); spec = CARS[STARTER]; drive(0.5);
  exitCar();
  check('F gets you out next to the car', PED.active && Math.hypot(PED.x - V.x, PED.z - V.z) < spec.shape.wid + 3);
  const carAt = { x: V.x, z: V.z };
  PED.camYaw = 0; let p0 = { x: PED.x, z: PED.z };
  foot(3, { fwd: true });
  const walked = Math.hypot(PED.x - p0.x, PED.z - p0.z);
  check('walks at a walking pace', walked > 7 && walked < 11, walked.toFixed(1) + ' m in 3 s');
  check('W walks the way the camera faces', PED.z - p0.z > walked * 0.9, `${(PED.z - p0.z).toFixed(1)} m forward`);
  p0 = { x: PED.x, z: PED.z };
  foot(3, { fwd: true, run: true });
  const ran = Math.hypot(PED.x - p0.x, PED.z - p0.z);
  check('Shift runs', ran > walked * 2.2, ran.toFixed(1) + ' m in 3 s');
  p0 = { x: PED.x, z: PED.z };
  foot(1.5, { left: true });
  check('A walks to the left of the camera', PED.x - p0.x > 2, `${(PED.x - p0.x).toFixed(1)} m left`);
  check('the parked car stays put', Math.hypot(V.x - carAt.x, V.z - carAt.z) < 0.3);
  check('stands on the ground', Math.abs(PED.y - 0) < 0.3 && PED.grounded, 'y ' + PED.y.toFixed(2));
  // a wall
  const wallF = { x: 0, z: 0, hw: 20, hd: 1, h: 6 };
  freshWorld([wallF]); pedReset(); V.z = -30; PHYS.last.x = NaN; drive(0.3); exitCar();
  PED.camYaw = 0; foot(6, { fwd: true, run: true });
  check('walls stop you', PED.z < wallF.z - wallF.hd, `stopped at ${PED.z.toFixed(1)} m`);
  // a kerb-height step
  const kerb = { x: 0, z: 8, hw: 20, hd: 6, h: 0.35, y0: 0 };
  freshWorld([kerb]); pedReset(); drive(0.3); exitCar(); pedPlace(0, 0, 0);
  PED.camYaw = 0; foot(3, { fwd: true });
  check('steps up a kerb', PED.z > 4 && PED.y > 0.25, `z ${PED.z.toFixed(1)}, y ${PED.y.toFixed(2)}`);
  // a wall right beside the driver's door: you get out the other side
  freshWorld([{ x: 4.6, z: 0, hw: 1, hd: 12, h: 6 }]); pedReset(); drive(0.3);
  exitCar();
  check('a blocked door gets you out the other side', PED.active && PED.x < V.x, `out at x ${PED.x.toFixed(1)}`);
  check('F by the car gets you back in', enterCar() && !PED.active);
  pedReset();

  autoBox = prevAuto;
  terrainH = realTerrainH; surfaceAt = realSurfaceAt;
  PHYS.ok = false;
})().catch(e => { console.log('  Rapier suite crashed: FAIL — ' + (e && e.stack || e)); });
