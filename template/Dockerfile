# The sandbox image. `npm run template:build` turns this into a template on E2B or Impello.
#
# Keep it small: every tool here is in every thread's sandbox. Claude can `sudo apt-get install`
# anything else it needs during a turn.
#
# Do not add an ENTRYPOINT or EXPOSE. The provider adds its own in-sandbox daemon on top of this.
FROM node:22-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq ripgrep sudo \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y gh \
 && rm -rf /var/lib/apt/lists/*

# --prefix /usr/local so `claude` is on PATH for every user. A plain `npm i -g` can install off
# PATH and still report success.
RUN npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest

# The sandbox runs commands as `user`. Give it a home and passwordless sudo for apt.
RUN (id -u user >/dev/null 2>&1 || useradd -m -s /bin/bash user) \
 && echo 'user ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/user \
 && mkdir -p /home/user/.claude /home/user/.agent /home/user/work \
 && chown -R user:user /home/user

WORKDIR /home/user

# A headless Chromium for browser work (screenshots, recordings, before/after mock-ups, checking a
# page). Playwright sits in ~/.cache/visualise, where the visualise skill looks for it; the browser
# in Playwright's default cache for `user`. Pinned so builds repeat; bump it on purpose.
# Size, measured on bookworm with 1.66.1: system libraries ~255 MB, Playwright ~19 MB, the headless
# shell ~292 MB plus ffmpeg ~5 MB (for recordings), so about 570 MB. `--only-shell` skips the full
# Chromium (another ~426 MB), which plain `chromium.launch()` does not use.
# Delete this block if your bot never needs a browser.
RUN npm install --prefix /home/user/.cache/visualise playwright@1.66.1 \
 && /home/user/.cache/visualise/node_modules/.bin/playwright install-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && chown -R user:user /home/user/.cache \
 && su user -c '/home/user/.cache/visualise/node_modules/.bin/playwright install --only-shell chromium'

# Your skills, copied in by `npm run skills:sync` (run by template:build) from skills.local.json.
COPY --chown=user:user skills /home/user/.claude/skills
