import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { comparePoolsForToken } from "./lib/lp-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 3081);

const cache = new Map();
function getCached(key, ttlMs = 60_000) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.val;
  return null;
}
function setCached(key, val) {
  cache.set(key, { ts: Date.now(), val });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    try {
      if (url.pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, service: "sol-lp-planner", time: new Date().toISOString() });
      }

      if (url.pathname === "/api/compare") {
        const mint = (url.searchParams.get("mint") || "So11111111111111111111111111111111111111112").trim();
        const depositUsd = Math.max(100, Math.min(10_000_000, Number(url.searchParams.get("deposit") || 10000)));
        const rawRange = url.searchParams.get("range");
        const rangePct = rawRange && rawRange !== "full" ? Math.max(2, Math.min(95, Number(rawRange))) : null;
        const horizonDays = Math.max(1, Math.min(365, Number(url.searchParams.get("days") || 30)));

        const ck = `cmp:${mint}:${depositUsd}:${rangePct ?? "full"}:${horizonDays}`;
        let result = getCached(ck);
        if (!result) {
          result = await comparePoolsForToken(mint, { depositUsd, rangePct, horizonDays });
          setCached(ck, result);
        }
        return sendJson(res, 200, result);
      }

      const filePath = path.join(PUBLIC_DIR, url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, ""));
      if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mime = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css" }[ext] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || "Unexpected error" });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = createServer();
  srv.listen(PORT, () => {
    console.log(`SolYield Lab (LP Position Planner) running at http://localhost:${PORT}`);
    console.log(`  - Compare API: http://localhost:${PORT}/api/compare?mint=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&deposit=10000&range=15&days=30`);
  });
}
