// OpenFOAM v2512 result layers: room field sampler, particles, streamlines, slice planes.
import * as THREE from 'three';
import { mapColor } from './colormap.js';

/** Trilinear sampler over the exported room cell-centre grid (global coordinates). */
export class RoomField {
  constructor(buffer, grid) {
    const [nx, ny, nz] = grid.shape_xyz;
    this.n = [nx, ny, nz];
    const N = nx * ny * nz;
    this.fields = {};
    grid.fields.forEach((name, i) => { this.fields[name] = new Float32Array(buffer, i * N * 4, N); });
    const [gx, gy] = grid.global_offset_xy;
    const o = grid.origin_cell_centre_local;
    this.origin = [o[0] + gx, o[1] + gy, o[2]];
    this.d = grid.spacing;
    this.lo = [grid.domain_local_lo[0] + gx, grid.domain_local_lo[1] + gy, grid.domain_local_lo[2]];
    this.hi = [grid.domain_local_hi[0] + gx, grid.domain_local_hi[1] + gy, grid.domain_local_hi[2]];
    this.ranges = grid.ranges;
  }

  /** Index-space weights for point (x, y, z), clamped to the cell-centre hull. */
  _locate(x, y, z) {
    const p = [x, y, z];
    const out = [];
    for (let a = 0; a < 3; a++) {
      const f = Math.min(Math.max((p[a] - this.origin[a]) / this.d[a], 0), this.n[a] - 1);
      const i = Math.min(Math.floor(f), this.n[a] - 2);
      out.push(i, f - i);
    }
    return out;
  }

  sample(name, x, y, z) {
    const [i, fx, j, fy, k, fz] = this._locate(x, y, z);
    const [nx, ny] = this.n;
    const a = this.fields[name];
    const idx = (ii, jj, kk) => ii + nx * (jj + ny * kk);
    const c00 = a[idx(i, j, k)] * (1 - fx) + a[idx(i + 1, j, k)] * fx;
    const c10 = a[idx(i, j + 1, k)] * (1 - fx) + a[idx(i + 1, j + 1, k)] * fx;
    const c01 = a[idx(i, j, k + 1)] * (1 - fx) + a[idx(i + 1, j, k + 1)] * fx;
    const c11 = a[idx(i, j + 1, k + 1)] * (1 - fx) + a[idx(i + 1, j + 1, k + 1)] * fx;
    return (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
  }

  velocity(x, y, z, out) {
    out[0] = this.sample('Ux', x, y, z);
    out[1] = this.sample('Uy', x, y, z);
    out[2] = this.sample('Uz', x, y, z);
    return out;
  }
}

/** Display range and colormap of each room scalar. */
export function scalarStyle(field, name) {
  const [lo, hi] = field.ranges[name];
  if (name === 'PMV') {
    // Fixed +-1 scale: contrast inside the comfort band; jet cores (|PMV| > 1) saturate.
    return { lo: -1, hi: 1, cmap: 'puor', unit: '', label: 'PMV (ISO 7730, saturado ±1)' };
  }
  const meta = { T: ['°C', 'Temperatura'], Umag: ['m/s', 'Velocidade |U|'], PPD: ['%', 'PPD (ISO 7730)'] }[name];
  return { lo, hi, cmap: 'viridis', unit: meta[0], label: meta[1] };
}

let dotTexture = null;
function dot() {
  if (dotTexture) return dotTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.9)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  dotTexture = new THREE.CanvasTexture(c);
  return dotTexture;
}

/** Polylines (LineSegments) of pre-integrated streamlines, coloured by a vertex scalar column. */
export function buildStreamlines(buffer, meta, column, range, cmap, zOffset = 0) {
  const v = new Float32Array(buffer);
  const pos = [];
  const col = [];
  const c = new THREE.Color();
  meta.offsets.forEach((o, li) => {
    for (let k = o; k < o + meta.counts[li] - 1; k++) {
      for (const q of [k, k + 1]) {
        pos.push(v[q * 6], v[q * 6 + 1], v[q * 6 + 2] + zOffset);
        mapColor(cmap, (v[q * 6 + column] - range[0]) / (range[1] - range[0]), c);
        col.push(c.r, c.g, c.b);
      }
    }
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55 }));
}

/** Particles moving along duct streamlines using the integrated advection time t. */
export class DuctParticles {
  constructor(buffer, meta, count) {
    this.v = new Float32Array(buffer);
    this.lines = meta.offsets.map((o, i) => ({ o, n: meta.counts[i], T: this.v[(o + meta.counts[i] - 1) * 6 + 5] }));
    this.count = count;
    this.line = new Uint16Array(count);
    this.phase = new Float32Array(count);
    for (let p = 0; p < count; p++) {
      this.line[p] = p % this.lines.length;
      this.phase[p] = Math.random();
    }
    this.geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(count * 3);
    this.col = new Float32Array(count * 3);
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    this.points = new THREE.Points(this.geo, new THREE.PointsMaterial({ size: 0.045, map: dot(), vertexColors: true, transparent: true, alphaTest: 0.2, depthWrite: false }));
    this.points.frustumCulled = false;
    this.column = 3;
    this.range = [0, 1];
  }

  update(simTime) {
    const v = this.v;
    const c = new THREE.Color();
    for (let p = 0; p < this.count; p++) {
      const L = this.lines[this.line[p]];
      const tau = (this.phase[p] * L.T + simTime) % L.T;
      let lo = L.o;
      let hi = L.o + L.n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (v[mid * 6 + 5] <= tau) lo = mid; else hi = mid;
      }
      const t0 = v[lo * 6 + 5];
      const w = Math.min(Math.max((tau - t0) / Math.max(v[hi * 6 + 5] - t0, 1e-9), 0), 1);
      for (let a = 0; a < 3; a++) this.pos[p * 3 + a] = v[lo * 6 + a] * (1 - w) + v[hi * 6 + a] * w;
      const s = v[lo * 6 + this.column] * (1 - w) + v[hi * 6 + this.column] * w;
      mapColor('viridis', (s - this.range[0]) / (this.range[1] - this.range[0]), c);
      this.col[p * 3] = c.r;
      this.col[p * 3 + 1] = c.g;
      this.col[p * 3 + 2] = c.b;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
  }
}

/** Particles advected live through the room velocity field (RK2 midpoint, wall slip). */
export class RoomParticles {
  constructor(field, slots, ret, count, tRange) {
    this.f = field;
    this.slots = slots;
    this.ret = ret;
    this.count = count;
    this.tRange = tRange;
    this.maxAge = 120;
    this.pos = new Float32Array(count * 3);
    this.col = new Float32Array(count * 3);
    this.age = new Float32Array(count);
    this.u = [0, 0, 0];
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    this.points = new THREE.Points(this.geo, new THREE.PointsMaterial({ size: 0.04, map: dot(), vertexColors: true, transparent: true, alphaTest: 0.2, depthWrite: false }));
    this.points.frustumCulled = false;
    // Warm start: spawn at the slots and pre-advect by a random age -> statistically steady cloud.
    for (let p = 0; p < count; p++) {
      this.spawn(p);
      const target = Math.random() * this.maxAge;
      for (let t = 0; t < target; t += 0.5) this.step(p, 0.5);
    }
    this.recolor();
  }

  spawn(p) {
    const s = this.slots[(Math.random() * this.slots.length) | 0];
    for (let a = 0; a < 3; a++) this.pos[p * 3 + a] = s.lo[a] + Math.random() * (s.hi[a] - s.lo[a]);
    this.pos[p * 3 + 2] = s.hi[2] - 0.04;
    this.age[p] = 0;
  }

  step(p, dt) {
    const f = this.f;
    const u = this.u;
    const i3 = p * 3;
    let [x, y, z] = [this.pos[i3], this.pos[i3 + 1], this.pos[i3 + 2]];
    f.velocity(x, y, z, u);
    const speed = Math.hypot(u[0], u[1], u[2]);
    // Sub-step so a particle never moves more than ~2 cm per update.
    const nsub = Math.max(1, Math.ceil((speed * dt) / 0.02));
    const h = dt / nsub;
    for (let s = 0; s < nsub; s++) {
      f.velocity(x, y, z, u);
      const mx = x + 0.5 * h * u[0];
      const my = y + 0.5 * h * u[1];
      const mz = z + 0.5 * h * u[2];
      f.velocity(mx, my, mz, u);
      x += h * u[0];
      y += h * u[1];
      z += h * u[2];
      const r = this.ret;
      if (x >= r.lo[0] && x <= r.hi[0] && y <= r.hi[1] && z >= r.lo[2] && z <= r.hi[2]) { this.spawn(p); return; }
      x = Math.min(Math.max(x, f.lo[0]), f.hi[0]);
      y = Math.min(Math.max(y, f.lo[1]), f.hi[1]);
      z = Math.min(Math.max(z, f.lo[2]), f.hi[2]);
    }
    this.pos[i3] = x;
    this.pos[i3 + 1] = y;
    this.pos[i3 + 2] = z;
    this.age[p] += dt;
    if (this.age[p] > this.maxAge || speed < 1e-4) this.spawn(p);
  }

  recolor() {
    const c = new THREE.Color();
    for (let p = 0; p < this.count; p++) {
      const t = this.f.sample('T', this.pos[p * 3], this.pos[p * 3 + 1], this.pos[p * 3 + 2]);
      mapColor('viridis', (t - this.tRange[0]) / (this.tRange[1] - this.tRange[0]), c);
      this.col[p * 3] = c.r;
      this.col[p * 3 + 1] = c.g;
      this.col[p * 3 + 2] = c.b;
    }
    this.geo.attributes.color.needsUpdate = true;
  }

  update(dt) {
    for (let p = 0; p < this.count; p++) this.step(p, dt);
    this.recolor();
    this.geo.attributes.position.needsUpdate = true;
  }
}

/** Axis-aligned slice plane through the room coloured by a sampled scalar. */
export class SlicePlane {
  constructor(field, axis) {
    this.f = field;
    this.axis = axis; // 0 = x, 1 = y, 2 = z
    const [a, b] = [0, 1, 2].filter((k) => k !== axis);
    this.ab = [a, b];
    this.na = field.n[a] * 2;
    this.nb = field.n[b] * 2;
    const geo = new THREE.BufferGeometry();
    const nv = (this.na + 1) * (this.nb + 1);
    this.pos = new Float32Array(nv * 3);
    this.col = new Float32Array(nv * 3);
    const idx = [];
    for (let j = 0; j < this.nb; j++) {
      for (let i = 0; i < this.na; i++) {
        const q = j * (this.na + 1) + i;
        idx.push(q, q + 1, q + this.na + 1, q + 1, q + this.na + 2, q + this.na + 1);
      }
    }
    geo.setIndex(idx);
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    this.geo = geo;
    this.mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }));
  }

  update(value, name, style) {
    const f = this.f;
    const [a, b] = this.ab;
    const c = new THREE.Color();
    const p = [0, 0, 0];
    let q = 0;
    for (let j = 0; j <= this.nb; j++) {
      for (let i = 0; i <= this.na; i++) {
        p[this.axis] = value;
        p[a] = f.lo[a] + (i / this.na) * (f.hi[a] - f.lo[a]);
        p[b] = f.lo[b] + (j / this.nb) * (f.hi[b] - f.lo[b]);
        this.pos.set(p, q * 3);
        mapColor(style.cmap, (f.sample(name, p[0], p[1], p[2]) - style.lo) / (style.hi - style.lo), c);
        this.col[q * 3] = c.r;
        this.col[q * 3 + 1] = c.g;
        this.col[q * 3 + 2] = c.b;
        q++;
      }
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
    this.geo.computeBoundingSphere();
  }
}
