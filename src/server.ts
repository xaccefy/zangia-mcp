import { McpServer } from "@modelcontextprotocol/server";
import { ZangiaClient } from "./zangia/client.js";
import { registerAccountTools } from "./tools/account.js";
import { registerCvTools } from "./tools/cv.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerPublicTools } from "./tools/public.js";

export const SERVER_NAME = "zangia-mcp";
export const SERVER_VERSION = "1.0.0";

export function createServer(client: ZangiaClient = new ZangiaClient()): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerPublicTools(server, client);
  registerJobTools(server, client);
  registerCvTools(server, client);
  registerAccountTools(server, client);

  return server;
}
