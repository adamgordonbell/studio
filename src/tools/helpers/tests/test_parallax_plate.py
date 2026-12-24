"""src/tools/helpers/parallax-plate.py on synthetic frames: blank samples are left out, and a plate that is dark just inside
the person's outline (the halo a bad fill leaves) is told apart from a clean one. `just test-plate`."""
import importlib.util
import pathlib

import numpy as np

spec = importlib.util.spec_from_file_location(
    "parallax_plate", pathlib.Path(__file__).resolve().parents[1] / "parallax-plate.py")
pp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pp)

W, H = 640, 360


def room():
    """A room: a wall with a soft gradient and some shelves (stripes)."""
    y, x = np.mgrid[0:H, 0:W]
    g = 120 + 40 * x / W + 10 * np.sin(x / 9.0) * (y % 60 < 20)
    return np.repeat(g[..., None], 3, -1).astype(np.float32)


def matte():
    """A head and shoulders in the middle of the frame: 1 on the person."""
    y, x = np.mgrid[0:H, 0:W]
    head = ((x - W / 2) / 60) ** 2 + ((y - 120) / 75) ** 2 < 1
    body = (np.abs(x - W / 2) < 150) & (y > 190)
    return (head | body).astype(np.float32)


def test_blank_frames_are_no_picture():
    assert pp.blank(np.full((H, W, 3), 14, np.uint8))
    assert pp.blank(np.zeros((H, W, 3), np.uint8))
    assert not pp.blank(room().astype(np.uint8))


def test_a_clean_plate_passes_the_edge_check():
    e = pp.edge_error(room(), matte(), W)
    assert e is not None and e < pp.EDGE_LIMIT


def test_a_plate_black_where_the_person_sits_fails_the_edge_check():
    # what blank samples made of the kubecon agents take: the person's place in the plate filled near black
    m = matte()
    plate = room()
    hole = pp.cv2.dilate((m > 0).astype(np.uint8), pp.disc(0.01 * W)) > 0
    plate[hole] = 0
    e = pp.edge_error(plate, m, W)
    assert e is not None and e > pp.EDGE_LIMIT


def test_no_person_no_edge_check():
    assert pp.edge_error(room(), np.zeros((H, W), np.float32), W) is None
