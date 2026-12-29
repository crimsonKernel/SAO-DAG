# Design

## Source of truth
- Status: Deployment and runtime contract
- Last refreshed: 2026-12-24
- Primary product surfaces: workflow editor, template library, run history
- Evidence reviewed: active user brief, `index.html`, `server.mjs`, and `lib/graph.mjs`, `lib/runner.mjs`, and `lib/store.mjs`

## Brand
- Personality: focused, capable, calm
- Trust signals: visible run state, editable node configuration, explicit workspace selection
- Avoid: decorative dashboards that hide the workflow

## Product goals
- Goals: visually compose reusable AI workflows, configure prompts and I/O, save templates, and run real provider-backed workflows
- Non-goals: mock execution, multi-tenant accounts, SSO, or multi-replica deployment
- Success signals: users can edit a graph, save and load it, select an app-managed conversation workspace, and inspect real run state and output

## Personas and jobs
- Primary personas: people orchestrating repeatable work across Codex and other AI tools
- User jobs: define a workflow once and run it again in a selected conversation workspace
- Key contexts of use: local Windows browser and a single shared team space in a single-replica Linux cloud deployment

## Information architecture
- Primary navigation: Workflows, Templates, Runs
- Core routes/screens: one interactive workflow editor with a canvas and inspector
- Content hierarchy: workflow identity, graph, selected node settings, execution state

## Design principles
- Make the graph the primary workspace
- Keep node inputs, outputs, and execution state visible
- Make the first node choose between a new conversation and an existing app-managed workspace
- Present one shared team access boundary accurately; do not imply individual identity or SSO

## Visual language
- Color: warm neutral canvas, ink text, blue actions, distinct node category accents
- Typography: Geist with system fallbacks
- Spacing/layout rhythm: compact editor chrome and generous canvas space
- Shape/radius/elevation: restrained borders, small radii, subtle shadows
- Motion: short state transitions; respect reduced motion
- Imagery/iconography: simple inline line icons and node glyphs

## Components
- Existing components to reuse: none
- New/changed components: navigation rail, workflow toolbar, graph canvas, node cards, inspector, run log
- Variants and states: selected node, queued/running/success/error/interrupted, new/reused workspace
- Token/component ownership: CSS custom properties in `styles.css`

## Accessibility
- Target standard: practical keyboard and contrast support
- Keyboard/focus behavior: semantic buttons, visible focus, labeled form controls
- Contrast/readability: readable labels and status text on light and dark surfaces
- Screen-reader semantics: headings, buttons, and fields have descriptive names
- Reduced motion and sensory considerations: honor `prefers-reduced-motion`

## Responsive behavior
- Supported breakpoints/devices: desktop first, tablet usable
- Layout adaptations: inspector narrows and navigation labels collapse at smaller widths
- Touch/hover differences: controls remain explicitly labeled

## Interaction states
- Loading: show node-by-node progress during real provider-backed runs
- Empty: provide a starter workflow
- Error: show visible execution failures
- Success: show completion status and output preview
- Disabled: disable run actions while a run is in progress
- Offline/slow network: provider execution requires network access; accepted runs are persisted

## Content voice
- Tone: concise, direct Chinese
- Terminology: 工作流, 节点, 对话工作空间, 模板, 运行
- Microcopy rules: label actions by their outcome

## Implementation constraints
- Runtime: browser-native HTML, CSS, JavaScript; Node.js 24 and built-in `node:sqlite`
- Dependencies: no npm application dependencies
- Entry point: `node --env-file-if-exists=.env server.mjs`
- Default bind: `127.0.0.1:8787`; startup requires `SAO_ACCESS_TOKEN` with 32–256 non-whitespace characters
- Operational probe: unauthenticated `GET /healthz`
- Providers: real Codex CLI 0.141.0 or OpenAI Responses API; no mock provider mode
- Cloud: one Linux replica, non-root container, durable data volume, host TLS proxy and exact public HTTPS `SAO_ORIGIN`
- Codex sandbox: host/container must support bubblewrap and Linux user namespaces; privileged mode, disabled seccomp, and sandbox bypass are prohibited
- OpenAI Responses is a real provider alternative that does not depend on Codex CLI sandbox execution
- Run limits: `SAO_MAX_RUNS` defaults to 2; `SAO_MAX_NODES` defaults to 4 parallel nodes per run
- Recovery: queued runs resume after restart; interrupted running runs remain visible and require an explicit new run to retry
- Authentication: one shared team space and access token; no SSO or per-user identity
- Backup: consistent data-volume backups with tested restoration
- Test expectations: verify graph editing, persistence, templates, real provider execution, recovery, and health checks

## Open questions
- [ ] The server, runner, and store now define the documented runtime contract; verify provider credentials and Codex sandbox operation on each target host before production rollout
