# Native Session command catalog

Terminal, ACP, desktop, and Workspace hosts use the same Session Runtime command catalog. Browser clients receive
command metadata through Runtime events or owner routes. The terminal checks the current catalog before dispatch.
A second Workspace owner reads display metadata through the active Session's same-account socket or returns busy
while that owner is unreachable. It reads committed authority once the writer settles.

| Entry                                                            | Responsibility                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@runwield/session-runtime/native-commands`                      | List Project-scoped prompt templates and Skills, select the invoked name, validate prompt settings, and build the expanded request and transcript payload. Resolve the same instruction paths for Session context and the native context listing. |
| `@runwield/pi-ai/package-resources`                              | Use Pi's installed package inventory and filters for passive prompt resources. In managed SSH sessions resolve only the verified personal package roots or resources inside the Project.                                                          |
| `@runwield/pi-ai/settings` and `@runwield/pi-ai/settings/remote` | Own the Pi settings storage and the authenticated laptop settings receipts. A retained remote manager reference reflects the latest acknowledged or mounted snapshot.                                                                             |

Project prompt templates take precedence over personal templates, bundled templates, and installed package prompts, in
that order. Skills retain their Project, personal, external, and bundled layers, including protection for bundled names
against external shadows. Disabled Skills remain manually invocable and stay out of model-visible context. Managed
lookups check that personal roots and package paths still belong to the activated mount.

`resolveNamedInvocation` takes the selected checkout, the submitted text, and optional message images. It returns the
ordinary text or a typed Skill or Prompt Template request. Runtime turn handling applies the selected profile and
persists the expansion. Event payloads and the existing Session command methods keep their public shapes.

Session Runtime resolves Prompt Template settings privately for turn handling and image preflight. Omitted settings
inherit the current Session's Agent, model, and thinking. A new Session with no explicit selection uses Operator's
configured defaults. A template that changes the Agent uses the target Agent's defaults and applies the template's
overrides. The Runtime sends any inherited model choice explicitly to the host selector and suppresses its separate
manual-choice lookup. Pi-AI validates explicit thinking against the selected model and backend. If the requested Agent
differs from the Agent that owns unfinished planning or execution, the turn asks whether to open a new Session or
cancel. A host that cannot show the choice tells the user to open a new Session for the command. The existing workflow
stays available for resume.
[Prompt Template settings](../../../packages/session-runtime/native-commands/prompt-template-settings.ts) ·
[Prompt Template integration tests](../../../test-support/integration/session/prompt-template-settings.integration.test.ts)

A saved Session's command options use its active
execution checkout or the verified checkout recorded by its committed Session generation. Listing commands reads the
Session manifest without repairing it. The transcript’s storage binding selects its registered clone, then verifies
the recorded Git registration inside that repository. Reusing the same path and branch cannot supply commands for a
different attempt. Linked clones of the same Project keep their own command catalogs. An open TUI reads display
metadata from an active same-account writer, including checkout changes before it checkpoints. An open suggestion list refreshes
in place and a closed list stays closed. A named
turn synchronizes the Session before choosing its command and submits against the same generation. On SSH the laptop
checks that generation under the writer lease before the turn can save or start. A missing execution checkout falls
back to the transcript’s registered clone only after its associated Plan has verified publication and the checkout is released.
Project options requested without a Session use the Project root.

Native hosts signal their own command start, dispatch, and outcome. Session Runtime tracks template and Skill
invocations and carries the original invocation through a template-driven Session replacement. Workflow builds and records the observations
through [Workflow metrics](langfuse-exporter.md#command-observations).

An authenticated settings receipt supplies the first write while the mounted settings file is still absent. Retained
settings managers read that receipt until the mount presents the acknowledged bytes or independently changes.

The package boundary check traces the native catalog's dependencies and rejects imports from the Workspace browser
graph. The cross-surface invocation tests exercise native TUI, ACP, and Workspace submissions. The managed personal
resource tests cover mounted settings and package resources, checkout isolation, and detached-mount refusal.
