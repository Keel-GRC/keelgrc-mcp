/**
 * The Keel MCP tool layer: one tool per API resource, with an `action` parameter.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY RESOURCE TOOLS RATHER THAN ONE TOOL PER OPERATION (D578)
 *
 * The Keel app has 354 server actions. Exposing them one tool each is faithful and
 * unusable: MCP clients degrade badly past roughly 100 tools, which is why tool
 * search exists at all. So a resource is one tool, and the operation is an argument:
 * `keel_policies` with `action: "list" | "get" | "create" | "update" | "delete"`.
 *
 * The cost of that shape is that the input schema cannot say which fields an action
 * needs, because the fields of five actions share one flat object. `need()` carries
 * that instead, and names the tool, the action and the missing field so a failed
 * call tells the model what to send next.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A NOTE ON TOOL DESCRIPTIONS
 *
 * The description and the input schema are the only things the model sees before it
 * calls a tool. So they are treated here as part of the contract, not as prose:
 *
 *   - Field names are quoted EXACTLY as the API returns them. Saying "status" when
 *     the payload says `state` sends the model looking for a key that is not there,
 *     and it has no way to discover the mistake.
 *   - Enum-valued inputs are `z.enum(...)` with the API's own accepted values, so a
 *     wrong value is a schema error the model can fix rather than a 400 it must
 *     guess its way out of.
 *   - An action a resource does NOT have is named and explained rather than left
 *     out. A missing `delete` reads as an oversight; "Keel has no delete-a-task
 *     operation on any surface" reads as the answer it is.
 *   - Scope limits are stated (readiness is ISO 27001 only; evidence upload is
 *     link-only here). An unstated limit reads as full coverage.
 *   - Every input schema is STRICT, and every action calls `only()`. An argument no
 *     action takes is a validation error, and one this action does not send is an
 *     error naming it. Both used to be dropped while the call reported success, which
 *     cost a real migration its start dates and vendor links without a word.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ROLES
 *
 * The API key acts as the member who created it. Writes are refused for the auditor
 * role, and deletes mostly need owner or admin, matching what the same person can do
 * in the browser. A key created BEFORE keys carried an actor has no member and
 * therefore no role: it can still read, and every write answers 403 until the key is
 * re-created. The API's own 403 body says so, and it is
 * passed through verbatim rather than reworded here.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { compact, keelFetch as envKeelFetch, need, only, qs, seg, tool, type KeelFetch } from './api.js';

/** `id` field, phrased per resource so the model knows which id is wanted. */
const idField = (what: string) =>
  z.string().optional().describe(`The ${what} id. Required for get, update and delete.`);

/**
 * A date input that can also be cleared.
 *
 * `null` is not the same as omitting the field, and both are reachable here on
 * purpose: omitted leaves the stored value alone, null clears it. Collapsing them
 * would make every partial update wipe the dates it did not mention.
 */
const clearableDate = (what: string) =>
  z
    .string()
    .nullable()
    .optional()
    .describe(`${what} as an ISO-8601 date-time, or null to clear it. Omit to leave unchanged.`);

/** How a receiver verifies a delivery. Shared by the create and rotate notes so the two cannot drift. */
const WEBHOOK_VERIFY =
  'Each delivery carries "x-keel-event-id", "x-keel-subscription-id" and "x-keel-signature". ' +
  'The signature header is "v1=" followed by the lowercase hex HMAC-SHA256 of the raw request ' +
  'body, keyed with this whole string (whsec_ prefix included). During a rotation window it holds ' +
  'two comma-separated "v1=" values, current secret first. Verify by recomputing the HMAC over the ' +
  'exact bytes received and accepting if it equals any "v1=" value, comparing in constant time. ' +
  'Reject a body whose "at" is more than a few minutes old to refuse replays, and use ' +
  '"x-keel-event-id" to drop a delivery that arrives twice.';

/** Added beside `secret` on a `keel_webhooks` create, so the model relays it rather than dropping it. */
export const WEBHOOK_SECRET_NOTE =
  'This is the signing secret for this subscription and it is shown once: keel_webhooks "list" ' +
  'never returns it. Give it to the user now to store with the receiving endpoint. ' +
  WEBHOOK_VERIFY;

/** Added beside `secret` on a `keel_webhooks` rotate. */
export const WEBHOOK_ROTATE_NOTE =
  'This is the NEW signing secret for this subscription and it is shown once: keel_webhooks ' +
  '"list" never returns it. Give it to the user now to store with the receiving endpoint. The ' +
  'old secret keeps signing beside it until "previousSecretExpiresAt", so the receiver can switch ' +
  'to the new one at any point before then without dropping events; after that only the new ' +
  'secret signs. ' +
  WEBHOOK_VERIFY;

/**
 * Pass a `POST /hooks` or `POST /hooks/{id}/rotate` body through, adding `secretNote`
 * when it carries a `secret`.
 *
 * The body is otherwise unchanged, so every field the API returns still reaches the
 * model under its own name. A Keel deployment that predates signing secrets returns no
 * `secret`, and then the body is returned exactly as received.
 */
export function withSecretNote(text: string, note: string = WEBHOOK_SECRET_NOTE): string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return text;
  const secret = (body as Record<string, unknown>).secret;
  if (typeof secret !== 'string' || !secret) return text;
  return JSON.stringify({ ...(body as Record<string, unknown>), secretNote: note });
}

/**
 * Register every tool on `server`. `keelFetch` is the API client the tools call; the
 * stdio server leaves it at the environment's, the hosted server passes one per request.
 */
export function registerTools(server: McpServer, keelFetch: KeelFetch = envKeelFetch): void {
  // --- Identity -------------------------------------------------------------
  server.registerTool(
    'keel_whoami',
    {
      title: 'Show the connected workspace',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        'Verify the API key and return the connected Keel organization as {"org":{"id","name","tier"}}, where "tier" is the plan (free / starter / pro / enterprise / msp). Takes no arguments. Use this first to confirm which workspace you are acting on.',
      inputSchema: z.strictObject({}),
    },
    () => tool(() => keelFetch('/me')),
  );

  // --- Members --------------------------------------------------------------
  server.registerTool(
    'keel_members',
    {
      title: 'List workspace members',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        'List the people with a seat in this workspace, as {"members":[{"id","email","name","role"}]}, where "role" is owner / admin / member / auditor. Takes no arguments; read-only. These ids are what "ownerMembershipId" on a policy, "ownerId" on evidence and "assigneeId" on a task hold, and the emails are what "ownerEmail" (policies), "assigneeEmail" (tasks) and "businessOwnerEmail" / "securityOwnerEmail" (vendors) must match. Vendors hold the ids as "businessOwnerId" and "securityOwnerId". This is not the HR directory: keel_people lists employees, including ones with no Keel seat.',
      inputSchema: z.strictObject({}),
    },
    () => tool(() => keelFetch('/members')),
  );

  // --- Frameworks -----------------------------------------------------------
  server.registerTool(
    'keel_frameworks',
    {
      title: 'List applied frameworks',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        'List every compliance framework the workspace has APPLIED, each with its readiness. Takes no arguments. Each item has "key", "name", "version", "primary" (true for the one the dashboard leads with), "readiness" (percent, integer), "total", "applicable", "covered", "inProgress", "gap", "unaddressed", "notApplicable", "clauseCount" and "bundle". "total" is the clauses still in scope for this workspace, so clauseCount minus total is what has been excluded. This is the tool to use when asked how the workspace is doing: keel_readiness answers for ISO/IEC 27001 only, whether or not the workspace runs it.',
      inputSchema: z.strictObject({}),
    },
    () => tool(() => keelFetch('/frameworks')),
  );

  // --- Readiness ------------------------------------------------------------
  server.registerTool(
    'keel_readiness',
    {
      title: 'Get ISO 27001 readiness',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        'Get the audit-readiness summary for ISO/IEC 27001:2022. This endpoint covers that framework only, not whichever framework the workspace has applied, so use keel_frameworks for the workspace\'s own frameworks. Takes no arguments. Returns "framework", "version", "readiness" (percent, integer), "total", "applicable", "covered", "inProgress", "gap", "unaddressed" and "notApplicable".',
      inputSchema: z.strictObject({}),
    },
    () => tool(() => keelFetch('/readiness')),
  );

  // --- Controls -------------------------------------------------------------
  server.registerTool(
    'keel_controls',
    {
      title: 'Manage controls',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the workspace security controls and their clause mappings. Actions: "list" (optional "query" substring over key and name), "get", "create", "update", "delete", "mappings", "map", "unmap". Each control has "id", "key", "name", "description", "state", "ownerEmail" and "ownerName" — note the status field is called "state", not "status". "get" also returns "crosswalks", the clauses the control is mapped to, as [{"frameworkKey","requirementRef","requirementTitle"}]; "list" does not. "create" adds one custom control, as "Add a control" does in the app: "name" is required, "description" is optional, and "key" is your own identifier (at most 60 characters, not shaped like a uuid, with no control or invisible formatting characters, unique in the workspace); omit it and Keel generates one. A key the workspace already uses is refused, and the error carries the existing control. A new control starts "not_started" with no owner and no mappings, so set "state" or "ownerEmail" with "update" and clauses with "map" afterwards. To add a framework\'s recommended controls, already mapped to its clauses, use keel_starter_controls instead. "mappings" lists the clauses a control is mapped to, as {"crosswalks":[{"frameworkKey","requirementRef","requirementTitle"}]}. "map" maps a control to one clause and "unmap" removes one mapping; a clause only counts toward readiness once a control is mapped to it. "map" needs a framework the workspace has applied (see keel_frameworks) and a "requirementRef" Keel authors for it, written exactly as Keel writes it (e.g. "4.1"); a section heading is refused because readiness never scores one. Mapping twice is harmless and reports "created": false. "unmap" on a clause the control is not mapped to fails rather than reporting success. "create", updating "name", "description" or "ownerEmail", "map" and "unmap" need the owner or admin role; moving "state" alone is open to any role except auditor. Deleting a control also removes its framework mappings and its evidence and risk links, which moves the readiness denominator for every framework it was mapped to.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete', 'mappings', 'map', 'unmap']),
        id: z
          .string()
          .optional()
          .describe('The control id. Required for every action except list and create.'),
        query: z
          .string()
          .optional()
          .describe('list only: case-insensitive substring filter over the control key or name.'),
        key: z
          .string()
          .optional()
          .describe(
            'create only: your identifier for the control (e.g. "AC-1"), unique in the workspace, at most 60 characters, not shaped like a uuid, and with no control or invisible formatting characters. Omit it to have Keel generate one from the name. The key cannot be changed afterwards.',
          ),
        name: z.string().optional().describe('create (required) and update. Owner or admin.'),
        description: z
          .string()
          .nullable()
          .optional()
          .describe('create and update. Owner or admin.'),
        ownerEmail: z
          .string()
          .nullable()
          .optional()
          .describe('update only. Null clears the owner. Owner or admin.'),
        state: z
          .enum(['not_started', 'in_progress', 'implemented', 'gap', 'not_applicable'])
          .optional()
          .describe('update only: the implementation state. Any role except auditor.'),
        frameworkKey: z
          .string()
          .optional()
          .describe('map and unmap: the framework key, as keel_frameworks lists it (e.g. "iso-9001").'),
        requirementRef: z
          .string()
          .optional()
          .describe('map and unmap: the clause reference exactly as Keel writes it (e.g. "4.1").'),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_controls';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['query']);
            return keelFetch(`/controls${qs({ query: a.query })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/controls/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['key', 'name', 'description']);
            return keelFetch('/controls', {
              method: 'POST',
              body: compact({
                key: a.key,
                name: need(T, 'create', 'name', a.name),
                description: a.description,
              }),
            });
          case 'update':
            only(T, 'update', a, ['id', 'name', 'description', 'ownerEmail', 'state']);
            return keelFetch(`/controls/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({
                name: a.name,
                description: a.description,
                ownerEmail: a.ownerEmail,
                state: a.state,
              }),
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/controls/${seg(need(T, 'delete', 'id', a.id))}`, {
              method: 'DELETE',
            });
          case 'mappings':
            only(T, 'mappings', a, ['id']);
            return keelFetch(`/controls/${seg(need(T, 'mappings', 'id', a.id))}/crosswalks`);
          case 'map':
            only(T, 'map', a, ['id', 'frameworkKey', 'requirementRef']);
            return keelFetch(`/controls/${seg(need(T, 'map', 'id', a.id))}/crosswalks`, {
              method: 'POST',
              body: {
                frameworkKey: need(T, 'map', 'frameworkKey', a.frameworkKey),
                requirementRef: need(T, 'map', 'requirementRef', a.requirementRef),
              },
            });
          case 'unmap':
            only(T, 'unmap', a, ['id', 'frameworkKey', 'requirementRef']);
            // The API takes the mapping to remove as query parameters, not a body.
            return keelFetch(
              `/controls/${seg(need(T, 'unmap', 'id', a.id))}/crosswalks${qs({
                frameworkKey: need(T, 'unmap', 'frameworkKey', a.frameworkKey),
                requirementRef: need(T, 'unmap', 'requirementRef', a.requirementRef),
              })}`,
              { method: 'DELETE' },
            );
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Starter controls -----------------------------------------------------
  server.registerTool(
    'keel_starter_controls',
    {
      title: 'Add recommended controls',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        'Add a framework\'s recommended controls to the workspace, already mapped to its clauses. This is exactly what the "Add recommended controls" button on the Controls page does. Takes "frameworkKey" (e.g. "iso-9001"); the framework must be one the workspace has APPLIED (keel_frameworks lists them), and applying a framework is done in the Keel app, not here. A control the workspace already has keeps its name, description and state and only gains the clause mappings. Safe to repeat: a second call adds nothing. Returns "frameworkKey", "frameworkName", "starterControls", "controlsAdded", "controlsPresent", "mappingsAdded" and "mappingsSkipped" (normally 0). A framework Keel does not ship, or one with no recommended controls, is an error. Needs the owner or admin role.',
      inputSchema: z.strictObject({
        frameworkKey: z
          .string()
          .min(1)
          .describe('The framework key, as keel_frameworks lists it (e.g. "iso-9001").'),
      }),
    },
    (a) =>
      tool(() =>
        keelFetch(`/frameworks/${seg(a.frameworkKey)}/starter-controls`, { method: 'POST' }),
      ),
  );

  // --- Tasks ----------------------------------------------------------------
  server.registerTool(
    'keel_tasks',
    {
      title: 'Manage tasks',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the workspace compliance tasks. Actions: "list" (optional "query" substring over the title), "get", "create", "update". Each task has "id", "title", "description", "status" (open / in_progress / blocked / done / cancelled), "dueAt", "createdAt", "relatedEntityType" and the assignee as "assigneeId" / "assigneeName" / "assigneeEmail". There is NO "delete", and that is not a gap in this server: Keel has no delete-a-task operation on any surface, the app included, so nothing to map exists. Retire a task by updating its "status" to "cancelled", which keeps it as a record of what was decided. "update" changes the status, the assignee, or both; title, description and due date are not editable after creation, in the app either. Assign with "assigneeEmail", which must be the email of a workspace member (see keel_members) or the call fails and nothing is written; the assignment fires the task.assigned webhook but sends no email. Tasks have no start date. Any role except auditor.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update']),
        id: idField('task'),
        query: z
          .string()
          .optional()
          .describe('list only: case-insensitive substring filter over the task title.'),
        title: z.string().optional().describe('create only: short task title (required).'),
        description: z.string().optional().describe('create only.'),
        dueAt: z
          .string()
          .optional()
          .describe(
            'create only: due date as an ISO-8601 date or date-time. An unparseable value is refused and no task is created.',
          ),
        assigneeEmail: z
          .string()
          .nullable()
          .optional()
          .describe(
            'create and update: email of the workspace member to assign. On update, null unassigns.',
          ),
        status: z
          .enum(['open', 'in_progress', 'blocked', 'done', 'cancelled'])
          .optional()
          .describe('update only: the new lifecycle status.'),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_tasks';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['query']);
            return keelFetch(`/tasks${qs({ query: a.query })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/tasks/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['title', 'description', 'dueAt', 'assigneeEmail']);
            return keelFetch('/tasks', {
              method: 'POST',
              body: compact({
                title: need(T, 'create', 'title', a.title),
                description: a.description,
                dueAt: a.dueAt,
                assigneeEmail: a.assigneeEmail ?? undefined,
              }),
            });
          case 'update':
            only(T, 'update', a, ['id', 'status', 'assigneeEmail']);
            if (a.status === undefined && a.assigneeEmail === undefined) {
              throw new Error(`${T}: the "update" action requires "status" or "assigneeEmail".`);
            }
            return keelFetch(`/tasks/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({ status: a.status, assigneeEmail: a.assigneeEmail }),
            });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Risks ----------------------------------------------------------------
  server.registerTool(
    'keel_risks',
    {
      title: 'Manage risks',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the workspace risk register. Actions: "list", "get", "create", "update", "delete". Each risk has "id", "title", "description", "category", "likelihood", "impact", "inherentScore", "treatment", "residualLikelihood", "residualImpact", "residualScore", "status", "owner", "ownerEmail", "level" (low / medium / high), "mitigatingControls" and "implementedControls". The list is sorted by status first (open before closed), then level, then score, so an open low risk appears above a closed high one; within a status, unscored risks come first. Likelihood and impact are 1-5 and are clamped to that range. A risk can be UNSCORED: create it without "likelihood" and "impact" (or with null), and "likelihood", "impact", "inherentScore" and "level" read back as null until it is scored. Keel does not invent a default score, so do not send 3 for a risk the source never assessed. "update" changes only the fields you send. Creating and updating need any role except auditor; deleting needs the owner or admin role and is irreversible.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete']),
        id: idField('risk'),
        title: z.string().optional().describe('Required for create.'),
        likelihood: z
          .number()
          .nullable()
          .optional()
          .describe('Inherent likelihood, 1-5. Omit on create for an unscored risk; null clears it on update.'),
        impact: z
          .number()
          .nullable()
          .optional()
          .describe('Inherent impact, 1-5. Omit on create for an unscored risk; null clears it on update.'),
        treatment: z
          .enum(['accept', 'mitigate', 'transfer', 'avoid'])
          .optional()
          .describe('How the risk is being treated. Required for create.'),
        status: z
          .enum(['open', 'treating', 'accepted', 'closed'])
          .optional()
          .describe('Defaults to open on create.'),
        description: z.string().optional(),
        category: z.string().optional().describe('Free-text category, e.g. "Access control".'),
        owner: z.string().optional().describe('Owner name.'),
        ownerEmail: z.string().optional().describe('Owner email address.'),
        residualLikelihood: z.number().optional().describe('Post-treatment likelihood, 1-5.'),
        residualImpact: z.number().optional().describe('Post-treatment impact, 1-5.'),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_risks';
        const fields = compact({
          title: a.title,
          description: a.description,
          category: a.category,
          likelihood: a.likelihood,
          impact: a.impact,
          treatment: a.treatment,
          status: a.status,
          owner: a.owner,
          ownerEmail: a.ownerEmail,
          residualLikelihood: a.residualLikelihood,
          residualImpact: a.residualImpact,
        });
        switch (a.action) {
          case 'list':
            only(T, 'list', a, []);
            return keelFetch('/risks');
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/risks/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['title', 'description', 'category', 'likelihood', 'impact', 'treatment', 'status', 'owner', 'ownerEmail', 'residualLikelihood', 'residualImpact']);
            need(T, 'create', 'title', a.title);
            need(T, 'create', 'treatment', a.treatment);
            return keelFetch('/risks', { method: 'POST', body: fields });
          case 'update':
            only(T, 'update', a, ['id', 'title', 'description', 'category', 'likelihood', 'impact', 'treatment', 'status', 'owner', 'ownerEmail', 'residualLikelihood', 'residualImpact']);
            return keelFetch(`/risks/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: fields,
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/risks/${seg(need(T, 'delete', 'id', a.id))}`, { method: 'DELETE' });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Vendors --------------------------------------------------------------
  server.registerTool(
    'keel_vendors',
    {
      title: 'Manage vendors',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the third-party vendor register. Actions: "list" (optional "query" substring over the name), "get", "create", "update", "delete". Each vendor has "id", "name", "website", "contactEmail", "tier", "inherentTier", "residualTier", "auth", "authCredits", "status", "dataAccess", "notes", "lastReviewedAt", "reviewDue", "thirdPartyId", and the owners as "businessOwnerId" and "securityOwnerId" (workspace member ids; keel_members maps them to people). READ THE TIER FIELDS CAREFULLY: "tier" on the way out is the EFFECTIVE (residual) criticality after the vendor\'s access controls are credited, while "tier" on the way in sets the INHERENT criticality. Reading a vendor and sending its "tier" straight back therefore writes the residual into the inherent value and ratchets it down; send "inherentTier" back as "tier" instead. The authentication posture ("auth": mfa, passwordPolicy, sso) is readable and NOT writable here, because the underlying update treats any one of the three as the caller owning all three and would silently clear the other two. Change it in the Keel app. Set owners on "update" with "businessOwnerEmail" and "securityOwnerEmail", each the email of a workspace member (see keel_members); an address that matches no member fails the call and nothing is written, null clears that owner, and omitting one leaves it as it is. "create" takes no owners, so create first and then update. An owner change fires no webhook event. Creating and updating need any role except auditor; deleting does too, matching the app.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete']),
        id: idField('vendor'),
        query: z
          .string()
          .optional()
          .describe('list only: case-insensitive substring filter over the vendor name.'),
        name: z.string().optional().describe('Required for create.'),
        tier: z
          .enum(['critical', 'high', 'medium', 'low'])
          .optional()
          .describe(
            'The INHERENT criticality. Defaults to medium on create. Do not pass the "tier" you read back from a get; pass its "inherentTier".',
          ),
        residualTier: z
          .enum(['critical', 'high', 'medium', 'low'])
          .optional()
          .describe(
            'update only: record an assessed residual criticality. Raises the inherent tier if needed to keep inherent at least as high as residual.',
          ),
        status: z.enum(['active', 'in_review', 'offboarded']).optional(),
        website: z.string().optional(),
        contactEmail: z.string().optional(),
        dataAccess: z
          .string()
          .optional()
          .describe('What customer or company data this vendor can reach.'),
        notes: z.string().optional(),
        businessOwnerEmail: z
          .string()
          .nullable()
          .optional()
          .describe(
            'update only: email of the workspace member who owns the relationship. null clears it; omit to leave it.',
          ),
        securityOwnerEmail: z
          .string()
          .nullable()
          .optional()
          .describe(
            'update only: email of the workspace member who owns the security review. null clears it; omit to leave it.',
          ),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_vendors';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['query']);
            return keelFetch(`/vendors${qs({ query: a.query })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/vendors/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['name', 'tier', 'status', 'website', 'contactEmail', 'dataAccess', 'notes']);
            return keelFetch('/vendors', {
              method: 'POST',
              body: compact({
                name: need(T, 'create', 'name', a.name),
                tier: a.tier,
                status: a.status,
                website: a.website,
                contactEmail: a.contactEmail,
                dataAccess: a.dataAccess,
                notes: a.notes,
              }),
            });
          case 'update':
            only(T, 'update', a, [
              'id',
              'name',
              'tier',
              'residualTier',
              'status',
              'website',
              'contactEmail',
              'dataAccess',
              'notes',
              'businessOwnerEmail',
              'securityOwnerEmail',
            ]);
            return keelFetch(`/vendors/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({
                name: a.name,
                tier: a.tier,
                residualTier: a.residualTier,
                status: a.status,
                website: a.website,
                contactEmail: a.contactEmail,
                dataAccess: a.dataAccess,
                notes: a.notes,
                businessOwnerEmail: a.businessOwnerEmail,
                securityOwnerEmail: a.securityOwnerEmail,
              }),
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/vendors/${seg(need(T, 'delete', 'id', a.id))}`, {
              method: 'DELETE',
            });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- People ---------------------------------------------------------------
  server.registerTool(
    'keel_people',
    {
      title: 'Manage people',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the workspace personnel directory. Actions: "list" (optional "query" substring over full name and email), "get", "create", "update", "delete". Each person has "id", "source", "externalId", "email", "fullName", "jobTitle", "department", "groups", "managerEmail", "status" and "lastSyncedAt". "create" is an upsert keyed on email: re-sending an existing address updates that person rather than duplicating them, and the response includes "created". On an existing manually added person, "create" replaces the whole profile, so a field you leave out is cleared; use "update" to change one field. A person whose "source" is not "manual" is synced from an identity connector, so their profile is read-only here: "update" is refused naming the connector, and "create" leaves the profile as it is. Their "status" can still be changed by either. DELETING IS NOT OFFBOARDING: a person who has left should be updated to "deprovisioned", which keeps the row and writes the audit entry an auditor asks for, whereas deleting removes the evidence they were ever in the directory. ROLE: every action except list and get, "create" included, needs an API key created by an owner or admin. A key belonging to a member or an auditor can list and get, and gets 403 "This action requires the owner or admin role." on the rest; there is no way around that from this tool, so tell the user they need an owner or admin key.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete']),
        id: idField('person'),
        query: z
          .string()
          .optional()
          .describe('list only: case-insensitive substring filter over full name and email.'),
        email: z
          .string()
          .optional()
          .describe('create only: the identity key (required). Update is addressed by "id".'),
        fullName: z.string().optional(),
        jobTitle: z.string().optional(),
        department: z.string().optional(),
        groups: z.array(z.string()).optional().describe('Group or team names.'),
        managerEmail: z.string().optional(),
        status: z.enum(['active', 'suspended', 'deprovisioned']).optional(),
        note: z
          .string()
          .optional()
          .describe('update only: recorded against a status change, e.g. why someone was offboarded.'),
        steps: z
          .array(z.string())
          .optional()
          .describe('update only: offboarding steps completed, recorded with a status change.'),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_people';
        const profile = {
          fullName: a.fullName,
          jobTitle: a.jobTitle,
          department: a.department,
          groups: a.groups,
          managerEmail: a.managerEmail,
          status: a.status,
        };
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['query']);
            return keelFetch(`/people${qs({ query: a.query })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/people/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['email', 'fullName', 'jobTitle', 'department', 'groups', 'managerEmail', 'status']);
            return keelFetch('/people', {
              method: 'POST',
              body: compact({ email: need(T, 'create', 'email', a.email), ...profile }),
            });
          case 'update':
            only(T, 'update', a, ['id', 'fullName', 'jobTitle', 'department', 'groups', 'managerEmail', 'status', 'note', 'steps']);
            return keelFetch(`/people/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({ ...profile, note: a.note, steps: a.steps }),
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/people/${seg(need(T, 'delete', 'id', a.id))}`, { method: 'DELETE' });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Policies -------------------------------------------------------------
  server.registerTool(
    'keel_policies',
    {
      title: 'Manage policies',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain the workspace policies. Actions: "list" (optional "query" substring over the title), "get", "create", "update", "delete". "list" returns "id", "key", "title", "status", "version", "updatedAt", "approvedAt", "reviewDue" and "ownerMembershipId" (a workspace member id; keel_members maps it to a person); "get" adds "effectiveDate", the "markdown" body and the template "fields", so read one policy with "get" rather than trying to find its text in the list. "create" derives "key" from the title when you do not supply one, and a policy is identified by its key, so reusing a key targets the existing policy instead of making a second one. "update" sends only the fields you pass, merges "fields" onto the stored values rather than replacing them, and records a revision in the policy history attributed to the member the key acts as, exactly as a save in the app does. Set the owner on "update" with "ownerEmail" (the email of a workspace member) or "ownerMembershipId", not both; "create" takes no owner, status or dates, so create first and then update. Creating and updating need any role except auditor; deleting needs the owner or admin role and is irreversible, with no restore window and no way to reconstruct the body afterwards.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete']),
        id: idField('policy'),
        query: z
          .string()
          .optional()
          .describe('list only: case-insensitive substring filter over the policy title.'),
        title: z.string().optional().describe('Required for create.'),
        key: z
          .string()
          .optional()
          .describe('create only: stable slug, max 60 chars. Derived from the title when omitted.'),
        markdown: z.string().optional().describe('The policy body as Markdown, up to 200 KB.'),
        description: z
          .string()
          .optional()
          .describe('create only: used as the body when "markdown" is omitted.'),
        fields: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Template variable values. Up to 100 keys, values up to 5000 chars. On update these merge onto the stored values; a placeholder you do not mention keeps its value.',
          ),
        status: z.enum(['draft', 'in_review', 'approved', 'archived']).optional(),
        effectiveDate: clearableDate('update only: when the policy takes effect'),
        reviewDue: clearableDate('update only: when the policy is next due for review'),
        ownerMembershipId: z
          .string()
          .optional()
          .describe(
            'update only: workspace member id of the owner. Must be a member of this workspace or the whole document-control update is refused. Prefer ownerEmail.',
          ),
        ownerEmail: z
          .string()
          .nullable()
          .optional()
          .describe(
            'update only: email of the workspace member who owns the policy (see keel_members), or null to clear the owner. An address that matches no member is refused and nothing is written.',
          ),
        bump: z
          .enum(['major', 'minor'])
          .optional()
          .describe(
            'update only: how the revision is numbered in the policy history. Defaults to major.',
          ),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_policies';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['query']);
            return keelFetch(`/policies${qs({ query: a.query })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/policies/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['title', 'key', 'markdown', 'description', 'fields']);
            return keelFetch('/policies', {
              method: 'POST',
              body: compact({
                title: need(T, 'create', 'title', a.title),
                key: a.key,
                markdown: a.markdown,
                description: a.description,
                fields: a.fields,
              }),
            });
          case 'update':
            only(T, 'update', a, ['id', 'title', 'markdown', 'fields', 'status', 'effectiveDate', 'reviewDue', 'ownerMembershipId', 'ownerEmail', 'bump']);
            return keelFetch(`/policies/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({
                title: a.title,
                markdown: a.markdown,
                fields: a.fields,
                status: a.status,
                effectiveDate: a.effectiveDate,
                reviewDue: a.reviewDue,
                ownerMembershipId: a.ownerMembershipId,
                ownerEmail: a.ownerEmail,
                bump: a.bump,
              }),
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/policies/${seg(need(T, 'delete', 'id', a.id))}`, {
              method: 'DELETE',
            });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Evidence -------------------------------------------------------------
  server.registerTool(
    'keel_evidence',
    {
      title: 'Manage evidence',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        'Read and maintain collected evidence. Actions: "list" (optional "since" ISO date-time, returning only evidence collected strictly after it), "get", "create", "update", "delete". Each item has "id", "type" (file / link / attestation), "title", "description", "filename", "sizeBytes", "contentType", "url", "collectedAt", "expiresAt" and "controls" (the linked controls, as {"id","key"}); "get" also returns "ownerId". "create" attaches a URL as link evidence and covers LINK EVIDENCE ONLY — the REST API also accepts a file upload as multipart form data, which a stdio MCP server cannot stream, so upload files in the Keel app or against the REST API directly. A control named on "create" must exist in this workspace or the call fails and nothing is created. "update" sets or clears the review date and the owner, and links or unlinks controls with "linkControls" / "unlinkControls" (control ids or keys; every one must exist in this workspace or nothing changes). Title, description and the file itself are not editable in the app either, so replace an item by reporting it again. Evidence cannot be attached to a vendor. Deleting also removes the stored file and needs any role except auditor.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'create', 'update', 'delete']),
        id: idField('evidence'),
        since: z
          .string()
          .optional()
          .describe('list only: ISO-8601 date-time. Returns evidence collected strictly after it.'),
        url: z.string().optional().describe('create only: http(s) URL of the evidence (required).'),
        title: z.string().optional().describe('create only. Defaults to the URL hostname.'),
        description: z.string().optional().describe('create only.'),
        controlId: z.string().optional().describe('create only: control id to attach the evidence to.'),
        controlKey: z
          .string()
          .optional()
          .describe('create only: control key to attach to, resolved server-side. Use instead of controlId.'),
        linkControls: z
          .array(z.string())
          .max(200)
          .optional()
          .describe('update only: control ids or keys to link this evidence to. Already-linked ones are left alone.'),
        unlinkControls: z
          .array(z.string())
          .max(200)
          .optional()
          .describe('update only: control ids or keys to unlink. Ones not linked are left alone.'),
        expiresAt: clearableDate('update only: when this evidence goes stale'),
        ownerId: z
          .string()
          .nullable()
          .optional()
          .describe(
            'update only: workspace member id (see keel_members) answerable for keeping this current, or null to unown it. A member id from another workspace is refused.',
          ),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_evidence';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, ['since']);
            return keelFetch(`/evidence${qs({ since: a.since })}`);
          case 'get':
            only(T, 'get', a, ['id']);
            return keelFetch(`/evidence/${seg(need(T, 'get', 'id', a.id))}`);
          case 'create':
            only(T, 'create', a, ['url', 'title', 'description', 'controlId', 'controlKey']);
            return keelFetch('/evidence', {
              method: 'POST',
              body: compact({
                url: need(T, 'create', 'url', a.url),
                title: a.title,
                description: a.description,
                controlId: a.controlId,
                controlKey: a.controlKey,
              }),
            });
          case 'update':
            only(T, 'update', a, ['id', 'expiresAt', 'ownerId', 'linkControls', 'unlinkControls']);
            return keelFetch(`/evidence/${seg(need(T, 'update', 'id', a.id))}`, {
              method: 'PATCH',
              body: compact({
                expiresAt: a.expiresAt,
                ownerId: a.ownerId,
                linkControls: a.linkControls,
                unlinkControls: a.unlinkControls,
              }),
            });
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/evidence/${seg(need(T, 'delete', 'id', a.id))}`, {
              method: 'DELETE',
            });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );

  // --- Webhooks -------------------------------------------------------------
  server.registerTool(
    'keel_webhooks',
    {
      title: 'Manage webhooks',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description:
        'Read and maintain the workspace webhook subscriptions. Actions: "list", "create", "rotate", "delete". Each subscription has "id", "targetUrl", "event" and "createdVia". "list" shows the full "targetUrl" only to an owner or admin key; any other key sees just its origin (https://host), because a full target URL can work as a credential. There is no "get" and no "update", because the REST API has neither: read one by listing them, and replace a subscription by deleting it and creating another. "create" requires a public HTTPS URL; the API rejects http://, localhost and private network addresses. "event" must be "all" or the exact name of an event Keel emits, such as control.status_changed or task.created; omit it to get "all", which receives every event. The API rejects any other name with 400 and creates nothing, and its error message lists every valid name, so fix a rejected name from that list rather than guessing again. Each delivery is a JSON body { id, event, data, orgId, at } where "id" identifies the event. "create" returns the subscription\'s signing "secret" (starts with whsec_), and it is shown ONCE: "list" never returns it, so give it to the user straight away to store with the receiving endpoint. "rotate" (takes "id") replaces a lost or exposed secret: it returns the new "secret", also shown once, and "previousSecretExpiresAt", 24 hours out, until which the old secret keeps signing too. Every delivery carries "x-keel-event-id", "x-keel-subscription-id" and "x-keel-signature". The signature header is "v1=" plus the lowercase hex HMAC-SHA256 of the raw request body, keyed with the whole secret string; during a rotation window it holds two comma-separated "v1=" values, current first. The receiver recomputes the HMAC over the exact bytes it received, accepts if it equals any "v1=" value (constant-time comparison), can reject a body whose "at" timestamp is more than a few minutes old to refuse replays, and should drop a repeated "x-keel-event-id", since a delivery can arrive twice. If the server is not configured to seal secrets, "create" and "rotate" fail with 503 and change nothing. ROTATING AND DELETING NEED THE OWNER OR ADMIN ROLE. The delete gate is new: that endpoint used to accept any valid key, so an integration running on a key created before keys carried an actor now gets 403 there and the key has to be re-created. Deleting is idempotent, so a success does not prove a subscription existed; list them to confirm.',
      inputSchema: z.strictObject({
        action: z.enum(['list', 'create', 'rotate', 'delete']),
        id: z.string().optional().describe('The subscription id. Required for rotate and delete.'),
        targetUrl: z
          .string()
          .url()
          .refine((u) => u.startsWith('https://'), {
            message: 'targetUrl must be an https:// URL. The Keel API rejects plain HTTP.',
          })
          .optional()
          .describe('create only: public HTTPS URL that will receive event POSTs.'),
        event: z
          .string()
          .optional()
          .describe(
            'create only: "all" (the default when omitted) or the exact name of an event Keel emits, e.g. control.status_changed. The API rejects an unknown name with 400 and lists the valid ones.',
          ),
      }),
    },
    (a) =>
      tool(async () => {
        const T = 'keel_webhooks';
        switch (a.action) {
          case 'list':
            only(T, 'list', a, []);
            return keelFetch('/hooks');
          case 'create': {
            only(T, 'create', a, ['targetUrl', 'event']);
            const text = await keelFetch('/hooks', {
              method: 'POST',
              body: compact({
                targetUrl: need(T, 'create', 'targetUrl', a.targetUrl),
                event: a.event,
              }),
            });
            return withSecretNote(text);
          }
          case 'rotate': {
            only(T, 'rotate', a, ['id']);
            const text = await keelFetch(`/hooks/${seg(need(T, 'rotate', 'id', a.id))}/rotate`, {
              method: 'POST',
            });
            return withSecretNote(text, WEBHOOK_ROTATE_NOTE);
          }
          case 'delete':
            only(T, 'delete', a, ['id']);
            return keelFetch(`/hooks/${seg(need(T, 'delete', 'id', a.id))}`, { method: 'DELETE' });
        }
        throw new Error(`${T}: unknown action.`);
      }),
  );
}
