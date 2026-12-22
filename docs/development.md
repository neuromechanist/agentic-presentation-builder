# Development

## Project structure

```text
src/
  editor/       companion deck editor drawer, CSS, and state store
  export/       PDF, native PPTX, standalone HTML, video, and .apb exporters
  parser/       JSON normalization
  renderer/     HTML generation
  validator/    schema validation and advisory warnings
  utils/        markdown, theme, overview grid, archive, chrome/ffmpeg, and CLI helpers
  app.js        browser runtime, audit, and delivery modes
  index.js      Node-facing entry point
examples/       sample decks and assets
schema/         JSON schema contract
scripts/        validate / present / export / pack / shoot entry points (each exports main())
bin/            apb.js, the bunx/npx CLI dispatcher over scripts/
docs/           MkDocs Material site
```

## CLI entry point

`bin/apb.js` is the `apb` command declared in `package.json`'s `bin` field. It dispatches
`validate` / `present` / `export` / `pack` / `shoot` to the `main()` exported from the matching
`scripts/*.js`, so the `bunx`/`npx` path and the `npm run` scripts share one implementation. `vite`
is a runtime dependency (not a devDependency) because `present` needs it after a production-only
`bunx` install. When adding a subcommand, export its `main(argv)` from a script and register it in
the `bin/apb.js` dispatch table.

## Core commands

```bash
npm install
npm run dev
npm run build
npm run lint
npm test
npm run validate -- examples/hello-world.json --json
npm run validate:examples
npm run pack:deck -- examples/image-demo.json --output dist/image-demo.apb
npm run shoot -- examples/hello-world.json --out ./qc
npm run docs:serve
npm run docs:build
```

`npm run lint` runs ESLint 9 across `src/` using the flat config in `eslint.config.js`.

## CI

Current GitHub Actions cover:

- ESLint (`npm run lint`), unit tests (`npm test`), example validation (`npm run validate:examples`), and production build (`npm run build`)
- typo checking
- docs site build with MkDocs Material (`--strict`)

## Documentation maintenance

When behavior changes, update the docs in the same pull request if it affects:

- JSON schema or authoring rules
- validation codes or suggestions
- agent-facing browser globals
- presentation, presenter, or audience behavior
- keyboard shortcuts or settings UI
