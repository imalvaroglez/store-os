// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Money } from "./Money";

describe("Money", () => {
  it("renders an unknown financial value distinctly from a real zero", () => {
    const { rerender } = render(<Money exact amount={undefined} />);
    expect(screen.getByText("No disponible")).toBeTruthy();

    rerender(<Money exact amount={0} />);
    expect(screen.getByText("$0.00")).toBeTruthy();
  });
});
