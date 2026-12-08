// Entry point: loads the exported OpenFOAM dataset and wires the 3D scene and HUD.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import { buildArchitecture } from './arch.js';
import { buildHvac } from './hvac.js';
import { RoomField, scalarStyle, buildStreamlines, DuctParticles, RoomParticles, SlicePlane } from './cfd.js';
import { cssGradient } from './colormap.js';

const DUCT_TIME_SCALE = 0.25; // slow motion: duct air moves ~2-5 m/s
const ROOM_TIME_SCALE = 3.0; // accelerated: room air moves ~0.05-1 m/s
const $ = (id) => document.getElementById(id);
const fmt = (v, d = 2) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return Boolean(window.WebGL2RenderingContext && c.getContext('webgl2')) || Boolean(c.getContext('webgl'));
  } catch {
    return false;
  }
}

async function loadData() {
  const get = async (f, kind) => {
    const r = await fetch(`data/${f}`);
    if (!r.ok) throw new Error(`HTTP ${r.status} em data/${f}`);
    return kind === 'json' ? r.json() : r.arrayBuffer();
  };
  const meta = await get('scene.json', 'json');
  const [grid, sRoom, sDuct] = await Promise.all([
    get(meta.room_cfd.grid.file), get(meta.room_cfd.streamlines.file), get(meta.duct_cfd.file),
  ]);
  return { meta, grid, sRoom, sDuct };
}

function main({ meta, grid, sRoom, sDuct }) {
  const app = $('app');
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  app.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#CFD8E3');
  const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.05, 200);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  // --- Scene content -------------------------------------------------------
  const arch = buildArchitecture(meta);
  Object.values(arch.groups).forEach((g) => scene.add(g));
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a7f70, 1.6));
  const sunLight = new THREE.DirectionalLight(0xfff2d6, 1.4);
  sunLight.position.copy(arch.sunDir).multiplyScalar(20).add(new THREE.Vector3(3.8, 2.8, 0));
  sunLight.target.position.set(3.8, 2.8, 0);
  scene.add(sunLight, sunLight.target);

  const hvac = buildHvac(meta);
  scene.add(hvac.group);

  const field = new RoomField(grid, meta.room_cfd.grid);
  const [gx, gy] = meta.room_cfd.grid.global_offset_xy;
  const toGlobal = (b, dyHi = 0) => ({ lo: [b.lo[0] + gx, b.lo[1] + gy, b.lo[2]], hi: [b.hi[0] + gx, b.hi[1] + gy + dyHi, b.hi[2]] });
  const slots = meta.room_cfd.slots_local.map((s) => toGlobal(s));
  const ret = toGlobal(meta.room_cfd.return_local, 0.12); // same capture band as the exporter

  const ductRanges = meta.duct_cfd.ranges;
  const tRange = field.ranges.T;
  let ductLines = buildStreamlines(sDuct, meta.duct_cfd, 3, ductRanges.Umag, 'viridis');
  const roomLines = buildStreamlines(sRoom, meta.room_cfd.streamlines, 4, tRange, 'viridis');
  roomLines.visible = false;
  const ductParticles = new DuctParticles(sDuct, meta.duct_cfd, 700);
  ductParticles.range = ductRanges.Umag;
  const roomParticles = new RoomParticles(field, slots, ret, 2000, tRange);
  scene.add(ductLines, roomLines, ductParticles.points, roomParticles.points);

  const occ = toGlobal(meta.room_cfd.occupied_zone_local);
  const occBox = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(occ.hi[0] - occ.lo[0], occ.hi[1] - occ.lo[1], occ.hi[2] - occ.lo[2])),
    new THREE.LineDashedMaterial({ color: 0x0f172a, dashSize: 0.12, gapSize: 0.08 }),
  );
  occBox.position.set((occ.lo[0] + occ.hi[0]) / 2, (occ.lo[1] + occ.hi[1]) / 2, (occ.lo[2] + occ.hi[2]) / 2);
  occBox.computeLineDistances();
  scene.add(occBox);

  // --- Slice planes -----------------------------------------------------------
  const slices = [0, 1, 2].map((a) => new SlicePlane(field, a));
  slices.forEach((s) => scene.add(s.mesh));
  const sliderIds = ['sx', 'sy', 'sz'];
  sliderIds.forEach((id, a) => {
    const el = $(id);
    el.min = field.lo[a].toFixed(2);
    el.max = field.hi[a].toFixed(2);
  });
  const dSala1 = meta.hvac.terminals.find((t) => t.id === 'D_SALA1').coord;
  $('sx').value = dSala1[0];
  $('sy').value = (field.lo[1] + field.hi[1]) / 2;
  $('sz').value = 1.15;

  function refreshSlices() {
    const name = $('slice-field').value;
    const style = scalarStyle(field, name);
    slices.forEach((s, a) => {
      const on = $(`${sliderIds[a]}-on`).checked;
      s.mesh.visible = on;
      const v = Number($(sliderIds[a]).value);
      $(`${sliderIds[a]}-out`).textContent = `${fmt(v)} m`;
      if (on) s.update(v, name, style);
    });
    document.querySelector('#colorbar .bar').style.background = cssGradient(style.cmap);
    $('cb-lo').textContent = fmt(style.lo, name === 'PPD' ? 1 : 2);
    $('cb-hi').textContent = fmt(style.hi, name === 'PPD' ? 1 : 2);
    $('cb-title').textContent = `${style.label}${style.unit ? ` [${style.unit}]` : ''}`;
  }
  ['slice-field', ...sliderIds, ...sliderIds.map((s) => `${s}-on`)].forEach((id) => $(id).addEventListener('input', refreshSlices));
  refreshSlices();

  // --- Layers -----------------------------------------------------------------
  const layerDefs = [
    ['Paredes', [arch.groups.walls], true], ['Pisos e rótulos', [arch.groups.floors], true],
    ['Mobiliário', [arch.groups.furniture], true], ['Varanda + condens.', [arch.groups.varanda], true],
    ['Dutos e equip.', [hvac.group], true], ['Linhas — dutos', [ductLines], true],
    ['Partículas — dutos', [ductParticles.points], true], ['Linhas — sala', [roomLines], false],
    ['Partículas — sala', [roomParticles.points], true], ['Zona ocupada', [occBox], true],
    ['Rosa dos ventos / Sol', [arch.groups.compass], true],
  ];
  const layerBox = $('layers');
  layerDefs.forEach(([name, objs, on], i) => {
    const lb = document.createElement('label');
    lb.innerHTML = `<input type="checkbox" id="layer-${i}" ${on ? 'checked' : ''}> ${name}`;
    layerBox.appendChild(lb);
    const apply = () => objs.forEach((o) => { o.visible = lb.firstChild.checked; });
    lb.firstChild.addEventListener('input', apply);
    apply();
  });
  const xray = document.createElement('label');
  xray.innerHTML = '<input type="checkbox" id="xray"> Raio-X (paredes)';
  layerBox.appendChild(xray);
  const setXray = (on) => {
    $('xray').checked = on;
    for (const m of [arch.extMat, arch.intMat]) {
      m.transparent = on;
      m.opacity = on ? 0.15 : 1;
      m.depthWrite = !on;
      m.needsUpdate = true;
    }
  };
  $('xray').addEventListener('input', (e) => setXray(e.target.checked));
  $('roof').addEventListener('input', (e) => {
    const v = Number(e.target.value) / 100;
    $('roof-out').textContent = `${e.target.value}%`;
    arch.groups.ceiling.userData.materials.forEach((m) => { m.opacity = v; m.depthWrite = v > 0.95; });
  });
  $('duct-color').addEventListener('input', (e) => {
    const col = Number(e.target.value);
    const range = col === 3 ? ductRanges.Umag : ductRanges.p;
    const visible = ductLines.visible;
    scene.remove(ductLines);
    ductLines.geometry.dispose();
    ductLines = buildStreamlines(sDuct, meta.duct_cfd, col, range, 'viridis');
    ductLines.visible = visible;
    layerDefs[5][1][0] = ductLines;
    scene.add(ductLines);
    ductParticles.column = col;
    ductParticles.range = range;
  });

  // --- Animation controls ---------------------------------------------------------
  let playing = true;
  let speed = 1;
  $('play').addEventListener('click', () => {
    playing = !playing;
    $('play').textContent = playing ? '⏸ Pausar' : '▶ Reproduzir';
    $('play').setAttribute('aria-pressed', String(playing));
  });
  $('speed').addEventListener('input', (e) => {
    speed = Number(e.target.value);
    $('speed-out').textContent = `${fmt(speed, 1)}×`;
  });
  $('timescale').textContent = `Tempo físico: dutos em câmera lenta (${fmt(DUCT_TIME_SCALE)}× real), sala acelerada (${fmt(ROOM_TIME_SCALE, 1)}× real) — × velocidade escolhida.`;

  // --- Camera presets ------------------------------------------------------------------
  let tween = null;
  const flyTo = (pos, target) => {
    tween = { t: 0, p0: camera.position.clone(), t0: controls.target.clone(), p1: new THREE.Vector3(...pos), t1: new THREE.Vector3(...target) };
  };
  const setSlice = (axis, value, fieldName) => {
    ['sx-on', 'sy-on', 'sz-on'].forEach((id, a) => { $(id).checked = a === axis; });
    $(sliderIds[axis]).value = value;
    $('slice-field').value = fieldName;
    refreshSlices();
  };
  const presets = [
    ['Isométrica Geral', [12.5, -7.5, 10.0], [3.7, 2.8, 1.0], () => setXray(false)],
    ['Entreforro e Dutos', [3.6, -3.2, 7.4], [3.8, 2.4, 2.8], () => setXray(true)],
    ['Conforto na Sala', [9.6, 0.2, 4.6], [5.6, 3.6, 1.0], () => { setXray(true); setSlice(2, 1.15, 'PMV'); }],
    ['Corte dos Jatos Coanda', [13.0, 3.55, 2.1], [5.8, 3.5, 1.9], () => { setXray(true); setSlice(0, dSala1[0], 'Umag'); }],
    ['Varanda / Condensadora', [-3.2, 0.2, 1.9], [-0.25, 1.9, 0.5], () => setXray(false)],
  ];
  presets.forEach(([name, pos, target, extra]) => {
    const b = document.createElement('button');
    b.textContent = name;
    b.addEventListener('click', () => { flyTo(pos, target); if (extra) extra(); });
    $('presets').appendChild(b);
  });
  camera.position.set(...presets[0][1]);
  controls.target.set(...presets[0][2]);

  // --- KPIs & notes --------------------------------------------------------------------
  const k = meta.kpis;
  const d = k.ducts_cfd;
  const r = k.room_cfd;
  const rows = [
    ['Carga pico serpentina', `${fmt(k.peak.q_coil_total_w, 1)} W (${fmt(k.peak.q_coil_tr)} TR) às ${k.peak_hour}h`],
    ['Carga nos ambientes', `${fmt(k.peak.q_room_total_w, 1)} W`],
    ['Insuflação', `${fmt(meta.hvac.totals_m3_h.supply, 1)} m³/h a ${fmt(k.supply_t_c)} °C`],
    ['ESP requerida / disp.', `${fmt(k.esp_required_pa)} / ${fmt(k.esp_available_pa, 0)} Pa`, k.esp_required_pa <= k.esp_available_pa],
    ['CFD dutos — erro massa', `${fmt(d.mass_balance_error_pct, 4)} %`, d.mass_balance_error_pct < 1],
    ['CFD dutos — ΔP total', `${fmt(d.total_dp_cfd_pa)} Pa (analít. ${fmt(d.total_dp_analytical_pa)})`],
    ...Object.keys(d.branch_flows_cfd_m3_h).map((id) => [`Vazão ${id} CFD/proj.`, `${fmt(d.branch_flows_cfd_m3_h[id], 1)} / ${fmt(d.branch_flows_analytical_m3_h[id], 1)} m³/h`]),
    ['CFD dutos — convergência', d.converged ? 'resíduos < 1e-4 ✓' : 'não convergido', d.converged],
    ['CFD sala — erro massa', `${fmt(r.mass_balance_error_pct, 4)} %`, r.mass_balance_error_pct < 1],
    ['V_méd zona ocupada', `${fmt(r.occ_zone_v_mean_m_s, 3)} m/s`, r.occ_zone_v_mean_m_s <= 0.2],
    ['T_méd zona ocupada', `${fmt(r.occ_zone_t_mean_c)} °C`],
    ['ΔT vertical 0,1–1,1 m', `${fmt(r.delta_t_vertical_01_11_k)} K`, Math.abs(r.delta_t_vertical_01_11_k) < 3],
    ['PMV médio', `${fmt(r.pmv_mean, 3)} [${fmt(r.pmv_min)}; ${fmt(r.pmv_max)}]`, Math.abs(r.pmv_mean) <= 0.5],
    ['PPD médio', `${fmt(r.ppd_mean_pct, 1)} %`, r.ppd_mean_pct <= 10],
    ['NBR 16401-2', r.nbr16401_2_compliant ? 'conforme' : 'não conforme', r.nbr16401_2_compliant],
    ['CFD sala — convergência', r.converged ? 'convergido ✓' : `${r.convergence_mode} (critério do parser)`, r.converged],
  ];
  $('kpis').innerHTML = rows.map(([dt, dd, ok]) => `<dt>${dt}</dt><dd class="${ok === undefined ? '' : ok ? 'ok' : 'warn'}">${dd}</dd>`).join('');
  $('subtitle').textContent = `${meta.academic.discipline} — ${meta.academic.institution.split(' (')[0]} ${meta.academic.semester} · ${meta.location.city}`;
  const g = meta.room_cfd.grid;
  const sr = meta.room_cfd.streamlines.stop_reasons;
  $('notes').innerHTML = `Dados: OpenFOAM v2512 — sala <code>buoyantSimpleFoam</code> (t = ${g.time_dir}, grade ${g.shape_xyz.join('×')}), `
    + `dutos <code>simpleFoam</code> (t = ${meta.duct_cfd.time_dir}). PMV/PPD ISO 7730 com T<sub>r</sub> = ${fmt(g.pmv_inputs.tr_c_area_weighted_mrt)} °C (MRT ponderada por área), `
    + `UR ${g.pmv_inputs.rh_pct}%, ${g.pmv_inputs.clo} clo, ${g.pmv_inputs.met} met. Partículas da sala: advecção RK2 em tempo real sobre o campo U exportado; `
    + `linhas RK4 (${sr.reached_outlet} de ${meta.room_cfd.streamlines.counts.length} chegam ao retorno). ${meta.hvac.plenum_note} `
    + 'Mobiliário e traçados de retorno/ar externo/linha frigorífica são esquemáticos. Clique em dutos e terminais para detalhes.';

  // --- Picking ------------------------------------------------------------------------------
  const pickables = [...hvac.pickables];
  Object.values(arch.groups).forEach((grp) => grp.traverse((o) => { if (o.isMesh && o.userData.info) pickables.push(o); }));
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let down = null;
  let selected = null;
  const visibleChain = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
    ndc.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(pickables.filter(visibleChain), false)[0];
    if (selected?.material.emissive && hvac.pickables.includes(selected)) selected.material.emissive.setHex(0x000000);
    selected = hit ? hit.object : null;
    if (selected && hvac.pickables.includes(selected)) selected.material.emissive.setHex(0x7c2d12);
    $('tooltip').hidden = !selected;
    if (selected) $('tooltip').innerHTML = selected.userData.info;
  });

  $('hud-toggle').addEventListener('click', () => {
    const c = $('hud').classList.toggle('collapsed');
    $('hud-toggle').textContent = c ? '⟩' : '⟨';
    $('hud-toggle').setAttribute('aria-expanded', String(!c));
  });
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // --- Loop ------------------------------------------------------------------------------------
  let ductTime = 0;
  let last = null;
  renderer.setAnimationLoop((now) => {
    const dt = last === null ? 0 : Math.min((now - last) / 1000, 0.05);
    last = now;
    if (tween) {
      tween.t = Math.min(tween.t + dt / 1.2, 1);
      const e = tween.t < 0.5 ? 4 * tween.t ** 3 : 1 - (-2 * tween.t + 2) ** 3 / 2;
      camera.position.lerpVectors(tween.p0, tween.p1, e);
      controls.target.lerpVectors(tween.t0, tween.t1, e);
      if (tween.t >= 1) tween = null;
    }
    if (playing) {
      ductTime += dt * speed * DUCT_TIME_SCALE;
      if (ductParticles.points.visible) ductParticles.update(ductTime);
      if (roomParticles.points.visible) roomParticles.update(dt * speed * ROOM_TIME_SCALE);
      arch.fanBlades.rotation.x += dt * speed * 14;
    }
    controls.update();
    renderer.render(scene, camera);
  });
  $('loading').hidden = true;
}

if (!webglAvailable()) {
  $('loading').hidden = true;
  $('fallback').hidden = false;
} else {
  loadData().then(main).catch((err) => {
    $('loading').textContent = `Falha ao carregar os dados: ${err.message}`;
    console.error(err);
  });
}
