# Browser MVP demo

Client-only renderer: select a Java Edition `region/` folder, convert each
`.mca` into a 512×512 PNG tile (one at a time), paint tiles onto the canvas as
they finish, then export a single merged PNG.

World data never leaves the browser.

## Run

ES modules and a Web Worker require HTTP (not `file://`):

```bash
python -m http.server 8080 --directory web
```

Open http://localhost:8080

Chromium’s directory picker is preferred; other browsers fall back to a folder
file input.

## Notes

- Targets Anvil regions (primarily 1.18+), same surface logic as the Python CLI.
- One region is processed at a time in a worker to keep memory and CPU bounded.
- Region coords from filenames set the world bounds up front; the on-screen
  canvas stays 960×640 and the map is letterboxed to fit.
- Export still merges full-resolution tiles (rejected if a side exceeds 16384 px).
