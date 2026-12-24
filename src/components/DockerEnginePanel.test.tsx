import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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

async function editor(): Promise<HTMLTextAreaElement> {
  return (await screen.findByTestId("docker-engine-config-editor")) as HTMLTextAreaElement;
}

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
