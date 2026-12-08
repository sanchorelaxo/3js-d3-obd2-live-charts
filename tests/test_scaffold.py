"""Scaffold contract: vendored OBD plumbing and the server package are importable."""

import importlib
import importlib.util
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
VENDOR = REPO / "vendor"


def test_vendor_package_exposes_spp():
    spp = importlib.import_module("vendor.spp")
    assert hasattr(spp, "SPP")
    assert hasattr(spp, "open_spp")


def test_vendored_obd_imports_as_top_level_obd():
    # The fork uses absolute `from obd.utils import ...` imports, so it only
    # loads under the top-level name `obd` (vendor/__init__.py puts vendor/ on
    # sys.path). Prove the resolved module is the copy in this repo, not a
    # python-OBD pulled in from site-packages.
    obd = importlib.import_module("obd")

    origin = Path(importlib.util.find_spec("obd").origin).resolve()
    assert (VENDOR / "obd" / "__init__.py") == origin
    assert obd.OBD is not None
    # `obd.commands` is the Commands instance the package exports (PID table),
    # not the commands module, and the signal names live on that instance.
    assert obd.commands.RPM is not None
    assert obd.commands.SPEED is not None
    assert obd.commands.ENGINE_LOAD is not None


def test_app_code_never_imports_the_vendor_copy_by_its_other_name():
    # `vendor.obd` and `obd` are two module objects for the same files, so
    # mixing them yields two OBDStatus enums. Application code must use one
    # name only.
    offenders = [
        str(path.relative_to(REPO))
        for path in (REPO / "server").rglob("*.py")
        if "vendor.obd" in path.read_text() or "from vendor import obd" in path.read_text()
    ]
    assert offenders == []


def test_server_package_and_static_dir_exist():
    server = importlib.import_module("server")
    static = Path(server.__file__).parent / "static"
    assert static.is_dir()
