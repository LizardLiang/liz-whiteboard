// e2e/fixtures.ts
// Shared constants for the Playwright end-to-end suite. IDs are FIXED (not
// random) so the seed script and the specs agree without passing state
// between the Node (Playwright) and Bun (seed) runtimes.

import { networkInterfaces } from 'node:os'
import { expect } from '@playwright/test'
import { slotIndex, slotPorts, slotStorageState } from './worker-slot'
import type { BrowserContext, Page } from '@playwright/test'

// Nothing in this repo serves 3001. The coedit suite carries its own base URL
// (COEDIT_PORT in fixtures-collab.ts); the cimd suite sets E2E_BASE_URL (3099).
//
// In the default (managed-server) mode each Playwright worker slot has its own
// dev stack, so the default is the slot's web port (see ./worker-slot.ts).
// E2E_BASE_URL points every worker at one already-running server instead.
export const BASE_URL =
  process.env.E2E_BASE_URL ?? `http://localhost:${slotPorts(slotIndex()).web}`

const PRIVATE_IPV4 =
  /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/

// The LAN address of this machine on the BASE_URL port (E2E_LAN_URL overrides),
// or null when it has no private IPv4 address. A public address is never picked.
export function lanUrl(): string | null {
  if (process.env.E2E_LAN_URL) return process.env.E2E_LAN_URL
  const port = new URL(BASE_URL).port || '80'
  for (const addresses of Object.values(networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family === 'IPv4' && !a.internal && PRIVATE_IPV4.test(a.address)) {
        return `http://${a.address}:${port}`
      }
    }
  }
  return null
}

export const E2E_USER = {
  username: 'e2e_dogfood',
  email: 'e2e_dogfood@example.com',
  password: 'E2eDogfood123!',
}

/**
 * Account created by the /register half of auth-autofill.spec.ts. It must NOT
 * be seeded — the spec proves registration works when the browser autofills
 * the form, so the account has to be absent at start. e2e/seed-autofill.ts
 * deletes it before each run.
 */
export const E2E_AUTOFILL_USER = {
  username: 'e2e_autofill',
  email: 'e2e_autofill@example.com',
  password: 'E2eAutofill123!',
}

/**
 * Second, VIEWER-role project member (tactical plan: canvas-table-
 * affordances) — distinct from the public/anonymous share-link path
 * (`viewerRole={null}` in share.$token.tsx, which gates BOTH canEdit and
 * canComment to false). A real authenticated `ProjectMember` with role
 * `VIEWER` is the only way to exercise the "viewer+ may comment, editor+
 * may edit/note" permission split (`canComment = hasMinimumRole(role,
 * 'VIEWER')`, `canEdit` requires EDITOR+) — seeded by e2e/seed-stress.ts,
 * logged in via the real /login form (see canvas-affordances.spec.ts's
 * `loginAsViewer` helper, mirroring global-setup.ts's login flow).
 */
export const E2E_VIEWER_USER = {
  username: 'e2e_viewer',
  email: 'e2e_viewer@example.com',
  password: 'E2eViewer123!',
}

/**
 * Dedicated user for the forgot-password suite
 * (e2e/forgot-password.spec.ts). NOT E2E_USER — that suite's flow changes the
 * password and revokes every session for whoever it targets, which would
 * break every other spec's login if it ran against the shared dogfood
 * account. Re-seeded (password reset back to baseline) before every test by
 * e2e/seed-forgot-password.ts.
 */
export const E2E_RESET_USER = {
  username: 'e2e_forgot_pw',
  email: 'e2e_forgot_pw@example.com',
  password: 'E2eForgotPw123!',
}

// Deterministic, valid-v4-shaped UUIDs (server-fn Zod validates .uuid()).
export const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  project: '22222222-2222-4222-8222-222222222222',
  whiteboard: '33333333-3333-4333-8333-333333333333',
  usersTable: '44444444-4444-4444-8444-444444444444',
  ordersTable: '55555555-5555-4555-8555-555555555555',
  usersId: '66666666-6666-4666-8666-666666666666',
  usersEmail: '77777777-7777-4777-8777-777777777777',
  ordersId: '88888888-8888-4888-8888-888888888888',
  ordersUserId: '99999999-9999-4999-8999-999999999999',
  relationship: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  area: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',

  // Dedicated board for the multi-select-drag suite (GH #111). That suite
  // MUTATES table positions + area membership and never restores them, so it
  // gets its OWN whiteboard to stay isolation-safe: no earlier spec can
  // perturb its geometry (test 1 depends on pristine positions) and it can
  // pollute no later spec's shared board. Geometry mirrors the primary board.
  mdWhiteboard: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  mdUsersTable: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  mdOrdersTable: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  mdUsersId: '10000000-0000-4000-8000-000000000001',
  mdUsersEmail: '10000000-0000-4000-8000-000000000002',
  mdOrdersId: '10000000-0000-4000-8000-000000000003',
  mdArea: 'ffffffff-ffff-4fff-8fff-ffffffffffff',

  // Dedicated board for the draw-an-area-around-tables suite (todo #55).
  // Owns its own whiteboard because that suite CREATES areas and never
  // restores them — it re-seeds itself before every test via
  // e2e/seed-area-draw.ts, which resets only this board.
  adWhiteboard: '80000000-0000-4000-8000-000000000001',
  adAccountsTable: '80000000-0000-4000-8000-000000000002',
  adInvoicesTable: '80000000-0000-4000-8000-000000000003',
  adAuditTable: '80000000-0000-4000-8000-000000000004',
  adAccountsId: '80000000-0000-4000-8000-000000000005',
  adInvoicesId: '80000000-0000-4000-8000-000000000006',
  adAuditId: '80000000-0000-4000-8000-000000000007',

  // Complex-data board for the table fields drawer suite, seeded by
  // e2e/seed-fields-drawer.ts (its tables/columns use ids a000xxxx/a001xxxx).
  fdWhiteboard: '80000000-0000-4000-8000-0000000000f1',
  // Table-less board for the field window tour's "no tables, no tour" test.
  fdEmptyWhiteboard: '80000000-0000-4000-8000-0000000000f2',

  // Dedicated boards for the cross-file reference suite (LizMeter #83). TWO
  // boards, because the whole feature is about pointing from one file at
  // another: `trLocal` holds the reference node, `trSource` owns the table it
  // points at. Isolated from the shared board because the suite CREATES a
  // reference and never removes it.
  trLocalWhiteboard: '90000000-0000-4000-8000-000000000001',
  trSourceWhiteboard: '90000000-0000-4000-8000-000000000002',
  trInvoicesTable: '90000000-0000-4000-8000-000000000003',
  trOrdersTable: '90000000-0000-4000-8000-000000000004',
  trInvoicesId: '90000000-0000-4000-8000-000000000005',
  trOrdersId: '90000000-0000-4000-8000-000000000006',
  trOrdersCustomerId: '90000000-0000-4000-8000-000000000007',

  // Reference-to-reference suite (e2e/table-reference-connect.spec.ts). The
  // local board holds TWO reference nodes (orders, customers) plus a real
  // `invoices` table; the source board owns the real orders/customers tables.
  rcLocalWhiteboard: '91000000-0000-4000-8000-000000000001',
  rcSourceWhiteboard: '91000000-0000-4000-8000-000000000002',
  rcOrdersTable: '91000000-0000-4000-8000-000000000003',
  rcCustomersTable: '91000000-0000-4000-8000-000000000004',
  rcOrdersId: '91000000-0000-4000-8000-000000000005',
  rcOrdersCustomerId: '91000000-0000-4000-8000-000000000006',
  rcCustomersId: '91000000-0000-4000-8000-000000000007',
  rcCustomersName: '91000000-0000-4000-8000-000000000008',
  rcRefOrders: '91000000-0000-4000-8000-000000000009',
  rcRefCustomers: '91000000-0000-4000-8000-00000000000a',
  rcInvoicesTable: '91000000-0000-4000-8000-00000000000b',
  rcInvoicesId: '91000000-0000-4000-8000-00000000000c',
  rcStubOrdersId: '91000000-0000-4000-8000-00000000000d',
  rcStubOrdersCustomerId: '91000000-0000-4000-8000-00000000000e',
  rcStubOrdersDead: '91000000-0000-4000-8000-00000000000f',
  rcStubCustomersId: '91000000-0000-4000-8000-000000000010',
  rcStubCustomersName: '91000000-0000-4000-8000-000000000011',

  // Dedicated board for the React Flow perf stress fixture (GH #121). Owns a
  // fixed id (distinct from the boards above) so `e2e/seed-stress.ts` can be
  // re-run independently (manual profiling or the perf e2e's own setup)
  // without touching the version-history / multi-select-drag boards.
  stressWhiteboard: '20000000-0000-4000-8000-000000000001',

  // VIEWER-role project member (tactical plan: canvas-table-affordances) —
  // see E2E_VIEWER_USER's comment above for why this is distinct from the
  // public share-link path.
  viewerUser: '30000000-0000-4000-8000-000000000001',

  // Dedicated project/whiteboard/table for the viewer-permission-gate test
  // (tactical plan: canvas-table-affordances) — deliberately NOT the shared
  // `project`/`stressWhiteboard` above. Adding a second ProjectMember row to
  // the shared "E2E Project" pushed the pre-existing Share panel's
  // "Outstanding read-only links" section out of the dialog's viewport in
  // canvas-edit-overlay.spec.ts's own viewer-permission test (that dialog
  // renders every current member as a row) — a real regression, not a
  // flake. A fully separate project keeps this test's fixture data from
  // ever touching another spec's DOM layout.
  viewerProject: '30000000-0000-4000-8000-000000000002',
  viewerWhiteboard: '30000000-0000-4000-8000-000000000003',
  viewerTable: '30000000-0000-4000-8000-000000000004',

  // Dedicated board for the Auto-Layout LOD sizing + minimap z-index e2e
  // (GH #151). Deliberately NOT `stressWhiteboard`: seed-stress.ts hardcodes
  // `DiagramTable.height = 160` for every table, which React Flow applies as
  // an explicit inline CSS height on the node wrapper — pinning
  // `node.measured.height` to a constant regardless of LOD collapse/expand,
  // which masks Bug 1 entirely (verified empirically — the wrapper's
  // rendered height never changed across the LOD threshold on that board).
  // Real user-created tables never persist a height (`diagram-table.ts`
  // defaults to `null`; `convert-to-nodes.ts` then leaves `node.height`
  // `undefined`), so the wrapper auto-sizes to content and DOES shrink/grow
  // with LOD — e2e/seed-autolayout.ts reproduces that by seeding NULL
  // heights.
  autoLayoutWhiteboard: '40000000-0000-4000-8000-000000000001',

  // Boards for the Auto Layout engine quality e2e
  // (e2e/auto-layout-quality.spec.ts). The first holds a seeded snowflake
  // schema with NULL heights and a tangled starting grid; the second is left
  // EMPTY so the spec can import the same snowflake DDL into it.
  autoLayoutQualityWhiteboard: '40000000-0000-4000-8000-000000000011',
  autoLayoutQualityImportWhiteboard: '40000000-0000-4000-8000-000000000012',

  // Dedicated board for the area-aware Auto Layout suite. The suite re-seeds it
  // before every test via e2e/seed-auto-layout-areas.ts (it resets only this
  // board).
  alaWhiteboard: 'c1000000-0000-4000-8000-000000000001',
  alaArea: 'c1000000-0000-4000-8000-000000000002',
  alaMember1: 'c1000000-0000-4000-8000-000000000011',
  alaMember2: 'c1000000-0000-4000-8000-000000000012',
  alaMember3: 'c1000000-0000-4000-8000-000000000013',
  alaFree1: 'c1000000-0000-4000-8000-000000000014',
  alaFree2: 'c1000000-0000-4000-8000-000000000015',

  // Dedicated board for the multi-drag-of-area-members suite (#2258).
  // Re-seeded before every test via e2e/seed-multi-drag-area.ts.
  mdaWhiteboard: 'c2000000-0000-4000-8000-000000000001',
  mdaArea: 'c2000000-0000-4000-8000-000000000002',
  mdaMember1: 'c2000000-0000-4000-8000-000000000011',
  mdaMember2: 'c2000000-0000-4000-8000-000000000012',
  mdaMember3: 'c2000000-0000-4000-8000-000000000013',
  mdaFree: 'c2000000-0000-4000-8000-000000000014',

  // Dedicated project/board for the shapes-and-connectors suite (Phase 1).
  // Isolated on purpose (Artemis's recommendation): this suite draws,
  // moves, resizes, deletes, and — in the legacy-snapshot-restore case
  // (E2E-20) — WIPES EVERY SHAPE on the board via a version restore.
  // Running any of that against the shared `IDS.whiteboard` risks leftover
  // nodes leaking into another spec's DOM assertions, or a wholesale wipe
  // interacting badly with a spec that assumes a stable shape count.
  // A dedicated project (not just a dedicated whiteboard) avoids reproducing
  // the Share-panel member-list layout regression documented on
  // `viewerProject` above — this suite adds its own ADMIN+VIEWER membership
  // pair without touching any other project's member list.
  shapesProject: '50000000-0000-4000-8000-000000000001',
  shapesWhiteboard: '50000000-0000-4000-8000-000000000002',
  rectShape: '50000000-0000-4000-8000-000000000003',
  ellipseShape: '50000000-0000-4000-8000-000000000004',
  diamondShape: '50000000-0000-4000-8000-000000000005',
  textShape: '50000000-0000-4000-8000-000000000006',
  lineShape: '50000000-0000-4000-8000-000000000007',
  shapeConnector: '50000000-0000-4000-8000-000000000008',
  legacySnapshot: '50000000-0000-4000-8000-000000000009',
  // A regular ER table pair + relationship on shapesWhiteboard, positioned
  // well clear of the shape cluster (x:900-1300) — FR-016's in-drag
  // refusal (E2E-12) and FR-017's "existing table-to-table flow unaffected"
  // regression check (E2E-14) both need a real table-to-table connection
  // living alongside shapes on the SAME board, under the shared
  // `isValidConnection` predicate.
  shapesTableA: '50000000-0000-4000-8000-00000000000a',
  shapesTableB: '50000000-0000-4000-8000-00000000000b',
  shapesTableAId: '50000000-0000-4000-8000-00000000000c',
  shapesTableBFk: '50000000-0000-4000-8000-00000000000d',
  shapesTableRelationship: '50000000-0000-4000-8000-00000000000e',
  // A second, currently-UNCONNECTED column pair on the same two tables
  // (E2E-14) — the seeded relationship above already binds the first
  // column pair, so dragging a NEW connection needs a pair with no
  // pre-existing edge between them (mirrors seed-stress.ts's own
  // index-1-is-always-unconnected convention).
  // Dedicated project/boards for the FigJam canvas-engine suite (Wave 5).
  // Isolated for the same reason the shapes suite is: canvas-board.spec.ts
  // draws, moves, resizes and DELETES elements, and re-seeds before every
  // test. A dedicated project (not just a dedicated board) also keeps its
  // ADMIN+VIEWER membership pair out of every other project's member list —
  // see `viewerProject` above for the Share-panel layout regression that
  // adding a member to a shared project caused.
  canvasProject: '60000000-0000-4000-8000-000000000001',
  canvasBoard: '60000000-0000-4000-8000-000000000002',
  canvasRect: '60000000-0000-4000-8000-000000000003',
  canvasText: '60000000-0000-4000-8000-000000000004',
  // Second board, VIEWER-visible only, for the read-only gate. Separate from
  // `canvasBoard` so the read-only assertions never race the mutating tests
  // that share a board.
  canvasViewerBoard: '60000000-0000-4000-8000-000000000005',
  canvasViewerRect: '60000000-0000-4000-8000-000000000006',
  // Third board, for the quick-create-handles suite's cases that need a
  // connector to ALREADY exist (the routing picker, and "the line follows a
  // dragged endpoint"). Separate from `canvasBoard` so those tests cannot
  // perturb the element counts the create/delete tests on that board assert
  // against, and so a connector never appears in a scene an older canvas spec
  // was written before connectors existed.
  canvasConnectorBoard: '60000000-0000-4000-8000-000000000007',
  canvasConnSource: '60000000-0000-4000-8000-000000000008',
  canvasConnTarget: '60000000-0000-4000-8000-000000000009',
  canvasConnector: '60000000-0000-4000-8000-00000000000a',
  // A connector on the VIEWER board too, so the read-only gate can assert the
  // absence of BOTH affordances (handles and routing bar) on one board.
  canvasViewerConnTarget: '60000000-0000-4000-8000-00000000000b',
  canvasViewerConnector: '60000000-0000-4000-8000-00000000000c',
  // Dedicated board for canvas-grouping.spec.ts (canvas-element-grouping
  // tactical plan, Wave 8) — own board for the same reason `canvasBoard` and
  // `canvasConnectorBoard` have their own: this suite creates, moves,
  // resizes, deletes and re-groups elements every test, and re-seeds before
  // each one, so a shared board would perturb (or be perturbed by) every
  // other canvas spec's own element-count/geometry assumptions.
  canvasGroupBoard: '60000000-0000-4000-8000-00000000000d',
  // A pre-existing single-level group (`canvasGroup`, containing `canvasGroupRectA`
  // + `canvasGroupRectB`) — the main fixture for click/double-click/move/
  // resize/ungroup/delete/duplicate/reload tests, so those do not each have
  // to build a group from scratch via the UI first.
  canvasGroupRectA: '60000000-0000-4000-8000-00000000000e',
  canvasGroupRectB: '60000000-0000-4000-8000-00000000000f',
  canvasGroup: '60000000-0000-4000-8000-000000000010',
  // An element OUTSIDE the group, connected to a MEMBER of it — proves a
  // bound connector visibly follows when the group (and its member) moves.
  canvasGroupExternalRect: '60000000-0000-4000-8000-000000000011',
  canvasGroupConnector: '60000000-0000-4000-8000-000000000012',
  // A loose (non-member) element, well outside `canvasGroup`'s frame, for the
  // drag-into-a-group's-frame membership test.
  canvasGroupLooseRect: '60000000-0000-4000-8000-000000000013',
  // A TWO-LEVEL nested group (`canvasGroupOuter` -> `canvasGroupInner` ->
  // {canvasGroupInnerA, canvasGroupInnerB}) — the one fixture the
  // "ungroup dissolves exactly one level" test needs, distinct from the
  // single-level `canvasGroup` above.
  canvasGroupInnerA: '60000000-0000-4000-8000-000000000014',
  canvasGroupInnerB: '60000000-0000-4000-8000-000000000015',
  canvasGroupInner: '60000000-0000-4000-8000-000000000016',
  canvasGroupOuter: '60000000-0000-4000-8000-000000000017',
  shapesTableAName: '50000000-0000-4000-8000-00000000000f',
  shapesTableBNote: '50000000-0000-4000-8000-000000000010',

  // Dedicated board for the relationship-deletion regression suite. Own
  // board for the same reason `mdWhiteboard` has one: that spec DRAGS a
  // table (the resurrection trigger it exists to guard against) and never
  // restores the position, so running it against the shared `IDS.whiteboard`
  // would perturb every later spec that assumes pristine geometry there. It
  // reuses `IDS.project` rather than creating one — it adds no new member, so
  // the Share-panel member-list layout regression documented on
  // `viewerProject` above cannot apply.
  relDelWhiteboard: '70000000-0000-4000-8000-000000000001',
  relDelUsersTable: '70000000-0000-4000-8000-000000000002',
  relDelOrdersTable: '70000000-0000-4000-8000-000000000003',
  relDelUsersId: '70000000-0000-4000-8000-000000000004',
  relDelOrdersId: '70000000-0000-4000-8000-000000000005',
  relDelOrdersUserId: '70000000-0000-4000-8000-000000000006',
  relDelRelationship: '70000000-0000-4000-8000-000000000007',

  // Dedicated board for canvas-handle-visibility.spec.ts (bug fix: the
  // per-column drag-to-connect handle dots were invisible in canvas mode —
  // CanvasNodeLayer painted an opaque table body above them). Two tables,
  // well separated (same rationale as relDel* above) and NO seeded
  // relationship — the spec creates one live via drag-to-connect, so a
  // pre-existing edge here would let the cardinality dialog / edge-count
  // assertions pass without the drag ever actually working.
  handleVisWhiteboard: '90000000-0000-4000-8000-000000000001',
  handleVisUsersTable: '90000000-0000-4000-8000-000000000002',
  handleVisOrdersTable: '90000000-0000-4000-8000-000000000003',
  handleVisUsersId: '90000000-0000-4000-8000-000000000004',
  handleVisOrdersUserId: '90000000-0000-4000-8000-000000000005',

  // Dedicated board for relationship-auto-fk.spec.ts: orders (source side),
  // customers and segments (targets), each with a realistic column list and
  // NO relationship and NO FK flag. The spec creates relationships live.
  autoFkWhiteboard: 'b1000000-0000-4000-8000-000000000001',
  autoFkOrdersTable: 'b1000000-0000-4000-8000-000000000002',
  autoFkCustomersTable: 'b1000000-0000-4000-8000-000000000003',
  autoFkSegmentsTable: 'b1000000-0000-4000-8000-000000000004',
  autoFkOrdersId: 'b1000000-0000-4000-8000-000000000005',
  autoFkOrdersCustomerId: 'b1000000-0000-4000-8000-000000000006',
  autoFkCustomersId: 'b1000000-0000-4000-8000-000000000007',
  autoFkSegmentsId: 'b1000000-0000-4000-8000-000000000008',

  // Dedicated board for canvas-search.spec.ts (canvas-cmd-k-search-panel
  // tactical plan). Reuses IDS.canvasProject (not a new project) — this
  // suite adds no ProjectMember, so the Share-panel member-list layout
  // regression documented on `viewerProject` above cannot apply. Own BOARD
  // because a future spec on the shared `canvasBoard` could add/rename/
  // delete a labelled element and silently change this suite's own
  // element-count assertion (test 3 below).
  canvasSearchBoard: 'a0000000-0000-4000-8000-000000000001',
  // Dedicated board for canvas-diagram-style.spec.ts: ellipse -> rect A -> rect
  // B -> rect C chain plus an unconnected note, no board settings row value.
  canvasStyleBoard: 'c0000000-0000-4000-8000-000000000001',
  canvasStyleStart: 'c0000000-0000-4000-8000-000000000002',
  canvasStyleRectA: 'c0000000-0000-4000-8000-000000000003',
  canvasStyleRectB: 'c0000000-0000-4000-8000-000000000004',
  canvasStyleRectC: 'c0000000-0000-4000-8000-000000000005',
  canvasStyleNote: 'c0000000-0000-4000-8000-000000000006',
  canvasStyleConnStartA: 'c0000000-0000-4000-8000-000000000007',
  canvasStyleConnAB: 'c0000000-0000-4000-8000-000000000008',
  canvasStyleConnBC: 'c0000000-0000-4000-8000-000000000009',
  // `alpha crate` — matches "alpha", groups under Shapes.
  canvasSearchRect: 'a0000000-0000-4000-8000-000000000002',
  // `beta sphere` — second shape; must filter OUT when searching "alpha".
  canvasSearchEllipse: 'a0000000-0000-4000-8000-000000000003',
  // `alpha note` — proves the palette splits a text element from a shape
  // into its own group even though both match the same query.
  canvasSearchText: 'a0000000-0000-4000-8000-000000000004',
  // Text is explicitly NULL — proves an unlabelled shape is not indexed
  // (search-index.ts has nothing to match it on).
  canvasSearchUntitled: 'a0000000-0000-4000-8000-000000000005',
  // `gamma target` — one endpoint of `canvasSearchConnector` below, and on
  // its own a shape that must NOT match "alpha".
  canvasSearchConnTarget: 'a0000000-0000-4000-8000-000000000006',
  // `alpha link` — a connector, whose OTHER endpoint is a FREE point (no
  // second element needed — see e2e/seed-canvas.ts). Both ends sit well past
  // x=3000, far from `canvasSearchRect` near the origin, so selecting this
  // result from the default camera position produces an unambiguous pan —
  // the case that only passes because focus resolves through
  // `resolvedBounds` (the connector's drawn path), not its 1x1 placeholder.
  canvasSearchConnector: 'a0000000-0000-4000-8000-000000000007',

  // Issue board whose 100th issue number has been issued (issue-keys.spec.ts):
  // key WID, nextNumber 101, issues numbered 1 and 100, so every code on it
  // renders with three digits (WID-001 ... WID-100).
  issueWideBoard: 'c1550000-0000-4000-8000-000000000001',
  issueWideState: 'c1550000-0000-4000-8000-000000000002',
  issueWideFirst: 'c1550000-0000-4000-8000-000000000003',
  issueWideLast: 'c1550000-0000-4000-8000-000000000004',

  // Issue board in a dedicated project that holds a VIEWER member
  // (issue-tracker.spec.ts, seeded by e2e/seed-issue-viewer.ts). A separate
  // project for the reason `viewerProject` above gives: a second member on the
  // shared "E2E Project" changes its Share panel layout.
  issueViewerProject: 'c1550000-0000-4000-8000-000000000010',
  issueViewerBoard: 'c1550000-0000-4000-8000-000000000011',
  issueViewerState: 'c1550000-0000-4000-8000-000000000012',
  issueViewerIssue: 'c1550000-0000-4000-8000-000000000013',

  // e2e/group-auto-fit.spec.ts — own project and board, re-seeded before
  // every test by e2e/seed-group-fit.ts. One group around two rectangles
  // joined by a connector.
  groupFitProject: 'c7000000-0000-4000-8000-000000000001',
  groupFitBoard: 'c7000000-0000-4000-8000-000000000002',
  groupFitRectA: 'c7000000-0000-4000-8000-000000000003',
  groupFitRectB: 'c7000000-0000-4000-8000-000000000004',
  groupFitConnector: 'c7000000-0000-4000-8000-000000000005',
  groupFitGroup: 'c7000000-0000-4000-8000-000000000006',

  // Dedicated ER board for e2e/space-pan.spec.ts. Own board because that
  // suite's control case (no space held) DOES move a table and persist it —
  // asserting the modifier is not vacuous requires proving the same drag
  // moves the node when space is up. Re-seeded before every test by
  // e2e/seed-space-pan.ts, so the moved position never leaks into the next
  // test or into another spec's shared board.
  spWhiteboard: 'b0000000-0000-4000-8000-000000000001',
  spUsersTable: 'b0000000-0000-4000-8000-000000000002',
  spOrdersTable: 'b0000000-0000-4000-8000-000000000003',
  spUsersId: 'b0000000-0000-4000-8000-000000000004',
  spOrdersId: 'b0000000-0000-4000-8000-000000000005',

  // Dedicated project + boards for e2e/board-render.spec.ts (MCP board images).
  // Own project so the suite's token minting never depends on another spec's
  // membership changes. Table names are Chinese on purpose: the render page
  // must paint CJK text, and an empty-box glyph is the failure to catch.
  // `renderFarTable` and `renderCanvasFar` sit thousands of world units from
  // the others so the fit zoom drops below the 0.35 level-of-detail threshold and
  // the tile grid has more than one occupied tile.
  renderProject: 'e1000000-0000-4000-8000-000000000001',
  renderWhiteboard: 'e1000000-0000-4000-8000-000000000002',
  renderUsersTable: 'e1000000-0000-4000-8000-000000000003',
  renderOrdersTable: 'e1000000-0000-4000-8000-000000000004',
  renderFarTable: 'e1000000-0000-4000-8000-000000000005',
  renderUsersId: 'e1000000-0000-4000-8000-000000000006',
  renderUsersName: 'e1000000-0000-4000-8000-000000000007',
  renderOrdersId: 'e1000000-0000-4000-8000-000000000008',
  renderOrdersUserId: 'e1000000-0000-4000-8000-000000000009',
  renderFarId: 'e1000000-0000-4000-8000-00000000000a',
  renderRelationship: 'e1000000-0000-4000-8000-00000000000b',
  renderCanvasBoard: 'e1000000-0000-4000-8000-000000000010',
  renderCanvasRect: 'e1000000-0000-4000-8000-000000000011',
  renderCanvasText: 'e1000000-0000-4000-8000-000000000012',
  renderCanvasFar: 'e1000000-0000-4000-8000-000000000013',

  // Dedicated project for the breadcrumb-picker + navigator-search suite
  // (e2e/navigator-breadcrumb.spec.ts). Own project so its folder/board names
  // never leak into another spec's sidebar assertions. Layout (see
  // e2e/seed-navigator.ts):
  //   Nav Project / Nav Root ERD (whiteboard)
  //   Nav Project / Design / Design Overview (whiteboard)
  //   Nav Project / Design / Specs / Quarterly Orders ERD (whiteboard)
  //   Nav Project / Design / Specs / Quarterly Flow Sketch (canvas)
  //   Nav Project / Empty Folder
  navProject: 'c0000000-0000-4000-8000-000000000001',
  navRootBoard: 'c0000000-0000-4000-8000-000000000002',
  navDesignFolder: 'c0000000-0000-4000-8000-000000000003',
  navSpecsFolder: 'c0000000-0000-4000-8000-000000000004',
  navEmptyFolder: 'c0000000-0000-4000-8000-000000000005',
  navDesignBoard: 'c0000000-0000-4000-8000-000000000006',
  navSpecsBoard: 'c0000000-0000-4000-8000-000000000007',
  navSpecsCanvas: 'c0000000-0000-4000-8000-000000000008',

  // Dedicated project for e2e/project-grid-delete.spec.ts (see
  // e2e/seed-grid-delete.ts): two ERD boards and two canvas boards at root.
  gridDelProject: 'f1000000-0000-4000-8000-000000000001',
  gridDelErdKeep: 'f1000000-0000-4000-8000-000000000002',
  gridDelErdDrop: 'f1000000-0000-4000-8000-000000000003',
  gridDelCanvasKeep: 'f1000000-0000-4000-8000-000000000004',
  gridDelCanvasDrop: 'f1000000-0000-4000-8000-000000000005',

  // Dedicated project for e2e/schema-export.spec.ts (see
  // e2e/seed-schema-export.ts): one ERD board with two tables and a
  // relationship, plus one empty ERD board.
  schemaExpProject: 'f2000000-0000-4000-8000-000000000001',
  schemaExpBoard: 'f2000000-0000-4000-8000-000000000002',
  schemaExpEmptyBoard: 'f2000000-0000-4000-8000-000000000003',
  schemaExpCustomers: 'f2000000-0000-4000-8000-000000000004',
  schemaExpOrders: 'f2000000-0000-4000-8000-000000000005',
  schemaExpCustomersId: 'f2000000-0000-4000-8000-000000000006',
  schemaExpCustomersEmail: 'f2000000-0000-4000-8000-000000000007',
  schemaExpOrdersId: 'f2000000-0000-4000-8000-000000000008',
  schemaExpOrdersCustomerId: 'f2000000-0000-4000-8000-000000000009',
  schemaExpRelationship: 'f2000000-0000-4000-8000-00000000000a',

  // Dedicated project for e2e/table-definition-export.spec.ts (see
  // e2e/seed-table-definition.ts): one ERD board with the THOU and SCRole
  // tables, in a project named THIS.
  tdefProject: 'f3000000-0000-4000-8000-000000000001',
  tdefBoard: 'f3000000-0000-4000-8000-000000000002',
  tdefThou: 'f3000000-0000-4000-8000-000000000003',
  tdefScrole: 'f3000000-0000-4000-8000-000000000004',

  // Dedicated project for e2e/connector-elbow-routing.spec.ts (see
  // e2e/seed-elbow-routing.ts): one canvas board with the three reported
  // elbow layouts and a loose box the spec drags into a line's way.
  elbowProject: 'f4000000-0000-4000-8000-000000000001',
  elbowBoard: 'f4000000-0000-4000-8000-000000000002',
  elbowArea: 'f4000000-0000-4000-8000-000000000003',
  elbowPool: 'f4000000-0000-4000-8000-000000000004',
  elbowMemberB: 'f4000000-0000-4000-8000-000000000005',
  elbowMemberC: 'f4000000-0000-4000-8000-000000000006',
  elbowCalc: 'f4000000-0000-4000-8000-000000000007',
  elbowShopee: 'f4000000-0000-4000-8000-000000000008',
  elbowCoupang: 'f4000000-0000-4000-8000-000000000009',
  elbowStep4: 'f4000000-0000-4000-8000-00000000000a',
  elbowBlocker: 'f4000000-0000-4000-8000-00000000000b',
  elbowPoolB: 'f4000000-0000-4000-8000-00000000000c',
  elbowPoolC: 'f4000000-0000-4000-8000-00000000000d',
  elbowCalcShopee: 'f4000000-0000-4000-8000-00000000000e',
  elbowCoupang4: 'f4000000-0000-4000-8000-00000000000f',

  // Dedicated user for the forgot-password suite — see
  // E2E_RESET_USER's comment above for why this is separate from E2E_USER.
  resetPwUser: 'd0000000-0000-4000-8000-000000000001',
}

export const STORAGE_STATE = slotStorageState(slotIndex())

/**
 * Wait until no dock menu is open. A Radix menu stays mounted through its close
 * animation, so opening the next menu before it unmounts races the old one.
 */
export async function waitForMenusClosed(page: Page) {
  await expect(page.getByRole('menu')).toHaveCount(0)
}

/**
 * Open the dock's "More tools" menu and click one of its items. Secondary
 * tools (Import SQL, Version history, Export as image, Connect an MCP client,
 * Zen mode, Keyboard shortcuts) live in this menu rather than on the dock.
 */
export async function clickMoreTool(page: Page, name: string | RegExp) {
  await waitForMenusClosed(page)
  await page.getByRole('button', { name: 'More tools' }).click()
  await page.getByRole('menuitem', { name }).click()
  await waitForMenusClosed(page)
}

/** Open the dock's zoom % menu and click one of its items (e.g. "Fit to screen"). */
export async function clickZoomMenuItem(page: Page, name: string | RegExp) {
  await waitForMenusClosed(page)
  await page.getByTestId('zoom-menu-trigger').click()
  await page.getByRole('menuitem', { name }).click()
  await waitForMenusClosed(page)
}

/** localStorage key of the field window tour's "seen" flag (see use-field-window-prefs.ts). */
export const TOUR_SEEN_KEY = 'fields-window-tour-seen'

/**
 * The field window tour starts on the first field window of a browser and its
 * mask blocks the canvas. Saved sessions carry the flag (global-setup); a
 * context built with an empty storage state must set it itself.
 */
export async function markTourSeen(context: BrowserContext) {
  await context.addInitScript((key) => {
    try {
      localStorage.setItem(key, 'true')
    } catch {
      // Storage is blocked on this page; the tour then shows once per page view.
    }
  }, TOUR_SEEN_KEY)
}
