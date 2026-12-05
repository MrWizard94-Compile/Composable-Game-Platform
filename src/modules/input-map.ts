/**
 * Maps a gamepad snapshot onto one action id. This does not read hardware.
 * The first pressed button wins. An axis past its deadzone wins only when no button is down.
 */

export type GamepadSnapshot = { buttons: readonly boolean[]; axes: readonly number[] };
export type GamepadBinding = {
  buttons: Readonly<Record<number, string>>;
  axes: readonly { index: number; negative: string; positive: string; deadzone: number }[];
};

export function actionFromGamepad(snapshot: GamepadSnapshot, binding: GamepadBinding): string | undefined {
  if (!snapshot || !Array.isArray(snapshot.buttons) || !Array.isArray(snapshot.axes)) throw new Error("Gamepad snapshot is invalid.");
  if (snapshot.buttons.length > 32 || snapshot.axes.length > 8) throw new Error("Gamepad snapshot is too large.");
  for (let index = 0; index < snapshot.buttons.length; index += 1) {
    if (snapshot.buttons[index] === true && binding.buttons[index]) return binding.buttons[index];
  }
  for (const axis of binding.axes) {
    const value = snapshot.axes[axis.index];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (value <= -axis.deadzone) return axis.negative;
    if (value >= axis.deadzone) return axis.positive;
  }
  return undefined;
}
