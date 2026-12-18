// Serve only entries in the public asset table.
import fs from "node:fs";
import path from "node:path";
import { mime, root } from "../../server.js";
import { PUBLIC_ASSETS } from "./public-assets.js";

export { addBuiltInAssets, PUBLIC_ASSETS } from "./public-assets.js";

export function serveStatic(req, res, url) {
  const asset = PUBLIC_ASSETS.get(url.pathname);
  if (!asset) {
    res.writeHead(404, { "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : "Not found");
    return;
  }

  const fullPath = path.join(root, asset.file);
  fs.stat(fullPath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : "Not found");
      return;
    }

    const headers = {
      "Content-Type": mime[path.extname(fullPath).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": asset.cacheControl,
      "X-Content-Type-Options": "nosniff",
    };
    // "no-cache" files are revalidated on every load. A validator lets an
    // unchanged file come back as an empty 304, so the browser reuses its copy
    // and the code it already compiled (about 2.6 MB of scripts per start).
    const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    if (asset.cacheControl !== "no-store") {
      headers.ETag = etag;
      if (String(req.headers["if-none-match"] || "").split(/\s*,\s*/).includes(etag)) {
        res.writeHead(304, { "Cache-Control": asset.cacheControl, ETag: etag });
        res.end();
        return;
      }
    }
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    fs.readFile(fullPath, (readError, data) => {
      if (readError) {
        res.writeHead(404, { "Cache-Control": "no-store" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, headers);
      res.end(data);
    });
  });
}
