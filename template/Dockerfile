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

# Postgres 17 with pgvector, so the bot can run an app's real database while it checks a change
# (course lessons 047 and 133). From the PostgreSQL apt repo, as Debian's own has no pgvector; its
# signing key is checked against the fingerprint the PostgreSQL project publishes. Postgres 17 is
# pinned; the minor version and pgvector are not, as that repo keeps only the newest build of each.
# Size, measured on bookworm with 17.12 and pgvector 1.0.0: about 245 MB.
# The cluster is UTF-8 (C.UTF-8) and does not start on its own (start.conf "manual"): the bot runs
# `sudo pg_ctlcluster 17 main start`. It listens on localhost only. `user` is a superuser with its
# own database: `psql` works with no password, and apps use postgresql://user:user@localhost:5432/user.
# Delete this block if your bot never needs a database.
RUN export LANG=C.UTF-8 GNUPGHOME="$(mktemp -d)" \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /tmp/pgdg.asc \
 && test "$(gpg --with-colons --show-keys /tmp/pgdg.asc | awk -F: '/^fpr/ {print $10; exit}')" = B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 \
 && mv /tmp/pgdg.asc /etc/apt/keyrings/pgdg.asc && rm -rf "$GNUPGHOME" \
 && echo "deb [signed-by=/etc/apt/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-17 postgresql-17-pgvector \
 && rm -rf /var/lib/apt/lists/* \
 && pg_ctlcluster 17 main start \
 && su postgres -c 'createuser -s user && createdb -O user user' \
 && su user -c "psql -qc \"alter role current_user password 'user'\"" \
 && pg_ctlcluster 17 main stop \
 && echo manual > /etc/postgresql/17/main/start.conf

# Verify and record (course lessons 046 and 134): a skill that checks a change in the browser as a
# user would and posts a recording; `browse`, the Playwright CLI cut down to what a user can do; and
# a hook that blocks `playwright cli` and robot-like `browse` commands. Needs the Playwright block
# above. ~/.claude/settings.json holds only the hook; the runner adds its memory settings to it.
COPY verify/browse.mjs verify/block-robot-browser.mjs verify/cli.config.json /usr/local/share/browse/
COPY --chown=user:user verify/SKILL.md /home/user/.claude/skills/verify-and-record/SKILL.md
COPY --chown=user:user verify/settings.json /home/user/.claude/settings.json
RUN chmod 0755 /usr/local/share/browse/browse.mjs /usr/local/share/browse/block-robot-browser.mjs \
 && ln -s /usr/local/share/browse/browse.mjs /usr/local/bin/browse

# Your skills, copied in by `npm run skills:sync` (run by template:build) from skills.local.json.
COPY --chown=user:user skills /home/user/.claude/skills
