# Tasklister — Architecture

Same shape as the popla app, in the same AWS account (no separate QA).

```
browser ──► CloudFront (<your-domain>) ──► S3 (private, OAC)   static React app
   │
   ├──► Cognito (SRP sign-in, email + password)
   └──► AppSync (GraphQL, Cognito auth) ──► ApiFn (Lambda) ──► DynamoDB ×6, Cognito admin API
EventBridge (daily 03:00 UTC) ──► RecurringFn (Lambda) ──► DynamoDB
```

## Stacks (`infra/lib`)

| Stack | Region | Contents |
|---|---|---|
| `TasklisterBackendStack` | eu-west-1 | tables, Cognito, AppSync, ApiFn, RecurringFn + schedule, the attachments bucket |
| `TasklisterCertStack` | us-east-1 | ACM certificate for `<your-domain>` (CloudFront requires us-east-1), DNS-validated in the existing `<your-zone>` zone |
| `TasklisterWebStack` | eu-west-1 | S3, CloudFront + security headers/CSP, Route 53 A/AAAA, deploy of `web/dist` |
| `TasklisterMailStack` | eu-west-1 | items by email: S3 bucket (mail kept ≤1 day), SES receipt rule set (made the active one), `GateFn` + `ProcessFn`, MX record for the site domain; zone-wide SPF/DMARC (nothing may send mail) and CAA (only Amazon may issue certificates) |
| `TasklisterMcpStack` | eu-west-1 | the MCP connector: `McpFn` behind an HTTP API at `mcp.<your-domain>` (own certificate, execute-api address off, throttled), Route 53 alias |
| `TasklisterGithubOidcStack` | eu-west-1 | one-time: deploy role for GitHub Actions. Reuses the account's existing GitHub OIDC provider (an account can have only one) |

The web stacks need a concrete `env` for cross-region references, taken from
`CDK_DEFAULT_ACCOUNT` (deploy credentials), so no account ID is committed. The
hosted zone ID, zone name and site domain come from `HOSTED_ZONE_ID`,
`HOSTED_ZONE_NAME` and `SITE_DOMAIN`.

## Items by email

SES receives all mail for the site domain (MX record) in one receipt rule with
three actions, in order:

1. **`GateFn`** (synchronous). Decides before anything is stored. First, if the subject quotes a
   claim code (`TL-XXXXXX`) and the From address matches the pending claim, that address becomes a
   verified extra sender (alias) of the person who asked, and the mail is used up. Otherwise it reads the visible From
   address, requires DMARC pass and clean spam/virus verdicts, finds the sender (a registered,
   enabled user, or the owner of a verified extra sender address), resolves each recipient (`me@` → the sender's Inbox, `<name>@` → the list in
   `TasklisterMailboxes`, only if the sender is a member) and counts the sender's mails per hour.
   The From address counts only if it is unambiguous (`eventSender`): one From header with one plain address,
   no other address in the name or a comment, in the domain SES reports it checked DMARC for.
   Anything that fails returns `STOP_RULE_SET`: the mail is dropped, never bounced, so nobody can
   tell which check failed. SES accepts the whole domain for exactly this reason.
2. **S3**: the raw mail, expiring after a day.
3. **`ProcessFn`** (asynchronous, no retries so an item is never added twice). Repeats the
   checks, requires the stored message to have the same single From address (the event cuts headers off at 10 KB;
   a claim code in such a mail is verified here instead of in the gate), parses the mail (subject → title, plain text → notes), looks the link up when the title is a link
   and there are no notes (the code behind `linkPreview`), creates the item, attaches its PDFs (see Attachments) and deletes the object.

SES allows one active receipt rule set per region and account, so the stack activates its own
(a custom resource, because CloudFormation can't) and deactivates it on delete.

## Data (one table per entity)

| Table | Key | Notes |
|---|---|---|
| `TasklisterUsers` | `userId` (Cognito sub) | `email`, `displayName`. GSI `byEmail` for sharing by email |
| `TasklisterFolders` | `ownerId` / `folderId` | personal folders |
| `TasklisterLists` | `listId` | `ownerId`, `name`, `isInbox`. Inbox id = `inbox-<userId>` |
| `TasklisterListMembers` | `userId` / `listId` | `role` OWNER\|MEMBER, **`folderId`** (this user's folder for the list). GSI `byList` for members of a list. This row is the access check for everything |
| `TasklisterItems` | `listId` / `itemId` | an item, or a subitem as `itemId#subitemId` with `parentId`. One Query returns a list's items with their subitems. An item row also holds its `attachments` (metadata of at most 10 files), so they move, delete and back up with it |
| `TasklisterRecurring` | `ownerId` / `recurringId` | schedule, target list, `nextDue`, `active` |
| `TasklisterMailboxes` | `name` | list address name → `listId` (the claim is a conditional write, so names are unique). Also `rate#<userId>#<hour>` counters, `alias#<email>` verified extra sender addresses and `claim#<code>` pending claims (expired by TTL `expiresAt`). GSI `byUser` lists a person's addresses and claims; list address rows have no `userId`, so the index is sparse |

Ids are time-sortable (`base36 time + random`), so key order is creation order.
All tables: pay-per-request, `RETAIN`, deletion protection, point-in-time recovery.

## Attachments

Files of at most 256 KB (`MAX_ATTACHMENT_BYTES`), at most 10 per item. Small on purpose: a file goes up as base64 inside
one `addAttachment` mutation (about 360 KB, under AppSync's 1 MB request limit), so there is no presigned upload, no pending
state and no abandoned-upload cleanup. The same code (`lambda/shared/attachments.ts`) serves the app, the MCP server and the mail processor.

- **Bytes** in the `AttachmentsBucket` (`TasklisterBackendStack`): private, TLS only, SSE, **versioned**, `RETAIN`; replaced or deleted
  versions expire after 30 days. Key `attachments/<itemId>/<attachmentId>`: no file name (nothing to sanitise or collide) and no list id
  (moving an item moves nothing in S3). Item ids are unique, and every read goes through the item row, so the key alone grants nothing.
- **Metadata** on the item row: `attachments: [{attachmentId, name, contentType, size, createdAt}]`. The object is written first, then the
  row is extended with a condition (`size(attachments) < 10`); if that fails the object is removed again. Removal is conditional on the
  entry at that index still being that file.
- **Download**: `attachmentUrl` checks membership, then returns a presigned GET valid for 60 seconds (5 minutes for MCP) with
  `Content-Disposition: attachment`, so an HTML or SVG upload is downloaded, never rendered on an S3 origin. The browser follows it as
  a navigation, so the CSP needs no new origin.
- **Who**: add and remove need `requireUser` (not guests); download needs only list membership.
- **Mail**: `ProcessFn` keeps PDFs that are declared `application/pdf`, start with `%PDF-` and fit the limit (`pickPdfAttachments`).
  A file that can't be stored is logged and never loses the item. SES's virus scan runs before any of this; uploads from the app are
  not scanned (GuardDuty Malware Protection for S3 can be added if lists are shared with people who aren't trusted).
- **Deleting** an item or list removes its objects after its rows (failures are logged; versioning keeps a copy for 30 days).

## MCP connector (any MCP client)

`McpFn` is a stateless MCP server (JSON-RPC over HTTPS, `POST /mcp`) that lets an MCP client (Claude, ChatGPT,
Cursor, VS Code, Claude Code, ...) work on a person's todos **as that person**.

- **Sign-in is Cognito's login page** with a separate public app client (`McpClient`, authorization code + PKCE,
  refresh only otherwise: no SRP or password sign-in with this client id) whose only return address is the server's
  own `/callback`. The two clients' tokens don't work for each other: the MCP server checks `client_id`, and the app's
  AppSync API only accepts the web client's tokens (`appIdClientRegex`, covered by a test).
- **The server is the OAuth front for Cognito**, because MCP clients register themselves on the fly, return to
  addresses Cognito has never heard of (including a random port on the user's own computer) and send an RFC 8707
  `resource` parameter, none of which Cognito supports:
  - `POST /register`: the `client_id` is a **signed token** (HMAC-SHA256, key in Secrets Manager) holding the
    client's return addresses and name. Nothing is stored. Allowed return addresses: `https`, `http` on
    localhost/127.0.0.1/[::1], or an app scheme that is a known MCP client's (`cursor`, `vscode`, `claude`, ...) or
    reverse-DNS style (`com.example.app`). Never schemes that run code or open a browser (`javascript:`,
    `microsoft-edge:`, `intent:` ...), never a fragment or credentials. Format characters (bidi overrides) are
    stripped from the app's name.
  - `GET /authorize`: checks the client and PKCE (S256 only), then shows a **consent page** naming the app and
    where it will send the person back to. This is the defence against someone registering an app that points at
    their own address and sending a login link. The page is framed by nothing and runs no script. It also sets
    a short-lived `__Host-` cookie holding a random nonce (one cookie per sign-in, named after the nonce's hash, so two
    sign-ins in one browser don't disturb each other); only the nonce's hash goes into the signed request.
  - `POST /authorize/consent`: needs that cookie (and refuses a form posted from another site). "Allow" goes to
    Cognito with `/callback` as the return address, the client's own PKCE challenge and a signed, expiring
    `state` holding the client's address, its state and the nonce hash. The cookie is issued again then, so the time
    to sign in (a first sign-in includes choosing a password) starts at that moment; "cancel" goes back to the client with
    `access_denied`.
  - `GET /callback`: verifies the state **and that this browser holds the matching cookie**, then passes Cognito's
    code on to the client's registered address and clears the cookie. Without the cookie binding, someone could do the
    consent step themselves and send the Cognito link to a victim, whose sign-in would then be delivered to the
    attacker's app (PKCE doesn't help: the attacker chooses the challenge).
  - `POST /token`: rebuilt for Cognito from known fields only (so `resource` is dropped), with `/callback` as
    redirect address and the client's verifier, which **Cognito checks** (PKCE is the only thing that binds a code to
    the client that asked for it). The **ID token is removed from the answer**: the app's own API would accept it as
    the person's full login. The **refresh token is sealed** (AES-256-GCM, key derived from the signing secret, bound
    to the client it was issued to): a client holding Cognito's own refresh token could go to Cognito directly, outside
    this server, so only this server can redeem the one clients get. Tokens are never logged.
  - Signed tokens carry a purpose, so a client id, a consent request and a sign-in state can't stand in for each
    other. A loopback address registered without a port may come back on any port (RFC 8252); every other address
    must match exactly.
- **Each request**: the access token is verified (signature, issuer, expiry, client), the account is looked up
  (an access token has no e-mail address; this also catches disabled accounts) and the **same handlers as the app**
  are called in-process with that person's role (from the token's groups) and memberships. Access rules therefore
  live in one place: guests see shared lists only, nobody sees a list they are not a member of.
- A 401 carries `WWW-Authenticate: Bearer resource_metadata=...`, which is how a client finds where to sign in.
- No tool deletes anything. The API is throttled (20 requests a second) at API Gateway, and a request may hold at most
  10 messages, answered one after another.

## Backups

- **Point-in-time recovery** on every table: restore to any second in the last 35 days (DynamoDB's
  maximum). A restore creates a new table.
- **Daily backup** of every table by AWS Backup (02:00 UTC, vault `TasklisterBackupVault`), kept 90 days.
- **Cognito** has no backup of its own, so `UserExportFn` writes everyone who may sign in (email,
  role, enabled, status) to a bucket every day at 02:30 UTC, kept 90 days. Passwords can't be exported:
  after a loss, people are created again and choose new passwords.

## Why one API Lambda, not native AppSync resolvers

popla's rule is "native JS resolver unless there is real logic". Here almost
every operation first has to check list membership (a second table) and many
touch several rows, so they share one Lambda (`lambda/api`) behind *direct
Lambda resolvers* (no mapping templates; `info.fieldName` selects the
handler). Authorization lives in one place: `shared/access.ts`
(`requireMember` / `requireOwner`). A non-member gets "List not found", the
same as a missing list.

## Cross-list views

Agenda and Priority read the caller's memberships, query each list's items
and filter in the Lambda. At family scale this is a handful of small queries;
add a GSI only if lists grow large. "Overdue" is decided in the browser from
its own "today", so no timezone is baked into the API.

## Recurring items

`shared/schedule.ts` is pure date arithmetic (UTC dates, `nextOccurrence`),
unit-tested in `infra/test`. `shared/recurring-run.ts#materialize`: if
`nextDue <= today`, create the item unless an open item with the same
`recurringId` exists in the target list, then advance `nextDue` with a
conditional write (so a retry can't double-advance). The daily `RecurringFn`
scans due rows; creating or editing a recurring item also materializes it
immediately if it is due today. "Today" is computed in `Europe/Amsterdam`.

## Auth

- Cognito user pool, sign-in alias = email, `selfSignUpEnabled: false`,
  recovery disabled, only `USER_SRP_AUTH`. `Admins` group = admin.
- Users are created with `AdminCreateUser` (`MessageAction: SUPPRESS`) and a
  generated temporary password (`FORCE_CHANGE_PASSWORD`).
- The API Lambda trusts only the AppSync-supplied identity (`sub`, email
  claim, groups); `ensureUser` creates the Users row and Inbox on first contact.
- **Google later:** add the Google IdP to the pool plus a pre-sign-up Lambda
  trigger that rejects emails with no existing user, otherwise anyone with a
  Google account could sign in.

## Frontend (`web/`)

React 19 + Vite + TypeScript, `fetch` GraphQL client (no Apollo),
`amazon-cognito-identity-js`. Responsive: sidebar on laptop, drawer on phone;
installable (manifest + icons). The CSP allows only same-origin scripts/styles
and AppSync/Cognito in the deploy region, so no inline styles.

## CI/CD

`ci.yml` (lint, typecheck, tests, web build) on PRs; `deploy.yml` on `main`:
and daily, in separate jobs: **build** (install, checks, web, `cdk synth`; no
AWS access) → **deploy** (backend, cert + web, mail, MCP) → **smoke**. Only the
deploy job can assume the AWS role (GitHub OIDC, no stored keys), and it runs
just the CDK CLI on the build's output. The web app is built with the backend's
outputs from GitHub Actions variables (`VITE_*`); the deploy job stops before
the web stack if they are out of date. The daily run stops at changes that add
permissions; see `README.md`.
