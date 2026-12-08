// Architecture of the real apartment (z-up, metres, plan frame of the CAD/CFD models).
import * as THREE from 'three';

/** Axis-aligned box mesh from two corners. */
export function box(x0, y0, z0, x1, y1, z1, mat) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0)), mat);
  m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  return m;
}

/** Text sprite (canvas texture) for labels in the 3D scene. */
export function label(text, { size = 0.32, color = '#111827', bg = 'rgba(255,255,255,0.85)', onTop = false } = {}) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const font = 'bold 44px system-ui, sans-serif';
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 28;
  c.width = w;
  c.height = 64;
  ctx.font = font;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, 64);
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 14, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: !onTop, transparent: true }));
  s.scale.set((size * w) / 64, size, 1);
  s.renderOrder = 10;
  return s;
}

/** Plan direction (unit vector) of a compass azimuth A [deg, clockwise from N]. */
export function azimuthToPlan(azDeg, azPlusX) {
  const d = THREE.MathUtils.degToRad(azDeg - azPlusX);
  return new THREE.Vector2(Math.cos(d), -Math.sin(d));
}

/** Builds a straight wall (axis-aligned rectangle in plan) with door/window openings. */
function buildWall(rect, openings, zTop, mat, glassMat, curtainMat, group) {
  const alongX = rect.x1 - rect.x0 >= rect.y1 - rect.y0;
  const [s0, s1] = alongX ? [rect.x0, rect.x1] : [rect.y0, rect.y1];
  const seg = (a, b, z0, z1) => {
    if (b - a < 1e-3 || z1 - z0 < 1e-3) return;
    const m = alongX ? box(a, rect.y0, z0, b, rect.y1, z1, mat) : box(rect.x0, a, z0, rect.x1, b, z1, mat);
    m.userData.wall = true;
    group.add(m);
  };
  let cursor = s0;
  for (const o of [...openings].sort((a, b) => a.start - b.start)) {
    seg(cursor, o.start, 0, zTop);
    seg(o.start, o.start + o.width, 0, o.sill);
    seg(o.start, o.start + o.width, o.top, zTop);
    if (o.kind === 'window') {
      const mid = alongX ? (rect.y0 + rect.y1) / 2 : (rect.x0 + rect.x1) / 2;
      const pane = alongX
        ? box(o.start, mid - 0.004, o.sill, o.start + o.width, mid + 0.004, o.top, glassMat)
        : box(mid - 0.004, o.start, o.sill, mid + 0.004, o.start + o.width, o.top, glassMat);
      pane.userData.info = `<b>${o.label ?? o.id}</b><br>Janela ${o.width.toFixed(2)} × ${(o.top - o.sill).toFixed(2)} m<br>Vidro incolor 6 mm`;
      group.add(pane);
      if (o.curtain) {
        // Two half-open white curtains on the inner side (photos: white opaque curtains).
        const inner = rect.x0 < 0.5 && !alongX ? rect.x1 + 0.06 : rect.x0 - 0.06;
        const w = o.width * 0.28;
        for (const a of [o.start, o.start + o.width - w]) {
          const c = alongX ? box(a, inner - 0.01, o.sill - 0.1, a + w, inner + 0.01, o.top + 0.15, curtainMat)
            : box(inner - 0.01, a, o.sill - 0.1, inner + 0.01, a + w, o.top + 0.15, curtainMat);
          c.userData.curtain = true;
          group.add(c);
        }
      }
    }
    cursor = o.start + o.width;
  }
  seg(cursor, s1, 0, zTop);
}

/** Builds walls, floors, ceiling/roof, varanda, furniture, condenser and compass. */
export function buildArchitecture(meta) {
  const res = meta.residence;
  const A = meta.architecture;
  const L = res.length_m;
  const W = res.width_m;
  const H = res.ceiling_height_m;
  const P = res.plenum_height_m;
  const t = A.wall_ext_thickness_m;

  const groups = {
    walls: new THREE.Group(), floors: new THREE.Group(), ceiling: new THREE.Group(),
    furniture: new THREE.Group(), varanda: new THREE.Group(), compass: new THREE.Group(),
  };
  const extMat = new THREE.MeshStandardMaterial({ color: A.ext_paint_hex, roughness: 0.9 });
  const intMat = new THREE.MeshStandardMaterial({ color: '#F4F1EA', roughness: 0.95 });
  const glassMat = new THREE.MeshStandardMaterial({ color: '#9FD3F0', transparent: true, opacity: 0.28, roughness: 0.05, metalness: 0.1, depthWrite: false });
  const curtainMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF', transparent: true, opacity: 0.9, side: THREE.DoubleSide });

  // Exterior walls (to roof slab) with openings.
  const ops = (wall) => A.openings.filter((o) => o.wall === wall);
  buildWall({ x0: 0, y0: 0, x1: t, y1: W }, ops('x0'), H + P, extMat, glassMat, curtainMat, groups.walls);
  buildWall({ x0: L - t, y0: 0, x1: L, y1: W }, ops('x1'), H + P, extMat, glassMat, curtainMat, groups.walls);
  buildWall({ x0: 0, y0: 0, x1: L, y1: t }, [], H + P, extMat, glassMat, curtainMat, groups.walls);
  buildWall({ x0: 0, y0: W - t, x1: L, y1: W }, [], H + P, extMat, glassMat, curtainMat, groups.walls);
  // Interior partitions (up to the gypsum ceiling, plenum stays open).
  for (const p of A.partitions) buildWall(p, ops(p.id), H, intMat, glassMat, curtainMat, groups.walls);

  // Floors: wood in Sala/Quarto, tiles in wet/service areas.
  const wood = new THREE.MeshStandardMaterial({ color: '#B98B5E', roughness: 0.7 });
  const tile = new THREE.MeshStandardMaterial({ color: '#D5D9DC', roughness: 0.4 });
  groups.floors.add(box(0, 0, -0.06, L, W, -0.02, new THREE.MeshStandardMaterial({ color: '#9CA3AF' })));
  for (const r of res.rooms) {
    const m = box(r.x0, r.y0, -0.02, r.x1, r.y1, 0, ['sala_estar_jantar', 'quarto_suite'].includes(r.id) ? wood : tile);
    m.userData.info = `<b>${r.name}</b><br>${r.area_m2.toFixed(2)} m² — ${r.conditioned ? 'climatizado' : 'não climatizado'}`;
    groups.floors.add(m);
    const lb = label(r.name.split(' (')[0].split(' / ')[0], { size: 0.22 });
    lb.position.set((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, 0.08);
    groups.floors.add(lb);
  }
  groups.floors.add(box(-50, -50, -0.09, 50, 50, -0.06, new THREE.MeshStandardMaterial({ color: '#E7E5E0', roughness: 1 })));

  // Gypsum ceiling (forro) and roof slab; opacity controlled from the HUD.
  const forroMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF', transparent: true, opacity: 0.0, depthWrite: false, side: THREE.DoubleSide });
  const lajeMat = new THREE.MeshStandardMaterial({ color: '#BFB6A8', transparent: true, opacity: 0.0, depthWrite: false });
  groups.ceiling.add(box(t, t, H, L - t, W - t, H + 0.012, forroMat));
  groups.ceiling.add(box(0, 0, H + P, L, W, H + P + 0.12, lajeMat));
  groups.ceiling.userData.materials = [forroMat, lajeMat];

  // Shower glass and furniture.
  const sg = A.shower_glass;
  groups.furniture.add(box(sg.x - 0.005, sg.y0, 0, sg.x + 0.005, sg.y1, 2.0, glassMat));
  for (const f of A.furniture) {
    const m = box(f.x0, f.y0, f.z0 ?? 0, f.x1, f.y1, f.z1, new THREE.MeshStandardMaterial({ color: f.color, roughness: 0.8 }));
    m.userData.info = `<b>${f.id.replace(/_/g, ' ')}</b><br>Mobiliário esquemático`;
    groups.furniture.add(m);
  }

  // Varanda NE with metal railing and the inverter condenser.
  const v = A.varanda;
  const metal = new THREE.MeshStandardMaterial({ color: '#4B5563', metalness: 0.7, roughness: 0.35 });
  groups.varanda.add(box(v.x0, v.y0, -0.06, v.x1, v.y1, 0, tile));
  for (let y = v.y0; y <= v.y1 + 1e-6; y += (v.y1 - v.y0) / 6) groups.varanda.add(box(v.x0, y - 0.015, 0, v.x0 + 0.03, y + 0.015, v.railing_h_m, metal));
  for (const z of [v.railing_h_m, 0.55, 0.1]) groups.varanda.add(box(v.x0, v.y0, z - 0.015, v.x0 + 0.03, v.y1, z + 0.015, metal));
  for (const y of [v.y0, v.y1]) groups.varanda.add(box(v.x0, y - 0.015, v.railing_h_m - 0.015, v.x1, y + 0.015, v.railing_h_m + 0.015, metal));
  const condMat = new THREE.MeshStandardMaterial({ color: '#F3F4F6', roughness: 0.5 });
  const cond = box(-0.40, 1.55, 0.08, -0.08, 2.35, 0.63, condMat);
  groups.varanda.add(cond);
  const fan = new THREE.Group();
  fan.position.set(-0.405, 1.82, 0.36);
  const grille = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.012, 8, 40), metal);
  grille.rotation.y = Math.PI / 2;
  fan.add(grille);
  const blades = new THREE.Group();
  const bladeMat = new THREE.MeshStandardMaterial({ color: '#374151', side: THREE.DoubleSide });
  for (let k = 0; k < 3; k++) {
    const b = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.07, 0.36), bladeMat);
    b.rotation.x = (k * 2 * Math.PI) / 3;
    b.rotation.order = 'XYZ';
    blades.add(b);
  }
  fan.add(blades);
  groups.varanda.add(fan);
  for (const m of [cond, grille]) m.userData.info = '<b>Unidade condensadora Inverter</b><br>Split dutado 18.000 BTU/h (1,5 TR)<br>Varanda NE 0,50 × 2,82 m';
  const cl = label('Condensadora Inverter', { size: 0.16 });
  cl.position.set(-0.75, 1.95, 0.85);
  groups.varanda.add(cl);

  // Insulated refrigerant line (schematic route) condenser -> plenum -> evaporator.
  const tubeMat = new THREE.MeshStandardMaterial({ color: '#1F2937', roughness: 0.9 });
  const route = [[-0.12, 2.30, 0.45], [-0.12, 2.30, 3.05], [3.80, 2.30, 3.05], [3.80, 0.40, 3.05], [4.40, 0.40, 3.05]].map((p) => new THREE.Vector3(...p));
  for (let k = 0; k < route.length - 1; k++) {
    const a = route[k];
    const b = route[k + 1];
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, a.distanceTo(b), 10), tubeMat);
    cyl.position.copy(a).add(b).multiplyScalar(0.5);
    cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
    cyl.userData.info = '<b>Linha frigorífica isolada</b><br>Sucção + líquido (traçado esquemático)';
    groups.varanda.add(cyl);
  }

  // Compass rose on the ground + solar direction at the design hour.
  const o = res.orientation;
  const centre = new THREE.Vector3(L / 2, W / 2, 0.01);
  const R = 5.4;
  const ring = new THREE.Mesh(new THREE.RingGeometry(R - 0.03, R + 0.03, 96), new THREE.MeshBasicMaterial({ color: '#334155' }));
  ring.position.copy(centre);
  groups.compass.add(ring);
  const names = { 0: 'N', 45: 'NE', 90: 'L', 135: 'SE', 180: 'S', 225: 'SO', 270: 'O', 315: 'NO' };
  for (const [az, n] of Object.entries(names)) {
    const d = azimuthToPlan(Number(az), o.azimuth_plus_x_deg);
    const lb = label(n, { size: n.length > 1 ? 0.3 : 0.42, color: n === 'N' ? '#B91C1C' : '#0F172A' });
    lb.position.set(centre.x + d.x * (R + 0.45), centre.y + d.y * (R + 0.45), 0.25);
    groups.compass.add(lb);
    const tick = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.05), new THREE.MeshBasicMaterial({ color: '#334155' }));
    tick.position.set(centre.x + d.x * R, centre.y + d.y * R, 0.012);
    tick.rotation.z = Math.atan2(d.y, d.x);
    groups.compass.add(tick);
  }

  const sun = solarPosition(meta.location.latitude_deg, meta.kpis.peak_hour, 325);
  const sd = azimuthToPlan(sun.azimuthDeg, o.azimuth_plus_x_deg);
  const sunDir = new THREE.Vector3(sd.x * Math.cos(sun.altRad), sd.y * Math.cos(sun.altRad), Math.sin(sun.altRad)).normalize();
  const sunPos = centre.clone().addScaledVector(sunDir, 9);
  const sunMesh = new THREE.Mesh(new THREE.SphereGeometry(0.28, 24, 16), new THREE.MeshBasicMaterial({ color: '#F59E0B' }));
  sunMesh.position.copy(sunPos);
  groups.compass.add(sunMesh);
  groups.compass.add(new THREE.ArrowHelper(sunDir.clone().negate(), sunPos, 6.5, 0xf59e0b, 0.45, 0.25));
  const sl = label(`Sol ${meta.kpis.peak_hour}h (21/nov): alt ${THREE.MathUtils.radToDeg(sun.altRad).toFixed(0)}°, az ${sun.azimuthDeg.toFixed(0)}°`, { size: 0.26 });
  sl.position.copy(sunPos).add(new THREE.Vector3(0, 0, 0.6));
  groups.compass.add(sl);

  return { groups, fanBlades: blades, sunDir, extMat, intMat };
}

/**
 * Solar altitude/azimuth (Cooper declination, solar time; no equation of time).
 * @returns {{altRad:number, azimuthDeg:number}}
 */
export function solarPosition(latDeg, hourSolar, dayOfYear) {
  const rad = THREE.MathUtils.degToRad;
  const dec = rad(23.45 * Math.sin(rad((360 * (284 + dayOfYear)) / 365)));
  const lat = rad(latDeg);
  const w = rad(15 * (hourSolar - 12));
  const sinAlt = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(w);
  const alt = Math.asin(sinAlt);
  // Azimuth clockwise from north.
  const cosAz = (Math.sin(dec) - Math.sin(alt) * Math.sin(lat)) / (Math.cos(alt) * Math.cos(lat));
  let az = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, Math.max(-1, cosAz))));
  if (w > 0) az = 360 - az;
  return { altRad: alt, azimuthDeg: az };
}
