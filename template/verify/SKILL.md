---
name: verify-and-record
description: Check a change the way a user would, in a real browser, and post a recording of it. Use at the end of any task that changes something a person sees or clicks in a web app (a page, a form, a flow), before you say it works, and whenever someone asks you to verify, test, demo or record a change.
---

# Verify and record

You say a change works only after you have used it like a user and recorded that. A passing build
or unit test is not enough for something on screen.

## 1. Get the app running

- Start it the way its README says (often `npm install` then `npm run dev`), in the background,
  and wait until the port answers (`curl -sf http://localhost:3000 >/dev/null`).
- It needs a database and the image has Postgres (`command -v pg_ctlcluster`): run
  `sudo pg_ctlcluster 17 main start`. `psql` then works as `user` with no password, on
  localhost only. Run the app's own migrations and seed. Without Postgres, say the check was
  partial.
- Anything else missing: `sudo apt-get install` it, and list what you installed in your reply.

## 2. Check it as a user, with `browse`

`browse` is the Playwright CLI limited to what a person can do: no running JavaScript on the page
(`eval`, `run-code`, `javascript:` URLs), no mocking the network, no editing cookies or storage,
and no Playwright or Node settings passed in through the environment. A hook stops `playwright cli` being called
directly. These are guardrails, not a cage: do not look for a way round them. If the check truly
needs more, stop and say so.

It opens only the app running here (`http(s)://localhost…`), and the command comes first
(`browse click e3`, flags as `--name=value`). It cannot check a deployed site; say so if asked.
Only the URLs you type are checked: a link or redirect on the page can still lead off localhost, so
note in your reply if the flow left the app. Save files as full paths inside `~/work/verify`
(`--filename="$HOME/work/verify/…"`); other paths are refused.

Screenshots, videos and page snapshots go to `~/work/verify`. They show the app and its data, so
they go to the Slack thread only: never commit them or attach them to GitHub.

Hand the clicking to a sub-agent (Agent tool, `haiku` model) that did not build the change: give
it the URL, the steps a user takes and what they should see, and tell it to use only `browse`.
It reports pass or fail for each step, with the file names of its screenshots.

```bash
mkdir -p ~/work/verify
browse open http://localhost:3000
browse video-start "$HOME/work/verify/check.webm"
browse video-show-actions             # label each action in the video
browse snapshot                       # the page as a tree, with refs like e3
browse click e3                       # use refs from the latest snapshot
browse fill e5 "ada@example.com"
browse press Enter
browse screenshot --filename="$HOME/work/verify/01-signed-in.png"
browse video-stop
browse close
```

Take a snapshot after each step and check the page shows what a user should see. One screenshot
per step you report on.

## 3. Post the proof

- Post the video, and the screenshot that shows the result:
  `node ~/.agent/tools.mjs upload ~/work/verify/check.webm --title "Check: <flow>" --comment "<pass or fail, one line>"`
- In your reply: the flow you checked, pass or fail for each step, and anything you could not check.
- If it failed, say so plainly. Fix it and check again, or say what is still broken. Never say it
  works from a failed or partial check.
