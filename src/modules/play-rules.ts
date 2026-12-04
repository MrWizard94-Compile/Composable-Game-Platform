/**
 * Lantern Court rules. This is game content. Foundations do not import it.
 * Positions are integers. The board is 7 by 7. y grows south.
 * A collected lamp leaves the board for a shelf cell. The simulation ledger
 * cannot drop an entity, so collection is a move, not a deletion.
 */

import { orthogonalDestination } from "./present.ts";

export type Cell = { x: number; y: number };
export type Actor = { id: string; x: number; y: number };
export type Drive = { id: string; vx: number; vy: number };
export type MoveCommand = { op: "move"; id: string; x: number; y: number };
export type CourtProposal = {
  tick: number;
  delta: number;
  inputs: Drive[];
  entities: Actor[];
  commands: MoveCommand[];
};
export type CourtPhase = "play" | "win" | "lose";
export type Cue = "step" | "bump" | "collect" | "win" | "lose";

export const COURT_SIZE = 7;
export const PLAYER_ID = "player";
export const WARDEN_ID = "warden";
export const EXIT_ID = "exit";
export const LAMP_IDS = ["lamp0", "lamp1", "lamp2"] as const;

const INTERIOR_WALLS: readonly Cell[] = [
  { x: 2, y: 2 },
  { x: 3, y: 2 },
  { x: 4, y: 2 },
  { x: 2, y: 4 },
  { x: 4, y: 4 },
];

export const LANTERN_START: readonly Actor[] = [
  { id: EXIT_ID, x: 5, y: 1 },
  { id: "lamp0", x: 1, y: 5 },
  { id: "lamp1", x: 3, y: 3 },
  { id: "lamp2", x: 5, y: 3 },
  { id: PLAYER_ID, x: 1, y: 1 },
  { id: WARDEN_ID, x: 5, y: 5 },
];

export const PATROL: readonly Cell[] = [
  { x: 5, y: 5 },
  { x: 5, y: 4 },
  { x: 5, y: 3 },
  { x: 4, y: 3 },
  { x: 3, y: 3 },
  { x: 3, y: 4 },
  { x: 3, y: 5 },
  { x: 4, y: 5 },
];

export function shelfFor(id: string): Cell {
  const index = LAMP_IDS.indexOf(id as (typeof LAMP_IDS)[number]);
  if (index < 0) throw new Error("Lantern shelf was asked for an entity that is not a lamp.");
  return { x: 100 + index, y: 0 };
}

export function isShelf(x: number, y: number): boolean {
  return y === 0 && x >= 100 && x < 100 + LAMP_IDS.length;
}

export function isBlocked(x: number, y: number): boolean {
  if (isShelf(x, y)) return false;
  if (x < 0 || y < 0 || x >= COURT_SIZE || y >= COURT_SIZE) return true;
  if (x === 0 || y === 0 || x === COURT_SIZE - 1 || y === COURT_SIZE - 1) return true;
  return INTERIOR_WALLS.some((cell) => cell.x === x && cell.y === y);
}

export function actor(entities: readonly Actor[], id: string): Actor | undefined {
  return entities.find((item) => item.id === id);
}

export function judge(entities: readonly Actor[]): { phase: CourtPhase; collected: number } {
  const player = actor(entities, PLAYER_ID);
  const warden = actor(entities, WARDEN_ID);
  const exit = actor(entities, EXIT_ID);
  const lamps = LAMP_IDS.map((id) => actor(entities, id));
  if (!player || !warden || !exit || lamps.some((item) => !item)) {
    throw new Error("Lantern Court is missing a required entity.");
  }
  const collected = lamps.filter((item) => item && item.x >= 100).length;
  if (player.x === warden.x && player.y === warden.y) return { phase: "lose", collected };
  if (collected === LAMP_IDS.length && player.x === exit.x && player.y === exit.y) return { phase: "win", collected };
  return { phase: "play", collected };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function readProposal(value: unknown): CourtProposal {
  const row = asRecord(value);
  const tick = row?.tick;
  const delta = row?.delta;
  const inputs = row?.inputs;
  const entities = row?.entities;
  const commands = row?.commands;
  if (!isInt(tick) || !isInt(delta) || delta < 1 || !Array.isArray(inputs) || !Array.isArray(entities) || !Array.isArray(commands)) {
    throw new Error("Simulation step is not a proposal.");
  }
  const parsedInputs: Drive[] = [];
  for (const item of inputs) {
    const drive = asRecord(item);
    if (!drive || typeof drive.id !== "string" || !isInt(drive.vx) || !isInt(drive.vy)) {
      throw new Error("Simulation step is not a proposal.");
    }
    parsedInputs.push({ id: drive.id, vx: drive.vx, vy: drive.vy });
  }
  const parsedEntities: Actor[] = [];
  for (const item of entities) {
    const entity = asRecord(item);
    if (!entity || typeof entity.id !== "string" || !isInt(entity.x) || !isInt(entity.y)) {
      throw new Error("Simulation step is not a proposal.");
    }
    parsedEntities.push({ id: entity.id, x: entity.x, y: entity.y });
  }
  const parsedCommands: MoveCommand[] = [];
  for (const item of commands) {
    const command = asRecord(item);
    if (!command || command.op !== "move" || typeof command.id !== "string" || !isInt(command.x) || !isInt(command.y)) {
      throw new Error("Simulation step is not a proposal.");
    }
    parsedCommands.push({ op: "move", id: command.id, x: command.x, y: command.y });
  }
  return { tick, delta, inputs: parsedInputs, entities: parsedEntities, commands: parsedCommands };
}

function identity(entities: readonly Actor[]): MoveCommand[] {
  return entities.map((item) => ({ op: "move", id: item.id, x: item.x, y: item.y }));
}

function rewrite(commands: readonly MoveCommand[], entities: readonly Actor[], id: string, x: number, y: number): MoveCommand[] {
  return commands.map((command, index) => {
    if (entities[index]?.id !== id) return command;
    return { op: "move", id, x, y };
  });
}

export function stepPlayer(value: unknown): CourtProposal {
  const proposal = readProposal(value);
  let commands = identity(proposal.entities);
  const player = actor(proposal.entities, PLAYER_ID);
  const drive = proposal.inputs.find((item) => item.id === PLAYER_ID);
  const step = player && drive ? orthogonalDestination(player.x, player.y, drive.vx, drive.vy) : undefined;
  if (player && step && !isBlocked(step.x, step.y)) {
    commands = rewrite(commands, proposal.entities, PLAYER_ID, step.x, step.y);
    for (const id of LAMP_IDS) {
      const lamp = actor(proposal.entities, id);
      if (lamp && lamp.x === step.x && lamp.y === step.y && lamp.x < 100) {
        const shelf = shelfFor(id);
        commands = rewrite(commands, proposal.entities, id, shelf.x, shelf.y);
      }
    }
  }
  return { ...proposal, commands };
}

export function patrolCell(tick: number): Cell {
  const index = ((tick % PATROL.length) + PATROL.length) % PATROL.length;
  const cell = PATROL[index];
  if (!cell) throw new Error("Lantern patrol is empty.");
  return cell;
}

export function stepPatrol(value: unknown): CourtProposal {
  const proposal = readProposal(value);
  if (proposal.commands.length !== proposal.entities.length) throw new Error("Simulation step is not a proposal.");
  const cell = patrolCell(proposal.tick);
  return { ...proposal, commands: rewrite(proposal.commands, proposal.entities, WARDEN_ID, cell.x, cell.y) };
}

export function stepStill(value: unknown): CourtProposal {
  const proposal = readProposal(value);
  if (proposal.commands.length !== proposal.entities.length) throw new Error("Simulation step is not a proposal.");
  return proposal;
}

export function stepBounds(value: unknown): CourtProposal {
  const proposal = readProposal(value);
  if (proposal.commands.length !== proposal.entities.length) throw new Error("Simulation step is not a proposal.");
  const commands = proposal.commands.map((command, index) => {
    const current = proposal.entities[index];
    if (!current || current.id !== command.id) throw new Error("Simulation step is not a proposal.");
    if (!isBlocked(command.x, command.y)) return command;
    return { op: "move" as const, id: current.id, x: current.x, y: current.y };
  });
  return { ...proposal, commands };
}

export function stepHold(value: unknown): CourtProposal {
  const proposal = readProposal(value);
  if (judge(proposal.entities).phase !== "play") throw new Error("Lantern Court is already decided.");
  return proposal;
}

export function cueFor(before: readonly Actor[], after: readonly Actor[], drive: Drive | undefined): Cue {
  const phase = judge(after).phase;
  if (phase === "lose") return "lose";
  if (phase === "win") return "win";
  for (const id of LAMP_IDS) {
    const prior = actor(before, id);
    const next = actor(after, id);
    if (prior && next && prior.x < 100 && next.x >= 100) return "collect";
  }
  const playerBefore = actor(before, PLAYER_ID);
  const playerAfter = actor(after, PLAYER_ID);
  const asked = !!drive && (drive.vx !== 0 || drive.vy !== 0);
  if (asked && playerBefore && playerAfter && playerBefore.x === playerAfter.x && playerBefore.y === playerAfter.y) return "bump";
  return "step";
}

/** Deterministic search used by tests. It is not a runtime solver in the game. */
export function planLanternWin(): Drive[] {
  type Node = { entities: Actor[]; tick: number; path: Drive[] };
  const start = LANTERN_START.map((item) => ({ ...item }));
  const queue: Node[] = [{ entities: start, tick: 0, path: [] }];
  const seen = new Set<string>([planKey(start, 0)]);
  const moves: Drive[] = [
    { id: PLAYER_ID, vx: 0, vy: -1 },
    { id: PLAYER_ID, vx: 0, vy: 1 },
    { id: PLAYER_ID, vx: -1, vy: 0 },
    { id: PLAYER_ID, vx: 1, vy: 0 },
    { id: PLAYER_ID, vx: 0, vy: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.path.length >= 48) continue;
    for (const input of moves) {
      let entities: Actor[];
      try {
        entities = planPure(current.entities, current.tick + 1, input);
      } catch {
        continue;
      }
      const phase = judge(entities).phase;
      const path = [...current.path, input];
      if (phase === "win") return path;
      if (phase === "lose") continue;
      const stamp = planKey(entities, current.tick + 1);
      if (seen.has(stamp)) continue;
      seen.add(stamp);
      queue.push({ entities, tick: current.tick + 1, path });
    }
  }
  throw new Error("No Lantern Court win was found within 48 steps.");
}

function planKey(entities: readonly Actor[], tick: number): string {
  return (tick % PATROL.length) + "|" + [...entities].map((item) => item.id + ":" + item.x + "," + item.y).sort().join(";");
}

function planPure(entities: readonly Actor[], tick: number, input: Drive): Actor[] {
  let next = stepPlayer({
    tick,
    delta: 1,
    inputs: [input],
    entities: entities.map((item) => ({ ...item })),
    commands: [],
  });
  next = stepPatrol(next);
  next = {
    ...next,
    commands: next.commands.map((command) => ({
      ...command,
      x: Math.min(1000, Math.max(0, command.x)),
      y: Math.min(1000, Math.max(0, command.y)),
    })),
  };
  next = stepBounds(next);
  next = stepHold(next);
  return next.commands.map((command) => ({ id: command.id, x: command.x, y: command.y }));
}
