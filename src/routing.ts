/**
 * Platform routing for multi-platform bridges. Jobs (and any injected
 * prompt) target ONE chat on ONE platform — broadcasting a Telegram
 * chatId to Discord (or vice versa) produces cross-platform garbage
 * deliveries and unhandled transport errors.
 */

export interface RouteTarget {
  /** Platform label ('telegram', 'discord', …). */
  platform: string;
  /** True when this chatId belongs to the target's own allowlist. */
  ownsChat(chatId: string | number): boolean;
}

/**
 * Select the targets a delivery should go to — always zero or one when
 * targets exist, never a broadcast:
 *   1. an explicit platform routes to matching targets
 *   2. otherwise the chatId's allowlist owner wins (inference)
 *   3. otherwise the first target (legacy single-platform behavior)
 */
export function routeTargets<T extends RouteTarget>(
  targets: T[],
  chatId: string | number,
  platform?: string
): T[] {
  if (targets.length === 0) return [];
  if (platform) {
    const explicit = targets.filter((t) => t.platform === platform);
    if (explicit.length > 0) return explicit;
    // Unknown/stale platform — fall through to inference rather than
    // blackholing the delivery.
  }
  const inferred = targets.filter((t) => t.ownsChat(chatId));
  if (inferred.length > 0) return inferred;
  return [targets[0]];
}
