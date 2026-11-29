import { renderRegionTile } from "./lib/region.js";

self.onmessage = async (event) => {
  const { id, buffer, regionX, regionZ, name } = event.data;
  try {
    const result = await renderRegionTile(buffer, regionX, regionZ);
    const imageData = result.imageData;
    self.postMessage(
      {
        id,
        ok: true,
        name,
        regionX,
        regionZ,
        chunkCount: result.chunkCount,
        width: imageData.width,
        height: imageData.height,
        pixels: imageData.data,
      },
      [imageData.data.buffer],
    );
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      name,
      regionX,
      regionZ,
      error: err?.message || String(err),
    });
  }
};
