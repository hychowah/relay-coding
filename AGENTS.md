# Coding sessions app instructions

This project connects Relay to hapi. Relay core holds no coding-specific code;
keep all of it here. See the README for settings and the protocol surface.

## Boundaries to keep

- Only the user's action on this app's own screen starts a session or sends a
  message. No Relay operation and no presentation intent may do either.
- Opening a conversation started outside hapi also happens only from the user's
  choice on the screen, through hapi's own open call. It starts no new agent or
  conversation; hapi only attaches to a running one or shows saved history.
- The screen's `/api/*` routes refuse any `Sec-Fetch-Site` other than
  `same-origin`. Start, Discard, opening a session and `/_relay/call` accept
  only JSON. Never add CORS headers. Serve only this app's own host names. This
  app needs its own origin, separate from Relay and hapi.
- No await between the status check and the `starting` save, so a draft starts
  at most once. Return a draft to `draft` only when hapi clearly created
  nothing.
- From hapi's settings file use only `cliApiToken` and `machineId`. The token
  goes only to hapi's sign-in call; keep it and every other key of that file out
  of logs, responses, pages, errors and the data folder.
- Always send the target's permission mode explicitly; hapi's own default may
  skip approvals.
- Operations and their results carry no session data: no hapi address,
  session id, title or folder. The view context carries only an opened
  session's hapi id (`{viewId:"session", state:{sessionId}}`); the list reports
  `home`. What the agent may read about sessions is decided in phase 2.
- Request text and titles are untrusted. Bound their size, render them as text
  only, and send exactly the text the user saw.
- Folders come only from the targets file and are never shown to the agent.
- Keep machine paths, addresses and personal details out of tracked files.
  `targets.json` and `data/` stay local.

## Working rules

- Build the smallest thing a current requirement needs.
- Test with a stand-in hapi server. Never point tests at a real hapi or real
  session, and say which behaviour is verified only against the stand-in.
- Run `npm test` and `npm run check` before handing work over.
