import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppDeploymentsTable } from "../src/components/AppDeploymentsTable";

test("the deployments table supports multiple apps and distinguishes missing activity", () => {
  const dom = new Window();
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  try {
    act(() => root.render(
      <AppDeploymentsTable
        deployments={[
          {
            id: "reports",
            name: "Report Builder",
            customer: "Alder Systems",
            platform: "Windows",
            version: "1.2.3",
            lastActivityAt: null,
            usage: "0 report runs",
          },
          {
            id: "portal",
            name: "Client Portal",
            customer: "Juniper Labs",
            platform: "Web",
          },
        ]}
        isLoading={false}
      />,
    ));

    const rows = host.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("0 report runs");
    expect(rows[0].textContent).toContain("No activity received");
    expect(rows[0].textContent).toContain("v1.2.3");
    expect(rows[1].textContent).toContain("Juniper Labs");
    expect(rows[1].textContent).toContain("Status unavailable");
  } finally {
    act(() => root.unmount());
    dom.happyDOM.abort();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
