# OpenAI plugin listing packages

`plugins.json` is the source-of-truth worksheet for the ten MCP-only
plugin submissions. It contains the portal copy, branded endpoint, existing
product logo, starter prompts, five positive tests, three negative tests, legal
URLs, support URL, availability, release notes, and the per-host challenge
binding name.

The JSON is not an OpenAI upload format. Copy each qualified record into a separate
**With MCP → Universal** draft in the OpenAI Platform. Never put reviewer
credentials or challenge token values in this repository. Private reviewer
credentials belong only in the portal; challenge tokens belong only in the
matching Cloudflare Worker secret.

Do not create a draft or provision a domain challenge for a record marked
`endpointWithheld`. SaaS Maker's prepared gateway record is retained for
reference. Its reserved hostname serves only the Fleet owner connection.
SaaS Maker's existing first-party endpoint is `https://sassmaker.com/mcp`.
A separate gateway submission requires its own qualified endpoint.

Each qualified plugin has a unique hostname because OpenAI requires one exact plaintext
token at `/.well-known/openai-apps-challenge` for each MCP submission. The
gateway returns 404 until the matching `OPENAI_CHALLENGE_*` binding exists.

Six entries are from the initial release. Public Anime List, SWE
Interview Prep, and Drank are code-complete listing packages. Check the
gateway readiness matrix for current branded-route qualification and
portal submission status before listing them. LoopTV, PostTrainLLM, and What It Takes to Win are **not needed for
now** and intentionally have no listing package.

Setline and local CodeVetter are intentionally absent. Setline remains deferred;
CodeVetter's local repository MCP stays Codex-only. See
[`../non-ios-eligibility.md`](../non-ios-eligibility.md) for the reviewed status
of every maintained non-iOS product.
