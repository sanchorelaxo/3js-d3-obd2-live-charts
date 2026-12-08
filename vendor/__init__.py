"""Vendored OBD plumbing (verbatim copies of the pyobd checkout).

`spp.py` and `obd/` are copied byte-for-byte from
`/home/rjodouin/Documents/git/pyobd` and must stay verbatim so they can be
refreshed with a plain `rsync`/`cp` when the upstream fork changes.

The vendored python-OBD fork uses absolute imports (`from obd.utils import ...`),
so it only loads under the top-level name `obd`. This package puts its own
directory on `sys.path` once, which makes `import obd` resolve to
`vendor/obd` without touching the vendored source. Import the library as
`obd` everywhere; do not import it as `vendor.obd` in application code, or
you get a second module instance with its own `OBDStatus` enum.
"""

import pathlib
import sys

_VENDOR_DIR = str(pathlib.Path(__file__).resolve().parent)
if _VENDOR_DIR not in sys.path:
    sys.path.insert(0, _VENDOR_DIR)
