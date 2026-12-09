/**
 * The app's tools for pi. They call the app's API at APP_URL with APP_TOKEN: in applebox both are set by the `app`
 * service (the proxy's URL and the run token, which the proxy swaps for the app's real token).
 */
import { Type } from 'typebox';

const APP = process.env.APP_URL ?? 'http://127.0.0.1:18790';
const TOKEN = process.env.APP_TOKEN ?? '';

export default function appTools(pi: any) {
  pi.registerTool({
    name: 'lookup_order',
    label: 'Look up order',
    description: 'An order of the shop: customer, items, prices.',
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id: string, params: { id: string }, signal?: AbortSignal) {
      const res = await fetch(`${APP}/api/orders/${encodeURIComponent(params.id)}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal });
      const text = await res.text();
      return { content: [{ type: 'text', text }], details: {}, ...(res.ok ? {} : { isError: true }) };
    },
  });
}
