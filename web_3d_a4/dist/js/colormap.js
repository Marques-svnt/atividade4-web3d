// Colorblind-safe colormaps: viridis (sequential) and PuOr (diverging, for PMV).
import * as THREE from 'three';

const STOPS = {
  viridis: ['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'],
  puor: ['#542788', '#8073ac', '#b2abd2', '#d8daeb', '#f7f7f7', '#fee0b6', '#fdb863', '#e08214', '#b35806'],
};

const LUTS = Object.fromEntries(Object.entries(STOPS).map(([k, hexes]) => [k, hexes.map((h) => new THREE.Color(h))]));

/** Writes the colour of normalised value t (clamped to [0,1]) into `out`. */
export function mapColor(name, t, out) {
  const lut = LUTS[name];
  const f = Math.min(Math.max(Number.isFinite(t) ? t : 0, 0), 1) * (lut.length - 1);
  const i = Math.min(Math.floor(f), lut.length - 2);
  return out.copy(lut[i]).lerp(lut[i + 1], f - i);
}

/** CSS linear-gradient string for the colourbar. */
export function cssGradient(name) {
  return `linear-gradient(to right, ${STOPS[name].join(', ')})`;
}
