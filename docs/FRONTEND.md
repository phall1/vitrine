# Swapping the front end (vanilla TS or Rune/WASM)

The default front end is the Blood app in `packages/blood`, compiled to `app/app.wasm`.
`packages/web/src/app/main.ts` is the browser syscall table, not the application.
Vitrine's server has no build-time coupling to `packages/web`. At build time
`packages/server/scripts/gen.ts` embeds one static file tree into `src/generated/web.ts`; at runtime
`packages/server/src/ui.ts` serves it. Any front end that satisfies the small contract below works,
including a Rune/WASM build.

## Contract

A front-end tree must contain:

- `app/index.html` — the live app shell, served by the server at `/`, `/app`, `/app/*`, `/explore`,
  `/publish`, `/login`, and `/v/<id>` (the last with a 404 status when the artifact is not viewable).
- `index.html` — the static demo landing page, served by `packages/web/worker.ts` at `vitrine.phall.io`
  `/`; it is not embedded or served by a live server.

Every other non-demo file under the tree is embedded and served on the app origin by the live server:

- `/app/<file>` and any other existing path (e.g. `/app/run_bg.wasm`, `/favicon.svg`, `/llms.txt`) is
  served as a static asset with a content type derived from its extension
  (`packages/web/contract.ts`), for `GET` and `HEAD`.
- `index.html`, `landing.*` and `demo/**` are static-demo-only: the static demo worker serves them
  (`demo/**` under `/demo/a/…` with the sandbox CSP and `Access-Control-Allow-Origin: *`), and `gen.ts`
  leaves them out of the live server bundle. The live server returns 404 for them.
- The shell is served with `Cache-Control: no-store` and the shell CSP
  (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; …`); other paths 404 and the app renders
  its own not-found view from the API.

The front end talks to the server only over `/api/v1` (bearing `Authorization: Bearer vt_…` when
signed in) plus `GET /api/v1/artifacts/:id/viewer` for the viewer frame. It can detect demo mode the same
way `packages/web` does: when `/api/v1/health` does not return `{ok:true}`, run in-browser against
localStorage. Cookies are not exposed to JS; browser sessions are the `vitrine_session` HttpOnly cookie
and sign-in is `POST /login` / `POST /logout` with same-origin form posts.

## Binary assets and WASM

`gen.ts` embeds text assets (`.html`, `.js`, `.css`, `.svg`, `.json`, `.txt`, `.map`) as UTF-8 strings
and everything else (`.wasm`, images, fonts, unknown types) as base64 with `encoding: "base64"`;
`decodeAssetBody` in `ui.ts` turns them back into bytes when serving. The shell CSP includes
`'wasm-unsafe-eval'` so `WebAssembly.instantiate` works; `connect-src 'self'` covers same-origin fetches
of `.wasm` and other assets (and `blob:` is allowed for framing).

## Using a prebuilt front end

```sh
# build your tree (e.g. Rune/WASM) into ./my-frontend with index.html + app/index.html
bun run --cwd packages/web verify ./my-frontend     # validate the contract
VITRINE_WEB_DIST=/abs/path/to/my-frontend bun run --cwd packages/server gen
# then deploy as usual: bun run infra:local / infra:cloudflare / deploy:portable, or `bun run dev` in packages/server
```

`VITRINE_WEB_DIST` only affects embedding; the default `bun run --cwd packages/server gen` rebuilds
`packages/web/dist` and restores the vanilla front end. Run `bun run --cwd packages/web verify` (or
`verify <dir>`) in CI for any custom tree.

The default front end (`packages/web`) remains the reference implementation: the live app shell at `/`
and `/app`, viewer, publish, login, plus the static-demo landing and read-only browser-local demo backend
for the $0 static deploy (`packages/web/worker.ts`; the `DEMO_PUBLISH` flag in `wrangler.jsonc` defaults
to `false`, and any enabled demo writes stay in that browser's localStorage).
