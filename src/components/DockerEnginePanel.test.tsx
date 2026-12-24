import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { dockerService } from "../services/dockerService";
import { DockerEnginePanel } from "./DockerEnginePanel";

vi.mock("../services/dockerService", () => ({
  dockerService: {
    engineConfigGet: vi.fn(),
    engineConfigSave: vi.fn(),
    engineRestart: vi.fn(),
    registryLogin: vi.fn(),
    systemDf: vi.fn(),
    pruneSystem: vi.fn(),
  },
  normalizeDockerError: (error: unknown) => error,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // The panel awaits its own copy; this handle is only driven by the test, so an
  // intentional rejection must not surface as an unhandled one.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** Let queued microtasks and the awaited `then` callbacks run. */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Switch to the JSON view, where the document text is visible verbatim. */
async function editor(): Promise<HTMLTextAreaElement> {
  fireEvent.click(await screen.findByTestId("docker-engine-mode-json"));
  return (await screen.findByTestId("docker-engine-config-editor")) as HTMLTextAreaElement;
}

describe("DockerEnginePanel form view", () => {
  beforeEach(() => {
    vi.mocked(dockerService.engineConfigGet).mockReset();
    vi.mocked(dockerService.engineConfigSave).mockReset();
  });

  // The complaint this replaces: one click rewrote the whole document, so a working
  // configuration had to be typed again.
  it("keeps every setting the form does not model when another field is edited", async () => {
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue(
      '{"registry-mirrors":["https://mirror.example.cn"],"iptables":false,"live-restore":true}\n',
    );
    vi.mocked(dockerService.engineConfigSave).mockResolvedValue(undefined);

    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    // The existing mirror is shown, not blanked.
    expect(await screen.findByDisplayValue("https://mirror.example.cn")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Data root"), { target: { value: "/mnt/docker" } });
    fireEvent.click(screen.getByTestId("docker-engine-config-save"));

    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(1));
    const written = vi.mocked(dockerService.engineConfigSave).mock.calls[0][1];
    expect(JSON.parse(written)).toEqual({
      "registry-mirrors": ["https://mirror.example.cn"],
      iptables: false,
      "live-restore": true,
      "data-root": "/mnt/docker",
    });
  });

  it("falls back to the JSON view when the file is not valid JSON", async () => {
    // Previously the preset button quietly did nothing, which read as a broken UI.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{ mirrors: ");
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    expect(await screen.findByText(/not valid JSON/)).toBeInTheDocument();
    expect(screen.getByTestId("docker-engine-config-editor")).toBeInTheDocument();
  });
});

describe("DockerEnginePanel distribution switch", () => {
  beforeEach(() => {
    vi.mocked(dockerService.engineConfigGet).mockReset();
    vi.mocked(dockerService.systemDf).mockReset();
  });

  // The panel receives `distro` as a prop, so switching distributions does not
  // remount it. Without a generation check the slower reply for the old
  // distribution lands after the switch, and **Save** then writes that text into
  // the new distribution's /etc/docker/daemon.json.
  it("discards a daemon.json reply that belongs to the previous distribution", async () => {
    const stale = deferred<string>();
    vi.mocked(dockerService.engineConfigGet)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce('{"data-root":"/var/lib/docker-b"}\n');

    const { rerender } = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    await waitFor(() => expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Ubuntu"));

    rerender(<DockerEnginePanel distro="Debian" containers={[]} busy={false} />);
    await waitFor(() => expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Debian"));
    expect(await editor()).toHaveValue('{"data-root":"/var/lib/docker-b"}\n');

    stale.resolve('{"data-root":"/var/lib/docker-a"}\n');
    await flush();
    // The late answer must not reach the editor.
    expect(await editor()).toHaveValue('{"data-root":"/var/lib/docker-b"}\n');
  });

  it("drops an error from the previous distribution instead of showing it on the new one", async () => {
    const failing = deferred<never>();
    vi.mocked(dockerService.engineConfigGet)
      .mockReturnValueOnce(failing.promise)
      .mockResolvedValueOnce("{}\n");

    const { rerender } = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    rerender(<DockerEnginePanel distro="Debian" containers={[]} busy={false} />);
    expect(await editor()).toHaveValue("{}\n");

    failing.reject({ kind: "permissionDenied", message: "old distro said no" });
    await flush();
    expect(screen.queryByText("old distro said no")).not.toBeInTheDocument();
    expect(await editor()).toHaveValue("{}\n");
  });
});
