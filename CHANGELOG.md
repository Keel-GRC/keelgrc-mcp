# Changelog

## 0.10.1

### Changed

- Package author, license and README now name NorthStar Systems and Operations, LLC, Keel's
  owner. The 0.10.0 tarball on npm was published before that change landed; no code changes.

## 0.10.0

### Changed

- Copyright holder, package author and dataset attribution now name NorthStar Systems and
  Operations, LLC, which owns Keel from 2026-11-18.

### Added

- Three public crosswalk tools that need no Keel account or API key (D1217 a):
  `frameworks_list`, `crosswalk_lookup` and `requirement_get`. They answer from Keel's open
  crosswalk dataset (CC BY 4.0), fetched once from keelgrc.com on first use, and return
  clause refs with no clause text.
- `npx keelgrc-mcp` with no `KEEL_API_KEY` now starts with the public tools only, where it
  used to start with workspace tools that failed on every call.
- The library entry exports `createPublicMcpServer`, `registerPublicTools` and
  `publishedDatasetSource`.
- Every tool carries a `title` and `readOnlyHint`, `destructiveHint`, `idempotentHint` and
  `openWorldHint` annotations, which the Claude and ChatGPT directories require.

### Changed

- The package's repository and issue links point at GitLab.
- A GitLab CI pipeline runs the checks on every merge request and publishes to npm through
  trusted publishing.

### Security

- `zod` floor raised to 4.6.6 (GHSA-mrhx-c7xc-m3w5, high), and the lockfile moved past the
  `body-parser` high advisory and five moderate ones in the MCP SDK's dependency tree. Each
  stays on its current major.

## 0.9.0

Paired with the keelgrc-v1 change that lets `PATCH /api/v1/vendors/{id}` set vendor owners
(D953). Against a Keel deployment without it, the API refuses both new fields with a 400
listing them in `unknownFields`, and nothing is written.

### Added

- `keel_vendors` `update` takes `businessOwnerEmail` and `securityOwnerEmail`. Each must be
  the email of a workspace member, or the call fails and nothing is written. null clears
  that owner and omitting one leaves it, so setting one owner keeps the other. `create`
  takes no owners; create first and then update. An owner change fires no webhook event,
  matching the Keel app.
- The `keel_vendors` description names `thirdPartyId`, `businessOwnerId` and
  `securityOwnerId`, which the API already returned on every vendor.

## 0.8.0

### Added

- A library entry, `keelgrc-mcp/server`, exporting `createKeelMcpServer({ apiKey, baseUrl,
  fetch, version })`. It builds the same server the `keelgrc-mcp` binary runs, bound to one
  API key and with no transport attached, so Keel can host it over Streamable HTTP at
  `app.keelgrc.com/mcp` with each request carrying its caller's key (D892). Types ship
  with it.

### Changed

- The API client is built per key (`createKeelFetch`) instead of reading `KEEL_API_KEY`
  inside every call. The stdio binary still reads the key from the environment at boot and
  behaves as before.
- `@modelcontextprotocol/sdk` moves to `^1.32.1`, clearing GHSA-6qxp-vccf-f47h (high, affects
  1.12.0 to 1.30.1). The lockfile also moves `ip-address` to 10.7.3, clearing four moderate
  advisories. `npm audit` reports 0.

## 0.7.0

Paired with the keelgrc-v1 change that moves `POST /api/v1/people` from "any role except
auditor" to owner or admin (D824). The role check is on the Keel side, so it applies to
every version of this server as soon as that change deploys.

Also paired with the keelgrc-v1 change that makes webhook signing real (D827a):
`POST /api/v1/hooks` generates a signing secret, stores it, and returns it once in the 201
body. Deliveries to that subscription then carry `x-keel-signature`.

The same keelgrc-v1 change settles the signature format before anything consumes it
(D829a): the header value is `v1=<hex>`, deliveries carry `x-keel-event-id` and
`x-keel-subscription-id`, and `POST /api/v1/hooks/{id}/rotate` replaces a secret with a
24-hour window in which both sign. It also cuts `targetUrl` to its origin in
`GET /api/v1/hooks` for any key that is not owner or admin (D831a). Against a Keel
deployment without these, `rotate` answers 404 and `list` returns full URLs as before.

### Changed

- **Breaking for member keys:** `keel_people` `create` now needs a key created by an
  owner or admin. A member's key gets 403 on `create`, including when the email already
  exists and the call would have updated that person. `list` and `get` still accept any
  key. `update` and `delete` already needed owner or admin.
- The `keel_people` description says so, and says that `create` on an existing manually
  added person replaces the whole profile, clearing any field you leave out.

### Added

- `scripts/forbidden-test.mjs`, run by `npm test`: a 403 on `keel_people` `create`
  reaches the client as an error carrying the API's own message.
- `keel_webhooks` `create` surfaces the subscription's signing `secret`, which
  `POST /api/v1/hooks` now returns once (keelgrc-v1, D827a). The result keeps every field
  the API sent and adds `secretNote`, which tells the model the secret is shown once and how
  a receiver verifies the `x-keel-signature` header. Against a Keel deployment that predates
  the change there is no `secret`, and the result is passed through unchanged. Additive.
- `scripts/webhook-secret-test.mjs`, run by `npm test`: `create` passes the secret through
  with the note, `list` output is untouched, and a response with no secret gets no note.
- `keel_webhooks` `rotate` (takes `id`, owner or admin): calls
  `POST /api/v1/hooks/{id}/rotate` with no body and returns the new `secret` and
  `previousSecretExpiresAt` with a `secretNote`, which says the secret is shown once and
  the old one keeps signing until the expiry (D829a, D830a). Additive.
- `scripts/webhook-secret-test.mjs` covers `rotate`: the path, the empty body, the fields
  passed through, the note, and the refusals for a missing `id` or a stray argument.
- `keel_tasks` `list` takes an optional `query`, a case-insensitive substring over the
  task title, sent as `GET /api/v1/tasks?query=` the way `keel_controls` and `keel_vendors`
  send theirs. Paired with the keelgrc-v1 change that adds the filter (D833b). Against a
  Keel deployment without it the parameter is ignored and every task comes back. Additive.

### Changed (D835a)

- The `keel_webhooks` description and its `event` argument say that `event` must be "all"
  or the exact name of an event Keel emits, and that omitting it means "all". Paired with
  the keelgrc-v1 change that makes `POST /api/v1/hooks` reject any other name with a 400
  whose message lists the valid names, and create nothing. Until then a typo such as
  `task.create` subscribed successfully and never fired. The check is on the Keel side, so
  it applies to every version of this server as soon as that change deploys; this server
  still sends `event` as given.

### Changed (D827a)

- The `keel_webhooks` description no longer says the signing secret is never returned.
  It says `create` returns it once and describes how to verify a delivery.
- The `keel_webhooks` description and the create note describe the D829a contract:
  `x-keel-signature: v1=<hex>`, two comma-separated values during a rotation window,
  accept if any `v1=` value matches, and deduplicate on `x-keel-event-id`. They also name
  `x-keel-subscription-id`, and the description says `list` shows only the origin of
  `targetUrl` to a key that is not owner or admin (D831a).

## 0.6.0

Paired with the keelgrc-v1 change that adds `POST /api/v1/controls` and embeds `crosswalks`
in `GET /api/v1/controls/{id}` (D805). This release needs a Keel deployment that has them;
against an older one, `create` answers 405 and `get` returns no `crosswalks`.

### Added

- `keel_controls` `create`: one custom control, as the app's "Add a control" does. Takes
  `name` (required), `description` and `key`, your own identifier for the control. Omit
  `key` and Keel generates one. A key the workspace already uses fails with the existing
  control in the error, and nothing is overwritten. The new control starts `not_started`
  with no owner and no mappings. Owner or admin.
- `keel_controls` `get` returns `crosswalks`, the clauses the control is mapped to, in the
  same shape `mappings` returns them. `list` does not carry them.

### Changed

- The `keel_controls` description no longer says there is no create for a single control.

## 0.5.0

Paired with the keelgrc-v1 change that adds the endpoints below (D781, D782, D784). This
release needs a Keel deployment that has them; against an older one, the new actions
answer 404.

### Added

- `keel_starter_controls`: adds a framework's recommended controls, already mapped to
  its clauses, through `POST /api/v1/frameworks/{key}/starter-controls`. It does what
  the "Add recommended controls" button does, and a repeat call adds nothing. Owner or
  admin, and only for a framework the workspace has applied.
- `keel_controls` gains `mappings`, `map` and `unmap`, over
  `/api/v1/controls/{id}/crosswalks`. `map` takes a `frameworkKey` and a
  `requirementRef` Keel authors for it, and refuses a section heading. `unmap` on a
  clause the control is not mapped to fails instead of reporting success. `map` and
  `unmap` need owner or admin.

### Changed

- `keel_risks`: `likelihood` and `impact` are optional on `create` and accept null on
  `update` (D784). A risk created without them is unscored, and `likelihood`, `impact`,
  `inherentScore` and `level` read back as null until someone scores it. Before, the
  tool required both and the API refused a create without them.
- The API now refuses unknown fields on `POST /api/v1/people`,
  `PATCH /api/v1/people/{id}` and `POST /api/v1/hooks` with a 400, as it already did for
  the other write routes. `keel_people` and `keel_webhooks` were already strict in
  0.4.0 and send only documented fields, so their inputs are unchanged.

### Fixed

- Every tool that puts an id or a framework key in the URL now refuses `""`, `"."` and
  `".."` with an error naming the value. Those three were sent unencoded, and the
  request resolved to a different `/api/v1` path: `keel_controls` `mappings` with an id
  of `".."` called `/api/v1/crosswalks`. Any other value is percent-encoded as before.
