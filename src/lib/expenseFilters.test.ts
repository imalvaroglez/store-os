import { describe, expect, it } from "vitest";
import { expenseInMonth, expenseMonthKeyOf, expenseMonthOptions } from "./expenseFilters";
import { monthLabelOf } from "./dates";

describe("expenseMonthKeyOf (#980)", () => {
  it("derives YYYY-MM from a date-only expense date — the close's own rule", () => {
    expect(expenseMonthKeyOf("2026-12-05")).toBe("2026-12");
  });

  it("keeps malformed or missing dates as unknown — never silently bucketed", () => {
    expect(expenseMonthKeyOf(undefined)).toBeNull();
    expect(expenseMonthKeyOf("")).toBeNull();
    expect(expenseMonthKeyOf("dic 5")).toBeNull();
  });

  it("rejects impossible calendar months — same rule the close engine applies", () => {
    expect(expenseMonthKeyOf("2026-13-01")).toBeNull();
    expect(expenseMonthKeyOf("2026-00-15")).toBeNull();
    expect(expenseMonthKeyOf("2026-12")).toBe("2026-12");
  });

  it("rejects impossible calendar days — a phantom 2026-02-31 must not pollute February", () => {
    expect(expenseMonthKeyOf("2026-02-31")).toBeNull();
    expect(expenseMonthKeyOf("2026-04-31")).toBeNull();
    expect(expenseMonthKeyOf("2026-02-29")).toBeNull();
    expect(expenseMonthKeyOf("2026-01-00")).toBeNull();
    expect(expenseMonthKeyOf("2028-02-29")).toBe("2028-02");
    expect(expenseMonthKeyOf("2026-12-31")).toBe("2026-12");
  });
});

describe("expenseInMonth (#980)", () => {
  const rows = [
    { id: "a", date: "2026-12-08" },
    { id: "b", date: "2026-11-30" },
    { id: "c", date: "" }, // unknown
  ];

  it("filters one month and keeps the rest reachable under «todos»", () => {
    expect(rows.filter((row) => expenseInMonth(row, "2026-12")).map((row) => row.id)).toEqual(["a"]);
    expect(rows.filter((row) => expenseInMonth(row, "todos"))).toHaveLength(3);
  });

  it("«Sin fecha válida» shows exactly the records without a usable date", () => {
    expect(rows.filter((row) => expenseInMonth(row, "unknown")).map((row) => row.id)).toEqual(["c"]);
  });
});

describe("expenseMonthOptions (#980)", () => {
  it("lists Todos + present months (recent first) + the current month", () => {
    const options = expenseMonthOptions(
      [{ date: "2026-10-01" }, { date: "2026-12-05" }, { date: "2026-11-02" }],
      "2026-12-28"
    );
    expect(options.map((option) => option.value)).toEqual(["todos", "2026-12", "2026-11", "2026-10"]);
    expect(options[1].label).toBe("diciembre 2026");
  });

  it("proposes «Sin fecha válida» only when such records exist", () => {
    expect(expenseMonthOptions([{ date: "2026-12-05" }], "2026-12-28").some((option) => option.value === "unknown")).toBe(false);
    expect(expenseMonthOptions([{ date: "2026-12-05" }, { date: "" }], "2026-12-28").some((option) => option.value === "unknown")).toBe(true);
  });

  it("always offers the current CDMX month even with no expenses yet", () => {
    const options = expenseMonthOptions([], "2026-12-28");
    expect(options.map((option) => option.value)).toEqual(["todos", "2026-12"]);
  });
});

describe("monthLabelOf (#980)", () => {
  it("reads a period, not a day", () => {
    expect(monthLabelOf("2026-12")).toBe("diciembre 2026");
    expect(monthLabelOf("2026-01")).toBe("enero 2026");
  });
});
