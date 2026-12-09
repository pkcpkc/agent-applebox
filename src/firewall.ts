import fs from 'node:fs';

export const ANCHOR = 'applebox';
export const ANCHOR_FILE = '/etc/pf.anchors/applebox';
export const PF_CONF = '/etc/pf.conf';

/** The lines /etc/pf.conf needs so the anchor is evaluated and loaded at boot. */
export const PF_CONF_LINES = [`anchor "${ANCHOR}"`, `load anchor "${ANCHOR}" from "${ANCHOR_FILE}"`];

export interface FirewallSpec {
  /** Two octets: box networks are `<pool>.<n>.0/24`, gateway `.1`. */
  pool: string;
  proxyPort: number;
  gatePort: number;
}

/**
 * The pf anchor: from any box network, only TCP to a box gateway (the Mac's address on that network) on the proxy and
 * gate ports passes. Everything else from a box is dropped: other host ports, other boxes, the LAN. The gateways are
 * listed one by one, so a box cannot reach another box's address even on those ports.
 */
export function anchorRules(spec: FirewallSpec): string {
  const gateways = Array.from({ length: 254 }, (_, i) => `${spec.pool}.${i + 1}.1`);
  const rows: string[] = [];
  for (let i = 0; i < gateways.length; i += 8) rows.push(`  ${gateways.slice(i, i + 8).join(', ')}`);
  return `# applebox: box networks (${spec.pool}.0.0/16) reach only their proxy (:${spec.proxyPort}) and the gate (:${spec.gatePort}) on this Mac.
# Written by \`applebox firewall --install\`; edit applebox, not this file.
table <applebox_boxes> const { ${spec.pool}.0.0/16 }
table <applebox_gateways> const {
${rows.join(',\n')}
}
pass in quick proto tcp from <applebox_boxes> to <applebox_gateways> port { ${spec.proxyPort}, ${spec.gatePort} } flags S/SA keep state
block drop in quick from <applebox_boxes> to any
`;
}

export interface Step {
  /** What it does, shown before it runs. */
  title: string;
  argv: string[];
  stdin?: string;
}

/** The sudo steps that install the anchor; pf.conf is only appended to when it does not name the anchor yet. */
export function installSteps(spec: FirewallSpec, pfConf: string): Step[] {
  const steps: Step[] = [
    { title: `write ${ANCHOR_FILE}`, argv: ['sudo', 'tee', ANCHOR_FILE], stdin: anchorRules(spec) },
    { title: `make it root-owned`, argv: ['sudo', 'chmod', '0644', ANCHOR_FILE] },
  ];
  const missing = PF_CONF_LINES.filter((l) => !pfConf.split('\n').some((x) => x.trim() === l));
  if (missing.length) steps.push({ title: `add the anchor to ${PF_CONF}`, argv: ['sudo', 'tee', '-a', PF_CONF], stdin: `\n# applebox\n${missing.join('\n')}\n` });
  steps.push({ title: 'reload pf', argv: ['sudo', 'pfctl', '-f', PF_CONF] }, { title: 'enable pf', argv: ['sudo', 'pfctl', '-E'] });
  return steps;
}

/** The sudo steps that take the anchor out again. */
export function uninstallSteps(pfConf: string): Step[] {
  const kept = pfConf
    .split('\n')
    .filter((l) => !PF_CONF_LINES.includes(l.trim()) && l.trim() !== '# applebox')
    .join('\n');
  return [
    { title: `remove the anchor from ${PF_CONF}`, argv: ['sudo', 'tee', PF_CONF], stdin: kept.endsWith('\n') ? kept : `${kept}\n` },
    { title: `delete ${ANCHOR_FILE}`, argv: ['sudo', 'rm', '-f', ANCHOR_FILE] },
    { title: 'reload pf', argv: ['sudo', 'pfctl', '-f', PF_CONF] },
  ];
}

export interface FirewallStatus {
  anchorFile: 'missing' | 'current' | 'outdated';
  inPfConf: boolean;
}

/** What can be checked without root: the anchor file and pf.conf (whether pf has it loaded needs `sudo pfctl`). */
export function firewallStatus(spec: FirewallSpec, files = { anchor: ANCHOR_FILE, pfConf: PF_CONF }): FirewallStatus {
  let anchorFile: FirewallStatus['anchorFile'] = 'missing';
  try {
    anchorFile = fs.readFileSync(files.anchor, 'utf8') === anchorRules(spec) ? 'current' : 'outdated';
  } catch {
    // missing
  }
  let conf = '';
  try {
    conf = fs.readFileSync(files.pfConf, 'utf8');
  } catch {
    // unreadable
  }
  return { anchorFile, inPfConf: PF_CONF_LINES.every((l) => conf.split('\n').some((x) => x.trim() === l)) };
}
