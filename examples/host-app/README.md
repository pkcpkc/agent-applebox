# Host app: an app that embeds pi

An app, say a chat panel in your own product, drives pi in a box over RPC, gives it its own LLM gateway and tool
API, and collects the file pi writes. Runnable without any API key: the app is also a scripted model.

```sh
node examples/host-app/app.mjs
```

What happens:

1. [app.mjs](app.mjs) serves `/v1/chat/completions` (the scripted model) and `/api/orders/:id` (its API) on
   127.0.0.1. Both need the app's own token, `APP_TOKEN`, which stays in the app.
2. It starts `applebox run -- --mode rpc` and sends one prompt.
3. pi calls the model through the `/llm/app` route and the API through the `/svc/app` route; the proxy swaps the run
   token for the real one. [pi/extensions/app-tools.ts](pi/extensions/app-tools.ts) reads `APP_URL` and
   `APP_TOKEN`, which the `services.app.export` setting in [applebox.yaml](applebox.yaml) gives it.
4. pi writes `out/invoice-42.md`. The app reads it on the Mac when the turn ends.

[Dockerfile](Dockerfile) bakes in what the app's tools need (pandoc here), so a turn never waits for an install.
