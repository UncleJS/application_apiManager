function normalizePeer(peer?: string): string {
  if (!peer) {
    return "";
  }
  return peer.startsWith("::ffff:") ? peer.slice(7) : peer;
}

function isLoopback(peer: string): boolean {
  return peer === "127.0.0.1" || peer === "::1";
}

/**
 * The client address for logs and rate limits. X-Forwarded-For is trusted only
 * when the peer is loopback (the in-pod Caddy), and then only its LAST hop: that
 * is the one Caddy appended. Earlier hops are client-supplied and ignored.
 */
export function clientIpFrom(peer: string | undefined, forwardedFor: string | string[] | undefined): string {
  const remote = normalizePeer(peer);
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  if (isLoopback(remote) && header) {
    const hops = header.split(",").map((hop) => hop.trim()).filter(Boolean);
    const trustedHop = hops[hops.length - 1];
    if (trustedHop) {
      return trustedHop.slice(0, 64);
    }
  }
  return remote || "unknown";
}
