/**
 * The two synchronous questions the window-level drop router asks while a drag is over the window (32-SS3, Milestones 899 and 901), split out of `savesphere-capture-drop.ts` (which reads a drop with the
 * capture and bookmark rules) so the router, which is in the initial bundle, can answer them without importing those rules. The router loads `planDrop` only when a capture drop actually lands.
 */

/** `true` when a drag carries something this destination takes (files, a link or text); a drag of anything else is left to the browser. */
export const isCaptureDrag = (types: readonly string[] | DOMStringList | null | undefined): boolean => {
  if (types === null || types === undefined) return false;
  const list = Array.from(types as ArrayLike<string>);
  return list.includes('Files') || list.includes('text/uri-list') || list.includes('text/plain');
};

/** The routes whose drop is a capture: the SaveSphere destination, except the vault (a capture is an inbox item and never goes into the vault, PD-184). */
export const isSaveSphereDropRoute = (url: string): boolean => /^\/savesphere(?:[/?#]|$)/.test(url) && !/^\/savesphere\/vault(?:[/?#]|$)/.test(url);
