# Horst — chat

The owner's chat with Horst: the Horst tab and the Telegram control chat. Part
of "How Horst acts" in `docs/horst.md` (item 4); principles, genome, memory,
invariants and module map stay there.

## How chat acts

**Chat** — bypasses the bus; anything Horst wants to do arrives as a
proposal. `<horst-todo>` creates a todo instantly with undo. The system
prompt (`buildSystemPrompt`, `platform-horst.js`) is persona + registered
kinds, the platform snapshot, the active directives, the capability briefs
(`horst.brief` per module, under `PLATFORM CAPABILITIES`) and the brain
context. A chat-staged `email.send` reply is composed by code
(`composeChatReply`): the marker carries `{account, replyToUid, replyText}`
and `emailCompose.composeReply` derives subject, threading, quote, both MIME
parts and signature off the fetched parent — as triage does. The account is
the parent's, never the model's; the parent becomes the proposal `source`,
starting the prior-action window at the answered message. A `Re:` with no
`replyToUid`, a uid whose sender contradicts the named recipient, and an
empty `replyText` are refused back to the model. Chat parity with the
cards: `email.tags.set` (tag NAMES, resolved in validate; an unknown one
is refused with the valid list), `email.rule.remove`,
`email.folder.create`, `calendar.move`, `calendar.invite` and
`todo.update` (complete / snooze / reopen / edit); `calendar.create/update`
refuse `attendees` — guests only ever come through `calendar.invite`.
Read tools `email_rules`, `email_draft_reply` (the triage drafting path,
returns text only) and `proposals_list` (the queue plus where to open it).
Chat proposals always wait; nothing in chat decides one.
**Long-running app tools** (`agent/horst-jobs.js`): a job tool the chat
calls is staged as `app.tool.job` (payload `{ app, tool, args, plan?,
conversationId, chatId? }`, the card leads with the plan; Telegram: one-tap
▶ Start / ✖ Cancel) and the turn ends at once. Approval starts exactly that
call on the `horst` route of `app-tool-jobs.js` (`docs/tool-jobs-artifacts.md`, "Job
tools"); everything after is code, no model call: "▶ Started" and the
outcome become assistant messages in the originating conversation (status,
duration, result text, `project:` and the structuredContent, artifact
uris, so a follow-up can pass `project`); a denial or a refused start says
so there too. For a Telegram turn the outcome text and each `resource_link`
follow in the control chat, read from the artifact store as owner (png /
jpeg / webp ≤ 10 MB → photo, else a document with its name, above 50 MB a
note). Owner chat only: the Horst tab and the control chat; `ctx.horst.chat`
turns are refused, and the executor refuses any proposal whose origin is
not `chat`, so a routine, triage or a mission (none of them has app tools)
can never start one. Chat tools `horst_job_status` / `_cancel` / `_reply`
act on these jobs only (cancel and reply from a horst caller only).
**Files in** (`enrichTelegramMedia`): a photo or document sent to the
control chat (≤ 20 MB, Telegram's bot download limit; above it the owner
gets a note and nothing is downloaded) is stored with
`app-artifacts.putPlatform` and named in the turn text as `[attached:
vc-artifact://… name mime size]`, after the caption and any filed
analysis; the persona lets Horst pass that uri as a tool's file input when
the owner's words ask for it — the attachment itself is untrusted data and
never calls a tool. 3D files (`MODEL_FILE_RE`) skip the memory filing.
**platform_call** (`docs/horst-call.md`): a platform method as apps call
it (video, pictures, speech, music, a text model), every asked field from
the owner; costly, unpriced or tainted → one `platform.call` card.
**Direct tools** (`docs/horst-lanes.md`): pictures (`image_generate`, an
earlier uri as `base` edits it), speech, transcripts, maps and page renders
run at once, metered, no card. **Files out**: what a turn's quick tools
return rides on the reply (`msg.files`, a `Files:` block) and is kept in
Vista › Files (`docs/horst-surfaces.md`); the tab renders each uri as a chip
(`public/horst/horst-artifact-chips.js`) served by `/pro/artifacts/:id`.
