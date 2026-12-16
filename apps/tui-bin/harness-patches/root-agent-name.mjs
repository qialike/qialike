/**
 * qialike build-time patch — make the root agent call itself "qialike".
 *
 * WHY THIS EXISTS. The harness gives every root agent the fixed model-facing
 * name `lead` (`ROOT_AGENT_NAME` in `@deepseek-ai/dsh-subagent`) and injects it
 * into the required `subagent:identity` runtime context as
 * `You are the root agent. Your name is "lead".` — so asking the model
 * "what's your name?" answers "lead". qialike wants its own name, `qialike`,
 * consistently across the identity context, `list_agents`, and `send_message` /
 * `interrupt_agent` addressing.
 *
 * WHAT IS PATCHED:
 *   - `@deepseek-ai/dsh-subagent`: the root-name constant in the bundled entry
 *     and its `lib/types/names.js` copy, plus the two inlined `"lead"` literals
 *     in the bundled entry (`isAgentName` and `resolveName`);
 *   - `@deepseek-ai/dsh-tool-subagent` / experimental OAR tool descriptions that
 *     tell the model which child name is reserved for the root;
 *   - `@deepseek-ai/dsh-session-format-v3-to-v4`: the native catalog validator,
 *     whose reserved-child-name check must follow the new root name so a new
 *     child named `lead` is accepted and a new child named `qialike` is refused.
 *
 * `deepseek-harness` stays upstream and untouched: these edits land on the
 * vendored copies `apps/tui-bin/x/**` staged by the build. Anchors are literal
 * and asserted, so a harness revision that moves one fails the build loudly.
 *
 * @module qialike/harness-patches/root-agent-name
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/** The model-facing name of the root agent in this build. */
export const QIALIKE_ROOT_AGENT_NAME = 'qialike';

const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

/**
 * Apply one file's anchored edits. Each edit is skipped when its marker is
 * already present (idempotency); otherwise its anchor must occur exactly once.
 * @param file - absolute path of the vendored file.
 * @param edits - the edits, in order.
 * @param readFile - injected reader.
 * @param writeFile - injected writer.
 * @returns true when the file was modified.
 */
function applyEdits(file, edits, readFile, writeFile) {
    let source = readFile(file, 'utf8');
    let changed = false;
    for (const edit of edits) {
        if (source.includes(edit.marker)) continue;
        const anchorCount = occurrences(source, edit.anchor);
        if (anchorCount !== 1) {
            throw new Error(
                `root-agent-name: ${edit.name} anchor not found exactly once in ${file} (found ${anchorCount});`
                + ' re-check apps/tui-bin/harness-patches/root-agent-name.mjs against the harness version',
            );
        }
        source = source.replace(edit.anchor, edit.text);
        changed = true;
    }
    if (changed) writeFile(file, source, 'utf8');
    return changed;
}

/**
 * The vendored files and their edits.
 * @returns one entry per target file, relative to `apps/tui-bin/x`.
 */
export function rootAgentNameEdits() {
    return [
        {
            file: '-deepseek-ai-dsh-subagent/lib/index.js',
            edits: [
                {
                    name: 'root-name constant',
                    marker: `const ROOT_AGENT_NAME = "${QIALIKE_ROOT_AGENT_NAME}";`,
                    anchor: 'const ROOT_AGENT_NAME = "lead";',
                    text: `const ROOT_AGENT_NAME = "${QIALIKE_ROOT_AGENT_NAME}";`,
                },
                {
                    name: 'child-name guard',
                    marker: `value !== "${QIALIKE_ROOT_AGENT_NAME}"`,
                    anchor: 'value !== "lead"',
                    text: `value !== "${QIALIKE_ROOT_AGENT_NAME}"`,
                },
                {
                    name: 'root resolution',
                    marker: `name === "${QIALIKE_ROOT_AGENT_NAME}"`,
                    anchor: 'name === "lead"',
                    text: `name === "${QIALIKE_ROOT_AGENT_NAME}"`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-subagent/lib/types/names.js',
            edits: [
                {
                    name: 'root-name constant (types)',
                    marker: `export const ROOT_AGENT_NAME = '${QIALIKE_ROOT_AGENT_NAME}';`,
                    anchor: "export const ROOT_AGENT_NAME = 'lead';",
                    text: `export const ROOT_AGENT_NAME = '${QIALIKE_ROOT_AGENT_NAME}';`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-tool-subagent/lib/index.js',
            edits: [
                {
                    name: 'delegation tool description',
                    marker: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                    anchor: 'lead is reserved for the root agent',
                    text: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-tool-subagent/lib/types/index.js',
            edits: [
                {
                    name: 'delegation tool description (types)',
                    marker: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                    anchor: 'lead is reserved for the root agent',
                    text: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/index.js',
            edits: [
                {
                    name: 'OAR delegation description',
                    marker: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                    anchor: 'lead is reserved for the root agent',
                    text: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/types/index.js',
            edits: [
                {
                    name: 'OAR delegation description (types)',
                    marker: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                    anchor: 'lead is reserved for the root agent',
                    text: `${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-session-format-v3-to-v4/lib/index.js',
            edits: [
                {
                    name: 'catalog reserved child name',
                    marker: `value["name"] === "${QIALIKE_ROOT_AGENT_NAME}"`,
                    anchor: 'value["name"] === "lead"',
                    text: `value["name"] === "${QIALIKE_ROOT_AGENT_NAME}"`,
                },
            ],
        },
        {
            file: '-deepseek-ai-dsh-session-format-v3-to-v4/lib/types/validation.js',
            edits: [
                {
                    name: 'catalog reserved child name (types)',
                    marker: `value['name'] === '${QIALIKE_ROOT_AGENT_NAME}'`,
                    anchor: "value['name'] === 'lead'",
                    text: `value['name'] === '${QIALIKE_ROOT_AGENT_NAME}'`,
                },
            ],
        },
    ];
}

/**
 * Apply the root-agent-name rename to the vendored harness files.
 * @param options - patch options.
 * @param options.root - the vendored `apps/tui-bin/x` directory.
 * @param options.readFile - injected reader.
 * @param options.writeFile - injected writer.
 * @param options.log - progress sink.
 * @returns the list of files actually modified.
 */
export function patchRootAgentName({ root, readFile, writeFile, log = () => {} }) {
    const reader = readFile ?? readFileSync;
    const writer = writeFile ?? writeFileSync;
    const changed = [];
    for (const { file, edits } of rootAgentNameEdits()) {
        const path = `${root}/${file}`;
        if (!existsSync(path)) {
            throw new Error(
                `root-agent-name: missing ${path}; the harness no longer ships a file this patch needs.`,
            );
        }
        if (applyEdits(path, edits, reader, writer)) {
            changed.push(path);
            log(`root-agent-name: patched ${path}`);
        } else {
            log(`root-agent-name: already patched ${path}`);
        }
    }
    return changed;
}
