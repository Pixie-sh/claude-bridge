# Contributing

Small, boring changes are the target. The value of this bridge is that one person can hold the
whole file in their head, so prefer reuse, the standard library and the shortest correct diff over
new structure.

## Ground rules

- **No runtime dependencies.** Bun and the `claude` CLI are the entire requirement list. Dev-only
  type packages are fine.
- **Behavior changes come with a test** in `bridge.test.ts`, driven through the real HTTP server and
  `fixtures/fake-cli.ts`. The suite must stay offline and finish in seconds: never call a real
  subscription, and never make a test wait on a real turn deadline (pass a short `turnTimeout`).
- **The contract is documented where callers read it.** If you change routes, fields, status codes,
  limits or environment variables, update the README table and `LIMITS.md` in the same commit.
- **Unverified stays labelled unverified.** A green suite proves the fake CLI agrees with the bridge.
  It does not prove the real CLI behaves that way. Don't promote an assumption to a claim.
- Rejections stay rejections: unknown fields keep failing loudly. The short list of fields that
  are accepted and ignored exists because gateways always send them; it is documented, not grown quietly.

## Checks

```sh
bun install
bun test
bun run check
```

## Additions that will probably be declined

- Frameworks, ORMs, config files, plugin or middleware hooks, generics for one caller.
- Feature flags for behavior nobody has asked to toggle.
- Anything that forwards a credential into a child process.
- Running tools in the bridge, keeping a child alive between requests, or rebuilding CLI session
  files to get a structured history. Those need a different component, not more branches in this one.

## Before opening a pull request

Say what you ran, with the actual output. If something is unverified or you skipped a check, say so
plainly — that is more useful than a confident guess.
