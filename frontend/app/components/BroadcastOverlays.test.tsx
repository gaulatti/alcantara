import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CronicaReiteramos } from "./CronicaReiteramos";
import { Scoreboard } from "./Scoreboard";

afterEach(cleanup);

describe("Scoreboard", () => {
  it("shows the defaults", () => {
    const { container } = render(<Scoreboard />);
    expect(container.querySelector(".giorgia-scoreboard-title")!.textContent).toBe("MATCH");
    expect([...container.querySelectorAll(".giorgia-scoreboard-team-label")].map((n) => n.textContent)).toEqual(["HOME", "AWAY"]);
    expect([...container.querySelectorAll(".giorgia-scoreboard-team-score")].map((n) => n.textContent)).toEqual(["0", "0"]);
    expect(container.querySelector(".giorgia-scoreboard-period")!.textContent).toBe("1ST");
    expect(container.querySelector(".giorgia-scoreboard-clock")!.textContent).toBe("00:00");
    expect(container.querySelector(".giorgia-scoreboard-status")!.textContent).toBe("LIVE");
  });
  it("shows the given match and can hide period and clock", () => {
    const { container } = render(<Scoreboard title="Final" homeTeam="Lions" awayTeam="Bears" homeScore={3} awayScore="2" period="2ND" clock="45:10" status="HT" showPeriod={false} showClock={false} />);
    expect([...container.querySelectorAll(".giorgia-scoreboard-team-score")].map((n) => n.textContent)).toEqual(["3", "2"]);
    expect(container.querySelector(".giorgia-scoreboard-period")).toBeNull();
    expect(container.querySelector(".giorgia-scoreboard-clock")).toBeNull();
    expect(container.querySelector(".giorgia-scoreboard-status")!.textContent).toBe("HT");
  });
});

describe("Cronica overlays", () => {
  it("renders the reiteramos strip alone, or nothing when hidden", () => {
    const { container, rerender } = render(<CronicaReiteramos />);
    expect(screen.getByText("REITERAMOS")).toBeInTheDocument();
    rerender(<CronicaReiteramos text="OTRA VEZ" />);
    expect(screen.getByText("OTRA VEZ")).toBeInTheDocument();
    rerender(<CronicaReiteramos show={false} />);
    expect(container).toBeEmptyDOMElement();
  });
});
