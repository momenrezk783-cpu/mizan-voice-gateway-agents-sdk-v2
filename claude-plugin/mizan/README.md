# Mizan for Claude

Private read-only MCP connector for a Mizan HQ workspace.

## Tools

- `mizan_business_summary`
- `mizan_search_knowledge`
- `mizan_list_requests`
- `mizan_list_tasks`
- `mizan_run_report`

All tools derive the tenant from the connector credential. None accepts a tenant
argument or creates/updates records.

## Use in Claude Code

Set the private token in the environment, never in this repository:

```bash
export MIZAN_MCP_TOKEN="<private token>"
claude --plugin-dir /workspace/mizan-voice-gateway-agents-sdk-v2/claude-plugin/mizan
```

The MCP endpoint is `https://mizanconsult.com/mcp`.

## Security

Do not commit the token, place it in the plugin manifest, or send it in a URL.
See [SECURITY.md](SECURITY.md) for reporting a vulnerability.
