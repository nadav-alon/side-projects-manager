import { createServer, type Server } from "node:http";

import { boardSnapshot, type BoardPorts } from "./board.ts";
import { errorMessage } from "./error-message.ts";

/**
 * The page shell `GET /` serves: it fetches `/api/board` and holds no token
 * of its own, since the server reads through the manager's adapters.
 */
export const BOARD_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Board</title></head>
<body>
<main id="board">Loading…</main>
<script>
fetch("/api/board")
  .then((response) => response.json())
  .then((snapshot) => {
    document.getElementById("board").textContent = JSON.stringify(snapshot, null, 2);
  });
</script>
</body>
</html>
`;

/** Hosts a browser on this machine reaches the board by; any other `Host` is refused, so a page elsewhere cannot rebind its own name to this server. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * The board's HTTP server: `GET /` is the page shell and `GET /api/board` is
 * the JSON {@link boardSnapshot} assembles afresh on each request. Nothing
 * else is served, and nothing it serves writes. Not yet listening — callers
 * bind it to the loopback address.
 */
export function boardServer(ports: BoardPorts): Server {
  return createServer((request, response) => {
    const host = (request.headers.host ?? "").replace(/:\d+$/, "");
    if (!LOCAL_HOSTS.has(host)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" }).end("Method Not Allowed");
      return;
    }
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(BOARD_PAGE);
      return;
    }
    if (path === "/api/board") {
      boardSnapshot(ports).then(
        (snapshot) => {
          response
            .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify(snapshot));
        },
        (error: unknown) => {
          response
            .writeHead(500, { "content-type": "application/json" })
            .end(JSON.stringify({ error: errorMessage(error) }));
        },
      );
      return;
    }
    response.writeHead(404).end("Not Found");
  });
}
