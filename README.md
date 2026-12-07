# GachaAnim

Client-side **Project SEKAI** 3D gacha pull animation renderer hosted on GitHub Pages (`https://meizugi.github.io/GachaAnim/`).

## How It Works

Instead of encoding video on a server, the page streams a pre-rendered `14.20 s` outcome intro (`assets/intro_<outcome>.mp4`) straight into a `5.20 s` empty reveal base (`assets/reveal_base_<outcome>.mp4`) and composites 10 tight-cropped transparent VP9-alpha orb layers (`orbs/slot00_r2.webm` .. `slot09_r4.webm`) onto a single `1280x720` `<canvas>` at 30 fps (video-only).

- **4 outcomes:** `r02` (2★ Blue), `r03` (3★ Gold), `r04` (4★ Rainbow), `r03_r04` (3★→4★ Flip)
- **30 orb layers:** every slot (`0..9`) × every rarity (`2★`, `3★`, `4★`)
- **Total pack size:** `49.0 MB` (zero backend required)
- **Controls:** click any slot to customize rarity, press **Roll 10-pull** (`R`) to randomize using standard SEKAI rates (3% 4★, 8.5% 3★, 88.5% 2★, slot 10 guaranteed 3★+), **Skip to reveal** (`S`), or **Save WebM** directly from the canvas.

## Local Preview

```powershell
python -m http.server 8080
```

Then open `http://localhost:8080/`.
