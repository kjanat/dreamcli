# Flags

Flags are the richest primitive in `dreamcli`.
Each flag declaration configures parsing, type inference, resolution, help text, and shell completions.

## Register flags together

Use `.flags(record)` to add several flags while preserving their names and value types:

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

const connectionFlags = {
  host: flag.string().default('localhost'),
  port: flag.number().default(3000),
};

command('serve')
  .flags(connectionFlags)
  .flag('verbose', flag.boolean())
  .action(({ flags, out }) => {
    out.log(`${flags.host}:${flags.port}`);
  });
```

The record follows the same name, alias, and stdin checks as individual `.flag()` calls.
Duplicate names are rejected at compile time when the record's keys are known, and at runtime for all records.
Register the action after adding flags.

Generated records compose with named flags in either order.
For records with unknown keys, arbitrary flag lookups use a union of the registered value types.
Named flags keep their individual types.

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

const generatedFlags = Object.fromEntries(
  ['timeout', 'retries'].map((name) => [
    name,
    flag.number(),
  ]),
);

command('serve')
  .flag('server', flag.string().default('localhost'))
  .flags(generatedFlags)
  .flag('verbose', flag.boolean())
  .action(({ flags, out }) => {
    out.log(flags.server);
  });
```

## Six Axes

A flag declaration decides six separate things. They compose freely, and every
section on this page belongs to exactly one of them:

| Axis                        | What it decides                                          | Declared with                                                                 |
| --------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [Value](#flag-types)        | what one value is and what type it resolves to           | `flag.string()`, `flag.number()`, `flag.url()`, `flag.custom()`, and the rest |
| [Cardinality](#cardinality) | how many values the flag carries and how they combine    | `flag.array()`, `flag.keyValue()`, `flag.count()`, `.split()`, `.unique()`    |
| [Sources](#sources)         | where a value may come from and which one wins           | `.stdin()`, `.env()`, `.config()`, `.prompt()`, `.default()`, `.required()`   |
| [Syntax](#syntax)           | how the flag is spelled and repeated on the command line | the name, `.alias()`, `.negatable()`, `.duplicates()`, `.propagate()`         |
| [Validation](#validation)   | what a resolved value has to satisfy                     | constraints, `.standard()`, `flag.path()` filesystem checks                   |
| [Diagnostics](#diagnostics) | whether diagnostics and help may display the value       | `.sensitive()`                                                                |

The factory methods are facades over that decomposition, and they stay the way
you write a CLI. The table is here to say which question each one answers.

Four of the six axes are identical on the [argument](/guide/arguments) surface.
Value and validation are the same set of kinds, options, parsers, and error
codes. Sources are the same six stages in the same order. Diagnostics use the
same sensitivity rule. Cardinality differs in how the command line spells a
collection, and syntax is the axis that is genuinely flag-only, which is what
[the arg factory does not have](/guide/arguments#flag-only-surface) enumerates.

Every axis at once:

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag
  // value
  .string()
  // validation
  .nonEmpty()
  // cardinality is `one` here, which every scalar kind declares
  // sources
  .stdin()
  .env('DEPLOY_REGION')
  .config('deploy.region')
  .prompt({ kind: 'input', message: 'Region?' })
  .default('us')
  // diagnostics
  .sensitive()
  // syntax
  .alias('r')
  .describe('Target region')
  .deprecated('Use --target instead')
  .propagate();
```

## Value {#flag-types}

Ten kinds describe what one value is. Each one is a codec plus a resolved type,
and each has an `arg` counterpart taking the same options and producing the same
value.

### String

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const stringFlag = flag.string();

declare const flagTypes: {
  string: InferFlag<typeof stringFlag>;
};
// ---cut---
flagTypes.string;
//          ^?
```

`flag.string()` also accepts [string constraints](#string-constraints).

### Number

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const numberFlag = flag.number();

declare const flagTypes: {
  number: InferFlag<typeof numberFlag>;
};
// ---cut---
flagTypes.number;
//         ^?
```

`flag.number()` also accepts [numeric constraints](#numeric-constraints).

### Boolean

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const booleanFlag = flag.boolean();

declare const flagTypes: {
  boolean: InferFlag<typeof booleanFlag>;
};
// ---cut---
flagTypes.boolean;
//         ^?
```

### Enum

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const enumFlag = flag.enum(['us', 'eu', 'ap']);

declare const flagTypes: {
  enum: InferFlag<typeof enumFlag>;
};
// ---cut---
flagTypes.enum;
//         ^?
```

### Custom

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const customFlag = flag.custom((v) => new URL(String(v)));

declare const flagTypes: {
  custom: InferFlag<typeof customFlag>;
};
// ---cut---
flagTypes.custom;
//         ^?
```

`flag.custom()` takes a parse function or a Standard Schema validator. See
[Custom parsing](#custom-parsing).

### URL

Parses into a `URL`; invalid URLs are rejected with the flag named in the
error. Optionally restrict protocols:

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const urlFlag = flag.url({ protocols: ['https'] });

declare const flagTypes: {
  url: InferFlag<typeof urlFlag>;
};
// ---cut---
flagTypes.url;
//        ^?
```

### Path

The value stays a `string` (help shows `<path>`), with optional filesystem
checks that run **after resolution**. See
[Filesystem checks](#filesystem-checks).

```ts
flag.path(); // any string
flag.path({ mustExist: true }); // rejects missing paths
flag.path({ type: 'directory' }); // must exist and be a directory
flag.path({ type: 'directory', mustExist: false }); // missing passes; existing must be a directory
flag.path({ type: 'directory', create: true }); // created recursively when missing
```

`flag.path()` resolves as a `string`, so a value read from stdin keeps the
buffer byte for byte, trailing line terminator included. `echo ./docs | mycli`
reaches a `mustExist` check as `'./docs\n'` and fails. `.stdin({ trim: true })`
drops that terminator, and `printf './docs'` works too.

### Date

Accepts strict ISO-8601 (`2026-07-10`, `2026-07-10T14:30:00Z`) and parses into
a `Date`. Lenient `Date.parse` inputs (`'0'`, `'March 5'`) and
calendar-invalid dates (`2026-02-31`) are rejected. Offset-less datetimes
(`2026-07-10T14:30`) are treated as **UTC**, not local time, so `min` / `max`
acceptance never depends on the machine's timezone. Optional inclusive
`min` / `max` bounds:

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const dateFlag = flag.date({ min: new Date('2020-01-01') });

declare const flagTypes: {
  date: InferFlag<typeof dateFlag>;
};
// ---cut---
flagTypes.date;
//         ^?
```

### Duration

Accepts `'30s'`, `'5m'`, `'1.5h'`, `'250ms'`, `'2d'`, compounds like
`'1h30m'`, or a bare millisecond count, and resolves to **milliseconds**:

```ts
flag.duration().default(30_000);
// --timeout 45s   → 45000
// --timeout 1h30m → 5400000
```

### Bytes

Accepts `'512mb'`, `'1.5gb'`, `'64kb'`, `'100b'` or a bare byte count, and
resolves to **bytes**. Units are binary (`1kb` = 1024) and case-insensitive:

```ts
flag.bytes().default(10 * 1024 ** 2);
// --max-size 512kb → 524288
```

::: tip Positional equivalents
`arg.string()`, `arg.number()`, `arg.boolean()`, `arg.enum()`, `arg.custom()`,
`arg.url()`, `arg.path()`, `arg.date()`, `arg.duration()`, and `arg.bytes()`
take the same options and produce the same values. See
[Purpose-built argument kinds](/guide/arguments#purpose-built-argument-kinds).
:::

## Cardinality

How many values a flag carries is decided separately from what each value
means. Four forms exist, and every source fills whichever one the flag declares:

| Form    | Declared by       | Unset resolves to |
| ------- | ----------------- | ----------------- |
| one     | every value kind  | `undefined`       |
| list    | `flag.array()`    | `[]`              |
| entries | `flag.keyValue()` | `{}`              |
| count   | `flag.count()`    | `0`               |

### Array

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const arrayFlag = flag.array(flag.string());

declare const flagTypes: {
  array: InferFlag<typeof arrayFlag>;
};
// ---cut---
flagTypes.array;
//         ^?
```

Optional array flags resolve to `[]` when no source or default provides a value.
Required array flags fail when no value resolves.

The element builder describes the _value shape only_: kinds and their value
constraints (`flag.number({ int: true, min: 0 })`, `.nonEmpty()`, `.pattern()`,
enum values, custom `parseFn`). Flag-level settings such as `.alias()`,
`.env()`, `.default()`, `.prompt()`, and `.describe()` belong on the array
itself and are a **compile error** in element position, since an element schema
would silently ignore them:

```ts
flag
  .array(flag.number({ min: 1 }))
  .env('PORTS')
  .describe('Ports'); // ✓
// flag.array(flag.number().env('PORTS'))  ✗ compile error: env the array, not the element
```

`flag.string()`, `flag.number()`, `flag.boolean()`, `flag.enum()`,
`flag.custom()`, `flag.path()`, `flag.url()`, `flag.date()`, `flag.duration()`,
and `flag.bytes()` are element-eligible. `flag.count()`, `flag.keyValue()`, and
a nested `flag.array()` are rejected in element position, also at compile time.

### Count

Resolves to how many times the flag appears, the classic verbosity pattern.
`-vvv`, `-v -v -v`, and `--verbose --verbose --verbose` all yield `3`; absent
yields `0`. An explicit value (`--verbose=2`, env, config) sets the count
directly. Count flags take no value token and are not promptable:

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const countFlag = flag.count().alias('v');

declare const flagTypes: {
  count: InferFlag<typeof countFlag>;
};
// ---cut---
flagTypes.count;
//         ^?
```

### Key-Value

Repeated `KEY=VALUE` occurrences merge into a `Record<string, string>`
(docker/kubectl `--env` style):

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const kvFlag = flag.keyValue().alias('e');

declare const flagTypes: {
  env: InferFlag<typeof kvFlag>;
};
// ---cut---
flagTypes.env;
//         ^?
```

Env values carry comma-delimited pairs (`A=1,B=2`) by default, which means an
env-sourced value cannot itself contain a comma. Change the env policy with
`.split({ env: ';' })` or `.split({ env: 'json' })`, or use a config file, whose
plain object is read natively. See [Collections](#collections) for the full
per-source table, the duplicate-key policies, and reading entries from stdin.

Array and key-value flags are the optional flag kinds that still resolve to a
value when unset: arrays fall back to `[]`, key-value flags to `{}`.

`arg.keyValue()` is the positional counterpart, and it takes the same kind of
element builder. See
[Key-value arguments](/guide/arguments#key-value-arguments).

### Collections {#collections}

`flag.array()` and `flag.keyValue()` are the two collection kinds. Both fill
from every source the flag declares under one set of rules. `flag.count()` sits
on the same axis, carrying an occurrence count rather than values.

The sections below apply to `flag.array()` and `flag.keyValue()` alike.

#### How each source spells a collection

Each source decodes the text it carries under its own policy. `.split()` sets
all three at once, and `.separator()` sets the CLI one on its own:

```ts
flag.array(flag.string()).split({
  cli: ',',
  env: { format: 'json' },
  stdin: 'lines',
});
// --tag a,b            →  ['a', 'b']
// TAGS='["a","b"]'     →  ['a', 'b']
// printf 'a\nb\n' | …  →  ['a', 'b']
```

| Source | Accepts                                       | Default                      |
| ------ | --------------------------------------------- | ---------------------------- |
| cli    | a delimiter, `'whole'`                        | `'whole'`, or `.separator()` |
| env    | a delimiter, `'whole'`, `'json'`              | `','`                        |
| stdin  | a delimiter, `'whole'`, `'lines'`, `'json'`   | `'lines'`                    |
| config | a native array or object; a string uses `env` | native                       |

The strings `'whole'`, `'lines'`, and `'json'` name their format. Every other
string is the delimiter to split on, so `.split({ env: ';' })` splits env values
on a semicolon. `{ format: 'json' }` and the bare `'json'` mean the same thing.
A format a source does not accept throws `INVALID_SCHEMA` where the flag is
declared, so `.split({ cli: 'json' })` is rejected at build time.

Each `.split()` call sets only the sources it names, so
`.split({ env: ';' }).split({ stdin: 'json' })` keeps both.

JSON is never guessed. An env value parses as JSON only when the binding says
so, which is why `TAGS='["a","b"]'` under the default comma policy resolves to
the two literal segments `['["a"', '"b"]']`.

#### Per-occurrence splitting on the command line

By default each occurrence of a collection flag contributes exactly one element
(`--tag a --tag b`). With a CLI delimiter, each occurrence is also split, so
comma-separated input works alongside repetition. Each element is coerced on its
own, so a failure names the offending element rather than the whole token:

```ts
flag
  .array(flag.enum(['us', 'eu', 'ap']))
  .separator(',')
  .unique();
// --region us,eu --region eu  →  ['us', 'eu']
// --region us,mars            →  Invalid value 'mars' for flag --region. Allowed: us, eu, ap
```

`.separator(',')` and `.split({ cli: ',' })` write the same field, so pick
either. `.unique()` deduplicates the final resolved array in first-seen order
with `Set` semantics, whichever source produced the values. It is available on
`flag.array()` only.

::: warning A CLI separator is no longer inherited
Through 3.x, `.separator('|')` also decided how an env or config string
decoded. Each source now carries its own policy. Write
`.split({ cli: '|', env: '|' })` where the old coupling was intended.
:::

#### Reading a collection from stdin

`.stdin()` is available on both collection kinds. A `-` occurrence stands for
the whole stdin source at the position it holds, and what the buffer decodes to
under the stdin policy is spliced in there:

```ts
flag.array(flag.string()).stdin();
```

```bash
$ printf 'a\nb\n' | mycli send --tag before --tag - --tag after
# flags.tag === ['before', 'a', 'b', 'after']

$ printf 'a\nb\n' | mycli send --tag - --tag z
# flags.tag === ['a', 'b', 'z']

$ mycli send --tag -
# nothing piped: the flag produces no CLI value and env, config, prompt,
# and the default stay reachable, so an undeclared source leaves []

$ mycli send --tag a --tag -
# nothing piped beside a typed occurrence:
# No piped stdin for the '-' occurrence of flag --tag
```

A `-` the user typed beside other occurrences fails when nothing was piped,
rather than shortening the collection behind their back. The code is
`MISSING_STDIN`. Occurrences of nothing but `-` are the whole value, so they
fall through to the later sources the way an absent flag does.

A flag that declares no stdin binding treats `-` as an ordinary element, and the
stream is never read:

```bash
$ printf 'piped' | mycli send --tag - --tag x   # flag.array(flag.string())
# flags.tag === ['-', 'x']
```

An explicit `-` and the implicit fallback decode identically. A spliced read is
CLI-sourced, so it still outranks env, config, prompt, and the default. Two `-`
occurrences splice the buffer twice, since the whole buffer is what each one
stands for: `--tag - --tag -` over `'a\n'` resolves to `['a', 'a']`.

A binding where `-` selects stdin never receives that token as a literal value,
on either surface. The token names the source before anything reads it as text.
A binding with `{ when: 'missing' }` remains stdin-enabled but leaves `-`
literal.

Broadcast consumers each decode the one shared buffer under their own binding,
so a line-split array flag and a JSON key-value flag can read the same pipe:

```ts
command('run')
  .flag(
    'tag',
    flag
      .array(flag.string())
      .stdin({ consume: 'broadcast' }),
  )
  .flag(
    'vars',
    flag
      .keyValue()
      .split({ stdin: 'json' })
      .stdin({ consume: 'broadcast' }),
  );
// echo '{"A":"1"}' | mycli run
//   →  flags.tag === ['{"A":"1"}'], flags.vars === { A: '1' }
```

#### Key-value entries

`flag.keyValue()` merges `KEY=VALUE` occurrences into a record, splitting each
at the **first** `=`, so `--env A=b=c` yields `{ A: 'b=c' }`. Optional key-value
flags resolve to `{}` when no source or default provides a value; required flags
fail when no value resolves. An element builder gives each entry value its own
codec and checks:

```ts
flag.keyValue(flag.path({ mustExist: true }));
// --v src=/etc/hosts  →  every entry value is checked on disk
```

`.duplicateKeys()` decides what a repeated key means, on every source rather
than only across repeated CLI occurrences:

| Policy    | Meaning                                   |
| --------- | ----------------------------------------- |
| `'last'`  | the later occurrence wins (the default)   |
| `'first'` | the earlier occurrence wins               |
| `'error'` | a repeat fails with `CONSTRAINT_VIOLATED` |

```ts
command('deploy').flag(
  'v',
  flag
    .keyValue()
    .duplicateKeys('first')
    .alias('e')
    .env('VARS'),
);
// -e A=1 -e A=2      →  { A: '1' }
// VARS='A=1,A=2'     →  { A: '1' }
```

Under `'error'`, the message names the source that carried the repeat and quotes
the key unless the input is sensitive: `Duplicate key 'A' from env VARS for
flag --v` for the environment and `Duplicate key 'A' for flag --v` for
occurrences the user typed. A key spliced in from a pipe reads `from stdin`.
`flag.keyValue().sensitive()` reports `Duplicate key '<redacted>'` from every
source instead.
JSON decoding does not preserve repeated object member names, so
`.duplicateKeys()` cannot reliably detect them for `.split({ env: 'json' })`.

## Sources

Every flag resolves through the same ordered chain. Each step past the command
line is opt-in, and the first source that provides a value wins:

```mermaid
flowchart LR
    A[CLI argv] --> S[Piped stdin]
    S --> B[Environment variable]
    B --> C[Config file]
    C --> D[Interactive prompt]
    D --> E[Default value]
```

Required flags that don't resolve produce a structured error before the action
handler runs.
Positional arguments walk the same order; see [Arguments](/guide/arguments).

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag
  .enum(['us', 'eu', 'ap'])
  .stdin()
  .env('DEPLOY_REGION')
  .config('deploy.region')
  .prompt({ kind: 'select', message: 'Which region?' })
  .default('us');
```

Resolution order:

1. `--region eu` on the command line
2. Piped stdin, for a flag that declares `.stdin()`
3. `DEPLOY_REGION=eu` in environment
4. `deploy.region: "eu"` in config file
5. Interactive select prompt (TTY only)
6. Default value `"us"`

By default, a variable set to an empty string supplies a value. With
`.env('DEPLOY_REGION', { empty: 'missing' })`, `DEPLOY_REGION=''` skips the env
stage and resolution continues through config, prompt, and default. The check
runs before trimming, splitting, or decoding.

### Indexed environment families {#indexed-env}

Some tools spread one value across a numbered family of variables. Git's config
environment is the canonical case:

```text
GIT_CONFIG_COUNT=2
GIT_CONFIG_KEY_0=user.name    GIT_CONFIG_VALUE_0=Kaj
GIT_CONFIG_KEY_1=user.email   GIT_CONFIG_VALUE_1=kaj@example.com
```

Pass `.env()` an indexed binding instead of a name to read such a family as one
env source. `count` names the variable holding the number of entries, and
`{index}` in each template expands to the zero-based index. A `value` family
reads one variable per entry:

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag
  .array(flag.string())
  .env({ count: 'SERVER_COUNT', value: 'SERVER_{index}' });
// SERVER_COUNT=2 SERVER_0=a.example SERVER_1=b.example → ['a.example', 'b.example']
```

A `fields` family reads one variable per record field, so fields with the same
index stay together:

```ts twoslash
import { flag } from '@kjanat/dreamcli';

interface ConfigEntry {
  readonly key: string;
  readonly value: string;
}

flag
  .custom((raw: unknown) => raw as readonly ConfigEntry[])
  .env({
    count: 'GIT_CONFIG_COUNT',
    fields: {
      key: 'GIT_CONFIG_KEY_{index}',
      value: 'GIT_CONFIG_VALUE_{index}',
    },
  });
// → [{ key: 'user.name', value: 'Kaj' }, { key: 'user.email', value: 'kaj@example.com' }]
```

The family is still one stage in the chain, and the count variable decides it:

- An unset count means the env stage supplied nothing, so config, the prompt,
  and the default stay reachable. With `{ empty: 'missing' }` as the second
  argument to `.env()`, an empty count also skips the env stage.
- A set count claims the flag. `COUNT=0` resolves an explicit empty list, which
  wins over a non-empty config value or default.
- The count must be a canonical non-negative integer: no sign, no leading zero,
  no blanks, at most 10000. Anything else is a `TYPE_MISMATCH` or
  `CONSTRAINT_VIOLATED` error, never a fall-through.
- Every declared entry needs every member. A missing one is an error naming the
  concrete variable, such as `GIT_CONFIG_VALUE_1`. An empty string counts as
  set and reaches the flag's own validation.

Give the count and each field their own variable names. DreamCLI rejects the
binding if two entries or fields would use the same name, or if one would use
the count variable’s name. For example, use `SERVER_COUNT` for the count and
`SERVER_{index}` for the values. Don’t use `SERVER_0` for the count: that’s
where the first value goes.

The env stage only reads strings and string records. The flag's schema decides
what they mean, so each kind takes the family its shape can hold:

| Flag                           | `value` family                  | `fields` family                 |
| ------------------------------ | ------------------------------- | ------------------------------- |
| `flag.array(element)`          | each entry decoded by `element` | needs a custom `element`        |
| `flag.custom(parseFnOrSchema)` | receives the whole string list  | receives the whole record list  |
| any other kind                 | rejected when the flag is built | rejected when the flag is built |

A failure inside one entry names it: a value entry by its variable, a record
entry by its index and every variable it read. Help shows the templates rather
than pretending one variable exists:

```text
--config <value>  [env: GIT_CONFIG_KEY_{index} + GIT_CONFIG_VALUE_{index}, count: GIT_CONFIG_COUNT]
```

The family is not a delimited string. `TAGS=a,b,c` is one variable that
`.split()` decodes; an indexed family states its own cardinality, so each
member keeps its exact text, including commas and empty strings.

### Environment namespaces {#env-namespace}

A CLI can own its environment API under one prefix instead of spelling it on
every input. `.envPrefix()` derives the prefix from the name passed to `cli()`,
and `.envPrefix('ACME_')` sets one explicitly:

```ts twoslash
import { cli, command, flag } from '@kjanat/dreamcli';

cli('foo')
  .envPrefix()
  .command(
    command('deploy')
      .flag('token', flag.string().env('TOKEN')) // reads FOO_TOKEN
      .flag(
        'home',
        flag.string().env('HOME', { absolute: true }),
      ) // reads HOME
      .flag(
        'servers',
        flag
          .array(flag.string())
          .env({ count: 'COUNT', value: 'SERVER_{index}' }),
      ),
    // reads FOO_COUNT, FOO_SERVER_0, FOO_SERVER_1, …
  );
```

Every `.env()` name is relative to the namespace unless declared with
`{ absolute: true }`, which suits variables the CLI does not own: `HOME`, `CI`,
`NO_COLOR`, or a credential another tool exports. Without `.envPrefix()`, every
name is read exactly as written, as before.

The derived prefix turns camelCase word boundaries and each run of characters
outside `[A-Za-z0-9]` into one `_`, uppercases the result, drops leading and
trailing separators, and appends `_`. It is the same rule a name-derived
`.env()` follows, so a CLI and its flags spell words the same way:

| CLI name      | Prefix         |
| ------------- | -------------- |
| `foo`         | `FOO_`         |
| `foo-bar`     | `FOO_BAR_`     |
| `foo.bar`     | `FOO_BAR_`     |
| `fooBar`      | `FOO_BAR_`     |
| `HTTPServer`  | `HTTP_SERVER_` |
| `my cool cli` | `MY_COOL_CLI_` |

An explicit prefix is used verbatim, so `.envPrefix('ACME')` reads `ACMETOKEN`.
Either way the prefix is fixed when declared: a manifest-inferred name or an
inherited invocation name (a symlink, an alias, `npx`) never changes which
variables the CLI reads.

The namespace changes only the concrete name. Precedence, coercion, and
validation are untouched, and help, diagnostics, and `sources` all name the
concrete variable, such as `[env: FOO_TOKEN]` or `{ stage: 'env', envVar:
'FOO_TOKEN' }`. Definition documents keep the logical names and carry the
namespace once, as `envPrefix`.

Call `.env()` without a name to derive the variable from the flag's own name.
CamelCase word boundaries and every run of characters outside `[A-Za-z0-9]`
become `_`, and the result is uppercased, so both spellings spelling parity
accepts derive one variable:

```ts twoslash
import { cli, command, flag } from '@kjanat/dreamcli';

cli('foo')
  .envPrefix()
  .command(
    command('build')
      .flag('api-token', flag.string().env()) // reads FOO_API_TOKEN
      .flag('cacheDir', flag.string().env()) // reads FOO_CACHE_DIR
      .flag('home', flag.string().env({ absolute: true })), // reads HOME
  );
```

A builder does not know its name until it is registered, so the variable is
derived when `.flag()` attaches it; one builder registered under two names
reads two variables. A derived name is relative like a written one, and works
without a namespace too: `.flag('api-token', flag.string().env())` alone reads
`API_TOKEN`.

A command tested on its own has no enclosing CLI, so pass the namespace it runs
under: `runCommand(cmd, argv, { envPrefix: 'FOO_' })`. `readFlags()` takes the
same option.

### Required vs Optional

Presence is the last question the sources axis answers: what happens when the
whole chain produces nothing.

#### Optional

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const optionalFlag = flag.string();

declare const requiredVsOptional: {
  optional: InferFlag<typeof optionalFlag>;
};
// ---cut---
requiredVsOptional.optional;
//                    ^?
```

#### Defaulted

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const defaultedFlag = flag.string().default('hello');

declare const requiredVsOptional: {
  defaulted: InferFlag<typeof defaultedFlag>;
};
// ---cut---
requiredVsOptional.defaulted;
//                    ^?
```

#### Required

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const requiredFlag = flag.string().required();

declare const requiredVsOptional: {
  required: InferFlag<typeof requiredFlag>;
};
// ---cut---
requiredVsOptional.required;
//                    ^?
```

#### Boolean

```ts twoslash
import { flag, type InferFlag } from '@kjanat/dreamcli';

const booleanFlag = flag.boolean();

declare const requiredVsOptional: {
  boolean: InferFlag<typeof booleanFlag>;
};
// ---cut---
requiredVsOptional.boolean;
//                  ^?
```

### STDIN-Backed Flags {#stdin-backed-flags}

`.stdin()` lets a flag read its value from piped stdin. It is available on every
kind but `count`, which counts occurrences rather than reading a value:
`flag.count().stdin()` does not compile, and both the builder and the equivalent
definition object throw `INVALID_SCHEMA`. A scalar takes the whole buffer; a
collection decodes it into elements, one per line by default, and splices them
where a `-` occurrence sits, which [Collections](#collections) covers in full.

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('send')
  .flag(
    'body',
    flag.string().stdin().describe('Message body'),
  )
  .action(({ flags }) => {
    flags.body;
    //     ^?
  });
```

```bash
echo hi | mycli send      # body = 'hi\n'
mycli send --body -       # body reads stdin
mycli send --body hello   # body = 'hello'
```

The stdin stage sits ahead of env, so a flag set in the environment still reads a
pipe and the pipe wins. Passing the sentinel `-` selects stdin too, but keeps CLI
precedence: the bytes come from the pipe and every later stage stays out of the
way. When nothing was piped, both forms fall through to env, config, prompt, and
the default. A scalar `-` is the whole value, so dropping it loses nothing. That
is where a scalar and a collection part: `--tag a --tag -` with nothing piped
fails because dropping the occurrence would shorten the list.

The whole buffer becomes the value. Codecs that preserve text terminators keep
it byte for byte, so `echo hi | mycli` gives a string flag `'hi\n'` and a path
keeps the terminator too. Decoding codecs remove one framing terminator first,
so `echo true` reaches `flag.boolean()` as `true`.

`{ trim: true }` drops that terminator for a string flag too, so
`echo ./dist | mycli clean --path -` reaches a `mustExist` check as `'./dist'`.
It applies to a single value; a collection's terminators separate its elements
and `.split({ stdin })` decides them.

#### Inputs without a command-line form

Use `.stdin({ argv: false })` when a value should never be accepted on argv:

```ts
const set = command('set')
  .flag(
    'value',
    flag
      .string()
      .stdin({ argv: false, trim: true })
      .sensitive()
      .required(),
  )
  .action(({ flags }) => saveSecret(flags.value));
```

`value` still reaches the action, but `--value`, its aliases, and its case variants
are unknown flags. Help and shell completion omit them. Tests can supply the value
through `stdinData`. Declared environment, config, prompt, and default sources still
work when no data is piped. `argv: false` cannot be combined with `when: 'dash'`.

#### Choosing when stdin is read

`.stdin()` takes `{ when, consume, trim, argv }`:

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag.string().stdin(); // '-' or an absent flag reads stdin
flag.string().stdin({ when: 'dash' }); // only an explicit '-'
flag.string().stdin({ when: 'missing' }); // only an absent flag; '-' stays literal
flag.string().stdin({ consume: 'broadcast' }); // shares the buffer with other inputs
flag.string().stdin({ trim: true }); // drops one trailing terminator
```

Stdin is read at most once per invocation, and only when one of these bindings
would actually fire. If the user does not provide `-`, a `when: 'dash'` flag
does not read the stream.

Help names the binding beside the flag's other sources: `[stdin]` for the
default, `[stdin: '-']` for `{ when: 'dash' }`, and `[stdin: when omitted]` for
`{ when: 'missing' }`. See [Source annotations](/guide/help#source-annotations).

#### Worked Transcripts

Take one flag that reads stdin and an env var:

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('send')
  .flag(
    'body',
    flag.string().stdin().env('BODY').default('fallback'),
  )
  .action(({ flags }) => {
    flags.body;
    //     ^?
  });
```

The explicit `-` form is CLI-sourced, so it outranks the env var:

```bash
$ echo 'piped text' | BODY=env-value mycli send --body -
# flags.body === 'piped text\n'
```

Omitting the flag takes the stdin fallback stage, which still sits ahead of env:

```bash
$ echo 'piped text' | BODY=env-value mycli send
# flags.body === 'piped text\n'
```

With nothing piped, both forms fall through to env, then to the default:

```bash
$ BODY=env-value mycli send --body -
# flags.body === 'env-value'

$ mycli send
# flags.body === 'fallback'
```

Under `{ when: 'missing' }` a typed `-` is the literal string, not a selector:

```ts
flag
  .string()
  .stdin({ when: 'missing' })
  .default('fallback');
```

```bash
$ echo 'piped text' | mycli send --body -
# flags.body === '-'
```

Under `{ when: 'dash' }` an omitted flag leaves the pipe unread, so env wins:

```ts
flag
  .string()
  .stdin({ when: 'dash' })
  .env('BODY')
  .default('fallback');
```

```bash
$ echo 'piped text' | BODY=env-value mycli send
# flags.body === 'env-value'
```

A required stdin-backed flag with nothing to read names the routes its binding
actually offers:

```
# flag.string().stdin().required()
Missing required flag --body
Suggestion: Provide --body <value> or pipe a value to stdin or pass --body -

# flag.string().stdin({ when: 'dash' }).required()
Suggestion: Provide --body <value> or pass --body - to read stdin

# flag.string().stdin({ when: 'missing' }).required()
Suggestion: Provide --body <value> or pipe a value to stdin
```

#### `.stdin()` Constraints {#stdin-constraints}

One command has one exclusive stdin consumer. Declaring a second stdin input of
any kind, flag or argument, throws `DUPLICATE_STDIN_INPUT` at build time:

```ts
command('convert')
  .flag('body', flag.string().stdin())
  .arg('input', arg.string().stdin());
```

```
Only one input may consume stdin exclusively; --body already consumes stdin
Suggestion: Keep .stdin() on a single input per command, or declare every stdin input with { consume: 'broadcast' }
```

The message names the input declared first, and `details` carries the offending
input under `flag` or `arg` and the existing one under `existingFlag` or
`existingArg`. Pass `{ consume: 'broadcast' }` on every stdin input to share one
buffer among them:

```ts
command('convert')
  .flag(
    'body',
    flag.string().stdin({ consume: 'broadcast' }),
  )
  .arg(
    'input',
    arg.string().stdin({ consume: 'broadcast' }),
  );
// echo shared | mycli convert → flags.body === 'shared\n', args.input === 'shared\n'
```

`flag.count()` is the one kind that cannot read stdin, since it counts
occurrences rather than reading a value. The builder method is refused by the
compiler, and both it and the definition object throw the same error:

```ts
createFlagSchema('count', { stdin: {} });
```

```
Flag schema field 'stdin' is not available on kind 'count'
Suggestion: Drop 'stdin' or declare the flag as one of: string, number, boolean, enum, custom, array, keyValue
```

### Which source won

A handler receives `sources` beside `flags` and `args`, keyed by the same names,
holding the record the winning stage produced:

```ts twoslash
import {
  command,
  flag,
  wasExplicit,
} from '@kjanat/dreamcli';

command('build')
  .flag('out', flag.string().env('OUT_DIR').default('dist'))
  .action(({ flags, sources, out }) => {
    if (wasExplicit(sources.flags.out))
      out.info(`overriding with ${flags.out}`);
    const source = sources.flags.out;
    if (source?.stage === 'env' && 'envVar' in source)
      out.info(`from ${source.envVar}`);
  });
```

[Value provenance](/guide/semantics#which-source-won) has the full record table,
the two stdin triggers, and worked examples for explicit-wins merges and
`--explain` style diagnostics.

## Syntax

The syntax axis is what a flag has and a positional argument does not: a name to
spell, alternate spellings, a negated form, a rule for repeats, and inheritance
into subcommands.

### Flag Names

The string you pass to `.flag(name, …)` is the flag's **canonical name**, and it is used in two
places at once:

- on the command line as `--name`;
- as the key on the `flags` object inside your handler.

The name you declare is the name you read; handler keys are never case-converted. Single-word
names are valid identifiers, so dot access works (`flags.region`). Hyphenated names are not valid
identifiers, so read them with bracket access (`flags['node-ipc']`).

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('serve')
  .flag(
    'node-ipc',
    flag.boolean().describe('Use the Node IPC transport'),
  )
  .flag('dry-run', flag.boolean())
  .action(({ flags, out }) => {
    // Hyphenated names are read with bracket access. There is no `flags.nodeIpc`.
    if (flags['node-ipc']) out.log('ipc');
    if (flags['dry-run']) out.log('dry run');
  });
```

Reach for a hyphenated name when you want the conventional CLI spelling (`--node-ipc`,
`--dry-run`); reach for a single-word or camelCase name (`--nodeIpc`) when ergonomic dot access
matters more. Either way users can type both spellings; see
[Spelling parity](#spelling-parity-kebab-camel) below.

### Spelling Parity (kebab ↔ camel) {#spelling-parity-kebab-camel}

On the command line, every flag name and long alias also accepts its kebab↔camel counterpart:
a flag named `dry-run` matches both `--dry-run` and `--dryRun`, and a flag named `dryRun`
matches both spellings too. Negations follow suit: a `.negatable()` flag named `dryRun` accepts
`--no-dryRun`, `--noDryRun`, and `--no-dry-run`. The handler key is always the canonical name;
parity is purely CLI-token sugar, and completions and "did you mean" suggestions advertise only
the declared spelling. Help does too, unless
[`flagSpelling: 'kebab'`](/guide/help#flag-spelling) asks it to show the kebab form of camelCase
keys.

Two escape hatches:

- **Per pair, automatic**: if a command explicitly defines _both_ spellings as separate flags
  (`do-this` and `doThis`), parity is disabled for that pair and each spelling matches only its
  own flag.
- **Globally**: pass `flags: { caseParity: false }` to the `cli()` factory (or to
  `cmd.run()` / `.execute()` options) to accept declared spellings only:

```ts twoslash
import { cli, command, flag } from '@kjanat/dreamcli';

cli('mycli', { flags: { caseParity: false } }).command(
  command('build')
    .flag('dry-run', flag.boolean())
    .action(() => {}),
);
// $ mycli build --dry-run   → ok
// $ mycli build --dryRun    → Unknown flag --dryRun
```

Parity is not case-insensitivity: `--DRY-RUN` never matches.

### Aliases Are CLI Tokens, Not Handler Keys

`.alias()` adds an alternate **spelling on the command line**. It resolves back to the canonical
name; it never becomes a second property on `flags`.

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('serve')
  // Accepts both `--skip-pass` and `--skipPass` on the CLI…
  .flag('skip-pass', flag.boolean().alias('skipPass'))
  .action(({ flags, out }) => {
    // …but the handler has exactly one key: the canonical name.
    if (flags['skip-pass']) out.log('skipping');
  });
```

So typing `--skipPass` still arrives as `flags['skip-pass']`.

### Values starting with a dash

Declare `command('run').flag('token', flag.string().allowHyphenValues())` to let
`--token -v` and `--token --help` pass the literal value to the command. This
also works with short aliases. The flag claims only its next token, so
`--token -v --help` still shows help. A standalone `--` ends option parsing;
use `--token=--` to pass the separator itself.

For a variadic long option, only the first separate value can start with a dash.
For example, `--items --first second --verbose` collects `['--first', 'second']`
and leaves `--verbose` for the parser. With `--items=first --verbose`, the inline
value already fills that first slot.

### Negatable Booleans

`.negatable()` gives a boolean flag a negated spelling that sets it to `false`, the classic
`--sandbox` / `--no-sandbox` pair as **one logical flag**:

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('build')
  .flag(
    'sandbox',
    flag
      .boolean()
      .default(true)
      .negatable()
      .describe('Run the build sandboxed'),
  )
  .action(({ flags, out }) => {
    if (!flags.sandbox) out.warn('sandbox disabled');
  });
// $ mycli build                → sandbox = true  (default)
// $ mycli build --sandbox      → sandbox = true
// $ mycli build --no-sandbox   → sandbox = false
```

Semantics:

- Both spellings are the same flag. Under the default `.duplicates('last')`
  policy, the last CLI occurrence wins across them. `.duplicates('first')` and
  `.duplicates('error')` likewise apply across both spellings.
- The negated spelling is presence-only. `--no-sandbox=true` is an error. Explicit values stay
  on the positive spelling (`--sandbox=false`).
- Help renders the pair as one entry: `--[no-]sandbox`.
- Only CLI tokens are affected; env, config, prompt, and default resolution are unchanged.

Customize the spelling with `alias` (rendered as its own form) or keep it parseable but
unadvertised with `hidden`:

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag.boolean().negatable({ alias: 'plain' }); // --color / --plain
flag.boolean().negatable({ hidden: true }); // --no-… parses, help shows only the positive form
```

The negated spelling participates in schema-time collision validation. Defining `no-sandbox` as
its own flag next to a negatable `sandbox` is an error.

### Duplicate Policy {#duplicate-policy}

By default, repeating a singleton flag on the command line is last-write-wins
(`--region us --region eu` → `'eu'`). For flags that are configuration knobs rather than
mergeable inputs, `.duplicates()` makes repeats explicit:

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('run')
  .flag(
    'spawn',
    flag
      .enum(['session', 'same-dir', 'worktree'])
      .duplicates('error'),
  )
  .flag('capacity', flag.number().duplicates('first'))
  .action(() => {});
// $ mycli run --spawn session --spawn worktree
// #   → Error: Flag --spawn may only be specified once   (code: DUPLICATE_FLAG)
// $ mycli run --capacity 2 --capacity 9   → capacity = 2 (first wins)
```

- `'last'` sets last occurrence wins (default, historic behavior).
- `'first'` sets first occurrence wins; later occurrences still consume their value token, they just
  don't overwrite.
- `'error'` makes a second occurrence throw a `ParseError` with code `DUPLICATE_FLAG` and
  `details: { flag, count, values }`.

Occurrences are counted per **logical flag**. Aliases, negated spellings, and
[parity spellings](#spelling-parity-kebab-camel) all count toward the same flag. Only CLI tokens
count: a flag set both on the CLI and via env/config follows the normal precedence chain and is
never a duplicate. `.duplicates()` is unavailable on `array`, `count`, and `keyValue` flags,
which inherently accumulate.

### Inspecting flag occurrences

Use `parse.flag(name)` in a derive, middleware, action, or post-resolution plugin hook to read the
spellings supplied for a flag. Look it up by the name used in `.flag()`.

```ts twoslash
import { command, flag } from '@kjanat/dreamcli';

command('build')
  .flag('debug', flag.boolean().negatable())
  .action(({ flags, parse, out }) => {
    const debug = parse.flag('debug');
    out.log(
      JSON.stringify([
        flags.debug,
        debug.count,
        debug.occurrences[debug.count - 1]?.spelling,
      ]),
    );
  });
// --no-debug         → [false, 1, "--no-debug"]
// --debug --no-debug → [false, 2, "--no-debug"]
```

Each occurrence records its spelling, its zero-based index in the matched command's argv, and
whether it used the declared negation. Grouped short flags share an index. A flag that consumes
several values contributes one occurrence for that spelling. The history excludes flag values and
includes repeats even when `.duplicates('first')` keeps an earlier value. A flag supplied only by
the environment, config, or a default has `present: false`, a count of zero, and an empty history.

### Propagation

Flags marked with `.propagate()` are inherited by all subcommands:

```ts twoslash
import { cli, command, flag } from '@kjanat/dreamcli';

const nested = command('start')
  .flag('verbose', flag.boolean().alias('v').propagate())
  .action(({ flags, out }) => {
    if (flags.verbose) {
      out.info('Verbose mode enabled');
    }
  });
// ---cut-start---
// ---cut-end---

cli('mycli').command(
  command('deploy')
    .flag('verbose', flag.boolean().alias('v').propagate())
    .command(nested),
);
```

A child command that defines the same flag name masks the ancestor's propagated
flag, and blocks it from reaching deeper descendants. See
[Propagation and masking](/guide/semantics#propagation-and-masking).

For the exact parser rules around repeated flags, short-flag stacking, `--`
separator handling, and `--no-*` spellings, see [CLI Semantics](/guide/semantics).

## Validation

Constraints and Standard Schema validators describe what a resolved value has to
satisfy. Filesystem checks do the same when execution supplies a `stat`
capability; process-free `.execute()` and `runCommand()` calls without one skip
those checks. The rules cover every value source, including defaults.

### String constraints {#string-constraints}

`flag.string()` accepts optional string constraints, either as an options
object or via chained methods (they compose, and a later chained call overrides an
earlier value, including one set in the options object):

```ts
flag.string({ nonEmpty: true, pattern: /^ghp_/ });
flag.string().nonEmpty().pattern(/^ghp_/); // equivalent
flag.string().minLength(3).maxLength(64);
```

| Option      | Meaning                                 | Default |
| ----------- | --------------------------------------- | ------- |
| `nonEmpty`  | Reject the empty string `''`            | `false` |
| `minLength` | Inclusive minimum length (UTF-16 units) | none    |
| `maxLength` | Inclusive maximum length (UTF-16 units) | none    |
| `pattern`   | RegExp the value must match             | none    |

Constraints are checked in order **nonEmpty → minLength → maxLength →
pattern** and apply to every source: CLI, stdin, env, config, prompt, and the
declared default. On the first failure, a CLI token throws `INVALID_VALUE` while
every other source reports `CONSTRAINT_VIOLATED` (both exit code `2`). Anchor
patterns with `^`/`$` for full-string matching; length bounds must be
non-negative integers and `minLength` must not exceed `maxLength` (violations
throw where the flag is declared). String constraints are surfaced in the
exported JSON Schema as `minLength` / `maxLength` / `pattern`.

The same options and methods are available on
[`arg.string()`](/guide/arguments#string-constraints) for positional arguments.

### Numeric constraints {#numeric-constraints}

`flag.number()` accepts optional numeric constraints, either as an options
object or via chained methods (they compose, and a later chained call overrides an
earlier value, including one set in the options object):

```ts
flag.number({ min: 0, max: 100, int: true });
flag.number().int().min(0).max(100); // equivalent
flag.number({ min: 0 }).max(100); // composes to { min: 0, max: 100 }
```

| Option   | Meaning                         | Default |
| -------- | ------------------------------- | ------- |
| `min`    | Inclusive lower bound           | none    |
| `max`    | Inclusive upper bound           | none    |
| `int`    | Require an integer              | `false` |
| `finite` | Reject `Infinity` / `-Infinity` | `true`  |

The resolved value type stays `number`. Constraints are enforced at runtime
and surfaced in the exported JSON Schema (`minimum` / `maximum`, and
`type: "integer"` when `int` is set), not at the type level. `min` / `max` must
be finite; passing `Infinity` / `-Infinity` / `NaN` as a bound throws when the
flag is declared (omit the field for "no bound").

::: warning Finite by default
`flag.number()` now **rejects `Infinity` and `-Infinity`** (as well as `NaN`,
which was always rejected). Pass `finite: false` (or `.finite(false)`) to accept
non-finite values.
:::

Constraints are checked in order **finite → int → min → max**, and apply to
every source:

| Input (`flag.number({ int: true, min: 0, max: 100 })`) | Result                              |
| ------------------------------------------------------ | ----------------------------------- |
| `42`                                                   | accepted                            |
| `0` / `100`                                            | accepted (bounds are inclusive)     |
| `NaN`                                                  | rejected, invalid number            |
| `Infinity`                                             | rejected, `must be a finite number` |
| `3.7`                                                  | rejected, `must be an integer`      |
| `-1`                                                   | rejected, `must be >= 0`            |
| `101`                                                  | rejected, `must be <= 100`          |

The same options and methods are available on `arg.number()` for positional
arguments.

### Filesystem checks {#filesystem-checks}

`flag.path()` checks run **after resolution** through the runtime adapter, so
CLI, stdin, env, config, prompted, and defaulted values are all validated.

`create` is only available with `type: 'directory'` (enforced at the type
level) and still rejects an existing non-directory path.

In process-free execution (`.execute()` / `runCommand()`), pass a `stat`
function via run options to enable the checks (plus `mkdir` for `create`);
without them the checks are skipped and nothing is created. A skip is not
silent: the result lists each unexercised input in `skippedPathChecks`, and
`pathChecks: 'strict'` fails the run instead. See
[Filesystem Checks](/guide/testing#filesystem-checks) in the testing guide.

Failures carry `CONSTRAINT_VIOLATED`. An element builder puts the check on each
element, so `flag.array(flag.path({ mustExist: true }))` probes every collected
value and `flag.keyValue(flag.path({ mustExist: true }))` probes every entry
value.

### Custom parsing {#custom-parsing}

```ts twoslash
import { flag } from '@kjanat/dreamcli';

flag.custom((value) => {
  const url = new URL(String(value));
  if (url.protocol !== 'https:') {
    throw new Error('URL must use HTTPS');
  }
  return url;
});
```

The parse function receives the raw string value and returns the parsed type.
Thrown errors become validation errors with the flag name in context, and the
message your function threw is shown verbatim.

### Standard Schema validators

`flag.custom()` also accepts any [Standard Schema v1](https://standardschema.dev/schema)
validator, including Zod, Valibot, and ArkType schemas:

```ts
import { flag } from '@kjanat/dreamcli';
import { z } from 'zod';

const port = flag.custom(
  z.coerce.number().int().min(1).max(65_535),
);
// inferred type: number | undefined
```

Source values run through Standard Schema validation after resolution. A
caller-declared default runs through a synchronous validator when it is
declared; asynchronous validators, filesystem checks, and `flag.count()`
validation remain deferred until resolution. Validation issues become
`CONSTRAINT_VIOLATED` errors.

#### Element and aggregate validators

On a collection, where the validator sits decides what it sees. A validator on
the element builder runs once per resolved element or entry value. A validator
on the collection builder runs once on the completed array or record, after
every element has passed its own:

```ts
flag.array(flag.string().standard(upperCase)); // each element
flag.array(flag.string()).standard(atLeastOne); // the finished array
flag.keyValue(flag.string().standard(upperCase)); // each entry value
flag.keyValue().standard(hasApiKey); // the finished record
```

The two produce different messages. An element failure names the position, an
aggregate failure names the flag:

```
--tag[1] failed validation: must be upper case
--vars.KEY failed validation: must be upper case
--tag failed validation: at least one tag is required
```

`.standard()` on a scalar builder is the element validator, since a scalar
carries one value. An aggregate validator on a kind that does not aggregate
throws `INVALID_SCHEMA`.

### Defaults are validated where they are declared

A `.default()` value is already the typed value, so it is validated rather than
decoded. String and number constraints, element and aggregate Standard Schema
validators, and the shape the flag's cardinality requires all apply to it. A
violation whose verdict is available synchronously throws `INVALID_DEFAULT`
where the chain declares it:

```ts
flag.string({ minLength: 3 }).default('ab');
// Default value for a string flag is invalid: must be at least 3 characters

flag.array(flag.number({ min: 0 })).default([-1]);
// Default value for an array flag at 0 is invalid: must be >= 0

flag.count().default(-1);
// Default value for a count flag is invalid: expected a non-negative integer
```

Chain order does not change the verdict. A constraint or validator added after
the default is checked against it too:

```ts
flag.string().default('ab').minLength(3); // same error as the first line above
```

A collection default takes the shape the flag resolves to: an array for
`flag.array()`, a record for `flag.keyValue()`, a non-negative integer for
`flag.count()`.

Three checks stay deferred until resolution: a validator that returns a promise,
the `flag.path()` filesystem checks, and a validator on `flag.count()`, whose
default of `0` the factory declares rather than the caller.
`flag.path({ mustExist: true }).default('/nope')` therefore builds and fails when
the path is probed; `flag.count().standard(atLeastOne)` builds and fails on an
invocation that leaves the count at `0`.

Fix the default, or widen the declaration where the value was intended:
`flag.number({ finite: false }).default(Number.POSITIVE_INFINITY)` holds.

## Diagnostics

By default, a failing value is quoted and stored in `details.value` regardless
of whether it came from argv, stdin, env, config, a prompt, or a default. Mark an
input with `.sensitive()` when framework diagnostics must not retain or display
its values:

```ts
flag.string().pattern(/^ghp_/).env('API_TOKEN').sensitive();
```

Sensitive diagnostics use `<redacted>` and omit raw-derived fields such as
values, collection keys, validator path segments, filesystem paths, and adapter
causes. The input name, source, expected type, constraint, and allowed enum
values remain available:

```bash
$ API_TOKEN=sk-live-9f2 mycli deploy
Invalid value '<redacted>' from env API_TOKEN for flag --token: must match /^ghp_/
```

Help also omits the automatic `(default: value)` annotation for a sensitive
input. A safe explicit description still renders:

```ts
flag
  .string()
  .default('stored-token', { description: 'from keychain' })
  .sensitive();
```

[Diagnostics and redaction](/guide/semantics#diagnostics-and-redaction) is the
canonical contract, including the developer-authored parser and validator text
that remains verbatim.

## What's Next?

- [Arguments](/guide/arguments), the same six axes on the positional surface
- [What the arg factory does not have](/guide/arguments#flag-only-surface), the
  flag members bound to flag syntax
- [Config Files](/guide/config), config file resolution
- [Interactive Prompts](/guide/prompts), prompt integration
- [CLI Semantics](/guide/semantics), exact parser and precedence rules
