#!/usr/bin/env node
// pibox: the old name of applebox, kept so existing pi users don't break. It always runs pi (agent: pi).
process.env.APPLEBOX_AGENT ??= 'pi';
await import('./applebox.js');
