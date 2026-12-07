# GachaAnim

**[Open GachaAnim](https://meizugi.github.io/GachaAnim/)**

Client-side 720p 60 fps Project SEKAI 3D gacha pull renderer. It composites pre-rendered outcome animations with 10 customizable transparent crystal orb layers directly in your browser (video-only). For higher-resolution desktop renders, see [SekaiMisc](https://github.com/meizugi/SekaiMisc).

## Run locally

Browsers block `fetch()` on `file://` URLs, so serve the folder over a local HTTP server:

```bash
git clone https://github.com/meizugi/GachaAnim.git
cd GachaAnim
```

Then start any static server and open `http://localhost:8000`:

- **Python 3:** `python -m http.server 8000`
- **Node.js:** `npx serve -l 8000 .`
