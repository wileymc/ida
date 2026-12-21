import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { compareTasksInCustomOrder, taskListPreferencesKey } from "../../src/lib/taskListPreferences";

const dom = new Window({ url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage", "Document", "SVGElement", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : (dom as any)[key] });
}
// Supply layout for dnd-kit's collision detection; the browser check uses real geometry.
dom.HTMLElement.prototype.getBoundingClientRect = function () {
  const index = Number(this.closest("[data-index]")?.getAttribute("data-index") ?? 0);
  return { x: 0, y: index * 37, top: index * 37, bottom: (index + 1) * 37, left: 0, right: 1000, width: 1000, height: 37, toJSON() {} };
};
(dom.HTMLElement.prototype as any).animate = () => {
  const animation = { onfinish: null as (() => void) | null, cancel() {} };
  setTimeout(() => animation.onfinish?.(), 0);
  return animation;
};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let workspaceId = "one";
const tasks = Array.from({ length: 105 }, (_, index) => ({
  id: `task-${index}`, title: `Task ${index}`, account_id: null, account_name: "No account",
  details: null, due_date: null, status: "todo", completed: false, assignees: [],
  created_at: 1000 - index, updated_at: 1000 - index,
}));
const emptyAccounts: never[] = [];
const mutation = { mutate: mock(), mutateAsync: mock(async () => {}), isPending: false };
mock.module("../../src/hooks/queries/useAccountsQuery", () => ({
  useAccountsListQuery: () => ({ data: emptyAccounts }),
  useCreateAccountTaskMutation: () => mutation,
  useUpdateAccountTaskMutation: () => mutation,
  useDeleteAccountTaskMutation: () => mutation,
  useUpdateTaskAssigneesMutation: () => mutation,
}));
mock.module("../../src/hooks/queries/useVaultsQuery", () => ({
  useWorkspaceConfigQuery: () => ({ data: { active_vaults: [{ vault_id: workspaceId }] }, isPending: false }),
}));
const errors: string[] = [];
mock.module("../../src/utils/toastUtils", () => ({ toastError: (message: string) => errors.push(message) }));
mock.module("../../src/utils/workspaceUsers", () => ({ fetchWorkspaceUsers: async () => [] }));
mock.module("../../src/hooks/useAccountLogoImage", () => ({ useAccountLogoImage: () => ({ logoUrl: null }) }));
mock.module("../../src/components/tasks/TaskDetailView", () => ({ TaskDetailView: () => null }));
mock.module("../../src/components/tasks/TaskModal", () => ({ TaskModal: () => null }));
mock.module("../../src/components/tasks/TaskAssigneePicker", () => ({ TaskAssigneePicker: () => null }));
mock.module("../../src/components/tasks/TaskDatePicker", () => ({ TaskDatePicker: () => null }));
mock.module("../../src/lib/platform", () => ({
  normalizeId: (value: unknown) => value == null ? "" : String(value),
  isDesktop: () => false,
  askDialog: async () => false,
  writeClipboardText: async () => {},
  listen: async () => () => {},
  invoke: async (command: string, args: any) => {
    if (command === "get_user_info") return null;
    if (command !== "get_tasks_page") throw new Error(`Unexpected command ${command}`);
    const ordered = args.sortOption === "custom"
      ? [...tasks].sort(compareTasksInCustomOrder(args.customOrder)) : [...tasks];
    const page = ordered.slice(args.offset, args.offset + args.limit);
    return { tasks: page, total_count: ordered.length, has_more: args.offset + page.length < ordered.length };
  },
}));
// Render all rows in the DOM harness, exercising real infinite-query pages while
// leaving viewport measurements to the browser virtualizer in production.
mock.module("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, size: 37, start: index * 37 })),
    getTotalSize: () => count * 37,
    measure: () => {}, measureElement: () => {}, scrollToIndex: () => {},
  }),
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AllAccountsTasks } = await import("../../src/components/AllAccountsTasks");
let cleanup: (() => Promise<void>) | undefined;
let container: HTMLDivElement;
let render: () => Promise<void>;
const opened: unknown[] = [];
async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}
async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000, gcTime: 0 } } });
  render = async () => {
    await act(async () => { root.render(
      <QueryClientProvider client={client}>
        <AllAccountsTasks onOpenAccount={() => {}} onSelectedTaskIdChange={(id) => opened.push(id)} />
      </QueryClientProvider>,
    ); });
    await flush();
  };
  cleanup = async () => { await act(async () => root.unmount()); client.clear(); container.remove(); };
  await render();
}
function rows() { return [...container.querySelectorAll(".todo-row__title")].map((row) => row.textContent); }
function row(title: string) { return container.querySelector<HTMLElement>(`[aria-label="Open task ${title}"]`)!; }
function sortable(title: string) { return container.querySelector<HTMLElement>(`[aria-label="Open task ${title}"].todo-task-row--sortable`); }
async function mouse(element: EventTarget, type: string, y: number) {
  await act(async () => { element.dispatchEvent(new dom.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: y }) as unknown as Event); });
}
async function startDrag(source: HTMLElement, target: HTMLElement) {
  const start = source.getBoundingClientRect().top + 18;
  await mouse(source.querySelector(".todo-row__title")!, "mousedown", start);
  await mouse(document, "mousemove", start + 8);
  await flush();
  await mouse(document, "mousemove", target.getBoundingClientRect().top + 18);
  await flush();
}
async function waitForElement<T extends Element>(description: string, find: () => T | null | undefined): Promise<T> {
  const deadline = performance.now() + 2000;
  let element = find();
  while (!element && performance.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    element = find();
  }
  if (!element) throw new Error(`Timed out waiting for ${description}`);
  return element;
}
async function chooseSort(label: string) {
  // The loading header can be replaced when the first page arrives.
  await waitForElement("task rows before sorting", () => container.querySelector(".todo-row__title"));
  const trigger = await waitForElement("sort button", () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Sort tasks"]'));
  await act(async () => trigger.click());
  const option = await waitForElement(`sort option "${label}"`, () =>
    [...container.querySelectorAll<HTMLButtonElement>(".tasks-dropdown__item")].find(button => button.textContent === label));
  await act(async () => option.click());
  await flush();
  if (label === "Custom") {
    await waitForElement("last sortable task", () => sortable("Task 104"));
  }
}
async function drag(source: HTMLElement, target: HTMLElement) {
  await startDrag(source, target);
  await mouse(document, "mouseup", target.getBoundingClientRect().top + 18);
  await flush();
}
afterEach(async () => { await cleanup?.(); cleanup = undefined; localStorage.clear(); errors.length = 0; opened.length = 0; workspaceId = "one"; });

test("dragging across pages persists through other sorts and remounting", async () => {
  await mount();
  expect(sortable("Task 0")).toBeNull();
  await chooseSort("Custom");
  expect(rows()).toHaveLength(105);
  await drag(row("Task 104"), row("Task 0"));
  expect(rows().slice(0, 3)).toEqual(["Task 104", "Task 0", "Task 1"]);
  expect(opened).toEqual([]);
  expect(JSON.parse(localStorage.getItem(taskListPreferencesKey("one"))!).customOrder[0]).toBe("task-104");
  await chooseSort("Title (A-Z)");
  expect(sortable("Task 104")).toBeNull();
  await chooseSort("Custom");
  expect(rows()[0]).toBe("Task 104");
  await cleanup!();
  await mount();
  expect(rows()[0]).toBe("Task 104");
  expect(sortable("Task 104")).not.toBeNull();
}, 20_000);

test("keyboard reorders without opening tasks and workspaces restore independently", async () => {
  await mount();
  await chooseSort("Custom");
  const button = row("Task 1");
  button.focus();
  await act(async () => button.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }) as unknown as Event));
  await flush();
  expect(rows().slice(0, 2)).toEqual(["Task 1", "Task 0"]);
  expect(document.activeElement).toBe(button);
  expect(opened).toEqual([]);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Moved Task 1 to position 1");
  workspaceId = "two";
  await render();
  expect(sortable("Task 1")).toBeNull();
  await chooseSort("Custom");
  expect(rows()[0]).toBe("Task 0");
  workspaceId = "one";
  await render();
  expect(rows()[0]).toBe("Task 1");
});

test("a failed persistence write leaves the existing order intact", async () => {
  await mount();
  await chooseSort("Custom");
  const storage = localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: storage.getItem.bind(storage),
      setItem: () => { throw new Error("storage full"); },
    },
  });
  try {
    await drag(row("Task 2"), row("Task 0"));
    expect(rows()[0]).toBe("Task 0");
    expect(errors).toEqual(["Could not save task ordering. Please try again."]);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  }
});


test("the lifted row follows the pointer and neighbors move before committing", async () => {
  await mount();
  await chooseSort("Custom");
  const saved = localStorage.getItem(taskListPreferencesKey("one"));
  await startDrag(row("Task 0"), row("Task 2"));
  expect(document.querySelector(".todo-task-row--overlay")?.textContent).toContain("Task 0");
  expect(row("Task 0").classList.contains("is-dragging")).toBe(true);
  expect(row("Task 1").style.transform).toContain("-37px");
  expect(row("Task 1").style.transition).toContain("220ms");
  expect(localStorage.getItem(taskListPreferencesKey("one"))).toBe(saved);
  await act(async () => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }) as unknown as Event); });
  await flush();
  expect(rows().slice(0, 3)).toEqual(["Task 0", "Task 1", "Task 2"]);
  expect(row("Task 0").classList.contains("is-dragging")).toBe(false);
  expect(opened).toEqual([]);
});

test("a click still opens the row and inline controls never activate dragging", async () => {
  await mount();
  await chooseSort("Custom");
  const checkbox = row("Task 0").querySelector<HTMLInputElement>("input")!;
  await mouse(checkbox, "mousedown", 18);
  await mouse(document, "mousemove", 150);
  expect(document.querySelector(".todo-task-row--overlay")).toBeNull();
  await mouse(document, "mouseup", 150);
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  expect(opened).toEqual([]);
  await mouse(row("Task 1"), "mousedown", 55);
  await mouse(document, "mousemove", 57);
  await mouse(document, "mouseup", 57);
  await act(async () => row("Task 1").click());
  expect(opened).toEqual(["task-1"]);
});

test("Space and arrows reorder the focused row without triggering list navigation", async () => {
  await mount();
  await chooseSort("Custom");
  const task = row("Task 0");
  task.focus();
  for (const code of ["Space", "ArrowDown", "Space"]) {
    await act(async () => { task.dispatchEvent(new dom.KeyboardEvent("keydown", { key: code === "Space" ? " " : code, code, bubbles: true, cancelable: true }) as unknown as Event); });
    await flush();
  }
  expect(rows().slice(0, 2)).toEqual(["Task 1", "Task 0"]);
  expect(document.activeElement).toBe(task);
  expect(opened).toEqual([]);
});
