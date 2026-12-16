/**
 * qialike build-time patch — protected directories at the KERNEL layer.
 *
 * WHY THIS CARRIER: `/security` lets the user put a directory off limits, and a
 * tool-layer check alone cannot keep that promise — the model can spawn a
 * process (`bash`, a script it wrote, `npm test`) that opens the path directly.
 * The OS sandbox is the only layer that covers spawned processes, so the list
 * has to reach the profile builders of `dsh-sandbox-local`. `deepseek-harness`
 * stays upstream and untouched, so the edits land here, on the vendored `lib/`
 * copies `pnpm build` stages under `apps/tui-bin/x/`. Anchors are literal and
 * asserted; a re-vendored harness that moved them fails the build loudly.
 *
 * WHAT IS PATCHED, and why each piece is where it is:
 *
 *  1. `dsh-sandbox-policy` — the policy object gains `protectedRoots` and a
 *     runtime setter. It has to live on the POLICY rather than in an env var or a
 *     process-global: `resolve()` is the one authority every enforcing
 *     capability already reads (`fs-sandbox`, the shell executors, the fs tools,
 *     the model-facing policy sentence), and a value snapshotted there inherits
 *     the documented semantics for every other policy field — a call already in
 *     flight keeps the list it started with.
 *  2. `dsh-sandbox-policy` — the model-facing policy sentence names the
 *     protected directories. Without it the model discovers the list only by
 *     being denied, which costs a round trip per session and reads as a broken
 *     filesystem rather than a rule.
 *  3. `dsh-sandbox-local` — bwrap gets `--tmpfs <dir> --remount-ro <dir>` per
 *     protected root. bwrap has no "deny" primitive; a read-only empty tmpfs
 *     mounted ON TOP of the path is the standard mask, and it is what makes the
 *     directory disappear from every process in the sandbox: reads see an empty
 *     directory, writes fail with `Read-only file system` — which is this
 *     backend's own denial signature, so the harness classifies it as a sandbox
 *     denial instead of an I/O error.
 *  4. `dsh-sandbox-local` — Seatbelt gets `(deny file-read* file-write*
 *     (subpath …))` per root. SBPL is last-match-wins, so these rules must come
 *     AFTER the profile's `(allow default)`, which is why they are appended to
 *     `forms` rather than inserted into the header.
 *  5. Landlock is deliberately left alone: it is an allow-list (`--ro /`), and a
 *     list can be narrowed but not subtracted from. A comment is added so the
 *     next reader does not mistake the omission for an oversight.
 *
 * TWO ORDERING FACTS THE CODE BELOW DEPENDS ON (both measured, 2026-12-01):
 *
 *  - The masks MUST be pushed AFTER `workspaceWritableRoots(policy)`'s `--bind`
 *    lines. A bind of a parent path covers earlier child mounts, so masking a
 *    protected directory that lives INSIDE the workspace before the workspace
 *    bind silently re-exposes it. Verified both orders with real bwrap.
 *  - A mask path that does not exist makes bwrap fail the WHOLE invocation
 *    (`Can't mkdir <path>: Read-only file system`) — every confined shell call
 *    would die. So each root is filtered through `statSync().isDirectory()`
 *    first; a directory the user deleted (or renamed) simply stops being masked
 *    instead of bricking the shell.
 *
 * NOT COVERED HERE, by construction: `danger-full-access` runs the shell
 * unconfined (the executor never calls `confine()`), Windows reads stay
 * unconfined (the ACL runner constrains writes), and Landlock-only hosts cannot
 * express a subtraction. The tool layer still denies those paths in every one of
 * those cases; `README.zh.md`'s security section states each gap.
 *
 * @module qialike/harness-patches/protected-roots
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

/** Idempotency marker of the policy-service edits. */
export const PROTECTED_POLICY_MARKER = 'qialike: protected directories (see /security)';
/** Idempotency marker of the sandbox-local edits. */
export const PROTECTED_SANDBOX_MARKER = 'qialike: mask the directories the user protected';

const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

/**
 * Apply anchored edits to one file. Each edit is skipped when its marker is
 * already present (idempotency) and otherwise requires its anchor exactly once.
 * @param file - absolute path of the file to edit.
 * @param edits - the edits, in order.
 * @param readFile - injected reader.
 * @param write - injected writer.
 * @returns true when the file was modified.
 */
function applyEdits(file, edits, readFile, write) {
    let source = readFile(file, 'utf8');
    let changed = false;
    for (const edit of edits) {
        if (source.includes(edit.marker)) continue;
        if (occurrences(source, edit.anchor) !== 1) {
            throw new Error(
                `protected-roots: ${edit.name} anchor not found exactly once in ${file}`
                + ` (found ${occurrences(source, edit.anchor)});`
                + ' re-check apps/tui-bin/harness-patches/protected-roots.mjs against the harness version',
            );
        }
        source = source.replace(edit.anchor, edit.text);
        changed = true;
    }
    // THROUGH THE INJECTED WRITER, never `writeFileSync` directly: the tests (and
    // any other carrier) call this with in-memory fixtures, and a direct call
    // writes to whatever PATH they passed instead — which silently rewrote the
    // harness checkout's own build output during the first test run.
    if (changed) write(file, source, 'utf8');
    return changed;
}

/**
 * The edits for `dsh-sandbox-policy/lib/index.js`.
 *
 * The wrapper edit (`renderModeContext`) is separated from the sentence edits so
 * a release that rewrites the sentences does not also break the plumbing: the
 * switch body is renamed once and stays otherwise untouched.
 * @returns the edits, in order.
 */
export function policyEdits() {
    const clause = [
        '/**',
        ` * ${PROTECTED_POLICY_MARKER}: sentence`,
        ' *',
        ' * The clause appended to EVERY mode\'s policy text, so the model learns the',
        ' * protected list up front instead of by being denied — a denial it reads as a',
        ' * broken filesystem costs a round trip per session and invites a retry.',
        ' * @param policy - the resolved file-effect policy.',
        ' * @returns the sentence, or "" when nothing is protected.',
        ' */',
        'function protectedRootsClause(policy) {',
        '\tconst roots = policy.protectedRoots;',
        '\tif (!Array.isArray(roots) || roots.length === 0) return "";',
        '\tconst listed = roots.map((root) => JSON.stringify(root)).join(", ");',
        '\treturn ` The user has placed these directories off limits (a user ownership policy, not a sandbox mode): ${listed}. Do not read or modify anything under them, and do not ask for a wider sandbox mode to reach them — no escalation lifts this rule.`;',
        '}',
        '',
    ].join('\n');
    return [
        {
            // The Config field is what a deployment row or a test can set; the
            // app pushes the live list through {@link setProtectedRoots} instead,
            // because /security changes it mid-process.
            name: 'policy config field',
            marker: `${PROTECTED_POLICY_MARKER}: config field`,
            anchor: '\t\tadditionalWritableRoots: z$1.array(z$1.string()).default([])',
            text: [
                '\t\tadditionalWritableRoots: z$1.array(z$1.string()).default([]),',
                `\t\t// ${PROTECTED_POLICY_MARKER}: config field`,
                '\t\tprotectedRoots: z$1.array(z$1.string()).default([])',
            ].join('\n'),
        },
        {
            name: 'policy field declaration',
            marker: `${PROTECTED_POLICY_MARKER}: field`,
            anchor: '\twritableRootRegistrations = /* @__PURE__ */ new WeakMap();',
            text: [
                `\t/** ${PROTECTED_POLICY_MARKER}: field */`,
                '\tprotectedRoots = [];',
                '\twritableRootRegistrations = /* @__PURE__ */ new WeakMap();',
            ].join('\n'),
        },
        {
            // Paths are canonicalized by the CALLER (qialike's `readProtectedPaths`),
            // because `canonicalPath` — the helper the other roots use — lives in
            // `dsh-sandbox` and this file deliberately imports nothing from it. A
            // symlinked root must be resolved before it arrives: bwrap would mount
            // over the LINK and leave its target reachable.
            name: 'policy constructor',
            marker: `${PROTECTED_POLICY_MARKER}: constructor`,
            anchor: '\t\tthis.additionalWritableRoots = resolveAdditionalWritableRoots(config.additionalWritableRoots);',
            text: [
                '\t\tthis.additionalWritableRoots = resolveAdditionalWritableRoots(config.additionalWritableRoots);',
                `\t\t// ${PROTECTED_POLICY_MARKER}: constructor — already canonical at this point`,
                '\t\tthis.protectedRoots = config.protectedRoots.filter((root) => typeof root === "string" && root.length > 0);',
            ].join('\n'),
        },
        {
            // A snapshot per resolution, like `additionalWritableRoots`: a confined
            // call keeps the list it started with, so editing the list cannot widen
            // or narrow a process already running.
            name: 'policy resolve',
            marker: `${PROTECTED_POLICY_MARKER}: resolve`,
            anchor: '\t\t\t...additionalWritableRoots === void 0 ? {} : { additionalWritableRoots },',
            text: [
                '\t\t\t...additionalWritableRoots === void 0 ? {} : { additionalWritableRoots },',
                `\t\t\t// ${PROTECTED_POLICY_MARKER}: resolve`,
                '\t\t\t...this.protectedRoots.length === 0 ? {} : { protectedRoots: this.protectedRoots.slice() },',
            ].join('\n'),
        },
        {
            // The runtime entry `/security` uses. Named beside `registerWritableRoot`
            // on purpose: the two are the same kind of statement to the seam (one
            // widens, one forbids), and a reader looking for "why is this writable"
            // should find both.
            name: 'policy setter',
            marker: `${PROTECTED_POLICY_MARKER}: setter`,
            anchor: '\tregisterWritableRoot(session, directory) {',
            text: [
                '\t/**',
                `\t* ${PROTECTED_POLICY_MARKER}: setter — replace the whole protected list.`,
                '\t*',
                '\t* Global rather than per-session on purpose: the user names a directory',
                '\t* they want left alone, and that statement outlives the session (and, in',
                '\t* qialike, is persisted in `qialike.json`). Callers pass CANONICAL paths —',
                '\t* see the constructor edit.',
                '\t* @param paths - the complete list; anything already resolved is snapshotted by {@link resolve}.',
                '\t*/',
                '\tsetProtectedRoots(paths) {',
                '\t\tthis.protectedRoots = (Array.isArray(paths) ? paths : []).filter((root) => typeof root === "string" && root.length > 0);',
                '\t}',
                '\tregisterWritableRoot(session, directory) {',
            ].join('\n'),
        },
        {
            // One anchor covers both rename halves: the function is split into a
            // wrapper that appends the clause and the untouched switch body, so the
            // three mode sentences (whose spelling HAS changed across releases) need
            // no edits of their own. The anchor includes the function's own doc line
            // so the wrapper keeps it — inserting the helper between the two would
            // orphan a comment that describes the policy text.
            name: 'policy sentence',
            marker: `${PROTECTED_POLICY_MARKER}: sentence`,
            anchor: '/** Render the policy without claiming which capabilities are mounted. */\nfunction renderPolicyContext(policy) {\n\tswitch (policy.mode) {',
            text: [
                clause,
                '/** Render the policy without claiming which capabilities are mounted. */',
                'function renderPolicyContext(policy) {',
                '\treturn `${renderModeContext(policy)}${protectedRootsClause(policy)}`;',
                '}',
                'function renderModeContext(policy) {',
                '\tswitch (policy.mode) {',
            ].join('\n'),
        },
    ];
}

/**
 * The edits for `@deepseek-ai/dsh-util-bwrap` (harness 0.3.0 moved bwrap out of
 * `dsh-sandbox-local` into its own package). `protectedRoots(policy)` filters
 * to existing directories because a mask path that does not exist makes bwrap
 * fail the whole invocation.
 * @returns the edits, in order.
 */
export function bwrapEdits() {
    const helper = [
        '/**',
        ` * ${PROTECTED_SANDBOX_MARKER}: helper — the protected roots that`,
        ' * currently exist as directories, and nothing else.',
        ' *',
        ' * Only EXISTING directories are returned. A mask names a path bwrap must be',
        ' * able to mount over; a path that is gone makes bwrap fail the entire',
        ' * invocation (`Can\'t mkdir <path>: Read-only file system`), which would break',
        ' * every confined shell call over a directory the user deleted. A stale entry',
        ' * therefore stops being masked — the tool layer still refuses it.',
        ' * @param policy - the resolved file-effect policy.',
        ' * @returns the canonical protected directories that currently exist.',
        ' */',
        'function protectedRoots(policy) {',
        '\tconst roots = policy.protectedRoots;',
        '\tif (!Array.isArray(roots)) return [];',
        '\treturn roots.filter((root) => {',
        '\t\ttry {',
        '\t\t\treturn statSync(root).isDirectory();',
        '\t\t} catch {',
        '\t\t\treturn false;',
        '\t\t}',
        '\t});',
        '}',
        '',
    ].join('\n');
    return [
        {
            name: 'bwrap fs import',
            marker: `${PROTECTED_SANDBOX_MARKER}: fs import`,
            anchor: 'import { workspaceWritableRoots } from "@deepseek-ai/dsh-sandbox";',
            text: `import { statSync } from "node:fs"; // ${PROTECTED_SANDBOX_MARKER}: fs import\nimport { workspaceWritableRoots } from "@deepseek-ai/dsh-sandbox";`,
        },
        {
            // Inserted ABOVE the builder's JSDoc, not between the doc and the
            // function: the anchor includes the doc's first line so the helper
            // cannot orphan it.
            name: 'bwrap helper',
            marker: `${PROTECTED_SANDBOX_MARKER}: helper`,
            anchor: '/**\n* Build the Bubblewrap profile arguments for one file-effect policy: a\n* read-only host root,',
            text: `${helper}/**\n* Build the Bubblewrap profile arguments for one file-effect policy: a\n* read-only host root,`,
        },
        {
            // AFTER the writable bind, never before: a bind of a parent covers an
            // earlier child mount, so a protected directory inside the workspace
            // would be re-exposed (verified with real bwrap — the wrong order leaks).
            name: 'bwrap mask',
            marker: `${PROTECTED_SANDBOX_MARKER}: bwrap`,
            anchor: [
                '\tif (policy.mode === "workspace-write") {',
                '\t\targs.push("--tmpfs", "/tmp");',
                '\t\tfor (const root of workspaceWritableRoots(policy)) args.push("--bind", root, root);',
                '\t}',
            ].join('\n'),
            text: [
                '\tif (policy.mode === "workspace-write") {',
                '\t\targs.push("--tmpfs", "/tmp");',
                '\t\tfor (const root of workspaceWritableRoots(policy)) args.push("--bind", root, root);',
                '\t}',
                '\t// An empty read-only tmpfs is bwrap\'s only mask (it has no deny',
                '\t// primitive): reads see an empty directory, writes fail with',
                '\t// "Read-only file system" — this backend\'s own denial signature, so the',
                '\t// harness reports a sandbox denial rather than an I/O error.',
                `\tfor (const root of protectedRoots(policy)) args.push("--tmpfs", root, "--remount-ro", root); // ${PROTECTED_SANDBOX_MARKER}: bwrap`,
            ].join('\n'),
        },
    ];
}

export function sandboxLocalEdits() {
    const helper = [
        '/**',
        ` * ${PROTECTED_SANDBOX_MARKER}: helper — the protected roots that`,
        ' * currently exist as directories, and nothing else.',
        ' *',
        ' * Only EXISTING directories are returned: Seatbelt evaluates a deny over a',
        ' * path that may have been deleted, so the same existence filter bwrap uses',
        ' * is kept here for the shared profile builder.',
        ' * @param policy - the resolved file-effect policy.',
        ' * @returns the canonical protected directories that currently exist.',
        ' */',
        'function protectedRoots(policy) {',
        '\tconst roots = policy.protectedRoots;',
        '\tif (!Array.isArray(roots)) return [];',
        '\treturn roots.filter((root) => {',
        '\t\ttry {',
        '\t\t\treturn statSync(root).isDirectory();',
        '\t\t} catch {',
        '\t\t\treturn false;',
        '\t\t}',
        '\t});',
        '}',
        '',
    ].join('\n');
    return [
        {
            name: 'seatbelt helper',
            marker: `${PROTECTED_SANDBOX_MARKER}: helper`,
            anchor: '/**\n* Build the Landlock launcher grants for one file-effect policy.',
            text: `${helper}/**\n* Build the Landlock launcher grants for one file-effect policy.`,
        },
        {
            // Seatbelt DOES have a deny rule, and it is the only rung that can
            // subtract a READ here. Last-match-wins is why the rule is appended
            // after the allow rules rather than stated in the profile header.
            name: 'seatbelt deny',
            marker: `${PROTECTED_SANDBOX_MARKER}: seatbelt`,
            anchor: '\tif (roots.length > 0) forms.push(`(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(" ")})`);',
            text: [
                '\tif (roots.length > 0) forms.push(`(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(" ")})`);',
                '\t// SBPL evaluates last-match-wins, so these MUST follow `(allow default)`',
                '\t// and the write grants above, or they would be overridden instead of',
                '\t// overriding.',
                '\tfor (const root of protectedRoots(policy)) forms.push(`(deny file-read* file-write* (subpath '
                    + '${sbplString(root)}))`); // ' + PROTECTED_SANDBOX_MARKER + ': seatbelt',
            ].join('\n'),
        },
        {
            name: 'landlock note',
            marker: `${PROTECTED_SANDBOX_MARKER}: landlock`,
            anchor: 'function landlockProfileArgs(policy) {',
            text: [
                'function landlockProfileArgs(policy) {',
                '\t// Landlock is an allow-list: `/` is granted read-only and narrower',
                '\t// grants are added. It can express "less WRITE", never "less READ", so',
                `\t// ${PROTECTED_SANDBOX_MARKER}: landlock`,
                '\t// cannot mask a protected directory here. The tool layer still refuses',
                '\t// it; README.zh.md records the gap for a Landlock-only host.',
            ].join('\n'),
        },
    ];
}

/**
 * Refuse a write that would land inside the harness CHECKOUT.
 *
 * `deepseek-harness` is upstream and stays untouched: every qialike fix is
 * applied to the vendored copies `build.mjs` stages under `apps/tui-bin/x/`, and
 * the checkout is only ever READ. This guard exists because that rule was broken
 * once — a test passed fixture paths plus an injected writer, the writer was
 * ignored, and the patch wrote straight into
 * `<harness>/packages/sandbox/sandbox-policy/lib/index.js`. `git status` could not
 * have caught it: the harness gitignores `lib/`, which is exactly the tree this
 * patch edits. So the rule is enforced at the ONE place that can violate it,
 * rather than left to every caller's memory.
 *
 * The npm-install carrier is unaffected: it passes paths under its own unpacked
 * tree, which is not a harness checkout.
 * @param file - the path about to be written.
 * @throws when the path sits inside a `deepseek-harness` checkout.
 */
function assertNotUpstream(file) {
    const normalized = resolve(file).split(sep).join('/');
    // A checkout is identified by its own layout, not by an env var a caller could
    // forget to set: `<...>/deepseek-harness/<packages|apps|vendor>/...`.
    if (/\/deepseek-harness\/(packages|apps|vendor|native)\//.test(`/${normalized}/`)) {
        throw new Error(
            `protected-roots: refusing to write ${file} — that is the upstream deepseek-harness checkout.`
            + ' qialike patches the VENDORED copies under apps/tui-bin/x/ and never the checkout itself'
            + ' (see the module header). Pass `root`/`dirs` pointing at the vendored tree, or inject'
            + ' readFile/writeFile for an in-memory fixture.',
        );
    }
}

/**
 * Apply the protected-directory patch to the vendored `lib/` copies.
 * @param options - patch options.
 * @param options.root - the vendored `apps/tui-bin/x` directory.
 * @param options.dirs - explicit file paths, for a tree whose package
 *   directories are not named the vendored way (the npm install).
 * @param options.readFile - injected reader (defaults to node:fs).
 * @param options.writeFile - injected writer (defaults to node:fs).
 * @param options.log - progress sink.
 * @returns the list of files actually modified.
 * @throws when a target names the upstream harness checkout (see {@link assertNotUpstream}).
 */
export function patchProtectedRoots({ root, dirs, readFile, writeFile, log = () => {} }) {
    const reader = readFile ?? readFileSync;
    const writer = writeFile ?? writeFileSync;
    const targets = [
        { file: dirs?.policy ?? `${root}/-deepseek-ai-dsh-sandbox-policy/lib/index.js`, edits: policyEdits() },
        { file: dirs?.sandboxLocal ?? `${root}/-deepseek-ai-dsh-sandbox-local/lib/index.js`, edits: sandboxLocalEdits() },
        { file: dirs?.bwrap ?? `${root}/-deepseek-ai-dsh-util-bwrap/lib/index.js`, edits: bwrapEdits() },
    ];
    for (const { file } of targets) assertNotUpstream(file);
    const changed = [];
    for (const { file, edits } of targets) {
        if (applyEdits(file, edits, reader, writer)) {
            changed.push(file);
            log(`protected-roots: patched ${file}`);
        } else {
            log(`protected-roots: already patched ${file}`);
        }
    }
    return changed;
}
