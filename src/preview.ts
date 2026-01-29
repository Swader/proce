import { join, extname } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const DIST_DIR = join(REPO_ROOT, "dist");
const PORT = Number(process.env.PORT || 8080);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function contentTypeForPath(pathname: string) {
  return MIME_TYPES[extname(pathname).toLowerCase()] || "application/octet-stream";
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const requestPath = decodeURIComponent(url.pathname);
    const relativePath = requestPath === "/" ? "/index.html" : requestPath;
    const filePath = join(DIST_DIR, relativePath);

    if (!filePath.startsWith(DIST_DIR)) {
      return new Response("Not found", { status: 404 });
    }

    const file = Bun.file(filePath);
    if (await file.exists()) {
      return new Response(file, {
        headers: { "Content-Type": contentTypeForPath(filePath) },
      });
    }

    const fallback = Bun.file(join(DIST_DIR, "index.html"));
    if (await fallback.exists()) {
      return new Response(fallback, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Run bun run build first.", { status: 404 });
  },
});

console.log(`Preview server running on http://localhost:${server.port}`);
