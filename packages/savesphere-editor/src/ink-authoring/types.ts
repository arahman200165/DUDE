/** Pen presence for palm rejection (see `reducePenActivity`). */
export interface PenActivity {
  /** Pointer IDs of pens in contact. */
  readonly downIds: readonly number[];
  /** The time (scheduler clock) until which a pen counts as hovering. */
  readonly hoverUntil: number;
}
