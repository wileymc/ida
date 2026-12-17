import { expect, test } from "bun:test";
import { hasSessionNoteContent } from "../src/utils/sessionNoteContent";
import cases from "./fixtures/sessionNoteContent.json";

for (const fixture of cases) {
  test(`meeting notes indicator: ${fixture.name}`, () => {
    expect(hasSessionNoteContent(fixture.content)).toBe(fixture.expected);
  });
}
