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

  it("carries an edit made in the JSON view into the form", async () => {
    // The form is built from its parsed model. Editing the text updated the text and the
    // parent's copy but not that model, so switching back to the form showed the file as
    // it was before the edit — and the next field change saved that stale model, which
    // silently threw the JSON edit away.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    vi.mocked(dockerService.engineConfigSave).mockResolvedValue(undefined);
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), {
      target: { value: '{"data-root":"/srv/docker","dns":["1.1.1.1"]}' },
    });
    fireEvent.click(screen.getByTestId("docker-engine-mode-form"));

    expect(screen.getByLabelText("Data root")).toHaveValue("/srv/docker");
    expect(screen.getByDisplayValue("1.1.1.1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("docker-engine-config-save"));
    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(1));
    expect(JSON.parse(vi.mocked(dockerService.engineConfigSave).mock.calls[0][1])).toEqual({
      "data-root": "/srv/docker",
      dns: ["1.1.1.1"],
    });
  });

  it("keeps the text view when the edited JSON no longer parses", async () => {
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), { target: { value: '{"data-root": ' } });

    // The form is not shown for a file it cannot read back: no fields built from the last
    // good parse, just the message and the text.
    expect(await screen.findByTestId("docker-engine-invalid")).toBeInTheDocument();
    expect(screen.queryByLabelText("Data root")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("docker-engine-config-editor"), {
      target: { value: '{"data-root":"/srv/docker"}' },
    });
    expect(screen.queryByTestId("docker-engine-invalid")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("docker-engine-mode-form"));
    expect(screen.getByLabelText("Data root")).toHaveValue("/srv/docker");
  });

  it("keeps the caret where the JSON turns invalid", async () => {
    // The unparseable case used to render its own textarea, so the first character that
    // broke the file swapped the element out from under the user: you could not type the
    // closing quote, because typing it moved you out of the field you were typing in.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    const area = await editor();
    area.focus();
    fireEvent.change(area, { target: { value: '{"data-root": ' } });

    expect(document.activeElement).toBe(area);
    expect(area).toHaveValue('{"data-root": ');
    expect(screen.getByTestId("docker-engine-invalid")).toBeInTheDocument();
  });

  it("will not offer to edit a value it cannot model", async () => {
    // `"dns": 5` is kept verbatim, so the list beside it could only ever ignore what was
    // typed into it — a save that reported success without doing the repair.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"dns": 5}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    expect(await screen.findByTestId("docker-engine-preserved")).toHaveTextContent("dns");
    expect(screen.getByTestId("docker-list-dns-draft")).toBeDisabled();
    expect(screen.getByTestId("docker-list-dns-add")).toBeDisabled();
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
