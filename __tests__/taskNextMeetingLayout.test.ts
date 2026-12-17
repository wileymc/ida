import { describe, expect, it } from "bun:test";

const css = await Bun.file("src/components/AllAccountsTasks.css").text();
const taskList = await Bun.file("src/components/AllAccountsTasks.tsx").text();
const dueDateLabel = await Bun.file("src/components/tasks/TaskDueDateLabel.tsx").text();

describe("task next-meeting due-date layout", () => {
  it("uses a stable due-date grid track instead of content-sized auto width", () => {
    const rowStart = css.indexOf(".todo-task-row {");
    const rowEnd = css.indexOf("}", rowStart);
    const rowRule = css.slice(rowStart, rowEnd);
    const metaStart = css.indexOf(".todo-row__meta-line {");
    const metaEnd = css.indexOf("}", metaStart);
    const metaRule = css.slice(metaStart, metaEnd);

    expect(rowRule).toContain("132px minmax(72px, auto)");
    expect(metaRule).toContain("132px minmax(72px, auto)");
  });

  it("replaces the next-meeting text with an icon and the custom tooltip", () => {
    const dueTextStart = css.indexOf(".todo-due__text {");
    const dueTextEnd = css.indexOf("}", dueTextStart);
    const dueTextRule = css.slice(dueTextStart, dueTextEnd);

    expect(dueTextRule).toContain("text-overflow: ellipsis");
    expect(taskList).toContain("<TaskDueDateLabel");
    expect(dueDateLabel).toContain("<CalendarIcon");
    expect(dueDateLabel).toContain("<Tooltip content={fullLabel}");
    expect(dueDateLabel).not.toContain("title=");
  });
});
