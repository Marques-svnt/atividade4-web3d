// HVAC network: supply ducts (exact Gmsh/CFD boxes), return/OA ducts, equipment, terminals.
import * as THREE from 'three';
import { box, label } from './arch.js';

const f2 = (v) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

function sectionInfo(s) {
  return `<b>Trecho ${s.id}</b> (${s.service === 'supply' ? 'insuflação' : s.service === 'return' ? 'retorno' : 'ar externo'})<br>`
    + `${s.from_node} → ${s.to_node}<br>`
    + `Seção ${Math.round(s.rect_width_m * 1000)} × ${Math.round(s.rect_height_m * 1000)} mm (D<sub>eq</sub> ${f2(s.d_eq_m * 1000)} mm), L = ${f2(s.length_m)} m<br>`
    + `Vazão ${f2(s.airflow_m3_h)} m³/h · V = ${f2(s.velocity_m_s)} m/s<br>`
    + `ΔP trecho ${f2(s.total_section_loss_pa)} Pa (atrito ${f2(s.friction_loss_pa)} + local ${f2(s.local_loss_pa)})`;
}

function terminalInfo(t) {
  return `<b>${t.id}</b> — ${t.model}<br>${t.size}<br>Vazão ${f2(t.airflow_m3_h)} m³/h · V<sub>ef</sub> = ${f2(t.v_eff_m_s)} m/s<br>`
    + `ΔP ${f2(t.dp_pa)} Pa${t.throw_m ? ` · alcance ${f2(t.throw_m)} m` : ''}${t.noise_dba ? ` · ${f2(t.noise_dba)} dB(A)` : ''}`;
}

/** Midpoints of the x-then-y L path of a section (skipping zero-length legs). */
function legMidpoints(s) {
  const [a, b] = [s.from_coord, s.to_coord];
  const corner = [b[0], a[1]];
  const legs = [[a, corner], [corner, b]].filter(([p, q]) => Math.hypot(q[0] - p[0], q[1] - p[1]) > 1e-6);
  return legs.map(([p, q]) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
}

export function buildHvac(meta) {
  const h = meta.hvac;
  const dz = h.plenum_visual_z_offset_m;
  const H = meta.residence.ceiling_height_m;
  const group = new THREE.Group();
  const pickables = [];
  const add = (mesh, info) => { mesh.userData.info = info; group.add(mesh); pickables.push(mesh); return mesh; };

  const supplyMat = new THREE.MeshStandardMaterial({ color: '#94A3B8', metalness: 0.55, roughness: 0.35 });
  const returnMat = new THREE.MeshStandardMaterial({ color: '#B45309', metalness: 0.3, roughness: 0.5 });
  const oaMat = new THREE.MeshStandardMaterial({ color: '#15803D', metalness: 0.3, roughness: 0.5 });
  const darkMat = new THREE.MeshStandardMaterial({ color: '#334155', metalness: 0.4, roughness: 0.5 });
  const whiteMat = new THREE.MeshStandardMaterial({ color: '#F8FAFC', roughness: 0.6 });
  const sections = Object.fromEntries(h.sections.map((s) => [s.id, s]));
  const terminals = Object.fromEntries(h.terminals.map((t) => [t.id, t]));

  // Supply: exact fluid boxes of the CFD duct model, shifted into the plenum.
  const supply = h.sections.filter((s) => s.service === 'supply');
  for (const [lo, hi] of meta.duct_cfd.cfd_boxes_true_z) {
    const inside = ([x, y]) => x >= lo[0] - 1e-6 && x <= hi[0] + 1e-6 && y >= lo[1] - 1e-6 && y <= hi[1] + 1e-6;
    const s = supply.find((sec) => legMidpoints(sec).some(inside));
    // Translucent so the CFD streamlines/particles inside the duct stay visible.
    const glassy = new THREE.MeshStandardMaterial({ color: '#94A3B8', metalness: 0.3, roughness: 0.3, transparent: true, opacity: 0.28, depthWrite: false });
    const m = box(lo[0], lo[1], lo[2] + dz, hi[0], hi[1], hi[2] + dz, glassy);
    add(m, s ? sectionInfo(s) : 'Duto de insuflação');
  }

  // Equipment in the Banheiro Suíte plenum (built-in evaporator + filter/mixing box).
  const ev = meta.hvac.duct_design.evaporator_pos;
  const zc = ev.z + dz;
  const eq = h.equipment;
  add(box(ev.x - 0.45, 0.15, zc - 0.13, ev.x + 0.45, ev.y, zc + 0.11, new THREE.MeshStandardMaterial({ color: '#CBD5E1', roughness: 0.4 })),
    `<b>Evaporadora Built-in</b><br>${eq.model_class}<br>Vazão nominal ${f2(eq.nominal_airflow_m3_h)} m³/h · ESP disp. ${f2(eq.available_esp_pa)} Pa<br>ESP requerida (filtro sujo) ${f2(eq.required_esp_dirty_pa)} Pa · EER ${f2(eq.eer_w_w)}`);
  add(box(ev.x - 0.97, 0.15, zc - 0.15, ev.x - 0.45, ev.y, zc + 0.15, new THREE.MeshStandardMaterial({ color: '#A3B18A', roughness: 0.7 })),
    `<b>Caixa de mistura + filtro</b><br>${h.filtration.model} — G3 + F5<br>V<sub>face</sub> ${f2(h.filtration.face_velocity_m_s)} m/s · ΔP limpo ${f2(h.filtration.clean_dp_pa)} / sujo ${f2(h.filtration.dirty_dp_pa)} Pa`);
  const el = label('Evaporadora 18k BTU/h + filtro F5', { size: 0.15 });
  el.position.set(ev.x - 0.3, 0.42, zc + 0.32);
  group.add(el);

  // Return: wall grille G_RET -> riser box behind partition -> R1 down to the filter box (schematic route).
  const g = terminals.G_RET;
  const r1 = sections.R1;
  const [gx, gy, gz] = g.coord;
  add(box(gx - 0.30, gy - 0.012, gz - 0.125, gx + 0.30, gy + 0.008, gz + 0.125, whiteMat.clone()), terminalInfo(g));
  for (let k = 1; k < 6; k++) group.add(box(gx - 0.29, gy + 0.008, gz - 0.125 + k * 0.042, gx + 0.29, gy + 0.014, gz - 0.12 + k * 0.042, darkMat));
  add(box(gx - 0.30, 1.24, gz - 0.13, gx + 0.30, 1.38, zc + 0.10, returnMat.clone()), `${sectionInfo(r1)}<br><i>Caixa plenum de retorno (traçado esquemático)</i>`);
  add(box(gx - r1.rect_width_m / 2, ev.y, zc - 0.10, gx + r1.rect_width_m / 2, 1.24, zc + 0.10, returnMat.clone()), `${sectionInfo(r1)}<br><i>Traçado esquemático (sem CFD)</i>`);

  // Outdoor air: louver TAE_1 on the NO facade -> OA1 over the evaporator into the mixing box.
  const oa = sections.OA1;
  const tae = terminals.TAE_1;
  const zo = zc + 0.13;
  const [ow, oh] = [oa.rect_width_m, oa.rect_height_m];
  add(box(tae.coord[0] - 0.10, -0.02, zo - 0.075, tae.coord[0] + 0.10, 0.0, zo + 0.075, darkMat.clone()), terminalInfo(tae));
  add(box(tae.coord[0] - ow / 2, 0.0, zo - oh / 2, tae.coord[0] + ow / 2, 0.30 + ow / 2, zo + oh / 2, oaMat.clone()), `${sectionInfo(oa)}<br><i>Traçado esquemático (sem CFD)</i>`);
  add(box(ev.x - 0.75, 0.30 - ow / 2, zo - oh / 2, tae.coord[0] + ow / 2, 0.30 + ow / 2, zo + oh / 2, oaMat.clone()), `${sectionInfo(oa)}<br><i>Traçado esquemático (sem CFD)</i>`);

  // Ceiling diffusers TROX DLQ-4 (4-way) with neck to the duct, and PRA-250 iris dampers.
  for (const t of h.terminals.filter((x) => x.type === 'supply_diffuser')) {
    const [x, y] = t.coord;
    add(box(x - 0.30, y - 0.30, H - 0.012, x + 0.30, y + 0.30, H, whiteMat.clone()), terminalInfo(t));
    for (const [sx, sy, w, d] of [[0, 0.22, 0.42, 0.04], [0, -0.22, 0.42, 0.04], [0.22, 0, 0.04, 0.42], [-0.22, 0, 0.04, 0.42]]) {
      group.add(box(x + sx - w / 2, y + sy - d / 2, H - 0.016, x + sx + w / 2, y + sy + d / 2, H - 0.011, darkMat));
    }
    add(box(x - 0.15, y - 0.15, H, x + 0.15, y + 0.15, 2.4 + dz, supplyMat.clone()), `${terminalInfo(t)}<br>Pescoço Ø 305 mm`);
  }
  const ex = h.balancing.branch_excess_pa;
  const dampers = [
    { id: 'D_SALA1', x: 5.375, y: 2.55, w: 0.2 }, { id: 'D_SALA2', x: 5.30, y: 4.55, w: 0.2 },
    { id: 'D_QUARTO', x: 4.30, y: 2.55, w: sections.B_QUARTO.rect_width_m },
  ];
  for (const d of dampers) {
    add(box(d.x - 0.03, d.y - d.w / 2 - 0.025, 2.375 + dz, d.x + 0.03, d.y + d.w / 2 + 0.025, 2.625 + dz, darkMat.clone()),
      `<b>Registro íris REFRIN PRA-250 (${d.id})</b><br>Estrangulamento alvo ${f2(ex[d.id])} Pa${ex[d.id] === 0 ? ' (trecho crítico, 100% aberto)' : ''}`
      + `${d.id === 'D_QUARTO' ? '<br><i>Posição esquemática; no CFD este ramo não tem zona porosa</i>' : '<br>Zona porosa Darcy-Forchheimer no CFD'}`);
  }

  for (const t of h.terminals) {
    const lb = label(t.id, { size: 0.15, bg: 'rgba(15,23,42,0.8)', color: '#F8FAFC', onTop: true });
    lb.position.set(t.coord[0], t.coord[1], t.type === 'supply_diffuser' ? H - 0.12 : t.coord[2] + 0.25);
    group.add(lb);
  }
  return { group, pickables };
}
