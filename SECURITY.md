# Security policy

**Report vulnerabilities privately** through a [private security
advisory](https://docs.github.com/en/code-security/security-advisories/working-with-repository-security-advisories/creating-a-repository-security-advisory)
on this repository, not a public issue. That keeps a fix shippable before details are visible to
everyone sharing your deployment pattern.

Expect an acknowledgement within a week and a fix or a reasoned refusal shortly after. Supported:
the latest commit on the default branch.

## What "secure" means for this component

The bridge is a single shared secret in front of a quota-spending process. Its own guarantees are:

- The key is compared as fixed-length SHA-256 digests, so neither its length nor a matching prefix
  is observable in response timing.
- Loopback bind by default. Anything routable is opt-in via `BRIDGE_HOST`.
- The CLI child never receives `BRIDGE_SECRET`, API keys or the subscription credential — its
  environment is built from an explicit allowlist (`PATH`, `HOME`, `USER`, optional `CLAUDE_CONFIG_DIR`,
  `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, and two fixed feature switches).
- Request bodies are capped at 32 MiB by default (`BRIDGE_MAX_BODY`), unknown fields are rejected rather than forwarded, and a
  tool call is relayed only when it names a tool the client offered in that request.
- The bridge never runs a tool. The child is started with no built-in tools and is killed as soon
  as the model asks for one.
- The per-turn tool endpoint (`/mcp/<random UUID>`) only lists that turn's tool definitions, and
  stops existing when the turn ends.
- Concurrency is capped (16 active, up to 32 queued) so one caller cannot queue unbounded children.
- No prompt, response body, key or environment value is written to logs. Logs carry model, HTTP
  status, an abort flag, timings and a fixed failure reason (a parser state or exit code), plus a quota status string when the CLI reports a notice that is neither
  `allowed` nor `rejected`.

## Not protected by this component

- **Who spends quota.** One key means one identity: no per-caller budgets, rate limits or audit
  trail. A gateway belongs in front if you need them.
- **Prompt content.** A conversation is replayed as one transcript to a model with subscription
  access, alongside context the CLI adds itself: the bridge's working directory and platform, and
  the email address of the subscription login. A caller can ask the model for these. The flags
  disable built-in tools, settings, sessions and approvals, but the child still runs as your
  OS user in the working directory. Run it as a dedicated user in a directory whose contents you are
  willing to have read.
- **A leaked `BRIDGE_SECRET`.** Rotating it is an restart, and anyone holding it can spend your
  subscription until you do.
- **Terms of service.** See [LIMITS.md](LIMITS.md); that decision is yours, not the code's.

Out of scope: issues in the Claude CLI itself (report those to Anthropic), vulnerability reports
about your own deployment configuration, and requests to add features that weaken the guarantees
above.
