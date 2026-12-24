# bmw-apps

Custom BMW iDrive 7 (MGU) apps and native overlays packaged for [MGU Store](https://github.com/robertnisipeanu/mgu-store).

## Snowfall

G-force-reactive 60 fps falling snow across **all three BMW iDrive 7 (MGU) screens**:

1. **Center Display (`1920×720`)** — Click-through transparent GPU overlay (`bmw-snow-overlay`) rendered over BMW Home, menus, and CarPlay. Never intercepts touches and automatically hides whenever the reversing/PDC camera appears.
2. **Digital Instrument Cluster (`1920×720` `panel` or `1088×480` `map`)** — Transparent GLSL `effect` layer via `cluster-render`, floating directly over your stock gauges and CarPlay Maps on Cluster.
3. **Windshield HUD (`800×480`)** — Transparent HUD snowfall via `cluster-render`, with **Parked only**, **Subtle while driving**, **Always on**, and automatic night dimming.

**Tested on:** a real car (2022 BMW X3, iDrive 7), version 1.0.7.

## Physics & Features

* **Live G-Force Sway (`CDS2`):** Turn **left** → snowflakes smoothly lean and sweep **to the right**; turn **right** → they sweep **to the left** (with critically-damped smoothing so potholes/bumps don't jitter, plus a *Swap left/right* toggle and 0–200% strength slider).
* **Acceleration & Speed Wind (`Vehicle2` + `CDS2`):** Peaceful vertical drift while parked; accelerating and highway speeds smoothly increase wind rush and parallax streak.
* **4-Layer 3D Depth & Color Palettes:** Classic White, Ice Blue, Cozy Warm, and Holiday Multi across 4 seamless parallax layers.
* **When to Snow:** Always, only at or below freezing (the car's outside temperature), or only when it's snowing. That last one is **experimental**: it relies on the front camera recognising snow, so it needs no internet or location, but not every car may report it.
* **Autostart on Boot:** Both the native center-screen overlay and the `bmw_snow` OAP app start automatically when the car wakes up.

## Install via MGU Store

1. Make sure [MGU Store](https://github.com/robertnisipeanu/mgu-store) and `cluster-render` (from `robertnisipeanu/idrive-apps`) are installed on your iDrive 7 head unit.
2. In MGU Store (car or phone page): **Settings → Sources**, add `mosherc/bmw-apps` (channel: **Releases**).
3. Open **Snowfall** (`bmw_snow`) and press **Install** (the Store installs `bmw-snow-overlay` automatically).
4. While parked, restart the head unit via **Store → Settings → Restart head unit**. Do this after every install **and every update**.
5. Open **Apps → Snowfall** to customize screens, intensity, colors, and G-force strength.

Until you restart after an update, the cluster and HUD snow can come and go or stop, and the Snowfall settings may not open. The centre-screen snow can keep running because it is a separate program.

## Browser Simulator (Preview on Mac/PC)

Open `preview/index.html` in any browser to preview all three BMW screens with our exact shared `shader/snow.frag` shader, interactive lateral/longitudinal G sliders, auto curvy-road mode, and reversing-camera auto-hide testing.

## Development & Tests

```sh
# Run JS physics, settings, signal decoder, and cluster-render tests
node test/test_physics.js
node test/test_settings.js
node test/test_cluster_snow.js
node test/test_cluster_events.js
node test/test_signals.js
node test/test_app.js

# Run native C state/IPC parser tests (macOS or Linux)
make -C native/bmw-snow-overlay test-state

# Build MGU Store release catalog (CI builds the x86-64 glibc <= 2.22 binary in Ubuntu 18.04)
node tools/build_release.js
```

## License

GPL-3.0-or-later. Wayland IVI protocol XMLs are MIT (COVESA `wayland-ivi-extension`); `cluster_render_client.js` is MPL-2.0.
