"""The m:ss.t labels the frame checks print (activity.py, deck-layout.py, frame-use.py): a time that rounds up to a
minute is that minute, never 0:60.0. `just test-plate`."""
import importlib.util
import pathlib

import pytest

SCRIPTS = pathlib.Path(__file__).resolve().parents[1]


@pytest.fixture(params=["activity.py", "deck-layout.py", "frame-use.py"])
def clock(request):
    spec = importlib.util.spec_from_file_location(request.param[:-3].replace("-", "_"), SCRIPTS / request.param)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.clock


def test_seconds_that_round_up_to_a_minute_carry(clock):
    assert [clock(s) for s in (59.94, 59.96, 60, 119.97)] == ["0:59.9", "1:00.0", "1:00.0", "2:00.0"]


def test_other_times_read_as_before(clock):
    assert [clock(s) for s in (0, 5.25, 91.5, 754.04)] == ["0:00.0", "0:05.2", "1:31.5", "12:34.0"]
