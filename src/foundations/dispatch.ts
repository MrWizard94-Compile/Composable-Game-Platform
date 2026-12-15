import type { CompositionResult, ContributionRecord } from "./host.ts";
import { callAdmittedPayload, contributionsFor, laneKindOf, noteDirectMutation, runExclusive } from "./host.ts";
import { runInSaveZone, inDirectMutation, inLane, runInDirectMutation } from "./save-zone.ts";
import { admitScopedOperation, MAINTENANCE_REASON, scopedServiceRoute } from "./scoped-maintenance.ts";

/**
 * Caller-initiated execution for three slot kinds.
 *
 * A payload is a function, or an object whose `handle` is a function.
 * The host does not interpret any other field.
 *
 * `publish` calls every subscriber, in contribution order. A throw or a missing
 * function is recorded and the rest still run.
 *
 * `runPipeline` feeds the previous value in. The first throw, missing function,
 * or `undefined` return stops the fold. The output stays at the last accepted value.
 *
 * `callService` calls the one provider of a service slot and returns its value,
 * including `undefined`. It does not pick among several providers.
 * A promise returned by a handler is awaited. A rejection is a throw.
 * A service may change exported state unless the slot sets `mutates: false`.
 * A mutating call joins the composition lane, except when the caller is already
 * on that lane, and except when a step holds the lane. That second call runs
 * now, and the next lane operation waits until it settles. A declared
 * non-mutating call does not take the lane. The host does not prove the provider
 * actually refrained from writing.
 *
 * None of these start a tick, and none of them change the composition.
 */

export type DispatchCode = "dispatch.threw" | "dispatch.not-callable" | "dispatch.undefined";

export type PublishDelivery = {
  contributionId: string;
  moduleId: string;
  ok: boolean;
  code?: Exclude<DispatchCode, "dispatch.undefined">;
  message?: string;
};

export type PublishReport = {
  ok: boolean;
  slotId: string;
  deliveries: PublishDelivery[];
  reason?: string;
};

export type PipelineStage = {
  contributionId: string;
  moduleId: string;
  ok: boolean;
  output?: unknown;
  code?: DispatchCode;
  message?: string;
};

export type PipelineReport = {
  ok: boolean;
  slotId: string;
  output: unknown;
  stages: PipelineStage[];
  reason?: string;
};

export type ServiceReport = {
  ok: boolean;
  slotId: string;
  output?: unknown;
  contributionId?: string;
  moduleId?: string;
  /** Exact executable identity when an explicitly qualified scoped route delivered the call. */
  routedRelease?: { version: string; artifactDigest: string };
  /** Source state disposition for the explicit one-request transactional route. */
  stateCommit?: "committed" | "rolled-back" | "unresolved" | "refused";
  code?: Exclude<DispatchCode, "dispatch.undefined">;
  message?: string;
  reason?: string;
};

const NOT_CALLABLE = Symbol("not-callable");

async function callHandler(result: CompositionResult, payload: unknown, arg: unknown): Promise<unknown | typeof NOT_CALLABLE> {
  const outcome = await runInSaveZone(result, () => callAdmittedPayload(result, payload, [arg]));
  if (!outcome.ok && outcome.code === "not-callable") return NOT_CALLABLE;
  if (!outcome.ok) throw outcome.error;
  // A handler may be async. The promise is the call, not a value for the next stage.
  return await outcome.value;
}

function thrownMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "The handler threw a non-error value.";
}

function verbFor(kind: "subscriber" | "pipeline" | "service"): string {
  if (kind === "subscriber") return "publish()";
  if (kind === "pipeline") return "runPipeline()";
  return "callService()";
}

function refuse(slotId: string, result: CompositionResult, kind: "subscriber" | "pipeline" | "service"): string | undefined {
  if (result.quiesced) return "Runtime has shut down.";
  if (!result.runtimeActive) return "Runtime is not active.";
  const slot = result.slots.find((item) => item.slotId === slotId);
  if (!slot) return `Slot "${slotId}" is not in this composition.`;
  if (slot.kind !== kind) {
    return `Slot "${slotId}" is a ${slot.kind}. ${verbFor(kind)} only runs ${kind} slots.`;
  }
  if (slot.status !== "ok") return `Slot "${slotId}" is ${slot.status}. Nothing was called.`;
  return undefined;
}

export async function publish(result: CompositionResult, slotId: string, event: unknown): Promise<PublishReport> {
  const release = admitScopedOperation(result, slotId);
  if (!release) return { ok: false, slotId, deliveries: [], reason: MAINTENANCE_REASON };
  try { return await publishAdmitted(result, slotId, event); }
  finally { release(); }
}

async function publishAdmitted(result: CompositionResult, slotId: string, event: unknown): Promise<PublishReport> {
  const reason = refuse(slotId, result, "subscriber");
  if (reason) return { ok: false, slotId, deliveries: [], reason };

  const deliveries: PublishDelivery[] = [];
  for (const contribution of contributionsFor(result, slotId)) {
    deliveries.push(await deliver(result, contribution, event));
  }
  return {
    ok: deliveries.every((item) => item.ok),
    slotId,
    deliveries,
  };
}

async function deliver(result: CompositionResult, contribution: ContributionRecord, event: unknown): Promise<PublishDelivery> {
  try {
    const returned = await callHandler(result, contribution.payload, event);
    if (returned === NOT_CALLABLE) {
      return {
        contributionId: contribution.id,
        moduleId: contribution.moduleId,
        ok: false,
        code: "dispatch.not-callable",
        message: `Subscriber "${contribution.id}" has no function payload or handle.`,
      };
    }
    return { contributionId: contribution.id, moduleId: contribution.moduleId, ok: true };
  } catch (error) {
    return {
      contributionId: contribution.id,
      moduleId: contribution.moduleId,
      ok: false,
      code: "dispatch.threw",
      message: thrownMessage(error),
    };
  }
}

export async function runPipeline(result: CompositionResult, slotId: string, input: unknown): Promise<PipelineReport> {
  const release = admitScopedOperation(result, slotId);
  if (!release) return { ok: false, slotId, output: input, stages: [], reason: MAINTENANCE_REASON };
  try { return await runPipelineAdmitted(result, slotId, input); }
  finally { release(); }
}

async function runPipelineAdmitted(result: CompositionResult, slotId: string, input: unknown): Promise<PipelineReport> {
  const reason = refuse(slotId, result, "pipeline");
  if (reason) return { ok: false, slotId, output: input, stages: [], reason };

  let value = input;
  const stages: PipelineStage[] = [];
  for (const contribution of contributionsFor(result, slotId)) {
    let returned: unknown | typeof NOT_CALLABLE;
    try {
      returned = await callHandler(result, contribution.payload, value);
    } catch (error) {
      stages.push({
        contributionId: contribution.id,
        moduleId: contribution.moduleId,
        ok: false,
        code: "dispatch.threw",
        message: thrownMessage(error),
      });
      return { ok: false, slotId, output: value, stages };
    }
    if (returned === NOT_CALLABLE) {
      stages.push({
        contributionId: contribution.id,
        moduleId: contribution.moduleId,
        ok: false,
        code: "dispatch.not-callable",
        message: `Stage "${contribution.id}" has no function payload or handle.`,
      });
      return { ok: false, slotId, output: value, stages };
    }
    if (returned === undefined) {
      stages.push({
        contributionId: contribution.id,
        moduleId: contribution.moduleId,
        ok: false,
        code: "dispatch.undefined",
        message: `Stage "${contribution.id}" returned undefined. The previous value was kept.`,
      });
      return { ok: false, slotId, output: value, stages };
    }
    value = returned;
    stages.push({
      contributionId: contribution.id,
      moduleId: contribution.moduleId,
      ok: true,
      output: value,
    });
  }
  return { ok: true, slotId, output: value, stages };
}

export async function callService(result: CompositionResult, slotId: string, input: unknown): Promise<ServiceReport> {
  const route = scopedServiceRoute(result, slotId);
  if (route) {
    try { return await route.invoke(input); }
    catch (error) { return { ok: false, slotId, code: "dispatch.threw", message: thrownMessage(error) }; }
  }
  const release = admitScopedOperation(result, slotId);
  if (!release) return { ok: false, slotId, reason: MAINTENANCE_REASON };
  try { return await callServiceAdmitted(result, slotId, input); }
  finally { release(); }
}

function callServiceAdmitted(result: CompositionResult, slotId: string, input: unknown): Promise<ServiceReport> {
  const slot = result.slots.find((item) => item.slotId === slotId);
  const mutates = slot?.kind === "service" && slot.mutates;
  if (!mutates || inLane(result) || inDirectMutation(result)) return callServiceNow(result, slotId, input);
  if (laneKindOf(result) === "step") {
    const pending = runInDirectMutation(result, () => callServiceNow(result, slotId, input));
    noteDirectMutation(result, pending);
    return pending;
  }
  return runExclusive(result, () => callServiceNow(result, slotId, input), "service");
}

async function callServiceNow(result: CompositionResult, slotId: string, input: unknown): Promise<ServiceReport> {
  const reason = refuse(slotId, result, "service");
  if (reason) return { ok: false, slotId, reason };

  const providers = contributionsFor(result, slotId);
  if (providers.length === 0) {
    return { ok: false, slotId, reason: `Service slot "${slotId}" has no provider.` };
  }
  if (providers.length > 1) {
    return {
      ok: false,
      slotId,
      reason: `Service slot "${slotId}" has ${providers.length} providers. Nothing was called.`,
    };
  }

  const contribution = providers[0];
  if (!contribution) return { ok: false, slotId, reason: `Service slot "${slotId}" has no provider.` };
  try {
    const returned = await callHandler(result, contribution.payload, input);
    if (returned === NOT_CALLABLE) {
      return {
        ok: false,
        slotId,
        contributionId: contribution.id,
        moduleId: contribution.moduleId,
        code: "dispatch.not-callable",
        message: `Service "${contribution.id}" has no function payload or handle.`,
      };
    }
    return {
      ok: true,
      slotId,
      output: returned,
      contributionId: contribution.id,
      moduleId: contribution.moduleId,
    };
  } catch (error) {
    return {
      ok: false,
      slotId,
      contributionId: contribution.id,
      moduleId: contribution.moduleId,
      code: "dispatch.threw",
      message: thrownMessage(error),
    };
  }
}
