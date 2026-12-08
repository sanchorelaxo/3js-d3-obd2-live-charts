"""The controls contract, and the JS behaviour suite wired into pytest.

The DOM wiring itself can only be proven in a browser (Task 10's headless
check). What is worth pinning here is that the controls the spec asks for
exist, that app.js is the file that binds them, and that the data layer's
real behaviour tests actually run as part of `pytest`.
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"


def test_the_page_carries_every_control_the_spec_names():
    html = (STATIC / "index.html").read_text()

    assert re.search(r"<select[^>]+id=\"signal\"", html)
    assert re.search(r"<input[^>]+id=\"max-stack\"", html)
    assert 'type="number"' in html
    assert re.search(r"<button[^>]+id=\"record\"", html)
    # the "car offline" state needs a place to land
    assert re.search(r"id=\"status\"", html)


def test_the_controls_are_reachable_without_a_mouse_only_path():
    html = (STATIC / "index.html").read_text()

    # a <select> and a <button> are focusable; each needs an accessible name
    assert 'for="signal"' in html
    assert 'for="renderer"' in html
    assert 'for="max-stack"' in html
    assert re.search(r"<button[^>]*>record", html)


def test_the_renderer_select_names_both_modes():
    html = (STATIC / "index.html").read_text()

    assert re.search(r'<select[^>]+id="renderer"', html)
    assert 'for="renderer"' in html
    assert re.search(r'<option[^>]*value="three"', html)
    assert re.search(r'<option[^>]*value="d3"', html)


def test_app_js_reads_the_renderer_flag():
    source = (STATIC / "js" / "app.js").read_text()

    assert "obd.render" in source
    assert "render" in source
    assert "D3Visualizer" in source
    assert "Dashboard3D" in source


def test_app_js_wires_the_data_layer_to_the_controls():
    source = (STATIC / "js" / "app.js").read_text()

    assert "DataManager" in source
    assert "hydrate(" in source
    assert "connect()" in source
    for control in ("signal", "max-stack", "record"):
        assert control in source, control
    assert "startRecording" in source
    assert "stopRecording" in source
    assert "setSignal" in source
    assert "setMaxStack" in source
    # the offline state must not wipe the scene
    assert "offline" in source


def test_the_hud_hint_depends_on_the_renderer():
    app = (STATIC / "js" / "app.js").read_text()
    html = (STATIC / "index.html").read_text()

    # orbit/scroll is three.js only; the d3 view gets its own hint instead.
    assert re.search(r'class="hint" id="hint"', html)
    assert "drag to orbit, scroll to zoom" in app
    assert "signal value over time" in app


def test_the_bootstrap_uses_the_vendored_modules_rather_than_a_cdn():
    source = (STATIC / "js" / "app.js").read_text()

    assert not re.search(r"https?://", source)


def test_index_still_loads_the_vendored_modules():
    html = (STATIC / "index.html").read_text()

    assert "js/vendor/three.module.js" in html
    assert "js/vendor/d3.v7.min.js" in html


def test_the_terrain_can_ask_for_a_redraw():
    """DataManager calls terrain.invalidate() after every batch of frames."""
    terrain = (STATIC / "js" / "terrain.js").read_text()
    dashboard = (STATIC / "js" / "dashboard.js").read_text()

    assert re.search(r"invalidate\s*\(", terrain)
    assert "onInvalidate" in dashboard


def test_both_renderers_stack_the_newest_session_in_front():
    """One ordering rule, shared: neither renderer may sort slices on its own.

    The nearest ribbon (three.js) and the bottom band (d3) must both be the
    newest recording, with the oldest at the back. Sorting inside a renderer
    is how the two views drifted apart before, so both must go through
    sortNewestFirst and neither may sort by hand.
    """
    for name in ("terrain.js", "d3view.js"):
        source = (STATIC / "js" / name).read_text()

        assert "sortNewestFirst" in source, f"{name} must stack through sortNewestFirst"
        assert not re.search(r"\.sort\(", source), f"{name} must not sort slices itself"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_data_layer_behaviour_suite_passes():
    """DataManager is plain JS, so its tests run for real under node."""
    result = subprocess.run(
        ["node", "--test", str(ROOT / "tests" / "test_data_manager.mjs")],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert "# fail 0" in result.stdout


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_d3_view_geometry_suite_passes():
    """The D3 projection math is plain JS, so its tests run for real under node."""
    result = subprocess.run(
        ["node", "--test", str(ROOT / "tests" / "test_d3view.mjs")],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert "# fail 0" in result.stdout


def test_d3_mode_fills_the_plot_area_without_an_overlay():
    """The HUD is now one toolbar in both renderers (see the test above), so what
    still needs guarding is that neither scene draws over it: no fixed overlay
    and no leftover renderer-specific HUD rule."""
    html = (STATIC / "index.html").read_text()

    assert "data-render" in html  # app.js still tags the body for the JS side
    d3_scene = re.search(r'#d3-scene\s*\{(.*?)\}', html, re.S)
    assert d3_scene and "position: fixed" not in d3_scene.group(1)
    assert not re.search(r'body\[data-render="d3"\]', html)
    assert "flex: 1 1 auto" in html


def test_d3_mode_tags_the_body_before_first_paint():
    """The body attribute is set inline (before the module runs) so the panel
    never flashes over the plot, and it mirrors app.js's ?render= priority."""
    html = (STATIC / "index.html").read_text()

    assert "setAttribute('data-render'" in html
    assert "new URLSearchParams(window.location.search)" in html
    # ?render= wins over the persisted choice, then falls back to three
    assert "'d3' || q === 'three'" in html or "q === 'd3'" in html


def test_window_dashboard_debug_returns_the_documented_keys_in_both_modes():
    """The parity hook is the same shape in both renderers: window.dashboard
    carries { renderer, terrain, debug() } and debug() reports the same five
    keys whether three.js or the D3 view is up."""
    app = (STATIC / "js" / "app.js").read_text()
    terrain = (STATIC / "js" / "terrain.js").read_text()
    d3view = (STATIC / "js" / "d3view.js").read_text()

    # one dashboard object in both modes, delegating to the active renderer
    assert "window.dashboard" in app
    assert "renderer:" in app and "terrain," in app and "debug:" in app

    # debug() reports the documented keys in both renderers
    for key in ("renderer", "domain", "order", "sessions", "heights"):
        assert key in terrain, f"three.js debug() missing {key}"
    for key in ("renderer", "domain", "order", "sessions", "heights"):
        assert key in d3view, f"d3 debug() missing {key}"


def test_the_hud_carries_the_mode_and_window_controls():
    html = (STATIC / "index.html").read_text()

    # a two-position mode control: the whole history, or the last N seconds
    assert re.search(r'<select[^>]+id="mode"', html)
    assert 'for="mode"' in html
    assert re.search(r'<option[^>]*value="all-time"[^>]*selected', html)
    assert re.search(r'<option[^>]*value="rolling"', html)
    # and the window length, in seconds
    assert re.search(r'<input[^>]+id="window"', html)
    assert 'for="window"' in html


def test_the_window_control_is_only_usable_in_rolling_mode():
    html = (STATIC / "index.html").read_text()

    # app.js mirrors the mode onto the body so CSS can hide the window field
    # without a second layout path; the field starts hidden because all-time is
    # the default.
    assert "data-mode" in html
    assert "setAttribute('data-mode'" in html
    assert re.search(r'\[data-mode="all-time"\][^{]*\{[^}]*display:\s*none', html)


def test_the_same_hud_sits_on_top_in_both_renderers():
    html = (STATIC / "index.html").read_text()

    # One HUD for both renderers: the base rule already lays it out as a bar
    # across the top, so there is no renderer-specific HUD layout to drift.
    hud_rule = re.search(r'#hud\s*\{(.*?)\}', html, re.S)
    assert hud_rule, "no #hud rule"
    hud = hud_rule.group(1)
    assert "position: fixed" not in hud
    assert "flex" in hud
    assert not re.search(r'body\[data-render="d3"\]\s+#hud\s*\{', html)


def test_app_js_wires_the_mode_and_window_to_the_data_layer():
    source = (STATIC / "js" / "app.js").read_text()

    assert "setMode(" in source
    assert "setWindow(" in source
    assert "getElementById('mode')" in source
    assert "getElementById('window')" in source