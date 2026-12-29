# Jolts Computer on Hugging Face (free tier)

`jolts-computer/` in this folder is a complete Docker Space: upload it as-is and
each Jolts bot gets its own browser profile + workspace on one pooled free host.
Read `jolts-computer/README.md` for the honest limits (shared container/uid,
Space sleeps when idle, filesystem is not persistent storage, browser cap).

> Do **not** reuse an existing Space that serves something else (for example a
> game relay). Create a new, separate Space for computers so restarts and load
> here can never take the other service down.

## One-step creation (the only manual part)

1. Sign in at <https://huggingface.co> and open
   <https://huggingface.co/new-space>.
2. Name it e.g. `jolts-computer`. License: Apache-2.0. SDK: **Docker**
   (blank template). Hardware: **CPU basic (free)**. Visibility: **Private**
   if your account allows it on the free tier, otherwise Public - the service
   itself is secret-gated either way and refuses to start without the secret.
   No card is needed for the free CPU tier; if the form asks for payment,
   you picked paid hardware - go back and choose CPU basic.
3. Create the Space, then upload the **contents** of
   `infra/huggingface/jolts-computer/` to the Space repo root
   (`Dockerfile`, `server.mjs`, `README.md`) via *Files → Add file → Upload
   files*, or `git clone` the Space repo and copy the files in.
4. In the Space: **Settings → Variables and secrets → New secret**:
   - Name: `COMPUTER_SERVICE_SECRET`
   - Value: a fresh random secret of at least 24 characters
     (e.g. `openssl rand -hex 32`). Never commit it anywhere.
5. Wait for the build. The Space URL is
   `https://<your-username>-jolts-computer.hf.space`.
   Check `https://<your-username>-jolts-computer.hf.space/healthz`
   returns `{"ok":true,"service":"jolts-computer"}`.
6. Point Jolts at it - in the API/worker environment (or Settings → Computer
   when computer settings are enabled, choosing
   **Jolts Computer (Hugging Face)**):

   ```sh
   SANDBOX_PROVIDER=huggingface
   HF_COMPUTER_URL=https://<your-username>-jolts-computer.hf.space
   COMPUTER_SERVICE_SECRET=<the same secret as the Space>
   ```

7. Restart the API/worker, open a bot, and ask it to open a website. The first
   request after the Space has slept is slow (wake-up); if it times out once,
   ask again.

## Updating

Re-upload `server.mjs`/`Dockerfile` to the Space repo; Hugging Face rebuilds
and restarts it. Profiles/workspaces on the Space may be wiped by a rebuild -
Jolts re-syncs the bot home from the server, but browser logins kept only in
the profile can be lost.
