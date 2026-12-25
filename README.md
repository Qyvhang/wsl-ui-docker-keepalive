# WSL UI

A lightweight Windows desktop app to manage Windows Subsystem for Linux (WSL)
distributions — and the Docker Engine running inside them.

Built with [Tauri](https://tauri.app/) (Rust) and [React](https://react.dev/) (TypeScript).

> **About this repository** — This is a public development fork of
> [WSL UI](https://github.com/octasoft-ltd/wsl-ui) by
> [Octasoft Ltd](https://www.octasoft.co.uk) that adds full Docker management
> (containers, images, volumes, networks, Compose stacks and engine
> configuration). The original WSL UI project remains the source of the core
> WSL features and official releases.

![WSL UI dashboard](docs/screenshots/docker-dashboard.png)

## Docker Management

Click **Docker** on a running distribution's card and a dedicated Docker window
opens for that distribution's own Docker Engine.

The connection is direct and local:

- Commands run through `wsl.exe -d <distro> --exec ...` and talk to
  `/var/run/docker.sock` **inside the distribution** — no network port is
  opened, no `daemon.json` change is required, and **no password** is requested
  or stored.
- Snapshots read the Docker Engine HTTP API with `curl` over the socket (falling
  back to the `docker` CLI automatically), live stats come from a single
  streamed `docker stats` process, and write commands pass arguments directly —
  never through a shell.
- Every command first checks that the distribution is running, so the app never
  starts a stopped distribution just to query it.

**Requirements:** Docker Engine installed in the selected WSL distribution,
`dockerd` running, and the WSL user allowed to access the Docker socket
(usually membership in the `docker` group). Docker Desktop works too when its
WSL integration exposes the socket. See **Help → Docker** in the app for the
same notes and a one-time setup snippet.

### Containers

![Docker containers](docs/screenshots/docker-containers.png)

- Start, stop, restart, remove, pause/resume; live CPU / memory per container
- Logs with a selectable tail, an in-container console, rename, resource update
  (restart policy, memory swap) and **Duplicate as new**
- **Create container** form: image, name, ports, mount (bind / volume / tmpfs),
  environment, labels, networks and aliases, command arguments, entrypoint,
  working directory, user, hostname, memory and CPU limits, restart policy,
  `--pull always`, `--publish-all`, privileged mode (with confirmation) — plus a
  live `docker run` command preview

### Images, volumes and networks

![Docker images](docs/screenshots/docker-images.png)

- **Images** — list with size and creation date, pull with live progress,
  remove, prune dangling images
- **Volumes** — list, create (driver, options), remove, prune unused
- **Networks** — list with attached containers, create (driver, subnet,
  gateway, IP range, attachable, IPv6), remove and prune

### Compose stacks

![Docker Compose stacks](docs/screenshots/docker-stacks.png)

- Stacks are saved in `~/.wsl-ui/compose/<project>/docker-compose.yaml` inside
  the distribution, so stacks still appear even before they are started
- New stacks start from built-in offline templates or your own YAML
- Edit as a **form** or as raw YAML (settings the form cannot show are
  preserved); up, stop, restart, pull, stream logs and delete stacks, with
  per-stack container and running counts

### Engine

![Docker engine configuration](docs/screenshots/docker-engine.png)

- `/etc/docker/daemon.json` as a **form** or JSON editor: registry mirrors,
  insecure registries, DNS servers, log driver, max log size / kept files,
  live-restore and data-root — with **Save** and **Apply (restart Docker)**
- Registry login (`docker login`; the password is sent over stdin only)
- Disk usage (`docker system df`) with one-click prune for images, containers,
  volumes and build cache

## Keep Running (keep-alive)

Each distribution card has a **Keep running** switch (persisted in
`AppSettings.keepAliveDistros`).

- When enabled and the distribution is running, WSL UI holds one hidden
  `wsl.exe -d <distro> --exec /bin/sh -c "while :; do sleep 3600; done"` session
  so WSL's idle timeout does not stop the distribution while WSL UI is open.
- Enabling the switch on a stopped distribution only records the preference — it
  **never starts a stopped distribution**, and launching WSL UI never starts any
  distribution. Start it yourself (card **Start**, a terminal, or an external
  `wsl` command) and the hidden session attaches automatically.
- Stopping the distribution, force-stop, shutdown all, deleting it, switching the
  toggle off, or quitting WSL UI releases the session; WSL then returns to its
  normal idle countdown.
- When `.wslconfig` already disables WSL idle timeouts, holding is skipped.

See the screenshot above: the **Keep running** toggle sits at the bottom of each
distribution card.

## Core WSL UI Features

- **Dashboard** — View all distributions with real-time status, CPU, memory, and disk usage
- **Quick Actions** — Terminal, Remote Desktop, file explorer, IDE, Docker, restart, export, clone
- **Keep running** — Hold a hidden WSL session so a running distribution is not stopped by WSL's idle timeout
- **Install from Anywhere** — Microsoft Store, Docker/Podman images, LXC catalog, custom URLs
- **Backup & Restore** — Export, import, and clone distributions
- **Custom Actions** — Define reusable commands with variable substitution
- **WSL Settings** — Edit `.wslconfig` and `wsl.conf` from a visual interface
- **17 Themes** — Dark, light, and custom themes with live preview
- **System Tray** — Minimize to tray for quick access
- **Disk Mounting** — Mount VHD files and physical disks into WSL

See the [User Guide](docs/USER-GUIDE.md) for detailed features and screenshots.

## Language Support

WSL UI is available in multiple languages. The app automatically detects your
system language, or you can switch manually from the settings.

| Language | Native Name |
|----------|-------------|
| English | English |
| Arabic | العربية |
| Chinese (Simplified) | 简体中文 |
| Chinese (Traditional) | 繁體中文 |
| French | Français |
| German | Deutsch |
| Hindi | हिन्दी |
| Italian | Italiano |
| Japanese | 日本語 |
| Korean | 한국어 |
| Polish | Polski |
| Portuguese (Brazil) | Português (Brasil) |
| Russian | Русский |
| Spanish | Español |
| Turkish | Türkçe |

## Installation

### Official releases

Official releases of WSL UI (without the Docker management work) are published
by the upstream project on the
[octasoft-ltd/wsl-ui Releases](https://github.com/octasoft-ltd/wsl-ui/releases)
page, including Microsoft Store, MSIX, NSIS setup and portable builds.

This fork does not publish prebuilt binaries; build it from source below.

### From Source

**Prerequisites:** [Node.js](https://nodejs.org/) 26 (Node 24 remains a tested
fallback), [Rust](https://rustup.rs/), Windows (not WSL)

```bash
git clone https://github.com/Qyvhang/wsl-ui-docker-keepalive.git
cd wsl-ui-docker-keepalive
npm install
npm run tauri dev
```

To build a release installer:

```bash
npm run tauri build
```

The NSIS installer and MSI package are produced under
`src-tauri/target/release/bundle/`.

## Documentation

- [User Guide](docs/USER-GUIDE.md) — Features, screenshots, and how-to guides
- [Troubleshooting](docs/TROUBLESHOOTING.md) — Solutions to common issues
- [Docker management design](docs/plans/2026-12-24-docker-management-design.md) — Notes on the Docker extension in this fork
- [Privacy Policy](docs/PRIVACY.md) — How we handle your data (we don't collect any)
- [Contributing](CONTRIBUTING.md) — How to contribute to the project

## Development

### Project Structure

```
wsl-ui/
├── src/                    # React frontend
│   ├── components/         # UI components (DockerPage, DockerComposePanel, DockerEnginePanel, …)
│   ├── services/           # Tauri API wrappers
│   ├── store/              # Zustand state management
│   └── test/e2e/           # WebDriverIO E2E tests
├── src-tauri/              # Rust backend
│   └── src/                # Tauri commands and WSL/Docker logic (docker.rs, keepalive.rs, …)
└── crates/wsl-core/        # Shared WSL parsing library
```

### Tech Stack

| Layer    | Technology        | Purpose                      |
|----------|-------------------|------------------------------|
| Desktop  | Tauri 2.x         | Native window, system access |
| Frontend | React 19 + Vite   | UI components                |
| Styling  | Tailwind CSS      | Utility-first CSS            |
| Backend  | Rust              | WSL command execution        |
| State    | Zustand           | State management             |

### Scripts

```bash
npm run tauri dev       # Development mode
npm run tauri build     # Production build
npm run test:run        # Unit tests
npm run test:e2e:dev    # E2E tests (mock mode)
```

## License

This project is licensed under the GNU General Public License v3.0 (GPL-3.0) —
see the [LICENSE](LICENSE) file for details.

- **Free and open source** software
- **Copyleft** — derivative works must also be open source under GPL-3.0
- **Source code** must be provided with any distribution

### Trademark Notice

"WSL UI" and "Octasoft" are trademarks of Octasoft Ltd. See the
[TRADEMARK](TRADEMARK) file for usage requirements for forks and derivative
works. This repository is an independent development fork that adds Docker
management; official releases are published by Octasoft Ltd.

## Links

- [Upstream project](https://github.com/octasoft-ltd/wsl-ui)
- [Website](https://wsl-ui.octasoft.co.uk)
- [Report Issues (upstream)](https://github.com/octasoft-ltd/wsl-ui/issues)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Credits](CREDITS.md)
