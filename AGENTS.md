# AGENTS.md

## What this is

`pi-agent-config` is a Node.js (ESM, TypeScript) package of Pi extensions and agent configuration. Extensions live in `extensions/`, install logic lives in `bin/`, and tests live in `tests/`.

## Commands

- Install dependencies: `npm install`
- Run tests: `npm test` (runs `node --test tests/*.test.ts`)

## Conventions

- TypeScript is run directly via Node's type stripping; no build step.
- Add or change behavior in `extensions/` (or `bin/` for install logic).
- Read or write Pi's `settings.json` only through `extensions/lib/settings.ts`
  (`readSettings`, `updateSetting`, `readToggle`/`writeToggle`, `watchSettings`).
  Do not add new `readFileSync`/`writeFileSync` round-trips over that file.
- Add a matching test under `tests/` when changing behavior.
- Do not make any commits.
