import json
import os
from pathlib import Path

import pytest

HERE = Path(__file__).parent
FIXTURES = HERE / "fixtures"
GOLDEN = HERE / "golden"


def fixture_text(name: str) -> str:
    return (FIXTURES / name).read_text()


def check_golden(name: str, actual: str) -> None:
    """Compare text with tests/golden/<name>. UPDATE_GOLDEN=1 rewrites the file."""
    path = GOLDEN / name
    if os.environ.get("UPDATE_GOLDEN") == "1":
        path.write_text(actual)
    if not path.exists():
        pytest.fail(f"no golden file {path}; run with UPDATE_GOLDEN=1 to create it")
    assert actual == path.read_text()


def check_golden_json(name: str, actual: dict) -> None:
    check_golden(name, json.dumps(actual, indent=2, ensure_ascii=False) + "\n")
