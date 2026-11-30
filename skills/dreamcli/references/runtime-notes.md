# Runtime Notes

After `dreamcli create mycli`, enter the generated project and install its dependencies:

```sh
cd mycli
npm install
npm start -- hello Jalapeño
npm test
npm run typecheck
```

With Bun, use `bun install`, `bun src/cli.ts hello Jalapeño`, and `bun run test` in that directory. Build the executable with `bun run build`.

## Files added with `--out`

For `dreamcli create mycli --out tools`, run `bun tools/mycli.ts --help`.
Run `bun test tools/mycli.test.ts` for `bun:test`, or `bunx --bun vitest run tools/mycli.test.ts` for Vitest.
With `--json`, the result contains absolute paths in `entry` and `test`; `--no-test` omits the latter.
The examples below use `--out .`.

The scaffolder auto-detects test style:

- Bun project + no detected Vitest usage: generate `bun:test` template.
- Otherwise: generate Vitest template.
- Package manager detection checks lockfiles (including `pnpm-*.yaml/.yml`) and manifest `packageManager` entries in `package.json`, `package.json5`, and `package.yaml/.yml`.

## npm/Node alternative

- Run CLI entrypoint in an ESM package (`"type": "module"`): `node mycli.ts --help`
- Run tests: `npx vitest run mycli.test.ts`

## Deno alternative

- Run CLI entrypoint: `deno run -A mycli.ts --help`
- Run tests: use Bun/Node test tooling unless the project already has Deno test wiring.

## Prompt behavior

DreamCLI skips prompts in non-interactive contexts (CI/piped input). When tests depend on prompts, inject answers with `runCommand(..., { answers: [...] })`.
