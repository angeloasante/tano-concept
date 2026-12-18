# Frontend

Next.js, React and TypeScript, using the App Router with no `src` folder.

It has a status page and a creator dashboard at `/creators`, with each creator's stage, tier, what the agent will do next and why, and ambassador approvals. The wider operator console is not built yet. The pages have no login of their own, so run them locally or behind one.

## Public demo

The home page and `/demo/*` are the public demo: Brand, Creator and Admin views. They call the backend's `/demo` routes, which need no key and only reach demo data. It's deployed on Railway as `tano-frontend`, with `BACKEND_URL` set and no `API_KEY`, so the operator pages at `/creators` stay closed there. `NEXT_PUBLIC_WEBMAIL_URL`, set at build time, adds a button that opens the test mailbox.

## Run it

Requires Node 24 or later.

```sh
npm install
npm run dev    # http://localhost:3000
```

It expects the backend at `http://127.0.0.1:4000`. To change that, copy `.env.example` to `.env.local` and set `BACKEND_URL`. Set `API_KEY` to the backend's key for the creator pages. Only server components read it, so it never reaches the browser.

## Checks

```sh
npm run lint
npm run build
```

This project uses Next.js 16, which has breaking changes from earlier versions. Check the guides in `node_modules/next/dist/docs/` before changing how data is fetched or cached.
