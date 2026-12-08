"""The dashboard's static contract.

These are structure checks, not a render check: proving the terrain actually
draws needs a browser, and that is the end-to-end task's job. What is worth
pinning here is that the files ship, three.js is vendored (a car with no
internet must still show terrain), and the modules keep the names the rest of
the project refers to.
"""

import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from server.app import create_app

STATIC = Path(__file__).resolve().parent.parent / "static"


def read(relative):
    return (STATIC / relative).read_text()


def test_the_dashboard_entry_point_exists():
    html = read("index.html")

    assert "<canvas" in html
    assert 'type="importmap"' in html
    assert re.search(r'<script[^>]+type="module"', html)


def test_three_js_is_vendored_rather_than_fetched_from_a_cdn():
    files = [STATIC / "index.html", *sorted((STATIC / "js").rglob("*.js"))]

    offenders = [
        path.name
        for path in files
        if path.name != "three.module.js"
        and re.search(r"(src|import\s+.*from\s*)=?\s*['\"]https?://", path.read_text())
    ]

    assert offenders == []


def test_the_vendored_three_build_is_present_and_importable_by_name():
    assert (STATIC / "js" / "vendor" / "three.module.js").stat().st_size > 500_000
    assert (STATIC / "js" / "vendor" / "OrbitControls.js").stat().st_size > 10_000

    html = read("index.html")
    assert '"three"' in html
    assert "vendor/three.module.js" in html


def test_the_terrain_module_exports_the_documented_contract():
    source = read("js/terrain.js")

    assert re.search(r"export class TerrainVisualizer", source)
    assert re.search(r"export function heightToColor", source)
    assert "vertexColors" in source


def test_the_scene_module_exports_the_dashboard():
    source = read("js/dashboard.js")

    assert re.search(r"export class Dashboard3D", source)
    assert "PerspectiveCamera" in source
    assert "WebGLRenderer" in source
    assert "OrbitControls" in source


def test_d3_is_vendored_as_a_pinned_global_rather_than_a_cdn():
    vendor = STATIC / "js" / "vendor" / "d3.v7.min.js"
    assert vendor.stat().st_size > 200_000
    assert "v7.9.0" in vendor.read_text()[:500]  # the header notes the exact version

    html = read("index.html")
    assert "vendor/d3.v7.min.js" in html


def test_the_d3_view_exports_the_same_renderer_contract():
    source = read("js/d3view.js")

    assert re.search(r"export class D3Visualizer", source)
    # The band fill shares three.js's color ramp: d3view colors by the
    # session mean through meanColor, which wraps the same heightToColor.
    assert "meanColor" in source
    assert "bandLayout" in source
    for method in ("build", "update", "trim", "setRange", "invalidate"):
        assert f"{method}(" in source, method


def test_the_d3_view_uses_a_fitted_domain_and_a_front_to_back_depth_cue():
    source = read("js/d3view.js")

    # the x domain is fitted to the visible samples, not the sensor range, via
    # the shared neutral domain module (domain.js) that three.js also uses
    assert "fitDomain" in source
    assert "from './domain.js'" in source
    # the shared vertical scale normalises each sample through the same clamp
    # terrain.js uses for its vertex heights
    assert "normalizeValue" in source
    # and the stack fades front-to-back without inventing new colors
    assert "ridgeOpacity" in source


def test_both_renderers_share_the_domain_and_expose_the_debug_hook():
    terrain = read("js/terrain.js")
    d3view = read("js/d3view.js")
    app = read("js/app.js")

    # both renderers import the same fitDomain from the neutral domain module
    assert "from './domain.js'" in terrain
    assert "from './domain.js'" in d3view
    assert "fitDomain" in terrain
    assert "fitDomain" in d3view

    # both renderers implement the parity hook app.js delegates window.dashboard
    # to, so the browser comparison reads one shape in either mode
    assert re.search(r"debug\s*\(\s*\)\s*\{", terrain)
    assert re.search(r"debug\s*\(\s*\)\s*\{", d3view)
    assert "window.dashboard" in app
    assert "debug: () => terrain.debug()" in app


def test_the_shared_color_ramp_lives_in_one_place_per_renderer():
    terrain = read("js/terrain.js")
    project = read("js/d3project.js")

    # three.js uses terrain.js's ramp; the D3 view uses d3project.js's copy.
    # Both define the same blue-to-red mapping (tests/test_d3view.mjs pins the
    # parity numerically).
    assert re.search(r"export function heightToColor", terrain)
    assert re.search(r"export function heightToColor", project)


def test_a_slice_with_nothing_to_draw_is_not_drawn_as_a_layer():
    terrain = read("js/terrain.js")
    project = read("js/d3project.js")

    # The rule both renderers share: a session with no real sample yet has no
    # layer. d3 draws no ridge for it, so the three.js ribbon (a displaced plane
    # that would otherwise sit flat at zero, looking like a dead signal) is
    # hidden until its first sample lands.
    assert re.search(r"export function hasData", project)
    assert re.search(r"\.mesh\.visible\s*=\s*hasData\(", terrain)


def test_a_rolling_window_places_terrain_columns_by_time():
    terrain = read("js/terrain.js")
    project = read("js/d3project.js")

    # In rolling mode both renderers have to agree on where a sample sits: d3
    # puts every sample at its own ts on the band's axis, so the three.js ribbon
    # reads each column's moment off that same axis instead of spreading its
    # columns by array index. A recording younger than the window then covers
    # only its own part of the band, in both views.
    assert re.search(r"export function timeFraction", project)
    assert re.search(r"export function valueAtTime", project)
    assert re.search(r"export function valueReader", project)
    assert re.search(r"axisFor\(", terrain)
    assert re.search(r"setWindow\(", terrain)
    # The ribbon reads its columns through the reader, which answers a whole
    # ascending pass in one walk. The per-vertex scan it replaced is the shape
    # that cost 210 ms for a single day-long ribbon, so it must not come back.
    assert re.search(r"valueReader\(", terrain)
    assert not re.search(r"valueAtTime\(", terrain)


def test_a_late_session_start_corrects_the_ribbon_it_belongs_to():
    terrain = read("js/terrain.js")
    d3 = read("js/d3view.js")
    data = read("js/data.js")

    # The page can open mid-drive, so a slice can be created from a sample frame
    # before its start is known -- a sample frame carries no start. Both
    # renderers have to take that start when it turns up (terrain relabels its
    # sprite and re-sorts the stack, d3 labels from it at render time), and the
    # data layer has to go and ask for it. Without this the ribbon keeps the
    # 'live' label it was built with for the rest of the drive, and the slice
    # sorts as the newest of all, so the stack cap drops the wrong sessions.
    assert re.search(r"if \(startedAt && slice\.startedAt !== startedAt\)", terrain)
    assert re.search(r"_relabel\(slice\)", terrain)
    assert re.search(r"if \(startedAt && !slice\.startedAt\) slice\.startedAt = startedAt;", d3)
    assert re.search(r"async _learnStart\(", data)
    assert re.search(r"this\._learnStart\(id\)", data)


def test_the_window_field_offers_the_range_the_clamp_enforces():
    data = read("js/data.js")
    html = read("index.html")

    low = re.search(r"MIN_WINDOW_SECONDS = (\d+)", data)
    high = re.search(r"MAX_WINDOW_SECONDS = (\d+)", data)
    field = re.search(r'<input id="window"[^>]*>', html)
    assert low and high and field

    # The clamp is the guard behind the window field, so it has to accept
    # everything the control can produce and nothing it cannot. A typed 1 leaves
    # a single sample -- one point is not a line, so the d3 band goes blank while
    # three.js still draws a column -- and a typed 1e9 squeezes every sample into
    # the last pixel of the axis.
    assert f'min="{int(low.group(1))}"' in field.group(0)
    assert f'max="{int(high.group(1))}"' in field.group(0)


def test_a_rolling_axis_is_labelled_in_one_unit():
    project = read("js/d3project.js")
    view = read("js/d3view.js")

    # A 600s window used to mix units on a single line ("-10m, -450s, -5m,
    # -150s, now"). The view now picks one unit from the window length and every
    # tick on that axis is labelled in it.
    assert re.search(r"export function labelUnit", project)
    assert re.search(r"offsetLabel\(", view)
    assert re.search(r"labelUnit\(seconds\)", view)


def test_a_republished_slice_is_told_its_session_start_again():
    data = read("js/data.js")

    # A slice dropped by the stack limit is rebuilt from scratch when the data
    # layer hands it over again, so the session start has to travel with the
    # values: a rebuild without it comes back labelled "live" and, because
    # startedAtKey() sorts a startless slice as the newest, the cap that just
    # republished every series ends up keeping the wrong ones. Both publish
    # paths carry it, and BOTH renderers must declare it and pass it on to
    # build() when they recreate the slice. Naming only terrain.js here is what
    # let the d3 view drop the fourth argument unnoticed.
    assert re.search(r"terrain\.update\(id, this\.valuesFor\(id\), this\.timesFor\(id\), ", data)

    for renderer in ("js/terrain.js", "js/d3view.js"):
        source = read(renderer)
        assert re.search(r"update\(id, values, times = \[\], startedAt", source), renderer
        assert re.search(r"build\(\{ id, values, times, startedAt \}", source), renderer


@pytest.mark.parametrize("path", ["/", "/js/terrain.js", "/js/dashboard.js"])
def test_the_server_serves_the_dashboard_files(db, path):
    app = create_app(db=db, static_dir=STATIC)

    with TestClient(app) as client:
        response = client.get(path)

    assert response.status_code == 200
    assert response.text.strip() != ""
