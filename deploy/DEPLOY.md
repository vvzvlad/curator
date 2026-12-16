# Deploying the curator service

Operator guide for `docker-compose.yml` (the Traefik web-service variant). Design
references are docs/architecture.md **§3** and **§12 «Безопасность»**. Pull the
prebuilt image from the Gitea registry; do **not** build on prod.

All placeholders in the deploy files are `XXX` — replace them at deploy time from a
secret store. Never commit a real secret.

---

## 1. TLS / WSS — the 1006 trap

The extension connects from a service worker over **`wss://`**. In a service worker
a TLS/certificate error surfaces **only** as a WebSocket `close` with code **1006
and no reason** — no dialog, no JS error text (§3). So a cert problem looks
identical to any other network drop. Diagnose it explicitly:

1. **Open the URL directly in the browser.** Visit `https://<host>/healthz` (and the
   `wss://` origin as `https://`) in a normal tab. The browser shows the *real* cert
   error (expired, wrong host, untrusted CA, self-signed) that the SW hid.
2. **Test in a FRESH browser profile** (acceptance: «серт принимается расширением в
   свежем профиле»). A warm profile may have a manual exception or a cached cert that
   masks the failure the extension actually hits. A brand-new `--user-data-dir` must
   accept the cert with **no** manual exception — if it does not, the cert is not
   browser-trusted and the extension will 1006-loop.
3. **Confirm Traefik served the Let's Encrypt cert, not its default self-signed one.**
   The compose labels set `tls.certresolver: letsEncrypt` on `entrypoints: websecure`.
   If the container was unrouted while unhealthy (see the healthcheck note in
   `docker-compose.yml`), Traefik answers `:443` with its **default self-signed** cert
   and a 404 — which the SW again reports as a bare 1006. Check
   `curl -vI https://<host>/healthz` for the issuer and a `200`.

The service address is extension config (`serviceUrl`), not a design constant (§3).
The only requirement: the cert is accepted by the browser **without a manual
exception**.

---

## 2. Rolling redeploy is the NORMAL mode

The `io.portainer.update.enable` label auto-updates the image and `restart: always`
restarts the container: a redeploy is routine, not exceptional. It is safe **by design**
and must not be "protected" with clever orchestration:

- **Connection epoch.** Each `/ext` connection owns a monotonically bumped connection
  epoch; every disconnect write is epoch-guarded, so a stale socket from the old
  container can never overwrite the new one's state. When the old container dies,
  extensions reconnect (driven by `chrome.alarms`) and resume — connections are not
  "lost", they re-establish (acceptance: «redeploy без потери соединений расширений
  после реконнекта»).
- **`user_version` re-read inside `BEGIN IMMEDIATE`.** Every migration step re-reads the
  schema version inside its own transaction, so a just-started container and a
  just-dying one never apply the same step twice.

**Do NOT** invent a "start the new container, keep the old one serving, then swap
backwards / stop the new one" ordering. The epoch assumption is that the newest
connection wins; a backwards swap re-animates an older epoch and defeats the guard.
A plain rolling pull (stop old → start new; or the auto-updater's default) is correct.
The short healthcheck `interval`/`start_period` in `docker-compose.yml` exists so
Traefik re-routes to the new container quickly (see the comment there).

### Which revision is running — ask `/healthz` FIRST

Because the deploy is "the auto-updater pulls `:develop` whenever it likes", the tag
names nothing: `:develop` today and `:develop` yesterday are different images. So when a
button does nothing, there are **two** candidate causes that look identical in the
logs — *the code is broken* and *the new code is not deployed yet* — and separating
them is step zero of every diagnosis, before reading a single log line:

```bash
curl -s https://<host>/healthz
# {"status":"ok","revision":"0f2c9a1b3d4e5f60718293a4b5c6d7e8f9012345"}

git rev-parse HEAD        # ...the same sha? then you are looking at your code.
```

- **No token needed** — `/healthz` answers without a credential, which is the point: a diagnostic that first asks for a credential is one that does not get
  used at 2am. Nothing but the build id is disclosed.
- **The same string is in the `/admin` console**, top right, rendered into the page
  itself (no API call) — so it is readable even when the console's own JSON calls are
  failing.
- **`revision: "unknown"`** means the image was built without the stamp (a hand-rolled
  `docker build` with no `--build-arg`, or a local `make run`). It is not an error, but
  from a registry image it means CI did not build it — treat the container as unidentified.
- **Without HTTP at all** (the container will not start): the same value is the standard
  OCI label — `docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' curator`.

The value is baked at IMAGE BUILD time (`Dockerfile`: `ARG BUILD_REVISION` → `ENV`, fed
by CI from `github.sha`). **Do not set `BUILD_REVISION` in compose or `.env`** — there is
nothing to configure, and a hand-set value makes the service report a revision it is not
running, which is strictly worse than reporting none.

---

## 3. Private network — NOT reachable from the public internet (§12)

The service must not be exposed to the public internet. The image has **no
`EXPOSE`** and compose publishes **no port** — only Traefik reaches the container's
port 8000, over the shared `docker_main_net` (external) network. Enforce that
Traefik itself only serves the curator router on a **non-public path**:

- an **internal entrypoint** (bound to a private/VPN interface), **or**
- an **IP allow-list / forwarded-auth middleware** on the `curator` router, **or**
- reachability gated behind the VPN the extensions dial in on.

The bearer tokens are a second line, not the perimeter: keep the service off the
public internet regardless. Do not add a `ports:` mapping or an `EXPOSE` to "test
from outside" — use the internal network.

### ⚠️ The shipped compose labels are the PUBLIC form — narrow them before you deploy

`docker-compose.yml` is an example, and its router labels describe a **publicly
resolvable** service: `entrypoints: websecure`, `tls.certresolver: letsEncrypt`, and
**not one `middlewares` label**. Nothing in the repo enforces the perimeter this section
demands — "no `ports:` mapping" only keeps the *container* off the host, it says nothing
about who can reach *Traefik*. If you deploy those labels unchanged on a Traefik whose
`websecure` entrypoint is bound to a public interface, the curator is on the public
internet with only its bearer tokens in front of it.

Pick one and add it to the `curator` service's `labels:` before the first `up -d`:

```yaml
      # (a) IP allow-list on the router — the smallest self-contained change:
      traefik.http.routers.curator.middlewares: curator-allowlist@docker
      traefik.http.middlewares.curator-allowlist.ipallowlist.sourcerange: "10.0.0.0/8,192.168.0.0/16"

      # …or (b) move the router to an INTERNAL entrypoint bound to a private/VPN
      # interface (defined in your Traefik static config), and drop letsEncrypt:
      traefik.http.routers.curator.entrypoints: internal
```

**This is load-bearing, not belt-and-braces.** The enrollment window code is six
characters over a 31-symbol alphabet (~30 bits) and lives ~10 minutes, and there is **no
server-side lockout after N bad codes** and no alert on a burst of them. Each guess is one cheap
socket that the service closes right after `enroll_rejected`; the only ceiling is
`ENROLL_PREAUTH_MAX` on *concurrency*, not on total attempts. Behind a private perimeter
that is amply safe. On a publicly reachable endpoint the guess rate is bounded by
bandwidth alone, and every window an operator opens is an exposure. The same goes for
`/admin`: it is the surface that mints instance credentials, and it is protected by
`ADMIN_TOKEN` and nothing else.

---

## 4. CORS — there is nothing to configure

`/api/*` sends no CORS headers, and the `/ext` hello does not look at `origin`. The only
caller of `/api/*` is the extension's service worker with its instance secret, and its
cross-origin request is allowed by the extension's `host_permissions`, not by anything the
server answers. A web page cannot use `/api/*` either way: it has no instance secret, and
the browser blocks its cross-origin read.

There is no extension signing key and no origin to list: no `chrome-extension://<id>` is
pinned anywhere, so adding a machine never means editing the server's environment.

---

## 5. Tokens & volumes recap

- **`ADMIN_TOKEN`** — opens `/admin` (the enrollment console) and `/mcp`. `/api/*` takes
  only an instance secret: `ADMIN_TOKEN` gets 403 there. REQUIRED; an empty value fails
  startup (§4). There is **no shared /ext token** — instances authenticate by a
  per-install secret entered during enrollment (§7).
- **`ASR_URL`** — the `ws://` / `wss://` address of the speech recognizer `/api/voice`
  relays dictation to (a server speaking the OpenAI Realtime transcription protocol; in
  production the GigaAM container `hqc-asr` of the hqc stack, `ws://hqc-asr:8000`, so the
  container also joins that stack's network `hqc_default`, and the Traefik label
  `traefik.docker.network` pins the routing to `docker_main_net`). REQUIRED; an empty
  value fails startup (§4).
- **One volume**, `curator` → `/app/data`, holding **all** mutable state (the project
  convention is "all mutable state goes under `data/`"): `/app/data/curator.db` (+ WAL),
  the DB. The service makes no copies of it; back the volume up yourself if you need to.

  The entrypoint runs as root before dropping to `app` via gosu: it `chown -R`s
  `/app/data`.

---

## 6. Operational acceptance (manual — no browser in CI)

These two acceptance items cannot be asserted by the Python test suite (no browser /
no second container in CI). Verify them by hand at deploy time:

- [ ] **Redeploy without losing connections.** Connect the extension, trigger a
      redeploy (or `docker compose up -d --pull always`), confirm the instance
      reconnects (`connected` in `GET /admin/instances`) — no data loss (§2 above).
- [ ] **Cert accepted in a fresh profile.** In a brand-new browser profile, the
      extension connects over `wss://` with no manual cert exception (§1 above).

Everything else — `/api/*` refuses `ADMIN_TOKEN` and takes an active instance's secret,
`/admin/*` refuses an instance secret, a revoked secret is cut off — is covered by the
automated tests (`tests/test_api_caller_auth.py`, `tests/test_page_notes_api.py`,
`tests/test_admin_enroll_api.py`, `tests/test_revoke.py`, `tests/test_ext_channel.py`).

## 7. Instances & enrollment (§13)

Under enrollment there is **no shared token to distribute or rotate**. Each instance
authenticates with a **per-install secret** it generates itself; the operator's whole part
is opening a short window on `/admin` and handing over its code. Themed browser instances are built with the
**instance generator** — a two-step, token-free flow (`make bundle` then `make instance`,
see `tools/README.md`):

- `make bundle OUT=dist` builds the **one** universal bundle the whole fleet loads. No
  key, no other variable: it is a copy of `extension/` and nothing is stamped into it.
- `make instance INSTANCE_ID=… BUNDLE_DIR=dist OUT=…` wraps that shared bundle in a
  per-instance `.app` (own profile, `.app`, launcher). It writes **no** extension copy and
  **no** `instance.json` — the launcher's `--load-extension` points at the shared bundle.
- **Cloning a `.app` does not add an instance** — a clone mints a new `install_uuid` in
  its fresh profile and is simply an un-enrolled install; it must enroll separately (the
  `install_uuid` guarantee, §6). Run the generator again with a new `instanceId`.

### Adding a browser (the enrollment procedure)

An operator adds an instance by opening a short window and handing over its code. **The
open window is the whole permission** — there is no approval step, and nothing to come
back to the console for.

1. **Name the browser.** In the new instance's extension settings, enter the service
   address and the **browser name**. That name becomes the instance's `instance_id`
   verbatim, so it must be 1-64 characters of `A-Za-z0-9._-` (no spaces) and must not
   already belong to a live instance. The settings page refuses anything else before it
   sends, and tells you what to type instead.
2. **Open a window.** On `/admin`, open an enrollment window (`ENROLL_WINDOW_MIN`,
   default 10 min). `/admin` shows a short **enrollment code** for the open window.
3. **Take the code into the extension and submit.** The extension sends its
   `install_uuid`, a freshly generated per-install secret and the name from step 1. If the
   window is open and the code is right, the instance is created **active** on the spot and
   the extension's status line flips from «не зарегистрирован» to «активен». From then on
   its `hello` (and its `/api/*` calls) authenticate by that secret.
4. **Close the window** (`DELETE /admin/enroll/window`, or the button) when you are done.
   Leaving it open leaves the door open until it expires.

> **Why there is no Approve button.** The window with its one-shot code already answers
> "who may connect", and the browser brings its own `instance_id`. The single real
> objection — two browsers claiming one name — is refused loudly (`id_taken`) instead of
> costing a manual step on every ordinary addition.
>
> **Where a refusal shows.** A REFUSED attempt appears in no console list. Its reason is
> shown in the settings page of the browser that was refused — that is the place to look.

### When enrolment is refused

The extension shows the reason in its settings; each maps to one action:

- **`имя уже занято` (`id_taken`)** — a LIVE instance already has that name. Pick another
  name in the extension settings, or revoke the old instance on `/admin` first if it is
  the one being replaced. A **revoked** name is free to reuse: re-enrolling under it
  reactivates that row.
- **`имя не подходит` (`bad_id`)** — the name is outside `A-Za-z0-9._-` or longer than 64.
  Fix it in the settings. (The extension normally refuses to send such a name at all, so
  seeing this means an old build.)
- **`неверный код регистрации` (`bad_code`)** — the code was wrong or belongs to an older
  window. Open a new window on `/admin` (each open mints a **new** code) and type that one.
- **`окно регистрации закрыто` (`closed`)** — same fix: open a window, then submit.
- **`версия протокола не совпала` (`protocol`)** — the extension and the service disagree
  on `PROTOCOL_VERSION`. Update one of them; the extension keeps the staged code and
  retries by itself.

A refusal for a wrong code, a closed window or a bad name is **terminal for that attempt**:
the extension clears the staged code and stops retrying until a human acts. That is
deliberate — it stops a browser from hammering a service that can only refuse it — but it
means recovery always starts at the browser, not at `/admin`.

### Revoking a browser

On `/admin`, **revoke** the instance. Revocation flips its row out of `active` at once
(the resolution is never cached, §12), so the next `hello` and every `/api/*` call from
that secret are rejected immediately — a lost or decommissioned laptop is cut off without
touching any other instance. To bring it back, enroll it again (open a window, type the
code in the browser) — under the SAME name if you want the same identity back: a revoked
row is reactivated rather than refused.

Its operational acceptance checks (new instance enrolls & connects; two instances share
one bundle; clone re-enrolls rather than taking over) are a manual list in
`tools/README.md`.
