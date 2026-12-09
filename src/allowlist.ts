/**
 * Egress allowlist entries:
 *   example.com        that host, ports 443 and 80
 *   *.example.com      its subdomains (not example.com itself), ports 443 and 80
 *   example.com:8443   that host on that port only
 *   *                  every public host name (not localhost, *.local or IP addresses: name those explicitly)
 */
const ENTRY = /^(\*|(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)(:\d{1,5})?$/;

export const isValidEntry = (entry: string): boolean => ENTRY.test(entry.toLowerCase());

const DEFAULT_PORTS = new Set([80, 443]);

export function isAllowed(allow: readonly string[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const raw of allow) {
    const entry = raw.toLowerCase().trim();
    if (entry === '*') {
      if (isPublicName(h)) return true;
      continue;
    }
    const colon = entry.lastIndexOf(':');
    const pattern = colon > 0 ? entry.slice(0, colon) : entry;
    const portOk = colon > 0 ? Number(entry.slice(colon + 1)) === port : DEFAULT_PORTS.has(port);
    if (!portOk) continue;
    if (pattern.startsWith('*.') ? h.endsWith(pattern.slice(1)) : h === pattern) return true;
  }
  return false;
}

/** The entry `applebox allow` suggests for a denied host:port. */
export const suggestEntry = (host: string, port: number): string => (DEFAULT_PORTS.has(port) ? host : `${host}:${port}`);

const isPublicName = (h: string): boolean =>
  !(h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || /^[\d.]+$/.test(h) || h.includes(':'));
