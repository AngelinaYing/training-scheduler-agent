// Local entry point: the same server over stdio, for Claude Code / Claude
// Desktop on this machine. No hosting needed. Nothing may print to stdout
// except the protocol.

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.ts";

const server = createServer();
await server.connect(new StdioServerTransport());
