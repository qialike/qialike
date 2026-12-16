/**
 * qialike build-time patch — refuse a shell command that would kill its own host.
 *
 * WHY THIS EXISTS. On 2026-11-29 a qialike session ran
 *
 *     Get-Process | Where-Object { $_.ProcessName -match 'qialike' } | Stop-Process -Force
 *
 * to release the file lock that `package:win` reports as `EPERM: unlink …`. The
 * pattern `-match 'qialike'` is an unanchored regex, so it matched **the very
 * `qialike.exe` executing the command**. `Stop-Process -Force` is
 * `TerminateProcess`: it runs no exit hook, so the process died without writing
 * `qialike exited`, without leaving the alternate screen, and without restoring
 * mouse reporting. What the user saw was the TUI frozen at its last frame with
 * `PS E:\…>` printed into it and SGR mouse bytes trailing after — the "it closed
 * itself" symptom, whose true cause was this command.
 *
 * Worse, the command was recorded in the session log, so every `--resume` of that
 * session replayed the same plan and killed the host again.
 *
 * WHY A BUILD-TIME PATCH AND NOT A DOC FIX. The documentation that taught the
 * pattern (`docs/desktop/desktop-sign-windows.md`, `docs/desktop/note.md`) has
 * been corrected in the same change, but documentation only binds whoever reads
 * it. A model that invents `-match 'qialike'` on its own must still be stopped,
 * and the only place that can stop it is the tool that spawns the shell.
 *
 * WHAT IS CHECKED, AND WHY IT IS NARROW. The guard fires only when
 *
 *   · the command contains a kill verb (`Stop-Process`, `taskkill`, `pkill`,
 *     `killall`, `kill`), AND
 *   · one of its arguments identifies THIS process: an explicit PID equal to the
 *     host's (or its parent's), an image name equal to the host's, or — for a
 *     quoted literal, which is what `-match` receives — a regex that matches the
 *     host's image name.
 *
 * That last rule is what separates the two cases the documentation confuses:
 * `'qialike'` matches the host and is refused, while `'qialike-desktop'` does
 * not match the host (`qialike` is shorter than the pattern requires) and is
 * allowed — which is exactly the desktop-app cleanup the docs intend.
 *
 * The host also publishes `QIALIKE_HOST_PID` / `QIALIKE_HOST_IMAGE` into every
 * model shell call, so a script can check before it kills rather than discover
 * afterwards. Those two keys ride the existing `dshEnv` channel (the executor
 * spreads it straight into the child's environment), so no new plumbing exists.
 *
 * The edit is anchored and asserted like every other carrier: a harness revision
 * that renames `execute` or the argument validator fails the build loudly instead
 * of shipping a binary without the guard.
 *
 * This edits `apps/tui-bin/x/**` (our transform of the harness's compiled `lib/`),
 * never the harness checkout.
 *
 * @module qialike/harness-patches/no-self-kill
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Idempotency marker. Present in every file the patch has touched, so a second
 * build (or a farm reused across builds) is a no-op instead of a double insert.
 */
export const NO_SELF_KILL_MARKER = 'qialike: host self-kill guard — see harness-patches/no-self-kill.mjs';

/** Environment key carrying the host's own PID into every model shell call. */
export const HOST_PID_ENV = 'QIALIKE_HOST_PID';

/** Environment key carrying the host's own image name (no extension). */
export const HOST_IMAGE_ENV = 'QIALIKE_HOST_IMAGE';

/**
 * Decide whether `command` would kill the process identified by `image` / `pids`.
 *
 * PURE, and the single source of the decision: the patch injects the text of
 * this very function (via `Function.prototype.toString`) into the harness files,
 * so what the tests below exercise is byte-for-byte what ships.
 *
 * @param command - the shell command about to run.
 * @param image - the host's image name, without `.exe` (e.g. `qialike`).
 * @param pids - PIDs that must survive (the host and, defensively, its parent).
 * @returns the offending argument (for the refusal message), or undefined when
 *   the command cannot kill the host.
 */
export function hostSelfKillTarget(command, image, pids) {
    if (typeof command !== 'string' || typeof image !== 'string' || image === '') return undefined;
    // A kill verb must be present, or nothing can die. Bounded on both sides so
    // `killed` in prose does not arm the guard.
    if (!/(^|[^A-Za-z])(stop-process|taskkill|pkill|killall|kill)([^A-Za-z]|$)/i.test(command)) {
        return undefined;
    }
    const lowerImage = image.toLowerCase();
    const wanted = new Set((pids ?? []).filter((p) => Number.isInteger(p) && p > 0));

    /**
     * Whether one argument names THIS process.
     * @param text - the raw argument.
     * @returns true for the host's own PID or exact image name.
     */
    const namesHost = (text) => {
        const token = text.trim().replace(/^["']|["']$/g, '');
        if (token === '') return false;
        if (/^[0-9]+$/.test(token)) return wanted.has(Number(token));
        const lower = token.toLowerCase();
        return lower === lowerImage || lower === `${lowerImage}.exe`;
    };

    let match;
    /**
     * The command with prose blanked out.
     *
     * A quoted segment that contains whitespace is prose — a commit message, an
     * `Write-Output` sentence — and `"Stop-Process would kill qialike"` must not trip
     * the operand rule below. A quoted segment WITHOUT whitespace is an argument
     * (`-Name "qialike.exe"`, `-match "qialike"`) and must stay visible.
     */
    const normalized = command.replace(/'([^']*)'|"([^"]*)"/g, (whole, single, double) => {
        const inner = single ?? double ?? '';
        return /\s/.test(inner) ? ' ' : ` ${inner} `;
    });

    // 1. The value an explicit option carries: `taskkill /IM qialike.exe`,
    //    `taskkill /PID 18288`, `Stop-Process -Name qialike`. Matching the option
    //    (not the verb) is what keeps `/IM` from being read as the verb's operand.
    const optioned = /(?:-name|-processname|-id|-pid|\/im|\/pid)\s+["']?([^\s"'|;)]+)/gi;
    while ((match = optioned.exec(normalized)) !== null) {
        if (namesHost(match[1])) return match[1];
    }
    // 2. A bare operand of a kill verb — `Get-Process qialike | Stop-Process`,
    //    `pkill qialike`, and `kill` with its optional `-SIG` flags. Requiring this
    //    adjacency is what keeps prose from tripping the guard, and the operand may
    //    not begin with `-` or `/` (that is an option).
    const operand = /(?:stop-process|get-process|taskkill|pkill|killall|kill)\s+(?:-[A-Za-z0-9]+\s+)*["']?([^\s"'|;)/-][^\s"'|;)]*)/gi;
    while ((match = operand.exec(normalized)) !== null) {
        if (namesHost(match[1])) return match[1];
    }
    // 3. The pattern a comparison receives. Only a short, whitespace-free literal can
    //    be one: `'qialike'` matches the host and is refused, `'qialike-desktop'` does
    //    not match the image `qialike` and is allowed (that is the documented
    //    desktop-app cleanup), and a sentence inside quotes is not a process pattern.
    const literal = /'([^']*)'|"([^"]*)"/g;
    while ((match = literal.exec(command)) !== null) {
        const text = match[1] ?? match[2];
        if (text.length === 0 || text.length > 64 || /\s/.test(text)) continue;
        if (namesHost(text)) return text;
        // `-match` is an unanchored regex …
        let pattern;
        try {
            pattern = new RegExp(text, 'i');
        } catch {
            pattern = undefined; // an invalid regex is not a regex (`*qialike*` below)
        }
        if (pattern !== undefined && pattern.test(image)) return text;
        // … while `-like` is a wildcard match, which `*qialike*` spells.
        let wildcard = '';
        for (const character of text) {
            wildcard += character === '*' ? '.*' : character === '?' ? '.' : character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        if (new RegExp(`^${wildcard}$`, 'i').test(image)) return text;
    }
    return undefined;
}

/**
 * The injected helper block, as source text.
 *
 * `hostSelfKillTarget` is inlined from its own `toString()` so the decision that
 * ships cannot drift from the decision the tests pin. The two small wrappers
 * around it are literals because they touch `process` and the harness's
 * `ToolArgsError`, neither of which exists in this build-time module.
 *
 * @returns the source to append to a patched harness module.
 */
export function hostSelfKillGuardSource() {
    const decision = hostSelfKillTarget
        .toString()
        .replace(/^function hostSelfKillTarget/, 'function qialikeHostSelfKillTarget');
    return `
/* ${NO_SELF_KILL_MARKER} */
${decision}

function qialikeHostImage() {
\tconst base = String(process.execPath ?? '').replace(/\\\\/g, '/').split('/').pop() || '';
\treturn base.replace(/\\.exe$/i, '');
}

function qialikeHostIdentityEnv() {
\treturn { ${HOST_PID_ENV}: String(process.pid), ${HOST_IMAGE_ENV}: qialikeHostImage() };
}

/**
 * Refuse a command that would terminate this process. Called from \`execute\`
 * before the argument reaches the executor, so a refusal spawns nothing.
 * @param command - the command about to run.
 */
function qialikeRefuseHostSelfKill(command) {
\tconst image = qialikeHostImage();
\tconst target = qialikeHostSelfKillTarget(command, image, [process.pid, process.ppid]);
\tif (target === void 0) return;
\tthrow new ToolArgsError([
\t\t\`refusing this command: it would kill the \${image} process that is running it (host pid \${process.pid}), matched by \${JSON.stringify(target)}. \`
\t\t\t+ 'A process-name pattern covers the host too — \`Get-Process | Where-Object { $_.ProcessName -match '
\t\t\t+ JSON.stringify(target) + ' }\` always includes it. '
\t\t\t+ 'Name the specific other instance instead (by exact image name, e.g. '
\t\t\t+ '\`Get-Process qialike-desktop | Stop-Process -Force\`, or by its own PID), '
\t\t\t+ 'or ask the user to release the file lock. Nothing was executed.'
\t]);
}
`;
}

/**
 * Insert the guard call after the tool's own argument validator, inside `execute`.
 *
 * @param lines - the module's lines (mutated copy returned).
 * @param tool - `Pwsh` or `Bash`, the validator's prefix.
 * @returns the rewritten lines.
 * @throws when the anchor moved: the build must fail, not ship unguarded.
 */
function insertGuardCall(lines, tool) {
    const executeAt = lines.findIndex((line) => /^\s*async execute\(args, exec\) \{/.test(line));
    if (executeAt === -1) {
        throw new Error(
            `no-self-kill: no \`async execute(args, exec) {\` anchor for the ${tool.toLowerCase()} tool; `
            + 're-check apps/tui-bin/harness-patches/no-self-kill.mjs against the harness version',
        );
    }
    const validator = new RegExp(`^\\s*validate${tool}Args\\(`);
    let at = -1;
    for (let i = executeAt + 1; i < Math.min(executeAt + 8, lines.length); i++) {
        if (validator.test(lines[i])) { at = i; break; }
    }
    if (at === -1) {
        throw new Error(
            `no-self-kill: no \`validate${tool}Args(\` call inside execute(); `
            + 're-check apps/tui-bin/harness-patches/no-self-kill.mjs against the harness version',
        );
    }
    // The validator call may span several lines (0.3.0 passes an advertised-
    // arguments object literal). Insert after its closing line, never after the
    // opening line, or the call lands inside the object literal and the module
    // no longer parses.
    let end = -1;
    for (let i = at; i < lines.length; i++) {
        if (/\);\s*$/.test(lines[i])) { end = i; break; }
    }
    if (end === -1) {
        throw new Error(
            `no-self-kill: no closing \`);\` for the validate${tool}Args( call inside execute(); `
            + 're-check apps/tui-bin/harness-patches/no-self-kill.mjs against the harness version',
        );
    }
    const indent = /^\s*/.exec(lines[at])[0];
    lines.splice(end + 1, 0, `${indent}qialikeRefuseHostSelfKill(args.command);`);
    return lines;
}

/**
 * Publish the host identity on the `dshEnv` channel.
 *
 * Two shapes exist in the harness: pwsh builds `dshEnv:` inline in the request
 * literal, bash binds a `const dshEnv` first. Both are rewritten to spread the
 * host facts over whatever the registry collected.
 *
 * @param lines - the module's lines.
 * @returns the rewritten lines.
 * @throws when neither shape is found.
 */
function publishHostIdentity(lines) {
    const inline = lines.findIndex((line) => /^\s*dshEnv: ctx\.shellEnv\.collect\(exec\),\s*$/.test(line));
    if (inline !== -1) {
        const indent = /^\s*/.exec(lines[inline])[0];
        lines[inline] = `${indent}dshEnv: { ...ctx.shellEnv.collect(exec), ...qialikeHostIdentityEnv() },`;
        return lines;
    }
    const bound = lines.findIndex((line) => /^\s*const dshEnv = ctx\.shellEnv\.collect\(exec\);\s*$/.test(line));
    if (bound !== -1) {
        const indent = /^\s*/.exec(lines[bound])[0];
        lines[bound] = `${indent}const dshEnv = { ...ctx.shellEnv.collect(exec), ...qialikeHostIdentityEnv() };`;
        return lines;
    }
    throw new Error(
        'no-self-kill: no `ctx.shellEnv.collect(exec)` anchor on the dshEnv channel; '
        + 're-check apps/tui-bin/harness-patches/no-self-kill.mjs against the harness version',
    );
}

/**
 * Apply the guard to one harness module's source.
 *
 * Pure, so the test can drive it without touching a farm.
 *
 * @param source - the module text.
 * @param tool - `Pwsh` or `Bash`.
 * @returns the patched text (identical when already patched).
 * @throws when an anchor moved.
 */
export function applyNoSelfKill(source, tool) {
    if (source.includes(NO_SELF_KILL_MARKER)) return source;
    const needsExport = /^export \{/m.test(source);
    let lines = source.split('\n');
    lines = insertGuardCall(lines, tool);
    lines = publishHostIdentity(lines);
    const guard = hostSelfKillGuardSource();
    // A function declaration is hoisted, so appending it after the module body is
    // safe; inserting before `export {` keeps the export list last, as tsdown emits it.
    const exportAt = lines.findIndex((line) => /^export \{/m.test(line));
    const insertAt = needsExport && exportAt !== -1 ? exportAt : lines.length;
    lines.splice(insertAt, 0, guard.trimEnd(), '');
    return lines.join('\n');
}

/** The tool packages this guard must reach, and which validator each one calls. */
const TARGETS = [
    { pkg: '-deepseek-ai-dsh-tool-pwsh', tool: 'Pwsh' },
    { pkg: '-deepseek-ai-dsh-tool-bash', tool: 'Bash' },
];

/** The two emitted shapes inside each package: the bundled entry and its twin. */
const RELATIVE_FILES = ['lib/index.js', 'lib/types/index.js'];

/**
 * Apply the guard to the vendored farm.
 *
 * @param options - patch options.
 * @param options.root - the vendored `apps/tui-bin/x` (or desktop farm) directory.
 * @param options.readFile - injected reader (defaults to node:fs).
 * @param options.writeFile - injected writer (defaults to node:fs).
 * @param options.log - progress sink.
 * @returns the list of files actually modified.
 */
export function patchNoSelfKill({ root, readFile, writeFile, log = () => {} }) {
    const reader = readFile ?? readFileSync;
    const writer = writeFile ?? writeFileSync;
    const changed = [];
    for (const { pkg, tool } of TARGETS) {
        for (const relative of RELATIVE_FILES) {
            const file = `${root}/${pkg}/${relative}`;
            if (!existsSync(file)) {
                // A composition without this tool has nothing to guard.
                log(`no-self-kill: ${file} not in the farm; nothing to patch`);
                continue;
            }
            const source = reader(file, 'utf8');
            const next = applyNoSelfKill(source, tool);
            if (next === source) {
                log(`no-self-kill: already patched ${file}`);
                continue;
            }
            writer(file, next, 'utf8');
            changed.push(file);
            log(`no-self-kill: refused self-kill guard installed in ${file}`);
        }
    }
    return changed;
}
