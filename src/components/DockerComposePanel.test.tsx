import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComposeTool, DockerContainer } from "../types/docker";
import { COMPOSE_TEMPLATES, DockerComposePanel } from "./DockerComposePanel";

const compose: ComposeTool = { available: true, legacy: false, version: "2.29.1" };

function member(id: string, project: string): DockerContainer {
  return {
    id,
    name: `${project}-web-1`,
    image: "nginx:1.27",
    state: "running",
    running: true,
    health: null,
    composeProject: project,
    composeService: "web",
    ports: [],
  };
}

function openPanel(
  overrides: Partial<{ containers: DockerContainer[]; savedProjects: string[] }> = {},
) {
  render(
    <DockerComposePanel
      distro="Ubuntu"
      containers={overrides.containers ?? []}
      savedProjects={overrides.savedProjects ?? []}
      compose={compose}
      busy={false}
      onAction={vi.fn(async () => true)}
      onSave={vi.fn(async () => true)}
      onDelete={vi.fn(async () => true)}
    />,
  );
}

describe("DockerComposePanel stack list", () => {
  it("lists a saved definition that has never been started", () => {
    // A stack is only visible in `docker ps` after it runs, so the file on disk
    // has to be enough: otherwise saving one appears to do nothing.
    openPanel({ savedProjects: ["blog"] });
    const card = screen.getByTestId("docker-stack-blog");
    expect(within(card).getByText("Saved, not started yet")).toBeInTheDocument();
    expect(within(card).getByText("Up")).toBeEnabled();
  });

  it("merges a saved project with its running containers instead of duplicating it", () => {
    openPanel({ containers: [member("c1", "blog")], savedProjects: ["blog"] });
    const cards = screen.getAllByTestId("docker-stack-blog");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]).queryByText("Saved, not started yet")).not.toBeInTheDocument();
    expect(within(cards[0]).getByText(/1 containers/)).toBeInTheDocument();
  });

  it("still lists stacks that only exist as container labels", () => {
    openPanel({ containers: [member("c1", "legacy")], savedProjects: [] });
    expect(screen.getByTestId("docker-stack-legacy")).toBeInTheDocument();
  });

  it("shows the empty state only when there is nothing at all", () => {
    openPanel();
    expect(screen.getByText(/No Compose stacks yet/)).toBeInTheDocument();
  });
});

describe("DockerComposePanel editor", () => {
  it("seeds a new stack with the template the selector names", () => {
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    const editor = screen.getByTestId("docker-compose-content") as HTMLTextAreaElement;
    expect(editor.value).toContain("image: postgres:16");
  });

  it("replaces the editor text when a different template is chosen", () => {
    openPanel();
    fireEvent.click(screen.getByTestId("docker-compose-new"));
    const select = screen.getByLabelText("Template") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "redis" } });
    const editor = screen.getByTestId("docker-compose-content") as HTMLTextAreaElement;
    expect(editor.value).toContain("image: redis:7");
    expect(editor.value).not.toContain("postgres");
  });

  it("publishes template ports on the loopback address only", () => {
    // A template that binds a database to every interface turns a saved example
    // into an exposed service with a known password.
    const exposed = COMPOSE_TEMPLATES.filter((template) =>
      template.yaml
        .split("\n")
        .some((line) => /^\s*-\s*"?\d+:\d+"?\s*$/.test(line)),
    ).map((template) => template.id);
    expect(exposed).toEqual([]);
  });
});
