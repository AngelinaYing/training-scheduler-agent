// Cloudflare Worker entry: a stateless remote MCP server at /mcp.
//
// No sign-in. Clients that get an error on their first request may assume a
// server needs OAuth and try to register with it, so this entry is lenient:
// any POST to /mcp gets a proper Accept header, other methods get 405, and
// the OAuth discovery paths answer 404 to say "no authorization here".

import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server.ts";

const handler = createMcpHandler(() => createServer(), { legacy: "stateless" });

const ACCEPT = "application/json, text/event-stream";

/** Request shape only, never bodies, so `wrangler tail` can show what a client sent. */
function log(request: Request, path: string, status: number) {
  console.log(
    JSON.stringify({
      method: request.method,
      path,
      status,
      accept: request.headers.get("accept"),
      protocol: request.headers.get("mcp-protocol-version"),
      ua: request.headers.get("user-agent"),
    }),
  );
}

async function route(request: Request, path: string): Promise<Response> {
  if (path === "/mcp" || path === "/mcp/") {
    if (request.method === "POST") {
      const accept = request.headers.get("accept") ?? "";
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
        const headers = new Headers(request.headers);
        headers.set("accept", ACCEPT);
        request = new Request(request, { headers });
      }
      return handler.fetch(request);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id",
        },
      });
    }
    // Stateless: no SSE stream to open (GET) and no session to end (DELETE).
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  if (path === "/" && request.method === "GET") {
    return new Response(
      "Training scheduler MCP server. Connect an MCP client to /mcp. No sign-in needed. Stateless: no user data is stored.\n",
      { headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const res = await route(request, path);
    log(request, path, res.status);
    return res;
  },
} satisfies ExportedHandler;
