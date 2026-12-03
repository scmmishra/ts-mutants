# ts-mutants

ts-mutants tests your tests. It makes one small change to your code at a time, called a mutant, and runs the tests that run the changed line. If every test still passes, no test checks that code. ts-mutants lists each such mutant.

It is for TypeScript and JavaScript projects that test with `bun test`. It works like [cargo-mutants](https://mutants.rs) does for Rust.

## Install

ts-mutants needs [Bun](https://bun.sh) 1.2 or newer, Git, and a project in a Git repo.

```sh
bun add --dev github:scmmishra/ts-mutants
```

## Use

Run it from the folder you run `bun test` in.

```sh
bunx ts-mutants                     # the lines changed since the last commit
bunx ts-mutants --since main        # the lines changed since main
bunx ts-mutants src/queue.ts        # every line of a file
bunx ts-mutants src/queue.ts --list # list the mutants, and run nothing
```

| Option | What it does |
|---|---|
| `--since <commit>` | Takes only the lines changed since this commit. With files named, it takes only their changed lines. |
| `--tests <path>` | Runs only the test files under this path. Repeat it for more paths. |
| `--jobs <n>` | Sets how many mutants run at once. The default is half the CPUs, up to 4. |
| `--list` | Lists the mutants, and runs nothing. |
| `--json <file>` | Writes every mutant and its result to this file. |

Each mutant that a test should have caught prints as a diff:

```
missed    src/price.ts:2:13  comparison
  - if (total >= 100) return total * 0.9
  + if (total > 100) return total * 0.9
```

Here no test checks a total of exactly 100.

## Results

- **caught**: a test failed. ts-mutants runs that test again, and counts it only if it fails again.
- **missed**: every test that runs the changed line passed.
- **timeout**: the tests ran too long, so the change likely made them hang. This counts as caught.
- **uncovered**: no test runs the changed line.
- **flaky**: a test failed once, and passed when run again.

ts-mutants exits with 1 when a mutant is missed, uncovered or flaky. It exits with 2 on an error, such as a test that fails before any change.

Some mutants change nothing a test could see. For example, `a?.b` and `a.b` act the same when `a` is never null. Read each missed mutant before you write a test for it.

## Mutants

| Kind | Change |
|---|---|
| equality | `===` to `!==`, and back |
| comparison | `<` to `<=` and `>=`, and the like |
| arithmetic | `+` to `-`, `*` to `/`, and back. It leaves a string join alone. |
| logical | `&&` to `\|\|`, and back. `??` to `&&`. |
| condition | A condition, or a comparison, to `true` and to `false`. A loop's condition only becomes `false`. |
| negation | `!a` to `a` |
| boolean | `true` to `false`, and back |
| optional | `a?.b` to `a.b` |
| array | `[a, b]` to `[]` |
| body | A function's body to `{}`, or an arrow function's result to `undefined` |

It leaves types, string text and `console` calls alone.

## How it works

1. It parses each file with Babel's parser and lists the mutants. It drops a mutant whose code no longer parses.
2. It copies the project once for each job, so your files never change. A copy holds the files Git knows and the `node_modules` folders. On macOS and on Linux file systems that support it, the copy shares the files' disk blocks.
3. It runs each test file once with coverage, to learn which test files run each line. A test file that fails stops the run.
4. In each test file that runs a mutated line, it runs each test alone, with coverage and with probes in the code. A probe wraps an expression and checks whether a mutant would compute another value there. If a test fails when it runs alone, twice, its file runs whole instead.
5. It writes each mutant into a copy, and runs the tests that reach it with `bun test -t`. It leaves out a test in which the mutant computes the same value as your code, since that test cannot fail. The tests that caught a mutant a few lines away run first, and a run stops at the first failure.

A mutant that computes the same value in every test that reaches it is missed, and no test runs for it.

A probe never runs code that your code would skip, unless that code only reads values. Reading a property counts as reading, so a getter that changes something can mislead a probe. A mutant gets no probe when its change drops a call, such as `if (save())` to `if (true)`. Then every test that reaches it runs.

Probes record through the environment variable `TS_MUTANTS_RECORD`. If a test runs your code in another process and does not pass its environment on, ts-mutants does not see what the code does there.

The tests run with `HOME` set to an empty folder, so a mutant cannot reach your files through `~`. A test that needs your Git config or other files in your home folder fails before any mutant runs.

## Develop

```sh
bun install
bun run check   # typecheck and test
```

## License

MIT
