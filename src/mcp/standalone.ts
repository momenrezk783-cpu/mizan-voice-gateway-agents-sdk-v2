import { mcpApi, type MizanMcpEnv } from "./mizan";

export default {
  async fetch(request, env) {
    return await mcpApi(request, env) ?? new Response("Not found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  },
} satisfies ExportedHandler<MizanMcpEnv>;
