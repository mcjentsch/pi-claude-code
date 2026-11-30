# Architecture

This document explains how pi-claude-code works internally. For installation
and usage, see [README.md](README.md).

## Overview

The extension registers a Pi provider that routes all Claude model
communication through the official Claude Code CLI. It talks to Claude Code
through Claude Code's native `stream-json` protocol and translates streamed
responses back into Pi's message format.

Each discovered model is started with the exact model id its alias resolved to
(keeping `[1m]`), not the alias, because Claude Code repoints `opus`, `sonnet`
and `haiku` at newer models. Only `default` and unresolved rows use their alias.

Pi remains responsible for conversation history, approvals, compaction, and tool
execution. The extension exposes Pi's tools to Claude Code through an inert MCP
inventory. Claude can request a tool, but Claude Code cannot execute it; the
request is returned to Pi instead.

## Authentication

Claude Code owns and stores its credentials. The extension does not read its
credential files, refresh its tokens, or persist them. Authenticated request
headers do pass transiently through the local turn relay described below.

The provider has an ambient API-key-style auth method without a login flow. Its
`check()` runs `claude auth status` and reports the provider as configured only
when Claude Code is installed and logged in, so Pi hides the models otherwise.
Requests resolve to a placeholder key. It reports Claude
subscription logins as OAuth-shaped auth so that Pi labels list-price accounting
as a subscription. The provider also declares an `oauth` method, marked
`isSubscription`, only so Pi's subscription-aware UI works. Its `login()` never
starts a flow; it tells the user to run `claude auth login`.

Claude Code child processes do not inherit `ANTHROPIC_API_KEY`. The parent
environment is unchanged. Inherited auth-token, proxy, Bedrock, Vertex, and
Foundry overrides are still rejected to avoid silently changing authentication
or billing.

## Usage-credit guard

Claude Code emits a `rate_limit_event` for each turn. If it reports
`isUsingOverage`, the response was charged to usage credits rather than plan
limits, and the turn fails with a non-retryable `Claude Code billing` error
unless `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` is set. Upstream rejections that
ask for usage credits (for example third-party app classification) are
rewritten into the same kind of error. The latest rate-limit status is attached
to the assistant message as a `claude-code.rate-limit` diagnostic.

## Working directory

Claude Code tells the model the directory it was started in. Pi does not pass
the session cwd to providers, so each request reads it from the `cwd` section
of Pi's structured system prompt and starts Claude Code there. This keeps
sessions created with `createAgentSession({ cwd })` in one Pi process in their
own directories. The section is read by name, so `<cwd>` text elsewhere in the
prompt is ignored. Without the section, or when it does not name an existing
absolute directory, workers use Pi's process cwd; an unusable section adds a
`claude-code.cwd-fallback` diagnostic to the assistant message.

## Process reuse

Linear conversations may reuse a warm Claude Code process. Only exact linear
continuations reuse one. Branches, edits, configuration changes, errors, and
tool-use boundaries fall back to a fresh process, which replays Pi's full
conversation. At most two processes are retained, and no process is retained
for more than five minutes. A turn that fails on a warm process, or ends
incomplete on any process, before it streams output or reaches the API is
replayed once on a fresh process.

## Local turn relay

Each Claude Code worker receives an `ANTHROPIC_BASE_URL` that points to a
random, loopback-only HTTP route owned by this extension.

The relay exists because Pi, rather than Claude Code, owns the agent loop and
tool execution. In particular, it:

- forwards exactly one Anthropic Messages request for each Pi turn and rejects
  additional native recovery attempts. Claude Code can otherwise issue another
  generation after an inert MCP tool call, even with one turn and HTTP retries
  disabled;
- captures and streams the first upstream response before Claude Code processes
  it, preserving signed thinking, tool arguments, usage, and the native stop
  reason. This lets Pi retain a valid tool request even when Claude Code later
  reports an `error_max_turns` boundary or a synthetic recovery error;
- rebuilds every user message from Pi's own history. Claude Code adds
  reminders to user messages and tool results (auto-memory, CLAUDE.md, the
  account email, attachments). The relay matches Pi's blocks to Claude Code's
  in order and drops the rest. It keeps Claude Code's copies of images, because
  it may have downscaled them and added a note on how to map coordinates back
  to the original. Images Claude Code removed to fit its media limit (assumed
  to be the oldest) stay removed: one inside a tool result leaves Claude Code's
  note in its place, one directly in a user message leaves nothing; this is the
  one exception to the line-up check below. A user message left with no content
  that way gets Pi's own copy of the media-removed note, because the API rejects empty content. Pi's history is shaped the way
  Claude Code sends it: blank user text is dropped, failed tool results are sent
  as text only (Claude Code drops their images), and a scale note Pi wrote
  itself after an image is kept once, not doubled with Claude Code's. Workers also disable auto-memory, CLAUDE.md loading,
  the silent-turn reminder and attachments, so those reminders are not
  created in the first place. Attachments matter because Claude Code puts
  some of them, such as the "@-mentioned" notice for any `@token` in Pi's
  text, into its native system messages rather than user messages. If a
  request no longer lines up with Pi's history, the turn fails rather than
  sending a guess;
- relies on replayed assistant frames carrying the model that answered
  (`responseModel`, recorded from `message_start`, else Pi's stored
  `message.model`). Claude Code drops signed thinking from replayed turns it
  cannot attribute to the running model (no tag, `default`, or another
  model), so without the tag every step re-reasons from scratch. Because the
  tag passes that filter, `prepareMessages` is the only guard against
  replaying another model's signatures. Symptom if a future Claude Code
  changes this: requests carry no thinking in their history and runs take
  more, smaller steps;
- records Claude Code's initial native system messages (environment, date),
  then restores their stable layout during full-history replay. It also adjusts
  cache breakpoints so tool rounds do not continually invalidate the
  prompt-cache prefix;
- injects supported mid-conversation tool additions and removals at their
  original assistant boundaries and adds the corresponding Anthropic beta
  header; and
- ties cancellation to the active upstream socket as well as the Claude Code
  process.

## Tool schemas

Tool schemas are normalized for Claude Code. Nullable variants and schema
composition such as `oneOf`, `allOf`, and `anyOf` may be simplified or removed.

Claude Code declares each Pi tool as `mcp__pi__<name>`. A tool whose name is
not 1 to 55 ASCII letters, digits, `_` or `-`, or repeats an earlier name, is
left out of the request instead of failing it, and the response carries a
`claude-code.skipped-tools` diagnostic. The tool stays registered in Pi; Claude
only cannot see it. Long MCP tool names (`mcp__<server>__<tool>`) are the usual
cause.

A tool call that names a declared tool without its prefix is mapped to that
tool, and one that differs only in casing is mapped when exactly one declared
tool matches; replay sends the declared name. A top-level argument the model
sent as a JSON string where the schema declares an array or object is parsed
back when it parses to that type, so renderers get the value they expect.

Exact mid-conversation tool additions and removals, including prompt-cache
preservation, work only on supported models. Other cases fall back to the
current tool state and may lose prompt-cache reuse.
