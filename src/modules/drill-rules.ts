/**
 * Gate Drill rules. A different board from Lantern Court.
 * The runner takes one orthogonal step. The pit loses. The gate wins.
 * Foundations do not import this file.
 */

import { orthogonalDestination } from "./present.ts";

export const DRILL_SIZE = 5;
export const RUNNER_ID = "runner";
export const GATE_ID = "gate";
export const PIT_ID = "pit";

export type DrillActor = { id: string; x: number; y: number };
export type DrillDrive = { id: string; vx: number; vy: number };
export type DrillPhase = "play" | "win" | "lose";
export type DrillCue = "step" | "bump" | "win" | "lose";

export const DRILL_START: readonly DrillActor[] = [
  { id: GATE_ID, x: 3, y: 3 },
  { id: PIT_ID, x: 2, y: 2 },
  { id: RUNNER_ID, x: 1, y: 1 },
];

export function drillBlocked(x: number, y: number): boolean {
  return x <= 0 || y <= 0 || x >= DRILL_SIZE - 1 || y >= DRILL_SIZE - 1;
}

export function drillActor(entities: readonly DrillActor[], id: string): DrillActor | undefined {
  return entities.find((item) => item.id === id);
}

export function judgeDrill(entities: readonly DrillActor[]): DrillPhase {
  const runner = drillActor(entities, RUNNER_ID);
  const gate = drillActor(entities, GATE_ID);
  const pit = drillActor(entities, PIT_ID);
  if (!runner || !gate || !pit) throw new Error("Gate Drill is missing a piece.");
  if (runner.x === pit.x && runner.y === pit.y) return "lose";
  if (runner.x === gate.x && runner.y === gate.y) return "win";
  return "play";
}

type Proposal = {
  tick: number;
  delta: number;
  inputs: DrillDrive[];
  entities: DrillActor[];
  commands: Array<{ op: "move"; id: string; x: number; y: number }>;
};

function readProposal(value: unknown): Proposal {
  if (!value || typeof value !== "object") throw new Error("Simulation step is not a proposal.");
  const record = value as Proposal;
  if (!Array.isArray(record.entities) || !Array.isArray(record.inputs)) throw new Error("Simulation step is not a proposal.");
  return record;
}

function identity(entities: readonly DrillActor[]): Proposal["commands"] {
  return entities.map((item) => ({ op: "move", id: item.id, x: item.x, y: item.y }));
}

export function stepDrill(value: unknown): Proposal {
  const proposal = readProposal(value);
  let commands = identity(proposal.entities);
  const runner = drillActor(proposal.entities, RUNNER_ID);
  const drive = proposal.inputs.find((item) => item.id === RUNNER_ID);
  const step = runner && drive ? orthogonalDestination(runner.x, runner.y, drive.vx, drive.vy) : undefined;
  if (runner && step && !drillBlocked(step.x, step.y)) {
    commands = commands.map((command, index) => {
      if (proposal.entities[index]?.id !== RUNNER_ID) return command;
      return { op: "move", id: RUNNER_ID, x: step.x, y: step.y };
    });
  }
  return { ...proposal, commands };
}

export function stepDrillHold(value: unknown): Proposal {
  const proposal = readProposal(value);
  if (proposal.commands.length !== proposal.entities.length) throw new Error("Simulation step is not a proposal.");
  if (judgeDrill(proposal.entities) !== "play") throw new Error("Gate Drill is already decided.");
  return proposal;
}

export function cueDrill(before: readonly DrillActor[], after: readonly DrillActor[], drive: DrillDrive | undefined): DrillCue {
  const phase = judgeDrill(after);
  if (phase === "lose") return "lose";
  if (phase === "win") return "win";
  const prior = drillActor(before, RUNNER_ID);
  const next = drillActor(after, RUNNER_ID);
  const asked = !!drive && (drive.vx !== 0 || drive.vy !== 0);
  if (asked && prior && next && prior.x === next.x && prior.y === next.y) return "bump";
  return "step";
}

/** Four orthogonal steps around the pit. Tests use this. It is not a solver in the game. */
export function planDrillWin(): DrillDrive[] {
  return [
    { id: RUNNER_ID, vx: 1, vy: 0 },
    { id: RUNNER_ID, vx: 1, vy: 0 },
    { id: RUNNER_ID, vx: 0, vy: 1 },
    { id: RUNNER_ID, vx: 0, vy: 1 },
  ];
}
