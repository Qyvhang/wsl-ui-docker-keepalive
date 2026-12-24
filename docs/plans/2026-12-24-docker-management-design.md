# Docker Management Extension — Design Document

Status: reviewed 2026-12-24 — decisions D1–D4 resolved (§12); design corrections §14; PR-1 create-path review and fixes §13.
Branch base: `feat/docker-ui` (PR #6). Nothing here lands before PR #6 is merged; each phase is its own branch + PR from `dev`.
Related: `src-tauri/src/docker.rs`, `src/components/DockerPage.tsx`, `src/store/dockerStore.ts`, `docs/USER-GUIDE.md#docker-containers`, `docs/TROUBLESHOOTING.md` Issue #35, Help → Docker.

## 1. Goals

Take the Docker page from read-and-delete to a 1Panel / 宝塔-class management surface, scoped to *Docker Engine running inside one WSL distribution*:

- Create and edit containers through a form instead of a terminal (ports, mounts, env, network, limits, restart policy, command override).
- Create volumes and networks; rename containers; open a console inside a container.
- Pull images with live progress.
- Compose stacks ("编排"): author/edit a `docker-compose.yaml`, then up / down / restart / pull / logs, plus a small offline template catalogue.
- Engine configuration: read and write `/etc/docker/daemon.json` (registry mirrors, insecure registries, log rotation, live-restore), `docker system df` disk view, prune, and `docker login` via stdin.

## 2. Non-goals

- Swarm, Kubernetes, build-a-context image building, volume-driver plugin management, rootless-daemon provisioning, Docker Desktop's Windows-side settings.
- An in-app interactive terminal (PTY over `docker exec -it`). Handing the exec to Windows Terminal is enough for v1 and already supported by the terminal executor.
- Editing arbitrary paths inside the distribution. File writes are confined to app-owned directories in v1.

## 3. Constraints already fixed by the codebase (verified)

1. **No shell for Docker operations.** Every call goes through `WslCommandExecutor::exec_program` (`wsl -d X --exec program args...`), so a user value can never be reinterpreted as a shell word. All new write commands keep this. `validate_ref` (rejects empty, whitespace, leading `-`, >256 chars) stays the base guard; a value that begins with `-` must never reach argv as a positional argument.
2. **One operation = one `wsl.exe` spawn.** Reads are already batched into a single snapshot script; new writes are inherently one-shot so they cost nothing extra. Nothing in this design adds polling.
3. **Streaming has an existing discipline.** `docker_stats_start` established the pattern: `tauri::ipc::Channel`, session ids issued by the frontend, `STATS_GENERATION` ownership per spawn, `StartGuard` so a cancelled start cannot outlive itself, epoch bump on window close. Any new stream (image pull, compose logs) generalises `StatsHub` rather than inventing a second mechanism.
4. **Privileged file writes inside a distro already have a passwordless path.** `WslCommandExecutor::exec_as_root` (`wsl -d X -u root -- sh -c ...`) is what writes `/etc/wsl.conf` today. Any local Windows user who can run `wsl.exe` can already run `wsl -d X -u root`, so this grants no privilege the user does not already hold. See decision **D1** (§7.1, resolved: no password path).
5. **Long `wsl.exe` calls are the real latency.** A warm spawn is tens of milliseconds; a cold one (distro just started) is seconds. Forms must not re-query on every keystroke; only on submit and on demand.
6. **15 locales, English fallback.** Every user-visible string needs a `docker.json` key in all 15 files, and this design adds a parity test so that requirement stops being manual.

## 4. Phase and PR split

| PR | Contents | Depends on |
| --- | --- | --- |
| **PR-1 — Create & control** | `docker run` form, `docker update`, `docker rename`, container inspect + "duplicate as new", volume create, network create, image pull with progress, container console, streamed container logs, `docker system df` chip + prune | PR #6 |
| **PR-2 — Compose** | Stacks tab, file editor + validation, up/down/restart/pull/logs, 8 offline templates, compose availability detection | PR-1 (reuses the stream helper) |
| **PR-3 — Engine config** | `daemon.json` viewer/editor, registry mirrors and log rotation presets, restart-engine action, `docker login` via stdin, disk cleanup dialog with filters | PR-1 (needs the root + stdin executor method) |

PR-1 is the largest but the most mechanical; PR-2 is the most valuable for "编排"; PR-3 is the only phase that touches privileged state, so it goes last and gets the most review attention.

## 5. PR-1 command surface

### 5.1 New spec types

```rust
pub struct ContainerCreateSpec {
    pub image: String,                 // required, existing validate_image
    pub name: String,                  // ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$
    pub restart: Option<String>,       // no | always | unless-stopped | on-failure[:max]
    pub ports: Vec<PortSpec>,          // host_ip?, host_port?, container_port, protocol
    pub mounts: Vec<MountSpec>,        // source, target, read_only, kind: bind|volume|tmpfs
    pub env: Vec<EnvSpec>,             // key: ^[A-Za-z_][A-Za-z0-9_]*$, value: free text
    pub networks: Vec<String>,         // network names/ids, validated
    pub network_aliases: Vec<String>,
    pub labels: Vec<EnvSpec>,          // reuse key/value shape
    pub command: Vec<String>,          // becomes `-- <args>`; empty words are refused
    pub entrypoint: Option<String>,
    pub working_dir: Option<String>,   // absolute, no `..`
    pub user: Option<String>,          // uid | uid:gid | name[:group]
    pub hostname: Option<String>,
    pub memory: Option<String>,        // 512m / 1g / 8k / plain bytes
    pub memory_reservation: Option<String>,
    pub cpus: Option<String>,          // 1.5
    pub cpuset: Option<String>,        // 0-3, 0,2
    pub privileged: bool,              // default false; second click confirms
    pub publish_all: bool,             // -P
    pub pull_always: bool,             // --pull always, off by default
}
```

Two corrections against the first draft of this document, both landed in code:
the flag is `pull_always` / `--pull always` (ask the registry for a newer image)
rather than `--pull missing`, and it is off by default so an offline machine can
still create from a local image. `env_files` was dropped instead of carried as an
unused field — the env section states plainly that values are visible in the
distro's process list, which is the part the user can act on today.

The command is built by a pure function so it can be unit-tested without WSL:

```rust
fn build_create_args(spec: &ContainerCreateSpec) -> Result<Vec<String>, DockerError>
```

Resulting argv:

```
docker run --detach --name <name> --restart <policy>
  [--pull missing] [-P]
  [-w <dir>] [-u <user>] [--hostname <h>] [--entrypoint <e>]
  [--memory <m>] [--memory-reservation <m>] [--cpus <c>] [--cpuset-cpus <cs>]
  [-e K=V]... [-v <src:dst[:ro]>]... [--mount type=volume,...]...
  [--network <net>] [--network-alias <a>]... [-l k=v]...
  [--privileged]
  <image> [-- <command>...]
```

Hard rules inside the builder:

- Every user-supplied string is a separate argv element. Nothing is concatenated with a space and nothing is quoted.
- Any user value that starts with `-` is rejected with `InvalidArgument` before it reaches argv, including values *inside* `K=V` pairs' keys and port components (so `--label -f=x` is impossible).
- `bind` mounts must be absolute paths (`^/`), reject `..` segments; `volume` mounts must satisfy `validate_ref`; `tmpfs` needs only a target.
- Windows-visible paths are legal inside WSL only as `/mnt/c/...`. The UI shows a warning (not an error) when a bind source is not under `/mnt/` and not under the distro's own filesystem, because the common failure is a path that exists on Windows but not in the distro.
- Bounds: ≤64 ports, ≤64 mounts, ≤128 env, ≤64 labels, ≤64 command words, ≤800 argv elements total. This keeps one spawn far below `ARG_MAX` (the same reason the snapshot script batches inspects at 100).
- `privileged: true` and `--publish-all` each require their own confirmation line in the dialog, not a silent checkbox.

### 5.2 Other create-side commands

| Command | argv | Notes |
| --- | --- | --- |
| `docker_container_update(distro, id, ContainerUpdateSpec)` | `docker update [--restart] [--memory] [--memory-swap] [--cpus] [--cpuset-cpus]` | Only the fields the user changed. Ports, env and mounts cannot be changed in place, so the dialog offers **Duplicate as new container** (see the inspect row). |
| `docker_container_inspect(distro, id)` | `docker inspect --type container <id>`; HTTP fast path `/containers/<id>/json` | Feeds both the detail view and "Duplicate as new": maps inspect back into `ContainerCreateSpec` (image with its original tag, name suffixed `-copy`, restart, ports, mounts, networks, labels, limits, entrypoint/command). **Environment values are not prefilled by default** — inspect returns them verbatim, so the copy starts with keys only and an explicit "copy values too" switch, and neither the values nor the resulting command preview are logged. |
| `docker_container_rename(distro, id, name)` | `docker rename <id> <name>` | name validated as above |
| `docker_volume_create(distro, name, driver, opts)` | `docker volume create --name <n> [--driver <d>] [-o k=v]` | |
| `docker_network_create(distro, NetworkCreateSpec)` | `docker network create [--driver] [--subnet] [--gateway] [--ip-range] [--internal] [--attachable] [--ipv6] [--label] <name>` | subnet/gateway validated as CIDR/IPv4 by the UI; Rust rejects `--`-leading values |
| `docker_image_pull_start(distro, ref, session, Channel<PullEvent>)` / `docker_image_pull_stop(distro, session)` | **preferred:** `curl -N --unix-socket /var/run/docker.sock http://localhost/images/create?fromImage=..&tag=..` (same guards as the snapshot fast path) → one JSON object per line with `status`/`id`/`progress`/`progressDetail`. **fallback:** `docker pull [-a] [--platform p] <ref>` and parse the plain lines. | `docker pull` has **no `--progress` and no `--format`** flag (the CLI reference lists only `-a`, `--platform`, `-q`), so a machine-readable pull is only possible through the API. In the CLI fallback the progress lines are not guaranteed to be on stdout — both pipes are drained into one parser and the reader must never assume stdout carries data. The lifecycle is the stats protocol unchanged: session id, generation, `StartGuard`, kill-then-wait, and silence with empty stderr is a completed pull, not a failure. |
| `docker_exec_console(distro, id, shell)` | terminal executor: `docker exec -it <id> <shell>` | `shell` from an allowlist (`sh`, `bash`, `zsh`, `fish`); reuses `open_terminal_with_command` so it honours the user's configured terminal |
| `docker_container_logs_start/stop(distro, id, session, Channel<LogEvent>)` | `docker logs -f --tail <n> <id>` (or `/containers/<id>/logs?follow=1&tail=n&stderr=1` on the fast path) | Replaces the current one-shot tail when the dialog is open. Bounded by a ring buffer — both a line cap and a byte cap (reuse `MAX_LOG_BYTES` semantics) — and the stream stops when the dialog closes or the distro changes. |
| `docker_system_df(distro)` | `docker system df --format json`, falling back to parsing the plain table; optionally `/system/df` on the fast path | `--format json` is documented in the current CLI reference but is absent on older clients, so the table parser stays. The HTTP payload and the CLI JSON are **different shapes** (`/system/df` returns `Images`/`Containers`/`Volumes`/`BuildCache`/`Layerspace`, the CLI prints per-type summary rows), so they get two parsers and one frontend type. On demand only — a "Disk usage" strip, never polled. |
| `docker_prune_system(distro, scopes)` | `docker system prune [-a] [--volumes] -f` | Confirmation must **reuse the existing prune flow** (`docker_prune_images` / `docker_prune_volumes` in `docker.rs:1593`/`1610`, their store wrappers and their i18n) rather than growing a second confirm path, and the "here is what will be removed" list comes from `docker system df -v --format json` (images without a container, unused networks, dangling/unused volumes), not from a guess. |

### 5.3 Frontend shape

- `dockerService.ts`: one wrapper per command; `normalizeDockerError` already maps the IPC error shape.
- `dockerStore.ts`: create/update/rename go through the existing `perform(key, distro, run)` helper, which gives the cross-distro guard, the single `pendingAction` slot and the post-action refresh for free. No new store fields beyond `pendingAction` keys.
- Dialog state (form values, errors) stays inside the component; the store only owns "which action is running".
- All write affordances are hidden when `!engine.available` and disabled while `pendingAction` is set, exactly like the existing delete buttons.

### 5.4 The command preview

The create dialog shows the exact command that will run, assembled from the same builder:

```
docker run -d --name web --restart unless-stopped -p 127.0.0.1:8080:80/tcp -v db_data:/var/lib/mysql nginx:1.27
```

It is a preview, not a shell string the app executes, and it is deliberately not copyable-as-rooted-path (copying it is fine and useful). It catches the "did the form mean what I meant" class of mistakes, which is what 宝塔's UI mostly gets wrong.

## 6. PR-2 compose

### 6.1 Availability

`docker compose version` → v2 (plugin); else `docker-compose --version` → v1; else the Stacks tab shows an install hint (same panel pattern as the not-installed engine guidance, using a new `hint.composeMissing`). Rather than paying a separate spawn, the snapshot script grows a `@@COMPOSE:ok|err` section that runs `docker compose version >/dev/null 2>&1 || docker-compose --version >/dev/null 2>&1` and reports the binary name, so the Stacks tab is correct on first paint and one-shot.

### 6.2 Where the file lives

`$HOME/.wsl-ui/compose/<project>/docker-compose.yaml`, project name validated `^[a-z0-9][a-z0-9._-]{0,63}$`. The app constructs the path; the UI never sends an absolute path for a *write* in v1, which removes "write anywhere in the distro" from the threat model.

To keep "I already have a compose file somewhere else" from being a dead end, PR-2 includes **Import existing file**: the user names a path, the app reads it (`cat -- <path>`, size-capped), validates it parses as a compose file (`config --quiet` after it lands in the app directory), and copies it into the app-owned project directory. The original is never modified and never referenced again — from then on the app copy is the working file, and the dialog says exactly that so nobody expects edits to travel back. Editing a file in place at an arbitrary path is deferred to v2 with a real path picker and an allowlist.

### 6.3 File I/O

Reading: `exec_program(distro, "cat", ["--", path])`. Writing needs stdin, so a new executor method:

```rust
fn exec_program_with_stdin(&self, distro: &str, id: Option<&str>, program: &str,
                          args: &[&str], stdin: &[u8], as_root: bool,
                          timeout_secs: u64) -> Result<CommandOutput, WslError>;
```

`real.rs` spawns `wsl -d X [-u root] --exec program args`, `Stdio::piped()` on stdin, writes the bytes, drops the writer (so the child sees EOF), waits with timeout — the same kill-then-wait discipline as `kill_child` for a stream that outlived its channel. `mock.rs` records the bytes so tests can assert them. Writing becomes `tee -- <path>`; creating the parent directory is one `mkdir -p -- <dir>` call.

### 6.4 Validation

No YAML parser dependency: the authoritative check is the engine's own.

1. On Save: `docker compose -p <project> -f <path> config --quiet`. Non-zero exit → the panel shows stderr (compose messages are precise: line/column, unknown field, missing image) and keeps the editor open.
2. `config --format json` (when available) → resolved service list shown as "what will run", which also lets the UI warn about a service that publishes a port already bound.

### 6.5 Commands

All go through one helper so the plugin-vs-v1 difference lives in a single place:

```
<binary> -p <project> -f <path> up --detach | down [-v] | restart | pull | ps --format json | logs --tail 200
```

`up`/`pull` can exceed the default timeout (image downloads), so they run on `exec_with_timeout` with a long budget; `logs` streams through the PR-1 channel helper.

Stack membership for the list view comes from the labels the snapshot already parses (`com.docker.compose.project` / `.service`), so the Stacks tab costs zero extra spawns; per-stack container state comes from the same snapshot.

### 6.6 Templates

Eight static, offline templates shipped as JSON in the repo: postgres, redis, mysql, mariadb, mongo, nginx, wordpress, rabbitmq. Each pins a major image tag, declares a named volume, sets a healthcheck and an env default, and carries a `# source` comment. No remote fetch — a networked catalogue would need its own trust story, cache and offline behaviour for a marginal win.

## 7. PR-3 engine configuration

### 7.1 D1 — how privileged writes happen (resolved: `-u root`, no password)

The brief asked for a password prompt like Quick Actions uses (`actions.rs`: `echo 'pw' | sudo -S bash -c '...'`). Two problems with reusing that here:

- It is a **shell string**, which contradicts constraint 3 of the Docker module. Piping a password through a shell line means the password is in the command line of the parent process (visible to `ps` inside the distro) and the payload is subject to quoting bugs.
- It buys **nothing** in WSL: `wsl -d X -u root` is available to exactly the same set of users, needs no secret, and the app already relies on it for `/etc/wsl.conf`.

Proposed design, which keeps the user's intent (the app can do privileged writes) without the secret handling:

- Primary path: `exec_program_with_stdin(..., as_root: true)` — `wsl -d X -u root --exec tee -- /etc/docker/daemon.json`. No password, no shell, nothing stored.
- Fallback path: if `-u root` fails (a hardened distro where root is disabled, or a policy-managed WSL), the panel shows the exact command with a copy button and *Open terminal in <distro>* — the same shape as the not-installed guidance — and stops there.

**Resolved 2026-12-24:** no password prompt is added to the Docker module. The Quick Actions form (`echo 'pw' | sudo -S bash -c '...'`) puts the secret on a process command line where anything in the distro can read it, and it is a shell string, which the Docker module deliberately never uses; `-u root` reaches the same privilege without either problem. If a distro blocks `-u root`, the answer is a command the user runs, not a password the app holds.

### 7.2 daemon.json editing

- Read: `cat -- /etc/docker/daemon.json` (root fallback), tolerate a missing file (means `{}`).
- The editor is a JSON textarea with a **known-key suggestion list** rather than a fixed form, because a form cannot cover what dockerd accepts and users of these panels want the raw file. Keys we surface as cards with plain-language hints: `registry-mirrors`, `insecure-registries`, `log-driver`, `log-opts` (`max-size`, `max-file`), `live-restore`, `bip`, `default-address-pools`, `data-root`.
- Save: `serde_json::from_str` must parse; unknown keys are allowed with a warning; then `tee` as root; the file is validated *before* writing by round-tripping through a temp path (`tee /etc/docker/daemon.json.wsl-ui-tmp`) then `mv` — a failed `mv` leaves the original intact.
- **Apply requires restarting dockerd, which stops every container in that distribution.** So: Save and Apply are two separate buttons. Apply shows the running containers that will stop (from the snapshot), requires typing the distro name, and runs `systemctl restart docker` as root with `service docker restart` fallback. No auto-restart after save.
- Both of those fail on the very common WSL setup where dockerd was started by hand (`sudo dockerd &`) and no unit exists. That must not read as a generic command failure: `classify_failure` grows an `engineNotServiceManaged` case (systemd absent / "Unit docker.service not found" / no `service` script) with a hint saying this distribution's Docker may not be service-managed, plus the commands that do apply there (`docker` daemon restart from the shell that started it, or enable systemd through `/etc/wsl.conf`). The app can already write `/etc/wsl.conf` through `exec_as_root`, so "enable systemd for this distro" is a plausible later action — but it needs `wsl --terminate` to take effect, so it stays out of scope here and is only named in the hint.
- `data-root` edits get an extra warning block (moving an existing image store is not a rename; the panel states that changing it makes existing images/volumes invisible until reverted or migrated).

### 7.3 Registry login

`docker login [--username <u>] <registry>` with the secret delivered on stdin (`--password-stdin`), so it never appears in argv or in logs. The frontend keeps the password in component state only, the field is `type=password`, the value is never echoed back in any error, and no copy of it is written to the store. The engine writes to `~/.docker/config.json` (or a configured credential helper); the app neither reads nor displays it. This is the one place a secret transits the app, so it stays behind an explicit "Registry access" action rather than a general credential store — the app does not persist it, so a later `docker pull` from the app may still need login. That trade-off is stated in the UI.

## 8. Cross-cutting details

- **Timeouts:** create/update/rename/network/volume use the default; `pull`, `compose up`, `prune -a` use a long budget (`exec_with_timeout`), and a stream is killed on idle rather than by a fixed cap.
- **Cancel and teardown:** every new stream reuses the session/generation/`StartGuard` protocol, and `stop_all_streams()` (currently `stop_all_stats_streams`) is what the window-close handler calls.
- **Streams never hold the page lock.** `pendingAction` is a single slot and it disables the page's buttons — correct for a one-shot write (`create`, `update`, `rename`, `prune`), wrong for a background operation. A pull, a compose `up`, a stats stream and an open log tail each carry their own session state, so pulling a 2 GB image cannot gray out the container cards. The one exception is a write whose result the UI is waiting on (the create dialog's own submit button), which is scoped to that dialog.
- **Never assume which pipe carries data.** Docker's CLI has moved output between stdout and stderr across versions (`pull` progress, `login` prompts) and a reader that watches only stdout reproduces exactly the "stream died with no output" bug just fixed in stats. Every new stream drains both pipes into one parser and one stderr collector.
- **Distro lifecycle safety:** no new command may start a stopped distro implicitly; all of them call `ensure_distro_running` first, like the snapshot does.
- **Error surface:** all builders return the existing `DockerError{kind,message}` so the classified panels and i18n `errorKind.*` labels keep working; new kinds only if a message truly needs new guidance (probably `composeMissing`, `engineRestartRequired`).
- **Read-only mode:** if the engine answers but the user lacks socket write permission, the write commands fail with `permissionDenied` — the existing panel then offers the `usermod` commands, so no new UI is required.

## 9. i18n

- New keys go under existing `docker.json` namespaces (`action.*`, `create.*`, `compose.*`, `engineConfig.*`, `hint.*`, `errorKind.*`), added to **all 15 locales** in the same PR.
- New test `src/i18n/i18nParity.test.ts`: for the namespaces it covers, the flattened key set of every locale must equal `en`'s, and `{{placeholder}}` names must match too. It starts **scoped to `docker.json`** (currently the only Docker-adjacent namespace that is actually in sync) and gains namespaces as they are cleaned up — asserting on all 11 today would fail the build on pre-existing drift and get the test deleted rather than fixed.
- Measured drift against `en` (2026-12-24), to be cleared in its own PR before the test is widened:

  | Namespace | Locales affected | Keys |
  | --- | --- | --- |
  | `actions.json` | 14 | missing `manage.sparseEnable`, `manage.sparseDisable` |
  | `dialogs.json` | 14 | missing `diskMount.mountPointAutomaticHint` |
  | `install.json` | 14 | missing `catalogLoadFailed`, `catalogRetryHint`, `customUrl.invalid`, `progress.installingWsl`, `progress.nativeInstallDetails`; and `progress.installingStore`, which all 14 still have but `en` dropped |
  | `settings.json` | 14 | missing `wslDistro.requiresRunning`, `wslDistro.startAndLoad`, `wslDistro.starting` |

  Eleven keys missing and one stale key, always in the same 14 locales — the signature of keys added or renamed in `en` only. Every one of them is referenced in code (`NewDistroDialog.tsx`, `QuickActionsMenu.tsx`, `DiskMountDialog.tsx`, `WslDistroSettings.tsx`), so with `fallbackLng: "en"` those 14 languages show a mixed-language UI at exactly the moments that matter: a catalog that failed to load, a native install in progress, a sparse-disk action. `progress.installingStore` is the leftover half of a rename, so the drift PR removes it rather than propagating it.
- The drift above is worth its own small PR (roughly 11 keys × 14 locales plus one removal) that can land in parallel with PR-1; it needs no design discussion, and once it merges the parity test widens to all 11 namespaces instead of staying Docker-only.
- Shell command blocks (`dockerSetup.ts`, compose templates) stay untranslated: they are commands, not prose, matching how Help → Docker already renders them.

## 10. Testing plan

- **Rust unit tests (the load-bearing ones):** `build_create_args` for every field combination, option-injection rejection for each field type, mount/path rules, argv bound enforcement, `docker update` minimal-diff behaviour, compose detection parsing, `system df` table parsing, daemon.json validation and temp-file-then-move ordering, pull-progress line parsing, compose argv helper (v1 vs v2).
- **Executor tests:** stdin write + EOF + timeout kill, using the existing `mock.rs`.
- **vitest:** store actions keep the distro/owner guards under the new commands; form validation; pull progress reducer; Stacks tab label grouping; the i18n parity test.
- **Shell shim:** extend the snapshot-script tests for the `@@COMPOSE` section.
- **Manual / e2e:** extend `docs/TEST-ACCEPTANCE-CHECKLIST.md` with create → verify → edit limits → rename → console → delete; compose up/down with the postgres template; daemon.json mirror change → apply → engine comes back. These need a debug Tauri build and a real distro with Docker (see CLAUDE.md), so they stay on the manual list rather than the CI suite.

## 11. Risks

| Risk | Mitigation |
| --- | --- |
| A malformed mount or a `/mnt/c` path that does not exist in the distro produces a confusing `docker run` failure | preview command shown before submit; bind-source warning; the CLI's own error is surfaced verbatim through `classify_failure` |
| Restarting dockerd stops the user's work | Save ≠ Apply; typed confirmation listing affected running containers |
| `docker compose` absent or v1 vs v2 differences | detect once per snapshot; single argv helper; explicit install guidance panel |
| Too many env/port values hitting `ARG_MAX` | hard bounds in the builder + a specific `InvalidArgument` message |
| A long pull looks like a hang | progress stream with per-layer lines and an elapsed timer; cancellable |
| Registry secret leakage | stdin only, never argv, never stored, never echoed in errors |
| `-e KEY=value` is visible in `ps` to anything in the distro, so a token typed into the env field is not private | the env section says so in one line and points at the alternatives (`--env-file`, a mounted secret file, Compose `env_file`), which is why `env_files` stays in the spec type even while v1 rejects it — the fix is a checkbox away, not a redesign |
| Scope creep into a Docker Desktop clone | phases are capped by this document; anything not listed is explicitly a non-goal |

## 12. Decisions

Resolved 2026-12-24:

1. **D1 — privileged writes:** `exec_program_with_stdin(..., as_root: true)` through `wsl -d X -u root`. No password prompt anywhere in the Docker module; a distro that blocks `-u root` gets the command plus *Open terminal in <distro>* instead (§7.1).
2. **D2 — compose location:** app-owned `$HOME/.wsl-ui/compose/<project>/` only, **plus** an Import-existing-file entry that copies a user-named file in and edits the copy (§6.2). Editing at an arbitrary path stays in v2.
3. **D3 — templates:** the 8 static ones. Their YAML body is not translated, matching how command blocks are handled (§9).
4. **D4 — container logs:** streamed in PR-1, not left as a one-shot tail. Rationale: Compose logs in PR-2 are streamed, and two behaviours in one product is worse than either. Bounded by a ring buffer with both a line cap and a byte cap, stopped when the dialog closes or the distro changes.

Still open, to settle during implementation:

- Whether `--env-file` support lands in PR-1 (the field and the warning exist; the picker would need a way to reference a file inside the distro).
- Whether Stacks is a fifth tab or a grouping inside Containers — depends on how much the Compose view needs on screen (services, status, log tail, file editor). Prototype as a fifth tab, collapse if the header runs out of room at 960px.

## 13. Post-implementation review (PR-1 first increment)

A second review pass on the create path found defects this document had implicitly
promised against. All fixed, each with a test:

- **Secrets reached the debug log.** `execute_with_timeout` logs the whole argv and
  `redact_secrets_for_log` only recognised the `echo … | sudo -S` shape, so
  `-e DB_PASSWORD=…` was written verbatim to the log file that users attach to bug
  reports (GH #150 precedent). Redaction moved to `utils::redact_argv_for_log`,
  which sees the preceding `-e`/`--env` flag and masks credential-shaped keys, and
  the Docker preview now shares the same `looks_secret` predicate — the screen and
  the log cannot disagree about what is a secret.
- **A missing key shipped.** `create.privilegedHint` was referenced in the dialog
  and absent from all 15 files, so the privileged checkbox rendered the literal
  key. Locale-vs-locale parity cannot see this class, so the parity suite gained a
  usage-vs-`en` check that extracts literal `t("…")` keys from the Docker files and
  requires each to exist. Verified by mutation: removing the key from `en` turns it
  red.
- **IPv6 host IPs produced an unparseable mapping** (`-p ::1:8080:80/tcp`); Docker
  needs brackets. Emitted as `[::1]:…` now, and the preview stops quoting it.
- **An empty command row was accepted**, producing `-- ''`: a container that cannot
  start, that still holds the requested name so the retry fails with a conflict.
  The builder refuses empty words and the form no longer sends blank rows.
- **`,` or `=` in a bind path could change the mount's meaning**, because those are
  the separators inside `--mount`; refused outright instead.
- **The element cap was unreachable** (the per-collection bounds allow 764 of 800),
  and the real ceiling is the 32,767-character Windows command line. Added a byte
  budget with an actionable message.
- **The preview could be stale while a newer request was in flight**, and the
  submit button's enabled state is derived from it — so the form could offer a
  command it no longer meant. The effect clears the result immediately and pending
  counts as un-submittable; the dialog also stops showing an "invalid container
  name: ''" error before the user has typed anything, and blank rows no longer
  disable Create.
- **Port fields coerced silently**: `abc` became `NaN` → `null` → "no host port",
  letting Docker assign a random one with no signal. Now validated in the row with
  an inline error; serde-level rejections (`invalid type`, `unknown field`) map to
  `invalidArgument` instead of `commandFailed`.
- Switching a mount to tmpfs clears its source (the field is disabled afterwards,
  so a leftover value was an unfixable error), the dialog cannot be dismissed while
  a create is running, privileged stays visible as a badge when Advanced collapses,
  and validation now runs before the distro check so a bad form reports the field.

## 14. Audit of the compose / engine / stream code (2026-12-24)

The work that added `docker_container_update/rename/console`, the pull and log
streams, the compose command set and the engine configuration commands was
reviewed against this document. It matches the design in the places that matter:
compose availability is detected inside the snapshot, files are written through
`exec_program_with_stdin` with argv (never a shell string), `daemon.json` lands as
temp file + `mv` as root, the registry password travels on stdin only and is
cleared from the form on success and failure, the restart action lists the running
containers and needs the distro name typed, and every stream reuses the
`StartGuard` / generation / epoch protocol from stats.

Four defects were found and fixed:

- **`docker pull --progress plain` is not a real command.** `docker pull` accepts
  `-a`, `--platform` and `-q` only; the extra flag would have failed *every* pull
  with an unknown-flag error. Removed — both pipes are already drained, which is
  what makes the progress reliable.
- **Compose detection cost two process spawns on every refresh**, on the very path
  (HTTP fast path) that exists to avoid spawning the CLI. Detection is now free —
  installed plugin paths plus a builtin `command -v` for v1 — and the real probe
  runs only when those cannot answer (snap or custom plugin dir) or when the cached
  version is older than ten minutes. Verified against the script shim in all three
  shapes: `v2<TAB>2.29.1`, `v2`, and empty.
- **Streamed log lines were uncapped.** The frontend ring buffers limit the number
  of lines, but a container can emit one enormous line, and that single retained
  line is the memory problem. Each line is now truncated at 8 KiB on a character
  boundary at the source, so neither pipe can push an unbounded payload over IPC.
- **A create that pulls an image used the default command timeout**, so a slow
  download would surface as a generic failure that looks like a rejected form.
  `docker run` now runs with the compose-length budget.

Also corrected: `compose_action` concatenated stdout and stderr without a
separator, gluing the last output row to the first warning.

Not changed, with reasons: `engine_restart` still uses `exec_as_root` with a fixed
`systemctl … || service …` string — there is no user input in it and splitting it
into two argv calls would double the spawns for no safety gain; the Stacks tab
still derives `legacy` from the snapshot rather than a user toggle; log/pull
streams keep line-count caps in the frontend and byte caps in Rust rather than
introducing a second budget mechanism.


## 15. Design review log (earliest pass, before any code)

- 2026-12-24 review pass corrected four things in this document: `docker system df` **does** support `--format json` (verified against the current Docker CLI reference), so the table parse is a fallback rather than the only path, and the API payload is called out as a different shape; `docker pull` has **no** `--progress`/`--format` flag (verified), so progress comes from the API stream with a text-parsing fallback that drains **both** pipes; the parity test is scoped to `docker.json` because measured drift exists in `actions`/`dialogs`/`install`/`settings` (eleven keys across 14 locales, one stale key); and "Duplicate as new container" now has a real command (`docker_container_inspect`) instead of a passing mention. Added from the same pass: streams must not hold `pendingAction`, prune must reuse the existing confirmation flow with `system df -v` as its data source, non-systemd dockerd needs its own error class, and the `ps`-visibility of `-e` values gets a UI warning.


## 16. Review round 2: ten reported findings (2026-12-24)

Each finding was checked against the code before being acted on. Nine were real and are fixed; one is not a defect.

- **#1 `--` placed after the image in `build_create_args`** — **rejected.** The Docker CLI parses its options with pflag, which consumes the *first* `--` it sees; the argument vector is `run <flags…> image -- command…`, so the command words after `--` stay positionals either way. Removing the separator would be worse: a command beginning with `-` (`--version`, `-c`) would be read as a `docker run` option instead of the container's own argument.
- **#2 The stack list came only from container labels.** Fixed in the snapshot, not with a second command: `SNAPSHOT_SCRIPT` prints an `@@STACKS` section (a `$HOME/.wsl-ui/compose/*/docker-compose.yaml` glob) *before* it touches the engine, so saved-but-unstarted stacks are listed, and they are still listed when the daemon is down. `parse_stacks_section` re-validates each name through `validate_compose_project`, so a hand-made directory cannot smuggle an option into a later command. The store keeps `composeProjects` in the unavailable branch too.
- **#3 `compose_save` wrote the new YAML before validating it.** Now: write `<file>.wsl-ui-tmp`, run `docker compose config --quiet` against *that* path, then `mv -f`. A rejected save leaves the working file alone and removes the temp file; the temp path is derived from a validated project name, so it cannot be steered elsewhere.
- **#4 Templates published databases on every interface with a placeholder password.** All eight template mappings are now `127.0.0.1:<host>:<container>`, with a note in the editor; a test asserts no template contains a bare `PORT:PORT` mapping.
- **#5 `parsed === Number.NaN` is always false** (a regression from the previous round). The sentinel was the problem, so `portNumber` became `parsePort(text): { invalid, port? }`: blank clears, digits-only parse, everything else reports. Invalid text can no longer reach a `PortSpec`, and the digits rule also stops `1e3`/`0x50` from silently becoming a different port.
- **#6 The engine editor was only mounted when the daemon answered.** The unavailable state now mounts `DockerEnginePanel` (and the compose panel when the plugin is installed) under the failure card — reading `daemon.json` and restarting dockerd are exactly what that state needs.
- **#7 The line cap ran after `BufReader::lines()` had already allocated the whole line.** Replaced with `read_capped_lines`, which consumes buffered chunks and keeps at most `MAX_STREAM_LINE` bytes, discarding the remainder to the next newline and marking the line truncated. Used by the stats, log and pull readers.
- **#8 Stream readers ignored `events.send` failures.** A dead channel (closed window) now ends the read loop, and the completion thread kills the child instead of waiting on a follow stream that will never produce EOF. The diagnostics sink is capped by `MAX_STREAM_DIAGNOSTICS`.
- **#9 The logs modal stayed on its spinner until the first line arrived.** `startLogs` resolving means the stream started; loading clears there, in both the container and compose modals. A container with an empty log now shows "No log output yet" instead of spinning.
- **#10 "New stack" selected the postgres template but left the editor empty.** One `templateYaml(id)` lookup feeds both the opening state and the select, so the named template is always the text that is edited (and Save, which is disabled on empty content, is reachable).

Incidental: the test i18n mock did not register the `docker` namespace, so component tests could only assert on raw keys; it does now. Verification for this round: 55 harness tests in Rust, 853 vitest tests across 52 files, `tsc --noEmit` clean, and the script shim confirming the stack section (`blog`/`mysql` listed, a directory without a file skipped, empty when nothing is saved, printed ahead of `@@ENGINE`).


## 17. Review of PR #7 (2026-12-24)

The PR review carried eleven findings. Nine of them were the round-2 list above, fixed in `35ee402`; the tenth is the `--` question answered in §16; the eleventh was new and is fixed in `01d58fe`. All of it is pushed to `feat/docker-create-ui`, which is the head of PR #7 — the earlier wording here ("fixed on the branch but not yet pushed") described a moment that has passed, and a reviewer reading that sentence against the pushed head concluded the fix was missing. A design note that describes a state the branch does not have is a defect in the note, so this document states the pushed hashes instead of intent.

Two items came out of that review that §16 had not named:

- **Removing a port row left its error behind.** `rowErrors` is keyed by row index while rows are removed by index, so deleting the bad row kept `Object.values(rowErrors).some(Boolean)` true and disabled Create with nothing on screen to explain it; deleting an earlier row moved the messages onto the wrong fields. `removeIndexedRowError(errors, index)` now drops the removed row's keys and shifts the ones below it, and the row's delete button carries a test id so the behaviour is covered by unit tests.
- **A save that Docker accepts but dockerd rejects can leave the engine dead with no way back.** `engine_config_save` validates JSON syntax, not engine semantics, and **Apply** restarts dockerd — so a setting like an unknown key or a bad `data-root` can fail the restart, and the next snapshot reports the engine unavailable. That is precisely when the `daemon.json` editor is needed, and it used to be mounted only under `engine.available`. The unavailable state now renders the engine panel (and the stack list) beneath the failure card, which is the same change as §16 #6 with a sharper reason: hiding the repair tool behind a working engine is backwards.

After this pair: 55 Rust harness tests, 856 vitest tests across 52 files, `tsc --noEmit` clean.


## 18. CI AI review of `01d58fe` (2026-12-24)

The workflow's own review pass raised five things. Two repeated findings that the reviewed commit already contained — the port-row error fix and the stream readers' `send` handling — which is what a truncated diff plus a document that says "not yet pushed" produces; §17 now cites hashes instead. The other three:

- **Disk-usage units across shapes** — `DiskUsageEntry` holds `u64` bytes, while `docker system df --format json` emits human strings (`"1.2GB"`, `"500MB (42%)"`), the HTTP payload emits byte counts, and the table fallback emits strings again. The lenient reader (`parse_docker_size_lenient` → `parse_size_with_percent` → `parse_docker_size`, decimal *and* binary units) already handled all three; what was missing was a test that says so. `system_df_sizes_agree_across_json_string_json_number_and_table` asserts one input produces one magnitude on every path, and `system_df_reads_zero_and_binary_units` pins `0B` and `2GiB`.
- **Two plumbing paths for one command** — `run_docker_command` used `exec_program_with_stdin` when a timeout was given and `exec_program` otherwise. Both reach the same `collect_output` inside the executor, so draining and classification were already identical; the divergence was still worth removing, because the timeout-free branch left the child's stdin attached to the app console instead of a closed pipe. Every call now goes through `exec_program_with_stdin`, with `settings::get_timeout_config().default_secs` standing in for the shared default.
- **Manual smoke run still owed** — create → console → delete, compose up/down, and a `daemon.json` apply with containers running remain unverified on a real machine; the harness, unit tests and the script shim cannot cover WSL process behaviour.


## 19. Why the reviewers kept reporting fixed findings (2026-12-24)

Two causes, one of them mine.

**The CI reviewer was blind to the newest hunks, not to the newest commit.** `scripts/ai-review.mjs` diffed the whole branch (`base...head`) and took `diff.slice(0, 60000)`. That branch diff is 607,638 characters across 36 files; the first 60,000 of it contain the hunks of **four** files — `docs/TROUBLESHOOTING.md`, `docs/USER-GUIDE.md`, the design document and part of `src-tauri/src/docker.rs`. Every file under `src/components/` was absent, so the `01d58fe` fix in `DockerPage.tsx` could not be seen however correct the commit was. The review ran on the right commit — it simply had no evidence in front of it, and it then trusted this document's stale sentence.

Now: the script records the reviewed commit in its comment (`ai-review-head:` marker), diffs **only what changed since then**, allocates the budget per file in rounds instead of front-slicing, keeps translations and lockfiles out of the patch (listed, not pasted), and tells the model which files were fully included, excerpted or omitted — with an explicit instruction that absence from an excerpt is not evidence of absence in the code, and that the PR body and the author's own claims are assertions to verify, not facts. Measured on this branch: the old path sent 4 files' hunks out of 36; the new path, reviewing the increment since `1c54561`, sends 12 files complete — nothing excerpted, nothing dropped, and the 15 locale JSON files named rather than pasted.

**My status sentence was wrong the moment I wrote it.** §17 said the fixes were "fixed on the branch but not yet pushed", copied from an earlier state of the session. `35ee402` had already been pushed by then (Greptile's second review ran on it five minutes earlier), so the note described a moment that had passed while reading as a standing fact. Recorded as a rule for this document: state a commit hash, never a push status, and check `git ls-remote` before saying anything about what the remote has.


## 20. What the fixed reviewer found (2026-12-24)

Once `scripts/ai-review.mjs` actually showed the components, it reported real defects rather than re-runs of old ones. Five, all fixed:

- **P2 — the engine panel could write one distribution's `daemon.json` into another.** `distro` is a prop, so switching distributions does not remount the panel, and `loadConfig`/`loadDisk` stored whatever arrived whenever it arrived. A slow read for the previous distribution landing after the switch fills the editor with *its* file, and Save writes that into the new distribution's `/etc/docker/daemon.json` — silent corruption of the wrong machine's config, with no error anywhere. Both loaders now capture a `generation` counter and discard out-of-date results, the switch effect clears the editor, error, disk usage and login fields before reloading, and both panels mount under `key={distro}` so no modal or half-typed text survives either. `DockerEnginePanel.test.tsx` covers the stale reply and the stale error; removing the guard makes that test fail (checked by mutation, not asserted).
- **P3 — `redact_argv_for_log` only masked the split form.** `-e KEY=VALUE` was covered, `--env=KEY=VALUE` was not, so the guarantee depended on how the argv builder happened to format the pair — the exact coupling the helper exists to remove. `env_assignment` recognises `-e=`/`--env=` and masks the value while keeping the key and the option prefix.
- **P3 — a writer thread per Docker call.** `execute_with_stdin` spawned a thread even for empty input, which is now the common case because every `run_docker_command` passes none. Empty input closes the pipe directly (same EOF, no thread); only a real payload uses the writer.
- **P3 — the mock could not fail a security assertion.** `exec_program_with_stdin` ignored `as_root` and `stdin` and delegated, so "the password never reached argv" and "root writes ask for `-u root`" passed vacuously. The mock now records `MockProgramCall { distro, program, args, as_root, stdin }` for every program call, with accessors and a test that the recorded parameters are the ones passed.
- **P3 — my review script doubled its own budget.** The prose pass was gated on `remaining > 0` but allocated against the full `MAX_DIFF_CHARS`, so a prompt could reach roughly twice the configured cap. `allocate(files, budget)` takes the budget, prose gets what code left, and because chunks now interleave per file, each resume is labelled `--- continued: path ---`.

Verification after this pass: 57 harness tests in `docker.rs`, 8 utils tests, 53 files / 858 vitest tests, `tsc --noEmit` clean. `mock.rs` and `real.rs` are not compiled by the sandbox harness (they belong to the full app crate, which needs the Tauri deps): they were parse-checked with `rustc` and need a normal build on the Windows machine.

The incremental review that the fixed script then produced confirmed all five and found one more spelling: **pflag also accepts the concatenated shorthand `-eKEY=VALUE`**, which matched neither `--env=` nor `-e=`, so a secret written that way was logged verbatim. `env_assignment` now treats text after `-e` as an assignment when it contains `=` and does not itself start with `-`; an unrelated option that merely begins with those letters (`-env-file=…`) still passes through untouched, which the test asserts. Nine utils tests pass after it.


## 21. The review bot reviewing itself (2026-12-24)

Three findings against `scripts/ai-review.mjs` — the tool written two commits earlier to stop the bot re-reporting fixed code. All three were correct, and the third was a silent failure of exactly the kind the tool exists to prevent:

- **An incremental comment could erase an unfixed bug.** The run PATCHes its own comment, and only the increment is sent: a finding that concerned a file the newest push did not touch disappears with the old body, and the model has no memory to re-audit against. Now the previous comment's findings are parsed out of its body and included in the prompt; the current content of files those findings cite but the increment does not change is supplied alongside (capped at four files); and every earlier finding this round does not mention by title is appended verbatim under *Carried forward from earlier reviews*, so the comment can only ever accumulate or restate, never lose.
- **The reviewed commit was recorded as fully reviewed even when it was not.** Files cut off by the budget were invisible to the next run unless they changed again. Coverage now reports `unread` — every file excerpted, omitted, or arriving with an empty patch — and that list is written into the comment marker (`ai-review-unread`) and reviewed first, against the whole branch range, on the next push. The comment also opens with an *Incomplete coverage* notice, so a run that saw 60% of the diff cannot read as a clean review. The alternative — hold the marker back until coverage is complete — was rejected: one oversized file would then re-review the same increment forever.
- **Git's displayed filename is not a pathspec.** `--name-status` escapes non-ASCII, tab and quote characters into an octal display form (`"中文 名.md"` prints as `"\344\270\255\346\226\207 \345\220\215.md"`); that string was passed back to `git diff -- path`, produced an empty patch, and the file was then counted as *fully included* — a missing file reported as covered. Measured on a scratch repository with `中文 名.md` and `tab<tab>name.md`: quoted pathspec → **0 characters of diff**; `-z` pathspec → 260 and 141. `-z` with NUL-separated records is now the only parsing route, including rename records.

The parsing, budgeting and marker code moved to `scripts/ai-review-lib.mjs` so it can be unit tested without a checkout, a token or a model: 18 tests in `scripts/ai-review.test.mjs`, and `vite.config.ts` now includes `scripts/**/*.test.mjs` so CI runs them.

Two follow-ups fell out of testing this against the live comment, and both are worth keeping in mind:

- **A finding heading the parser does not recognise is a finding that never carries forward.** The bot writes `**P3 — title** (`path:line`)` as well as `**P2 — title** — path:line`; a heading pattern anchored on the em-dash form parsed the live comment as having no findings at all. The pattern now ignores anything after the closing bold markers, and the test uses both real shapes verbatim.
- **My own redaction guard was the next gap.** Excluding `-e-NAME=…` (a value starting with `-`) was wrong: pflag takes everything after the shorthand letter as the value, so that is still `-e` with `NAME=…`. The guard is gone, `-e-PROFILE_PASSWORD=…` is masked, and the test records why `-env-file=secrets.env` stays unmasked — it is parsed as `-e` with the value `nv-file=secrets.env`, and `nv-file` is not a credential name.


## 22. The carry-forward could not carry (2026-12-24)

The rewritten bot reviewed its own rewrite and found the defect in it: **`parseFindings` selected a single `## Findings` section**, while the script appends the carried block *after* the model's last section (`## 建议`). `body.split(/\n(?=##\s)/)` does not break at `### `, so the carried findings stayed inside the 建议 block and were never parsed — a finding the model failed to repeat survived exactly one round and then disappeared, which is the failure §21 was written to prevent, delayed by a round. Measured against the live comment: the section-scanning parser read **0** findings from it, the whole-body scan reads **3**.

Two changes, each with its own test:

- `parseFindings` scans the whole comment for finding headings and de-duplicates by title, keeping the fullest copy — so a finding present in both the current and the carried section is listed once, with its detail rather than the restatement. The carried block is emitted as a `## ` heading, not `### `.
- `partitionCarried` splits the unmatched prior findings by whether this increment could have addressed them. Where the files a finding cites **changed** in this push, the reviewer saw the new code, so it is listed in one line as re-reviewed rather than reprinted: repeating a fixed issue is what made these threads look permanent. Where the cited files **did not** change, that code was never shown, so the finding is carried in full. A finding with no citation is carried — nothing proves it was looked at.

Twenty-one tooling tests pass (`scripts/ai-review.test.mjs`), 879 vitest tests in total, `tsc --noEmit` clean.

## 23. What counts as the same finding (2026-12-24)

`parseFindings` de-duplicated on the title alone, so two different findings sharing a heading collapsed into one — the longer explanation survived and the other was never sent back for re-audit. Bot headings are generated from the symptom, which is exactly what repeats: `**P2 — Missing guard**` against `src/store/dockerStore.ts:120` and against `src-tauri/src/docker.rs:3470` are two bugs, not two copies of one.

Identity is now title **plus the cited locations** (`findingIdentity`, with `citedLocations` keeping the `:line` / `:line-line` suffix that `citedPaths` discards). Merging therefore happens only on confirmed copies — same heading, same citation — while same-heading findings at different places stay separate, and the fullest text still wins when they do merge. Three tests, one per case, plus a mutation check: reducing the key back to the title alone fails the different-citations test and nothing else.

## 24. Configuration must be a form, with the file editor as an option

Reported by the user: in the engine settings, clicking a network/mirror "preset" wiped the existing configuration and left the whole file to be typed again. The cause was structural, not a bad click: `DockerEnginePanel` offered the file **only** as a textarea, and the presets were `applyDaemonPreset(text, preset)` — parse, **assign a placeholder over the key**, re-serialise the entire document. A working `registry-mirrors` list became `["https://mirror.example.com"]`, key order and formatting changed as a side effect, and if the file was not valid JSON the button did nothing at all, with no message.

The rule that follows, applied here to `daemon.json` and to be applied to the rest of the Docker configuration surfaces (compose stacks, volumes, networks, prune options): **the form is the default; the file editor is a mode the user opens deliberately; and an action never rewrites what it does not understand.**

- `src/components/daemonFields.ts` — pure, tested model of `daemon.json`: known keys (`registry-mirrors`, `insecure-registries`, `dns`, `log-driver`, `log-opts.max-size/max-file`, `live-restore`, `data-root`) become fields; **everything else is kept verbatim**, including unmodelled `log-opts` entries and values whose type the form cannot hold (`"dns": 5`), which are excluded from both writing and deleting. Empty fields disappear rather than sending `null`, and `live-restore` distinguishes absent from false.
- `EngineConfigEditor` — the default view is the form; `JSON` is a tab beside it. Adding a mirror **appends** (`appendList`, no duplicates, no replacement). A file that is not valid JSON cannot silently no-op: the editor says so and shows the text.
- `applyDaemonPreset` and the preset buttons are deleted rather than fixed, because the model makes them unnecessary — the fields they scribbled into are now directly editable. Dead code left behind would be the next person's trap.
- Tests: 8 on the model (round-trip preservation, unmodellable values, empty-field omission, append-not-replace) and 2 on the panel (editing `data-root` leaves `iptables`/`live-restore`/the existing mirror list intact; invalid JSON falls back to the text view with a message).

Compose is the same problem in a larger shape — the stack editor is a raw YAML textarea with templates — and fixing it properly needs a decision the app should not make alone, because parsing YAML in the renderer either loses comments and formatting or requires a dependency (§24.1).
## 25. Compose editing as a form, without losing the file (2026-12-24)

Following the rule in §24, the stack editor became a form. The hard part was not the fields, it was that a Compose file is *authored* — comments, ordering and the sections the app does not model are part of it, and `docker compose` accepts several spellings of the same setting. Re-serialising a parsed object would quietly discard all of that, which is exactly the failure the presets had in `daemon.json`.

So the model reads through plain values and **writes through the CST**:

- `src/components/composeModel.ts` — `yaml`'s `Document` (added to `dependencies`; the app had no YAML parser, deliberately, because the engine validates compose files itself with `compose config` on save — that is unchanged and is still the real gate). Parsing uses `toJS()`, mutations use `setIn`/`deleteIn`, and `String(doc)` re-emits untouched nodes from their original source, so a comment on line 2 and a `deploy:` block survive an edit to an image tag. Only the section actually written is reformatted, which the form text states.
- Both spellings are read, and the file's own style is kept when writing: ports as `5432`, `5432:5432`, `127.0.0.1:5432:5432/udp` or the long mapping; volumes as named, bind or `:ro` (with a drive letter not mistaken for a separator); `environment` as a `FOO: bar` map **or** a `- FOO=bar` list, written back in whichever the file used. New nodes are created block-style, so what the form writes still reads like something a person typed.
- `unmodelled` lists the keys the form cannot show (`build`, `deploy`, `healthcheck`, `depends_on`, …) per service and at the top level. They stay in the file — the UI names them so that "not shown" is never read as "not needed".
- `conflicts` covers a modelled key written in a shape no input can represent (`ports: 80`, `web: nginx`). Rather than show it empty and overwrite it with something else, that one input is disabled and the YAML view is pointed at.
- **Every mutation re-parses from the text and returns text.** Nothing holds a `Document` between edits, so there is no stale CST to write back — the same class of bug as §20's cross-distro `daemon.json` save. A file that stops parsing is returned untouched.
- Sections that become empty are deleted (`removeService` leaves no bare `services:`, the last named volume leaves no `networks: {}`), except one the user annotated — a comment in an empty section is a note to keep.
- `ComposeForm` is the default tab; **YAML** is the other tab and the fallback for an unparseable file. Half-entered rows are kept in the form's own state (`useRowList`) and not written until they are valid: a port row with only a host has no legal YAML, and writing the list without it would have deleted the row the user is typing. `StringListField` and `appendList` moved out of the engine panel into `ui/ListField.tsx`, since both forms need the same add/remove list.

Twenty tests on the model (round-trip preservation, every port and volume spelling, both environment styles, empty-section pruning, the null-section that `yaml` refuses to write into, an unparseable file left alone), six on the panel — including a mutation check: re-serialising the whole document instead of editing the node fails four tests, so the comment guarantee is actually load-bearing. Nine on `ListField`/`appendList`, moved with the code. 917 vitest tests pass in total, `tsc --noEmit` clean.

Not done, and worth doing next in the same shape: volume/network create and prune options already use forms but have no "what this will run" preview consistent with the container dialog, and `CustomActionsSettings` is still a raw textarea.
## 26. The three findings the fixed reviewer brought back (2026-12-24)

With the review scope repaired (§19), the bot and Greptile looked at the new form code and returned three findings — all three valid, all three about the *form*, not the YAML model:

**P1 — switching modes lost JSON edits** (`DockerEnginePanel.tsx`). Real, and mine. The sync effect that adopts an external change skips it when `value === text`; editing in the JSON view set both, so the effect returned early and `model` kept the pre-edit parse. Switching back to the form rendered the old settings, and the next field change serialised that stale model over the user's edit — a silent data loss with a successful save. Fixed by `changeText`, which re-parses on every text change; as a side effect an unparseable file now hides the form entirely rather than showing fields built from a stale parse. Verified by mutation: deleting the re-parse fails two tests.

**P2 — address fields lost focus after each keystroke** (`StringListField`, line 52 then). Rows were keyed `` `${value}-${index}` `` — the first character changes the key, React rebuilds the row, the focused input is destroyed. Fixed in `ui/ListField.tsx` by keying on position; the regression test renders through a stateful parent (a plain mock cannot reproduce it), focuses a row, types, and asserts `document.activeElement` is still that input. Mutating the key back fails that test and nothing else.

**P2 — some form edits never saved.** A key the model could not represent (`{"dns": 5}`) landed in `preserved`, which `serializeDaemonConfig` deliberately never writes — yet the DNS control beside it was still editable, so the user typed, saved, saw success, and the file still said `dns: 5`. Choosing between the reviewer's two options (lock the control, or replace the preserved value on edit): the form now **locks** it and names it in a new `engineConfig.preservedLocked` line. Silently replacing a value the form cannot display is the same overreach the presets had; a file the form cannot show should be edited in the JSON view, which is one click away. Compose handles the identical case the same way (`conflicts`, §25).

Also from this round: the compose editor's own tests grew (921 tests pass in total, `tsc --noEmit` clean), and the three threads are answered on the PR with the mechanism rather than "fixed".

## 27. The compose form rewrote settings it could not show (2026-12-24)

Greptile answered the new form with seven findings, and every one of them was the same mistake in a different section: **the form replaces a whole list, so an entry carrying a setting no row can show is rewritten through that gap** — and the resulting file is still valid, so `compose config` accepts it and the stack comes back doing something else.

- **Mounts** (`- type: bind … bind: propagation: rslave`): only `source`/`target`/`read_only` have a place in the row, so editing any mount dropped `volume.subpath`, `bind.propagation`, SELinux and propagation modes. `isVolumeEntrySupported` now decides per entry; anything else marks that service's `volumes` as a conflict and the section stops being editable from the form.
- **Ports**: the long form's `name`, `mode` and protocols other than tcp/udp are the same problem → `isPortEntrySupported`.
- **Service networks**: `networks: {frontend: {aliases: […]}}` was written back as a list of names, so *removing one* network deleted the *retained* one's aliases and addresses → `isNetworkEntrySupported` accepts only a bare name.
- **Environment**: `- API_TOKEN` and `API_TOKEN:` mean "take it from the environment", which is not the same as "set it to empty". Rows carry an `inherited` flag, the writer emits the bare name or a null map value, and the form has a **From environment** checkbox.
- **Command**: `command: [sh, -c, "sleep 3600"]` was joined into a string, and writing it back as a string converts exec form into shell form — `sh` then receives `sleep` as its script. The view carries `commandStyle`/`commandArgs`, exec form is edited as an argument list, and `setServiceField` refuses to write a string over an array.
- **`formatVolume` with no source** produced `:/data`, which compose rejects — so one anonymous volume made *every* mount edit unsavable. **`formatPort` with an empty host port** produced `127.0.0.1:80` instead of `127.0.0.1::80`: a fixed port where a random one was asked for, on the default new row.
- **Add service** accepted a name already in the file and wrote straight through that service's image, and filled an empty image with `nginx:latest`. It now refuses both, and the form names the duplicate.

Two things came out of the fixes themselves. A **refused write must return the input text**, not `String(doc)`: re-printing a parsed document changes whitespace even when nothing was edited — an inline list comes back as `[ a, b ]` — so "no change" has to short-circuit before the stringifier. That was found because a guard test failed on `[web.local]` re-spacing rather than on the aliases going missing. And the guard lives in the **model** as well as the UI: `rewriteSection` checks the section as it is in the file at write time, so no caller can lose data by forgetting to consult `conflicts`.

Nine new model tests (one per finding, plus round-trips for the two formatters), verified by mutation: allowing lossy section writes fails exactly the three "refuses to…" tests. 929 vitest tests pass, `tsc --noEmit` clean.

## 28. The fix for one mode bug caused another (2026-12-24)

§27's first finding was that switching Form ↔ JSON discarded the JSON edit. Re-parsing on every text change fixed that, and it exposed the invalid state *while typing*: `if (model.error) return <different tree>` meant the first character that broke the file — deleting a closing quote, exactly what someone does to fix one — unmounted the textarea and mounted a different one, so the caret was lost and the repair could not be typed.

There is now one `<textarea>` element, always mounted at the same position in the same parent, and the warning is a sibling rendered above it. A conditional early return is the shape to avoid whenever the two branches contain the same input; `mode === "json" || model.error` is a render condition, not a second component.

Test: focus the JSON editor, type until it is invalid, assert `document.activeElement` is still that element and still holds the text. Verified by mutation — restoring the early return fails that test (and two others).

Greptile's next review round is the one that reported this, on the commit that fixed the previous one. That is the loop working: each round's findings are about code the last round could not see.

## 29. The Docker window joins the auto-refresh settings (2026-12-24)

Reported by the user: the disk-usage figures only changed when **Refresh** was clicked, and the project already has a refresh-interval setting that nothing in the Docker window obeyed. Both were true, for two separate reasons.

- `DockerPage` had its own constants — 10 s with containers running, 30 s idle, 120 s with no engine — so Settings → Auto-Refresh could not reach it. It now computes the cadence in `src/components/dockerRefresh.ts` **around** the configured interval: running = base/3, idle = base, engine unreachable = base×4, clamped to \[5 s, 10 min\]. The default base is 30 s, which reproduces the old three numbers exactly, so introducing the setting changes behaviour for nobody who did not ask for a change. The window's distro list, previously a fixed 5 s tick, follows the *distribution* interval.
- `docker system df` was bound to a button. It is now read once the engine is known to answer and refreshed at **half** the snapshot rate — `df` walks every image layer, so running it on the same tick as the snapshot would double the spawn cost of a page that is already polling. The automatic read is `silent`: it does not raise the spinner, because replacing figures the user is reading with a placeholder every minute is worse than a number a minute old. An unavailable engine is left alone — the recovery card would otherwise grow an error box nobody asked for.
- `daemon.json` is deliberately **not** on the timer. It is a file the user may be editing, and reloading it under the cursor is the same class of harm this whole section of work is about.

The second issue exposed a structural one: **each Tauri window is a separate webview with its own stores**, so a setting saved in the main window was invisible to an already-open Docker window, which had read the settings once at startup. `settingsStore.saveSettings` now broadcasts the saved object on the `settings-changed` event and `useSettingsSync` (used by `DockerWindow`) applies it, merged over defaults so a payload from an older build cannot blank a key the new build knows about. The broadcast is skipped when the save failed — a setting that was not persisted must not become the live behaviour of another window.

On the Rust side `PollingIntervals` gained `docker` with `#[serde(default)]`: without it, an existing `settings.json` would fail to deserialize, and the fallback for that is the built-in defaults — which would silently reset every preference the user had set, for the sake of one new option. Two tests cover that (parse a file without the key; the embedded default file carries it).

Nine tests on the cadence rules and six on the panel (auto-read, cadence, follows the chosen interval, off when auto-refresh is off, nothing against a stopped engine, no spinner under refresh) plus three on the broadcast/merge. Verified by mutation: deleting the auto-load effect fails exactly the auto-read test; RTL's `waitFor` cannot drive a faked clock, so those tests flush effects with `act` and microtasks instead. 950 vitest tests pass across 59 files, `tsc --noEmit` clean.
## 30. The guard locked the ordinary case and the argument list lost its spaces (2026-12-24)

Three more findings on the compose form, and two of them were damage done by the *protection* added in §27:

- **`networks: {frontend: null}` was reported as uneditable.** `sectionEditable` walks a mapping's *values*, but the network checker was written for the list spelling (a name, or a one-entry map). A plain `frontend:` — the common case — failed the check, so the control was disabled and the writer refused the edit. Networks now have a section-level checker, `isServiceNetworksSupported`, that understands both spellings: list entries through the item rule, map values through "has no options". The options case (`aliases`, `ipv4_address`) still locks, which was the point.
- **`command: ["sleep", "3600"]` was rewritten on every keystroke with trimming.** `setServiceCommandArgs` mapped `arg.trim()` and dropped empty entries, so typing the space after `sleep` deleted it immediately and the next characters completed the same word: `sleep7200`. Arguments are now written verbatim; blanks are the *editor's* draft concern (kept locally, never written) and duplicates are legal.
- **The argument editor reused the address-list control**, which refuses duplicates — a second `--header` silently did nothing. `ArgumentList` is its own control: repeats allowed, values kept exactly, unfinished row held in the draft. `compose.addArgument` went back out of the 15 locales with it, since nothing referenced it any more.

The pattern to keep: a guard has to be tested against the **normal** file as well as the exotic one. A check that only ever fires is invisible; a check that fires on ordinary input looks identical to a feature that is merely disabled, and the user's workaround — edit it in YAML — hides it completely. Three tests now pin the ordinary spellings down, and both fixes were verified by mutation (restoring the trim, or routing networks back through the item checker, fails exactly the new tests).

954 vitest tests pass across 59 files, `tsc --noEmit` clean.
## 31. Auto-refresh introduced a read that could overlap itself (2026-12-25)

Making `docker system df` refresh on a timer (§29) meant a slow read could now be joined by another tick, a focus event or the prune follow-up. The panel checked only the distribution generation, which separates *distros*, not two reads of the same one — so the first, slower reply could land last and replace the figures that arrived after it, and a congested engine would accumulate a backlog of expensive reads.

- One disk read in flight: an automatic refresh arriving during another is dropped rather than queued. The reply already in flight is no older than one started a second later would be.
- A sequence counter alongside the generation, for both reads (`diskSeq`, `configSeq`): a reply may only apply if nothing newer has started. Ordering inside one distribution is a different problem from ordering across distributions, and the generation check could not express it.
- A distribution switch bumps both counters and clears the in-flight flag, so an abandoned reply cannot hold the slot open for the new engine.
- `disk.empty` was reworded from “Use Refresh to read the disk usage” — the card now reads itself, and telling people to click a button that is no longer the way is the sort of stale instruction that outlives the change.

Two tests, each verified by mutation: removing the in-flight skip or reducing `isCurrent` to the generation check fails exactly those two. 956 vitest tests pass across 59 files, `tsc --noEmit` clean.

Reviewing the same surface a day later, in short: the timer created the race. A guard that only ever fired on a click cannot cover a read that happens on its own.
