"""Export compact web datasets from the real OpenFOAM v2512 cases of Atividade 4.

Reads (read-only) the latest time directory of ``openfoam_room`` (buoyantSimpleFoam,
structured 40x41x27 blockMesh) and ``openfoam_ducts`` (simpleFoam, Gmsh hex mesh),
and writes to ``web_3d_a4/dist/data/``:

* ``room_grid.bin``          Float32 fields [Ux, Uy, Uz, |U|, T, PMV, PPD] on the native
                             cell-centre grid (x-fastest ordering, i + nx*(j + ny*k)).
* ``streamlines_ducts.bin``  Float32 vertices [x, y, z, |U|, p_Pa, t_s] of RK4 streamlines.
* ``streamlines_room.bin``   Float32 vertices [x, y, z, |U|, T_C, t_s] of RK4 streamlines.
* ``scene.json``             Architecture, HVAC network, KPIs, data layout and validation.

No field is synthesised: velocities, temperatures and pressures come from the OpenFOAM
files; PMV/PPD use the same ISO 7730 routine and MRT as ``cfd_postprocess_a4.py``.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from pydantic import BaseModel, Field
from scipy.interpolate import RegularGridInterpolator
from scipy.spatial import cKDTree

REPO_DIR = Path(__file__).resolve().parents[1]
A4_DIR = REPO_DIR / "Atividades" / "Atividade 4"
sys.path.insert(0, str(A4_DIR / "scripts"))

from cfd_postprocess_a4 import (
    _compute_area_weighted_mrt_k,
    compute_fanger_pmv_ppd_array,
    find_latest_time_dir,
    read_foam_scalar_field,
    read_foam_vector_field,
)

logger = logging.getLogger(__name__)

ROOM_FIELDS = ("Ux", "Uy", "Uz", "Umag", "T", "PMV", "PPD")
DUCT_VERTEX_FIELDS = ("x", "y", "z", "Umag", "p", "t")
ROOM_VERTEX_FIELDS = ("x", "y", "z", "Umag", "T", "t")

# Stop-reason codes shared by the vectorised RK4 integrator.
RUNNING, REACHED_TARGET, STAGNATED, MAX_LENGTH = 0, 2, 3, 4
STOP_NAMES = {REACHED_TARGET: "reached_outlet", STAGNATED: "stagnated", MAX_LENGTH: "max_length"}

# Floor-plan openings, partitions and furniture. Mirrors ``draw_floor_plan`` in
# ``Atividades/Atividade 4/cad/layout_a4_cad.py`` (hard-coded there, not in any JSON).
ARCHITECTURE: dict[str, Any] = {
    "wall_ext_thickness_m": 0.14,
    "wall_int_thickness_m": 0.15,
    "ext_paint_hex": "#D8C7A8",
    "varanda": {"x0": -0.50, "y0": 0.0, "x1": 0.0, "y1": 2.82, "railing_h_m": 1.10},
    "partitions": [
        {"id": "quarto_cozinha", "x0": 0.0, "y0": 2.82, "x1": 3.53, "y1": 2.97},
        {"id": "espinha_central", "x0": 3.38, "y0": 0.0, "x1": 3.53, "y1": 5.63},
        {"id": "sala_banheiro_lavabo", "x0": 3.38, "y0": 1.38, "x1": 7.605, "y1": 1.53},
        {"id": "banheiro_lavabo", "x0": 6.33, "y0": 0.0, "x1": 6.505, "y1": 1.53},
    ],
    # axis: wall normal axis; pos: along-wall start; width; sill/top heights [m].
    "openings": [
        {"id": "J_COZ", "kind": "window", "wall": "x0", "start": 3.25, "width": 2.10, "sill": 1.00, "top": 2.20, "curtain": True},
        {"id": "J_QTO", "kind": "window", "wall": "x0", "start": 0.85, "width": 1.85, "sill": 1.00, "top": 2.20, "curtain": True},
        {"id": "J_SALA", "kind": "window", "wall": "x1", "start": 1.70, "width": 1.17, "sill": 1.00, "top": 2.20, "curtain": True},
        {"id": "VITRO_LAV", "label": "Vitrô 0,71", "kind": "window", "wall": "x1", "start": 0.35, "width": 0.71, "sill": 1.60, "top": 2.20, "curtain": False},
        {"id": "P_ENT", "kind": "door", "wall": "x1", "start": 3.65, "width": 0.89, "sill": 0.0, "top": 2.10},
        {"id": "P_VAR", "kind": "door", "wall": "x0", "start": 0.14, "width": 0.72, "sill": 0.0, "top": 2.10},
        {"id": "P_COZ", "kind": "door", "wall": "espinha_central", "start": 3.05, "width": 0.89, "sill": 0.0, "top": 2.10},
        {"id": "P_QTO", "kind": "door", "wall": "espinha_central", "start": 1.85, "width": 0.90, "sill": 0.0, "top": 2.10},
        {"id": "P_WC", "kind": "door", "wall": "espinha_central", "start": 0.25, "width": 0.89, "sill": 0.0, "top": 2.10},
        {"id": "P_LAV", "kind": "door", "wall": "sala_banheiro_lavabo", "start": 6.60, "width": 0.78, "sill": 0.0, "top": 2.10},
    ],
    "shower_glass": {"x": 5.43, "y0": 0.14, "y1": 1.38},
    # Schematic furniture consistent with the survey photos (positions are illustrative).
    "furniture": [
        {"id": "sofa", "room": "sala_estar_jantar", "x0": 3.75, "y0": 3.20, "x1": 4.60, "y1": 5.20, "z1": 0.80, "color": "#6B7280"},
        {"id": "tv_rack", "room": "sala_estar_jantar", "x0": 7.05, "y0": 3.40, "x1": 7.46, "y1": 4.90, "z1": 0.50, "color": "#4B3621"},
        {"id": "smart_tv_43", "room": "sala_estar_jantar", "x0": 7.40, "y0": 3.60, "x1": 7.45, "y1": 4.56, "z0": 0.85, "z1": 1.43, "color": "#111827"},
        {"id": "mesa_jantar", "room": "sala_estar_jantar", "x0": 5.30, "y0": 1.90, "x1": 6.20, "y1": 2.70, "z0": 0.72, "z1": 0.76, "color": "#8B5E3C"},
        {"id": "cama", "room": "quarto_suite", "x0": 1.30, "y0": 0.40, "x1": 2.90, "y1": 2.40, "z1": 0.55, "color": "#E5E7EB"},
        {"id": "escrivaninha", "room": "quarto_suite", "x0": 0.20, "y0": 2.20, "x1": 1.10, "y1": 2.75, "z0": 0.72, "z1": 0.75, "color": "#A47148"},
        {"id": "notebook", "room": "quarto_suite", "x0": 0.45, "y0": 2.35, "x1": 0.80, "y1": 2.60, "z0": 0.75, "z1": 0.77, "color": "#9CA3AF"},
        {"id": "bancada_cozinha", "room": "cozinha", "x0": 1.20, "y0": 5.00, "x1": 3.30, "y1": 5.49, "z1": 0.90, "color": "#CBD5E1"},
        {"id": "refrigerador", "room": "cozinha", "x0": 0.20, "y0": 4.80, "x1": 0.90, "y1": 5.49, "z1": 1.80, "color": "#F3F4F6"},
    ],
}


class ExportSettings(BaseModel):
    """Exporter configuration (paths and numerical integration controls)."""

    a4_dir: Path = A4_DIR
    out_dir: Path = REPO_DIR / "web_3d_a4" / "dist" / "data"
    max_payload_bytes: int = Field(default=4_000_000, gt=0)
    plenum_visual_z_offset_m: float = Field(default=0.40, ge=0.0)
    room_ds_m: float = Field(default=0.02, gt=0.0)
    room_max_len_m: float = Field(default=50.0, gt=0.0)
    room_seeds_per_slot: int = Field(default=6, gt=0)
    room_store_stride: int = Field(default=3, gt=0)
    duct_ds_m: float = Field(default=0.01, gt=0.0)
    duct_max_len_m: float = Field(default=12.0, gt=0.0)
    duct_seeds_x: int = Field(default=16, gt=0)
    duct_seeds_z: int = Field(default=4, gt=0)
    duct_store_stride: int = Field(default=2, gt=0)
    min_speed_m_s: float = Field(default=1e-4, gt=0.0)
    summary_tol_v_m_s: float = Field(default=5e-4, gt=0.0)
    summary_tol_t_c: float = Field(default=5e-3, gt=0.0)
    summary_tol_pmv: float = Field(default=5e-3, gt=0.0)
    summary_tol_ppd_pct: float = Field(default=0.06, gt=0.0)


# ---------------------------------------------------------------------------
# OpenFOAM / Gmsh dictionary parsers
# ---------------------------------------------------------------------------


def parse_block_mesh(block_mesh_dict: Path) -> tuple[np.ndarray, np.ndarray, tuple[int, int, int]]:
    """Parses a single-block, uniformly graded ``blockMeshDict``.

    Args:
        block_mesh_dict: Path to ``system/blockMeshDict``.

    Returns:
        Tuple ``(lo, hi, (nx, ny, nz))`` with the domain bounds [m] and cell counts.

    Raises:
        ValueError: If the dictionary is not a single uniform hex block.
    """
    txt = block_mesh_dict.read_text(encoding="utf-8")
    vblock = re.search(r"vertices\s*\((.*?)\);", txt, re.DOTALL)
    hexes = re.findall(r"hex\s*\([\d\s]+\)\s*\((\d+)\s+(\d+)\s+(\d+)\)\s*simpleGrading\s*\(([^)]*)\)", txt)
    if vblock is None or len(hexes) != 1:
        raise ValueError(f"Expected exactly one hex block in {block_mesh_dict}")
    grading = [float(g) for g in hexes[0][3].split()]
    if grading != [1.0, 1.0, 1.0]:
        raise ValueError(f"Non-uniform grading {grading} not supported for the regular web grid.")
    verts = np.array(re.findall(r"\(\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s*\)", vblock.group(1)), dtype=float)
    n = tuple(int(c) for c in hexes[0][:3])
    return verts.min(axis=0), verts.max(axis=0), (n[0], n[1], n[2])


def parse_toposet_boxes(topo_set_dict: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """Extracts ``boxTo*`` selections from ``topoSetDict`` keyed by set name.

    Args:
        topo_set_dict: Path to ``system/topoSetDict``.

    Returns:
        Mapping ``name -> (lo, hi)`` for every entry that defines a ``box``.
    """
    txt = topo_set_dict.read_text(encoding="utf-8")
    pat = re.compile(
        r"name\s+(\w+);[^{}]*?sourceInfo\s*\{\s*box\s*\(([^)]*)\)\s*\(([^)]*)\)\s*;",
        re.DOTALL,
    )
    return {m.group(1): (np.fromstring(m.group(2), sep=" "), np.fromstring(m.group(3), sep=" ")) for m in pat.finditer(txt)}


def parse_geo_duct_boxes(geo_path: Path) -> np.ndarray:
    """Reads the fluid planform rectangles of ``ducts.geo`` as axis-aligned boxes.

    Only ``Rectangle`` entities fused into the fluid domain (ids 1-6) are kept; damper
    footprints (7, 8) lie inside them. Height comes from the ``Extrude`` vector.

    Args:
        geo_path: Path to ``openfoam_ducts/ducts.geo``.

    Returns:
        Array ``(M, 2, 3)`` of ``[lo, hi]`` box corners [m].

    Raises:
        ValueError: If rectangles or extrusion height cannot be parsed.
    """
    txt = geo_path.read_text(encoding="utf-8")
    union_ids = re.search(r"BooleanUnion\{\s*Surface\{(\d+)\};\s*Delete;\s*\}\{\s*Surface\{([\d,\s]+)\}", txt)
    ext = re.search(r"Extrude\s*\{\s*0\s*,\s*0\s*,\s*([\d.]+)\s*\}", txt)
    if union_ids is None or ext is None:
        raise ValueError(f"Could not parse fluid union / extrusion in {geo_path}")
    ids = {int(union_ids.group(1)), *(int(s) for s in union_ids.group(2).split(","))}
    h = float(ext.group(1))
    boxes = []
    for m in re.finditer(r"Rectangle\((\d+)\)\s*=\s*\{([^}]*)\};", txt):
        if int(m.group(1)) in ids:
            x, y, z, dx, dy = (float(v) for v in m.group(2).split(","))
            boxes.append([[x, y, z], [x + dx, y + dy, z + h]])
    if len(boxes) != len(ids):
        raise ValueError(f"Found {len(boxes)} of {len(ids)} fluid rectangles in {geo_path}")
    return np.array(boxes)


def inside_boxes(points: np.ndarray, boxes: np.ndarray) -> np.ndarray:
    """Vectorised point-in-union-of-boxes test.

    Args:
        points: ``(N, 3)`` coordinates.
        boxes: ``(M, 2, 3)`` box corners.

    Returns:
        Boolean mask ``(N,)``.
    """
    p = points[:, None, :]
    return np.any(np.all((p >= boxes[None, :, 0, :]) & (p <= boxes[None, :, 1, :]), axis=2), axis=1)


# ---------------------------------------------------------------------------
# Streamline integration (vectorised RK4, arc-length controlled step)
# ---------------------------------------------------------------------------


def integrate_streamlines(
    seeds: np.ndarray,
    velocity: Callable[[np.ndarray], np.ndarray],
    project: Callable[[np.ndarray, np.ndarray], np.ndarray],
    target: Callable[[np.ndarray], np.ndarray],
    ds: float,
    max_len: float,
    min_speed: float,
) -> tuple[list[np.ndarray], list[np.ndarray], np.ndarray]:
    """Integrates ``dx/dt = U(x)`` with classical RK4 for many seeds at once.

    The time step of each line is ``dt = ds / |U(x)|`` so every step advances ~``ds``
    metres; the accumulated ``t`` is the true advection time [s] along the line.
    A step that crosses a solid wall is projected back onto the fluid domain (slip
    treatment): cell-centred data interpolated/extrapolated within half a cell of a
    wall carries a spurious wall-normal component. Lines end only at a real opening
    (``target``), on stagnation, or at ``max_len``.

    Args:
        seeds: ``(M, 3)`` start points.
        velocity: Field sampler ``(N, 3) -> (N, 3)`` [m/s].
        project: ``(old, new) -> new`` mapping raw RK4 positions into the fluid domain.
        target: Opening test ``(N, 3) -> bool (N,)`` evaluated on the raw position.
        ds: Arc-length step [m].
        max_len: Maximum arc length per line [m].
        min_speed: Speed below which a line is declared stagnated [m/s].

    Returns:
        ``(points, times, stop_codes)``: per-line vertex arrays, per-line times, codes.
    """
    m = len(seeds)
    pos = seeds.astype(float).copy()
    tim = np.zeros(m)
    status = np.full(m, RUNNING)
    paths: list[list[np.ndarray]] = [[p.copy()] for p in pos]
    times: list[list[float]] = [[0.0] for _ in range(m)]
    for _ in range(int(np.ceil(max_len / ds))):
        act = np.flatnonzero(status == RUNNING)
        if act.size == 0:
            break
        x = pos[act]
        k1 = velocity(x)
        speed = np.linalg.norm(k1, axis=1)
        stag = speed < min_speed
        status[act[stag]] = STAGNATED
        act, x, k1, speed = act[~stag], x[~stag], k1[~stag], speed[~stag]
        dt = (ds / speed)[:, None]
        k2 = velocity(x + 0.5 * dt * k1)
        k3 = velocity(x + 0.5 * dt * k2)
        k4 = velocity(x + dt * k3)
        raw = x + dt / 6.0 * (k1 + 2.0 * k2 + 2.0 * k3 + k4)
        hit = target(raw)
        x_new = np.where(hit[:, None], raw, project(x, raw))
        pos[act] = x_new
        tim[act] += dt[:, 0]
        for idx, p, t in zip(act, x_new, tim[act], strict=True):
            paths[idx].append(p.copy())
            times[idx].append(float(t))
        status[act[hit]] = REACHED_TARGET
    status[status == RUNNING] = MAX_LENGTH
    return [np.array(p) for p in paths], [np.array(t) for t in times], status


def project_into_boxes(old: np.ndarray, new: np.ndarray, boxes: np.ndarray) -> np.ndarray:
    """Keeps ``new`` if inside the box union, else clamps it into the box holding ``old``.

    Args:
        old: ``(N, 3)`` previous positions (inside the union).
        new: ``(N, 3)`` raw candidate positions.
        boxes: ``(M, 2, 3)`` box corners.

    Returns:
        ``(N, 3)`` positions inside the union of boxes.
    """
    out = new.copy()
    bad = ~inside_boxes(new, boxes)
    if bad.any():
        o = old[bad][:, None, :]
        member = np.all((o >= boxes[None, :, 0]) & (o <= boxes[None, :, 1]), axis=2)
        k = np.argmax(member, axis=1)  # first box containing the old point
        out[bad] = np.clip(new[bad], boxes[k, 0], boxes[k, 1])
    return out


def pack_lines(
    lines: list[np.ndarray],
    times: list[np.ndarray],
    scalars: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
    stride: int,
    z_offset: float = 0.0,
) -> tuple[np.ndarray, list[int], list[int]]:
    """Decimates lines and packs ``[x, y, z, s1, s2, t]`` Float32 vertices.

    Args:
        lines: Per-line ``(n, 3)`` vertices.
        times: Per-line ``(n,)`` advection times [s].
        scalars: Sampler returning two ``(n,)`` scalar arrays at vertices.
        stride: Keep every ``stride``-th vertex (last vertex always kept).
        z_offset: Visual offset added to z after sampling [m].

    Returns:
        ``(vertices, offsets, counts)`` with ``vertices`` shaped ``(V, 6)``.
    """
    chunks, offsets, counts, cursor = [], [], [], 0
    for pts, ts in zip(lines, times, strict=True):
        if len(pts) < 2:
            continue
        keep = np.unique(np.r_[np.arange(0, len(pts), stride), len(pts) - 1])
        p, t = pts[keep], ts[keep]
        s1, s2 = scalars(p)
        chunk = np.column_stack([p[:, 0], p[:, 1], p[:, 2] + z_offset, s1, s2, t]).astype(np.float32)
        chunks.append(chunk)
        offsets.append(cursor)
        counts.append(len(chunk))
        cursor += len(chunk)
    return np.vstack(chunks), offsets, counts


# ---------------------------------------------------------------------------
# Room case (buoyantSimpleFoam)
# ---------------------------------------------------------------------------


def load_room_grid(case: Path) -> dict[str, Any]:
    """Loads the room case on its native regular cell-centre grid.

    Args:
        case: ``openfoam_room`` directory.

    Returns:
        Dict with axes ``x, y, z`` (local frame), ``U`` ``(nx, ny, nz, 3)``,
        ``T_c`` ``(nx, ny, nz)``, ``time_dir`` and flat cell-centre arrays.

    Raises:
        FileNotFoundError: If cell centres were not written for the latest time.
        ValueError: If the cells do not lie on the expected regular lattice.
    """
    tdir = find_latest_time_dir(case)
    for name in ("Cx", "Cy", "Cz", "U", "T"):
        if not (tdir / name).exists():
            raise FileNotFoundError(f"{tdir / name} missing (run writeCellCentres / finish the solver run).")
    lo, hi, (nx, ny, nz) = parse_block_mesh(case / "system" / "blockMeshDict")
    axes = [lo[d] + (np.arange(n) + 0.5) * (hi[d] - lo[d]) / n for d, n in enumerate((nx, ny, nz))]
    cx, cy, cz = (read_foam_scalar_field(tdir / c) for c in ("Cx", "Cy", "Cz"))
    if cx.size != nx * ny * nz:
        raise ValueError(f"Cell count {cx.size} != {nx}x{ny}x{nz}")
    shape = (nz, ny, nx)  # blockMesh ordering: x fastest, then y, then z
    for arr, ax, bshape in ((cx, axes[0], (1, 1, nx)), (cy, axes[1], (1, ny, 1)), (cz, axes[2], (nz, 1, 1))):
        if not np.allclose(arr.reshape(shape), ax.reshape(bshape), atol=1e-6):
            raise ValueError("Room cell centres are not on the blockMesh lattice (unexpected ordering).")
    u = read_foam_vector_field(tdir / "U").reshape(*shape, 3).transpose(2, 1, 0, 3)
    t_c = (read_foam_scalar_field(tdir / "T") - 273.15).reshape(shape).transpose(2, 1, 0)
    return {"x": axes[0], "y": axes[1], "z": axes[2], "lo": lo, "hi": hi, "U": u, "T_c": t_c,
            "time_dir": tdir.name, "cx": cx, "cy": cy, "cz": cz}


def room_mrt_c(case: Path) -> float:
    """Area-weighted MRT [degC] exactly as ``cfd_postprocess_a4.run_postprocess``.

    Raises:
        FileNotFoundError: If the ``avgT_*`` surface averages are missing (no silent fallback).
    """
    if not sorted((case / "postProcessing").glob("avgT_*/**/surfaceFieldValue.dat")):
        raise FileNotFoundError(f"No avgT_* surfaceFieldValue.dat under {case / 'postProcessing'}")
    return _compute_area_weighted_mrt_k(case, float("nan")) - 273.15


def check_against_summary(grid: dict[str, Any], pmv: np.ndarray, ppd: np.ndarray, summary: dict[str, Any],
                          s: ExportSettings) -> dict[str, dict[str, float]]:
    """Recomputes the occupied-zone KPIs with the summary's mask and compares them.

    Raises:
        ValueError: If the CFD fields and ``cfd_summary_a4.json`` disagree (stale summary).
    """
    cx, cy, cz = grid["cx"], grid["cy"], grid["cz"]
    x_hi, y_hi = float(cx.max()) - 0.25, float(cy.max()) - 0.25
    occ = (cx >= 0.30) & (cx <= x_hi) & (cy >= 0.30) & (cy <= y_hi) & (cz >= 0.10) & (cz <= 1.80)
    flat = lambda a: a.transpose(2, 1, 0).ravel()
    v = np.linalg.norm(grid["U"], axis=3)
    got = {
        "occ_zone_v_mean_m_s": float(flat(v)[occ].mean()),
        "occ_zone_t_mean_c": float(flat(grid["T_c"])[occ].mean()),
        "pmv_mean": float(flat(pmv)[occ].mean()),
        "ppd_mean_pct": float(flat(ppd)[occ].mean()),
    }
    tol = {"occ_zone_v_mean_m_s": s.summary_tol_v_m_s, "occ_zone_t_mean_c": s.summary_tol_t_c,
           "pmv_mean": s.summary_tol_pmv, "ppd_mean_pct": s.summary_tol_ppd_pct}
    report = {}
    for key, val in got.items():
        ref = float(summary[key])
        report[key] = {"export": round(val, 5), "summary": ref, "abs_diff": round(abs(val - ref), 6)}
        if abs(val - ref) > tol[key]:
            raise ValueError(f"{key}: fields give {val:.5f}, cfd_summary_a4.json has {ref} (stale summary or case?).")
    return report


def room_slot_seeds(boxes: dict[str, tuple[np.ndarray, np.ndarray]], per_slot: int, dz_below: float) -> tuple[np.ndarray, list[dict[str, Any]]]:
    """Places seeds along each Coanda slot of the two ceiling diffusers (local frame)."""
    seeds, slots = [], []
    for name in sorted(k for k in boxes if k.startswith("fset_inlet_D_SALA")):
        lo, hi = boxes[name]
        long_axis = 0 if (hi[0] - lo[0]) > (hi[1] - lo[1]) else 1
        frac = (np.arange(per_slot) + 0.5) / per_slot
        pts = np.repeat(((lo + hi) / 2)[None, :], per_slot, axis=0)
        pts[:, long_axis] = lo[long_axis] + frac * (hi[long_axis] - lo[long_axis])
        pts[:, 2] = hi[2] - 0.005 - dz_below
        seeds.append(pts)
        slots.append({"id": name.removeprefix("fset_inlet_"), "lo": lo.round(4).tolist(), "hi": hi.round(4).tolist()})
    return np.vstack(seeds), slots


def export_room(s: ExportSettings, summary: dict[str, Any], x0: float, y0: float) -> dict[str, Any]:
    """Exports the room grid binary and room streamlines; returns their metadata."""
    case = s.a4_dir / "openfoam_room"
    grid = load_room_grid(case)
    nx, ny, nz = len(grid["x"]), len(grid["y"]), len(grid["z"])
    vmag = np.linalg.norm(grid["U"], axis=3)
    mrt = room_mrt_c(case)
    pmv, ppd = compute_fanger_pmv_ppd_array(grid["T_c"], np.full_like(grid["T_c"], mrt), vmag, rh_pct=50.0, clo=0.5, met=1.2)
    comparison = check_against_summary(grid, pmv, ppd, summary["room_cfd"], s)

    fields = [grid["U"][..., 0], grid["U"][..., 1], grid["U"][..., 2], vmag, grid["T_c"], pmv, ppd]
    blob = np.stack([f.transpose(2, 1, 0).ravel() for f in fields]).astype(np.float32)  # x-fastest
    (s.out_dir / "room_grid.bin").write_bytes(blob.tobytes())

    interps = [RegularGridInterpolator((grid["x"], grid["y"], grid["z"]), f, bounds_error=False, fill_value=None)
               for f in (*(grid["U"][..., d] for d in range(3)), grid["T_c"])]
    lo, hi = grid["lo"], grid["hi"]
    boxes = parse_toposet_boxes(case / "system" / "topoSetDict")
    ret_lo, ret_hi = boxes["fset_outlet_return"]
    ret_hi = ret_hi + np.array([0.0, 0.12, 0.0])  # capture within ~1 cell of the wall grille

    def vel(p: np.ndarray) -> np.ndarray:
        q = np.clip(p, lo, hi)
        return np.column_stack([f(q) for f in interps[:3]])

    seeds, slots = room_slot_seeds(boxes, s.room_seeds_per_slot, dz_below=0.03)
    lines, times, codes = integrate_streamlines(
        seeds, vel,
        project=lambda _old, new: np.clip(new, lo, hi),
        target=lambda p: np.all((p >= ret_lo) & (p <= ret_hi), axis=1),
        ds=s.room_ds_m, max_len=s.room_max_len_m, min_speed=s.min_speed_m_s,
    )

    def scal(p: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        u = vel(p)
        return np.linalg.norm(u, axis=1), interps[3](np.clip(p, lo, hi))

    verts, offs, cnts = pack_lines(lines, times, scal, s.room_store_stride)
    verts[:, 0] += x0
    verts[:, 1] += y0
    (s.out_dir / "streamlines_room.bin").write_bytes(verts.tobytes())

    occ_lo, occ_hi = boxes["cset_occ"]
    return {
        "grid": {
            "file": "room_grid.bin", "dtype": "float32", "fields": list(ROOM_FIELDS), "shape_xyz": [nx, ny, nz],
            "ordering": "i + nx*(j + ny*k), one contiguous block per field",
            "origin_cell_centre_local": [float(grid["x"][0]), float(grid["y"][0]), float(grid["z"][0])],
            "spacing": [float(grid["x"][1] - grid["x"][0]), float(grid["y"][1] - grid["y"][0]), float(grid["z"][1] - grid["z"][0])],
            "domain_local_lo": lo.tolist(), "domain_local_hi": hi.tolist(),
            "global_offset_xy": [x0, y0], "time_dir": grid["time_dir"],
            "pmv_inputs": {"tr_c_area_weighted_mrt": round(mrt, 3), "rh_pct": 50.0, "clo": 0.5, "met": 1.2},
            "ranges": {name: [float(blob[i].min()), float(blob[i].max())] for i, name in enumerate(ROOM_FIELDS)},
        },
        "streamlines": {
            "file": "streamlines_room.bin", "dtype": "float32", "vertex_fields": list(ROOM_VERTEX_FIELDS),
            "offsets": offs, "counts": cnts,
            "stop_reasons": {STOP_NAMES[c]: int((codes == c).sum()) for c in STOP_NAMES},
        },
        "slots_local": slots,
        "return_local": {"lo": boxes["fset_outlet_return"][0].tolist(), "hi": boxes["fset_outlet_return"][1].tolist()},
        "window_local": {"lo": boxes["fset_window_so"][0].tolist(), "hi": boxes["fset_window_so"][1].tolist()},
        "occupied_zone_local": {"lo": occ_lo.tolist(), "hi": occ_hi.tolist()},
        "summary_check": comparison,
    }


# ---------------------------------------------------------------------------
# Duct case (simpleFoam)
# ---------------------------------------------------------------------------


def export_ducts(s: ExportSettings, rho: float) -> dict[str, Any]:
    """Integrates duct streamlines from the T1 inlet face on the unstructured mesh.

    Velocity/pressure at arbitrary points use inverse-distance weighting of the 8
    nearest cell centres; the fluid domain is the exact union of the Gmsh boxes.
    """
    case = s.a4_dir / "openfoam_ducts"
    tdir = find_latest_time_dir(case)
    centres = read_foam_vector_field(tdir / "C")
    u = read_foam_vector_field(tdir / "U")
    p_pa = read_foam_scalar_field(tdir / "p") * rho  # kinematic p [m2/s2] -> Pa
    if not (len(centres) == len(u) == len(p_pa)):
        raise ValueError("Duct fields have inconsistent cell counts.")
    tree = cKDTree(centres)
    boxes = parse_geo_duct_boxes(case / "ducts.geo")

    def idw(p: np.ndarray, values: np.ndarray) -> np.ndarray:
        d, idx = tree.query(p, k=8)
        w = 1.0 / np.maximum(d, 1e-9) ** 2
        w /= w.sum(axis=1, keepdims=True)
        return np.einsum("nk,nk...->n...", w, values[idx])

    lo_all, hi_all = boxes[:, 0].min(axis=0), boxes[:, 1].max(axis=0)
    t1 = boxes[np.argmin(boxes[:, 0, 1])]  # trunk T1 starts at the lowest y (evaporator face)
    xs = np.linspace(t1[0, 0], t1[1, 0], s.duct_seeds_x + 2)[1:-1]
    zs = np.linspace(t1[0, 2], t1[1, 2], s.duct_seeds_z + 2)[1:-1]
    seeds = np.array([[x, t1[0, 1] + 0.01, z] for x in xs for z in zs])
    # Open outlet faces of the Gmsh model: end of B_QUARTO (-y) and ends of B_SALA1/2 (+x).
    q_box = min((b for b in boxes if b[0, 0] < 3.0), key=lambda b: b[0, 1])  # B_QUARTO descending leg
    outlets = {
        "D_QUARTO": lambda p: (p[:, 1] < q_box[0, 1]) & (p[:, 0] >= q_box[0, 0]) & (p[:, 0] <= q_box[1, 0]),
        "D_SALA1": lambda p: (p[:, 0] > hi_all[0]) & (np.abs(p[:, 1] - 2.55) <= 0.10),
        "D_SALA2": lambda p: (p[:, 0] > hi_all[0]) & (np.abs(p[:, 1] - 4.55) <= 0.10),
    }
    lines, times, codes = integrate_streamlines(
        seeds, lambda p: idw(p, u),
        project=lambda old, new: project_into_boxes(old, new, boxes),
        target=lambda p: outlets["D_QUARTO"](p) | outlets["D_SALA1"](p) | outlets["D_SALA2"](p),
        ds=s.duct_ds_m, max_len=s.duct_max_len_m, min_speed=s.min_speed_m_s,
    )
    reached = {k: 0 for k in outlets}
    for line in lines:
        end = line[-1:]
        for k, test in outlets.items():
            if bool(test(end)[0]):
                reached[k] += 1
                break

    verts, offs, cnts = pack_lines(
        lines, times, lambda p: (np.linalg.norm(idw(p, u), axis=1), idw(p, p_pa)),
        s.duct_store_stride, z_offset=s.plenum_visual_z_offset_m,
    )
    (s.out_dir / "streamlines_ducts.bin").write_bytes(verts.tobytes())
    return {
        "file": "streamlines_ducts.bin", "dtype": "float32", "vertex_fields": list(DUCT_VERTEX_FIELDS),
        "offsets": offs, "counts": cnts, "time_dir": tdir.name, "rho_kg_m3": rho,
        "stop_reasons": {STOP_NAMES[c]: int((codes == c).sum()) for c in STOP_NAMES},
        "lines_per_outlet": reached,
        "cfd_boxes_true_z": boxes.round(4).tolist(),
        "ranges": {"Umag": [float(verts[:, 3].min()), float(verts[:, 3].max())],
                   "p": [float(verts[:, 4].min()), float(verts[:, 4].max())]},
        "domain_lo": lo_all.tolist(), "domain_hi": hi_all.tolist(),
    }


# ---------------------------------------------------------------------------
# Metadata, validation and CLI
# ---------------------------------------------------------------------------


def build_scene(s: ExportSettings) -> dict[str, Any]:
    """Runs both exports and assembles ``scene.json`` (written by :func:`main`)."""
    cfg = json.loads((s.a4_dir / "config" / "entrada_atividade4.json").read_text(encoding="utf-8"))
    therm = json.loads((s.a4_dir / "results" / "thermal_load_a4.json").read_text(encoding="utf-8"))
    ducts = json.loads((s.a4_dir / "results" / "duct_network_a4.json").read_text(encoding="utf-8"))
    summary = json.loads((s.a4_dir / "results" / "cfd_summary_a4.json").read_text(encoding="utf-8"))
    sala = next(r for r in cfg["residence"]["rooms"] if r["id"] == "sala_estar_jantar")
    rho = float(therm["psychrometrics"]["ins"]["rho_kg_m3"])

    s.out_dir.mkdir(parents=True, exist_ok=True)
    room = export_room(s, summary, float(sala["x0"]), float(sala["y0"]))
    duct_lines = export_ducts(s, rho)

    res = cfg["residence"]
    return {
        "title": cfg["project_title"],
        "academic": {k: cfg["academic_metadata"][k] for k in ("institution", "course", "discipline", "semester")},
        "location": {k: cfg["location"][k] for k in ("city", "latitude_deg", "longitude_deg", "creder_solar_date")},
        "design_conditions": cfg["design_conditions"],
        "envelope": {k: cfg["inmetro_fixed"][k] for k in ("wall_desc", "wall_u_w_m2k", "wall_paint_name", "wall_paint_alpha",
                                                          "roof_desc", "roof_u_w_m2k", "glass_name", "shading_type")},
        "residence": {
            "length_m": res["total_footprint_length_m"], "width_m": res["total_footprint_width_m"],
            "area_m2": res["total_footprint_area_m2"], "ceiling_height_m": res["ceiling_height_m"],
            "plenum_height_m": res["plenum_height_m"],
            "rooms": [{k: r[k] for k in ("id", "name", "conditioned", "x0", "y0", "x1", "y1", "area_m2")} for r in res["rooms"]],
            "orientation": {"-x": "NE", "+x": "SO", "+y": "SE", "-y": "NO", "azimuth_plus_x_deg": 216.0, "azimuth_plus_y_deg": 126.0},
        },
        "architecture": ARCHITECTURE,
        "hvac": {
            "plenum_visual_z_offset_m": s.plenum_visual_z_offset_m,
            "plenum_note": "Dutos do CFD/JSON estão em z=2,40–2,60 m; exibidos +0,40 m no entreforro (2,70–3,10 m).",
            "duct_design": cfg["duct_design"],
            "sections": ducts["sections"], "terminals": ducts["terminals"], "equipment": ducts["equipment"],
            "filtration": ducts["filtration"],
            "balancing": {k: ducts["balancing"][k] for k in ("critical_terminal_id", "critical_dp_pa", "fan_required_esp_pa", "branch_excess_pa")},
            "totals_m3_h": {"supply": ducts["total_supply_airflow_m3_h"], "return": ducts["total_return_airflow_m3_h"],
                            "outdoor_air": ducts["outdoor_air_m3_h"]},
        },
        "kpis": {
            "peak_hour": therm["peak_hour"], "peak": therm["peak_summary"],
            "supply_t_c": therm["psychrometrics"]["ins"]["tbs_c"],
            "esp_required_pa": ducts["equipment"]["required_esp_dirty_pa"], "esp_available_pa": ducts["equipment"]["available_esp_pa"],
            "ducts_cfd": summary["ducts_cfd"], "room_cfd": summary["room_cfd"],
        },
        "room_cfd": room,
        "duct_cfd": duct_lines,
    }


def validate_outputs(s: ExportSettings, scene: dict[str, Any]) -> dict[str, Any]:
    """Checks payload size, finiteness and physical ranges of every binary.

    Raises:
        ValueError: On any violated invariant.
    """
    files = ["room_grid.bin", "streamlines_room.bin", "streamlines_ducts.bin"]
    arrays = {f: np.fromfile(s.out_dir / f, dtype=np.float32) for f in files}
    for f, a in arrays.items():
        if not np.all(np.isfinite(a)):
            raise ValueError(f"{f} contains NaN/Inf")
    nx, ny, nz = scene["room_cfd"]["grid"]["shape_xyz"]
    grid = arrays["room_grid.bin"].reshape(len(ROOM_FIELDS), nx * ny * nz)
    checks = {"T": (10.0, 45.0), "Umag": (0.0, 5.0), "PMV": (-3.0, 3.0), "PPD": (5.0, 100.0)}
    for name, (lo, hi) in checks.items():
        v = grid[ROOM_FIELDS.index(name)]
        if v.min() < lo or v.max() > hi:
            raise ValueError(f"{name} out of physical range [{lo}, {hi}]: [{v.min()}, {v.max()}]")
    for f, meta in (("streamlines_room.bin", scene["room_cfd"]["streamlines"]), ("streamlines_ducts.bin", scene["duct_cfd"])):
        v = arrays[f].reshape(-1, 6)
        if len(v) != sum(meta["counts"]) or not _times_monotone(v[:, 5], meta):
            raise ValueError(f"{f}: vertex count or per-line time monotonicity violated")
    sizes = {f: (s.out_dir / f).stat().st_size for f in files}
    return {"bytes": sizes, "all_finite": True, "physical_ranges_ok": True}


def _times_monotone(t: np.ndarray, meta: dict[str, Any]) -> bool:
    """True if advection time is non-decreasing inside every packed line."""
    return all(np.all(np.diff(t[o:o + c]) >= 0) for o, c in zip(meta["offsets"], meta["counts"], strict=True))


def main(argv: list[str] | None = None) -> dict[str, Any]:
    """CLI entrypoint: export, validate and write ``scene.json``."""
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out-dir", type=Path, default=None)
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    s = ExportSettings() if args.out_dir is None else ExportSettings(out_dir=args.out_dir)

    scene = build_scene(s)
    scene["validation"] = validate_outputs(s, scene)
    scene_path = s.out_dir / "scene.json"
    scene_path.write_text(json.dumps(scene, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    total = sum((s.out_dir / f).stat().st_size for f in (*scene["validation"]["bytes"], "scene.json"))
    if total > s.max_payload_bytes:
        raise ValueError(f"Payload {total} B exceeds {s.max_payload_bytes} B")
    scene["validation"]["total_bytes"] = total
    logger.info("Room time %s | duct time %s | payload %.2f MB", scene["room_cfd"]["grid"]["time_dir"],
                scene["duct_cfd"]["time_dir"], total / 1e6)
    logger.info("Room streamlines: %s | duct lines per outlet: %s", scene["room_cfd"]["streamlines"]["stop_reasons"],
                scene["duct_cfd"]["lines_per_outlet"])
    logger.info("Summary check: %s", scene["room_cfd"]["summary_check"])
    return scene


if __name__ == "__main__":
    main()
