"""Tests for the OpenFOAM -> web dataset exporter (web_3d_a4/export_cfd_web_data.py)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

WEB_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WEB_DIR))

import export_cfd_web_data as ex

finite = st.floats(min_value=-3.0, max_value=3.0, allow_nan=False)


@settings(max_examples=40, deadline=None)
@given(ux=finite, uy=finite, uz=finite)
def test_rk4_uniform_field_is_straight_and_timed(ux: float, uy: float, uz: float) -> None:
    """Uniform U: streamline is a straight line and t = arc length / |U|."""
    u = np.array([ux, uy, uz])
    speed = float(np.linalg.norm(u))
    if speed < 1e-3:
        return
    lines, times, codes = ex.integrate_streamlines(
        np.zeros((1, 3)), lambda p: np.tile(u, (len(p), 1)),
        project=lambda _o, n: n, target=lambda p: np.zeros(len(p), dtype=bool),
        ds=0.05, max_len=1.0, min_speed=1e-6,
    )
    pts, t = lines[0], times[0]
    assert codes[0] == ex.MAX_LENGTH
    np.testing.assert_allclose(np.cross(pts, u), 0.0, atol=1e-9)
    np.testing.assert_allclose(t, np.linalg.norm(pts, axis=1) / speed, rtol=1e-9, atol=1e-12)


boxes_l = np.array([[[0.0, 0.0, 0.0], [2.0, 0.5, 0.2]], [[1.5, 0.0, 0.0], [2.0, 3.0, 0.2]]])
coord = st.floats(min_value=-1.0, max_value=4.0, allow_nan=False)


@settings(max_examples=200, deadline=None)
@given(x=coord, y=coord, z=coord, i=st.integers(0, 1))
def test_projection_stays_in_fluid(x: float, y: float, z: float, i: int) -> None:
    """Projected positions always lie in the box union (L-shaped duct)."""
    old = boxes_l[i].mean(axis=0)[None, :]
    out = ex.project_into_boxes(old, np.array([[x, y, z]]), boxes_l)
    assert ex.inside_boxes(out, boxes_l).all()


def test_geo_boxes_match_ducts_model() -> None:
    """ducts.geo yields the 6 fluid rectangles extruded 0.20 m."""
    boxes = ex.parse_geo_duct_boxes(ex.A4_DIR / "openfoam_ducts" / "ducts.geo")
    assert boxes.shape == (6, 2, 3)
    np.testing.assert_allclose(boxes[:, 1, 2] - boxes[:, 0, 2], 0.20)


@pytest.fixture(scope="module")
def exported(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict]:
    """Runs the full exporter once against the real OpenFOAM cases."""
    out = tmp_path_factory.mktemp("data")
    ex.main(["--out-dir", str(out)])
    return out, json.loads((out / "scene.json").read_text(encoding="utf-8"))


def test_payload_size_and_finiteness(exported: tuple[Path, dict]) -> None:
    """Total payload <= 4 MB and all binaries finite."""
    out, scene = exported
    total = sum(f.stat().st_size for f in out.iterdir())
    assert total <= 4_000_000
    for f in ("room_grid.bin", "streamlines_room.bin", "streamlines_ducts.bin"):
        assert np.isfinite(np.fromfile(out / f, dtype=np.float32)).all()
    assert scene["room_cfd"]["grid"]["shape_xyz"] == [40, 41, 27]


def test_room_kpis_match_summary(exported: tuple[Path, dict]) -> None:
    """Occupied-zone means recomputed from the exported source fields match cfd_summary_a4.json."""
    _, scene = exported
    for key, row in scene["room_cfd"]["summary_check"].items():
        assert row["abs_diff"] <= 0.06, key


def test_room_grid_velocity_magnitude_consistent(exported: tuple[Path, dict]) -> None:
    """|U| field equals the norm of the exported (Ux, Uy, Uz)."""
    out, scene = exported
    n = int(np.prod(scene["room_cfd"]["grid"]["shape_xyz"]))
    g = np.fromfile(out / "room_grid.bin", dtype=np.float32).reshape(7, n)
    np.testing.assert_allclose(np.linalg.norm(g[:3], axis=0), g[3], rtol=1e-5, atol=1e-6)


def test_duct_streamlines_reach_all_diffusers(exported: tuple[Path, dict]) -> None:
    """At least 90% of duct seeds end at an outlet and every diffuser is reached."""
    _, scene = exported
    d = scene["duct_cfd"]
    assert d["stop_reasons"]["reached_outlet"] >= 0.9 * len(d["counts"])
    assert all(v > 0 for v in d["lines_per_outlet"].values())
