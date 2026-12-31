# Flat Colors

[Open Flat Colors on GitHub Pages](https://hellizer.github.io/vectorize/) · [README на русском](./readme.md)

Flat Colors converts raster illustrations into editable SVG. It builds an underlay, color fills, and fine details as separate paths. You can scale, recolor, and edit the result in tools such as Inkscape. It is designed with game assets in mind.

## Examples

### Dragonfly · full image

The SVG keeps the background, water, and leaves. A fringe cleanup setting of `1200` helps remove stray pixels between the wings and around the legs.

| Original | SVG preview |
| --- | --- |
| ![Original raster illustration of a dragonfly on a lily pad](./docs/examples/dragonfly-original.webp) | ![Vectorized dragonfly with its background intact](./docs/examples/dragonfly-svg.webp) |

### Fisherman · background removal

The background and two enclosed pockets become transparent. The checkerboard in the preview shows those areas.

| Original | SVG preview |
| --- | --- |
| ![Original raster illustration of a fisherman holding a fish](./docs/examples/fisherman-original.webp) | ![Fisherman SVG with a transparent background and enclosed pockets](./docs/examples/fisherman-svg.webp) |

## Usage

1. Open [Flat Colors on GitHub Pages](https://hellizer.github.io/vectorize/) and upload an image. Use **RU / EN** in the top right to switch the interface language.
2. Choose a mode. **Remove background** works best for a subject on a relatively uniform background. **Full image** keeps the entire scene and enables fringe cleanup and straight-edge and ellipse fitting.
3. Check the **Layered SVG** preview. When removing a background, use **Underlay overlay** to compare the silhouette with the original and the mask. The enlarged view includes a 4× magnifier.
4. Select **Download layered SVG**. The summary shows fill and node counts and processing times. Diagnostic previews show masks, regions, and lines.

The `K` setting controls background and line analysis. SVG fills use a separate palette with `K = 64`. Light details against a similar background, shadows that touch the subject, and gradual color transitions are harder to vectorize automatically.

## Run locally

You need Python 3 and a modern browser. From the project directory, run:

```sh
python server.py
```

Open [localhost:8000](http://localhost:8000). The app is also published from `main` through GitHub Pages. In both cases JavaScript runs entirely in the browser, and your images stay on your device. There is no build step or dependency installation.

## License

Flat Colors source code is available under the [PolyForm Noncommercial 1.0.0 license](./LICENSE). The license allows noncommercial use and lists terms for certain organizations. Commercial use outside the license terms requires separate permission from the rights holder.
