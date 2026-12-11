import { describe, expect, it } from "vitest";
import { overdueBefore } from "@/lib/task-overdue";

const thisWeek = { start: "2026-12-07", end: "2026-12-13" };
const nextWeek = { start: "2026-12-14", end: "2026-12-20" };
const lastWeek = { start: "2026-11-30", end: "2026-12-06" };
const today = "2026-12-11";

describe("which open tasks count as overdue under the week on screen", () => {
  it("this week: anything before Monday (Monday to today is already in the list)", () => {
    expect(overdueBefore(thisWeek, today)).toBe("2026-12-07");
  });
  it("a future week: anything before today, so this week's missed tasks show too", () => {
    expect(overdueBefore(nextWeek, today)).toBe("2026-12-11");
  });
  it("a past week: no overdue section", () => {
    expect(overdueBefore(lastWeek, today)).toBeNull();
    expect(overdueBefore(null, today)).toBeNull();
  });
});
