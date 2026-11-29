/**
 * The model-facing `glob` tool: discover files whose paths match a glob
 * pattern, sorted by modification time. Execution spawns the packaged
 * ripgrep binary (`@vscode/ripgrep`) directly through the subprocess seam
 * with a plain argv vector — this module owns the model-facing schema,
 * argument validation, argv construction, result parsing, inline sampling,
 * and formatting; process concerns (spawn execution, tree termination,
 * environment scrubbing, output capture) stay behind `ctx.subprocess`.
 * @module @deepseek-ai/dsh-tool-fs-search/glob
 */

import type { Context } from '@deepseek-ai/cordis'
import { sep } from 'node:path'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import { SearchError, runRipgrep, toWorkdirRelative, trySaveFormattedResult } from './search-core.ts'
import { globSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'

/**
 * Default cap on paths retained inline by one `glob` call (the `globMaxResults`
 * config), matching Claude Code's default `GlobTool` result limit.
 */
export const GLOB_MAX_RESULTS = 100

/**
 * Directory names ripgrep must never descend into for a discovery listing: VCS
 * metadata stores, including explicit ignored-file discovery. Each name is excluded with two
 * negated `--glob`s (see {@link buildGlobCommand}): an any-depth directory glob that matches — and
 * prunes — the directory during traversal, and a contents glob that still
 * excludes the internals when the search root itself is at or inside the
 * directory (an explicit `path` of `.git` or `sub/.git`), where the prune glob
 * alone never matches.
 */
export const GLOB_VCS_EXCLUDES: readonly string[] = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']

/** Resolved glob-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GlobToolCaps {
  /** Whether over-cap pages are sampled across top-level entries instead of taking the modification-time head. */
  sampleOverCapGlobResults: boolean
  /** Max paths retained inline; later paths go to the formatted spill file. */
  maxResults: number
  /** Max bytes of serialized `presentationMeta`; trailing paths drop past it. */
  maxMetaBytes: number
  /** Combined raw byte cap on normal discovery listings; explicit inclusion caps discovery and retained classification separately. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
}

/** Validated `glob` arguments. */
export interface GlobInput {
  pattern: string
  path?: string
  /** Include hidden files and bypass ignore files; defaults to false after parsing. */
  include_ignored?: boolean
  /** Positive globs excluded in both discovery modes, after the match pattern. */
  exclude?: string[]
}

/**
 * Validate nonblank arguments and the exclusion protocol: at most 32 positive globs totaling
 * at most 8192 UTF-8 bytes. NUL is unavailable in subprocess argv. Invalid values throw a
 * ToolArgsError (INVALID_ARGS) before spawning.
 *
 * @param args - the schema-validated `glob` arguments.
 * @returns accepted arguments with `include_ignored` defaulted to false.
 */
export function parseGlobArgs(args: GlobInput): GlobInput {
  if (args.pattern.trim().length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  if (args.pattern.includes('\0') || args.path?.includes('\0')) throw new ToolArgsError(['pattern and path must not contain NUL'])
  if (args.exclude !== undefined) {
    if (args.exclude.length > 32) throw new ToolArgsError(['exclude accepts at most 32 globs'])
    let bytes = 0
    for (const pattern of args.exclude) {
      if (pattern.trim().length === 0 || pattern.startsWith('!') || pattern.includes('\0')) {
        throw new ToolArgsError(['exclude entries must be non-empty positive globs without NUL; omit the leading !'])
      }
      bytes += Buffer.byteLength(pattern, 'utf8')
    }
    if (bytes > 8192) throw new ToolArgsError(['exclude globs must total at most 8192 UTF-8 bytes'])
  }
  return {
    pattern: args.pattern,
    include_ignored: args.include_ignored ?? false,
    ...args.path !== undefined ? { path: args.path } : {},
    ...args.exclude !== undefined ? { exclude: args.exclude } : {},
  }
}

/**
 * Build the fixed `rg --files` argv for one `glob` call. Every
 * model-controlled value ({@link GlobInput.pattern}, {@link GlobInput.path})
 * is a plain argv element — no shell layer exists, so no quoting applies; the
 * search root rides behind `--` so a leading-dash path can never be parsed as
 * a flag. `--sort=modified` orders by modification time. Explicit `include_ignored` searches
 * ignored and hidden files. Positive ripgrep globs override ignore rules, so normal discovery
 * also intersects these matches with an unfiltered, ignore-respecting listing. Exclusions and
 * {@link GLOB_VCS_EXCLUDES} keep VCS metadata out.
 * Simple directory prefixes prune unrelated subtrees through directory-name globs without changing the
 * search root, path separators, or symlink handling. The last matching glob
 * wins. A fixed 8 KiB budget bounds added argv bytes; larger additions retain
 * the original traversal, since even linear growth can exceed command-line limits.
 *
 * @param input - the validated arguments.
 * @returns the complete ripgrep argument vector (excluding the binary itself).
 */
export function buildGlobCommand(input: GlobInput): string[] {
  return globCommand(input, 'match')
}

/** Only the match pass uses positive globs. Classification retains hidden-file discovery. */
function globCommand(input: GlobInput, mode: 'match' | 'candidates' | 'classify'): string[] {
  const directories = input.pattern.split('/').slice(0, -1)
  const pruning: string[] = []
  if (mode === 'match' && input.path === undefined && directories.length > 0
    && directories.every(part => /^[\w .-]+$/.test(part) && part !== '.' && part !== '..' && !GLOB_VCS_EXCLUDES.includes(part))) {
    // Trailing slashes admit directories only, never files with the same names.
    const directoryGlob = `--glob={${[...new Set(directories)].join(',')}}/`
    if (directoryGlob.length + '--glob=!**'.length + 2 <= 8 * 1024) {
      pruning.push('--glob=!**', directoryGlob)
    }
  }
  const parts = [
    '--files',
    ...pruning,
    ...mode === 'match' ? [`--glob=${input.pattern}`] : [],
    ...mode !== 'classify' ? ['--sort=modified'] : [],
    '--no-require-git',
    ...mode === 'match' && input.include_ignored === true ? ['--no-ignore'] : [],
    ...mode === 'classify' || input.include_ignored === true ? ['--hidden'] : [],
    ...input.exclude?.map(pattern => `--glob=!${pattern}`) ?? [],
    // Two negated globs per VCS name: the bare form prunes the directory
    // during traversal; the /** form still excludes the contents when the
    // search root is AT or INSIDE the directory (where the bare form,
    // matched against root-prefixed paths, never fires).
    ...GLOB_VCS_EXCLUDES.flatMap(name => [
      `--glob=!**/${name}`,
      `--glob=!**/${name}/**`,
    ]),
  ]
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

/**
 * The inline page of a capped `glob` result, plus how much of the complete
 * result's top level it reaches.
 */
export interface GlobSample {
  /** Paths to show inline: grouped by top-level entry, modification-time ordered within each group. */
  items: string[]
  /** Distinct top-level entries the shown paths reach. */
  shown: number
  /** Distinct top-level entries across the complete result. */
  total: number
}

/** Remove the displayed search-root prefix before choosing a top-level group. */
function relativeToSearchRoot(path: string, root: string): string {
  if (root === '.') return path.startsWith(`.${sep}`) ? path.slice(2) : path
  let rootEnd = root.length
  while (rootEnd > 0 && root[rootEnd - 1] === sep) rootEnd -= 1
  const trimmedRoot = root.slice(0, rootEnd)
  if (trimmedRoot.length === 0) return stripLeadingSeparators(path)
  if (path === trimmedRoot) return ''
  if (path.startsWith(`${trimmedRoot}${sep}`)) {
    return path.slice(trimmedRoot.length + 1)
  }
  return path
}

/** Strip only separators recognized by the execution platform. */
function stripLeadingSeparators(path: string): string {
  let start = 0
  while (path[start] === sep) start += 1
  return path.slice(start)
}

/**
 * The leading path segment of one display path — the top-level entry, relative
 * to the search root, that the path sits under. A path with no separator is its
 * own top-level entry. Leading separators are stripped first so an absolute path
 * (one outside the workdir, which {@link toWorkdirRelative} leaves untouched)
 * groups by its first real name instead of collapsing every such path into one
 * empty group.
 */
function topLevelSegment(path: string): string {
  const trimmed = stripLeadingSeparators(path)
  const cut = trimmed.indexOf(sep)
  return cut === -1 ? trimmed : trimmed.slice(0, cut)
}

/**
 * Choose the inline page of an over-cap result by round-robin across the
 * complete result's top-level entries, instead of taking its head.
 *
 * Every top-level entry receives a slot before any receives a second; exhausted
 * groups drop out. Group order and order within each group follow `paths`, so a
 * flat result reproduces the modification-time head.
 *
 * @param paths - the complete result, in ripgrep's modification-time order.
 * @param maxItems - how many paths the page may hold; the caller has already established it is smaller than `paths`.
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the page grouped by top-level entry, with the shown/total top-level spread.
 */
export function sampleAcrossTopLevel(paths: readonly string[], maxItems: number, root = '.'): GlobSample {
  type ActiveGroup = { key: string; items: string[]; index: number; current: string }
  const groups = new Map<string, string[]>()
  let active: ActiveGroup[] = []
  for (const path of paths) {
    const key = topLevelSegment(relativeToSearchRoot(path, root))
    const group = groups.get(key)
    if (group === undefined) {
      const items = [path]
      groups.set(key, items)
      active.push({ key, items, index: 0, current: path })
    } else {
      group.push(path)
    }
  }
  const taken = new Map<string, string[]>()
  let count = 0
  while (active.length > 0 && count < maxItems) {
    const nextActive: ActiveGroup[] = []
    for (const { key, items, index, current } of active) {
      if (count >= maxItems) break
      count += 1
      const bucket = taken.get(key)
      if (bucket === undefined) taken.set(key, [current])
      else bucket.push(current)
      const nextIndex = index + 1
      const nextPath = items[nextIndex]
      if (nextPath !== undefined) nextActive.push({ key, items, index: nextIndex, current: nextPath })
    }
    active = nextActive
  }
  return { items: [...taken.values()].flat(), shown: taken.size, total: groups.size }
}

/**
 * Format a capped sampled page and its complete-result recovery path. A flat
 * result keeps the plain footer because its sample is the modification-time head.
 *
 * @param sample - the inline page and its top-level spread.
 * @param seen - how many paths the complete result holds; always more than the page.
 * @param spillRef - the saved complete-result reference, or `undefined` when unsaved.
 * @param ignored - paths excluded by the ignore-respecting discovery pass.
 * @returns the model-facing text.
 */
export function formatGlobOutput(
  sample: GlobSample, seen: number, spillRef: SpillRef | undefined, ignored: ReadonlySet<string> = new Set(),
): string {
  const basis = sample.total === seen
    ? '.'
    : `, sampled across ${sample.shown} of the ${sample.total} top-level entries this pattern matched instead of taken in modification-time order.`
      + (sample.shown < sample.total ? ' Narrow path to inspect a specific subtree.' : '')
  return formatGlobPage(sample.items, seen, spillRef, basis, ignored)
}

/** Keep path metadata unmodified while marking ignore-rule matches in model-facing text. */
function labelledPaths(items: readonly string[], ignored: ReadonlySet<string>): string {
  return items.map(path => ignored.has(path) ? `${path} [ignored by ignore rules]` : path).join('\n')
}

/** Format one bounded page and the recovery path for its complete sorted result. */
function formatGlobPage(
  items: readonly string[], seen: number, spillRef: SpillRef | undefined, basis: string, ignored: ReadonlySet<string>,
): string {
  const body = labelledPaths(items, ignored)
  const recovery = spillRef !== undefined
    ? `Full sorted result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
    : 'The complete result could not be saved; narrow pattern or path to see more.'
  return `${body}\n\n(Showing ${items.length} of ${seen} paths${basis} ${recovery})`
}

/** Bound and format one canonical path list for the Native surface relative to its search root. */
function renderGlobPaths(paths: string[], caps: GlobToolCaps, root: string, ignored: ReadonlySet<string>, spillRef?: SpillRef): string {
  if (paths.length === 0) return 'No files found'
  if (paths.length <= caps.maxResults) return labelledPaths(paths, ignored)
  if (!caps.sampleOverCapGlobResults) {
    return formatGlobPage(paths.slice(0, caps.maxResults), paths.length, spillRef, '.', ignored)
  }
  if (ignored.size === 0) return formatGlobOutput(sampleAcrossTopLevel(paths, caps.maxResults, root), paths.length, spillRef, ignored)
  const page = globCardPage(paths, caps, root, ignored)
  return formatGlobPage(page.items, paths.length, spillRef, ', sampled within non-ignored paths first.', ignored)
}

/**
 * The inline page of paths a completed `glob` card shows, computed the SAME way
 * {@link renderGlobPaths} computes its model-facing page so the card and the text
 * agree on which paths survived the cap. A result within the cap is shown whole;
 * an over-cap result is either the modification-time head or the top-level sample,
 * matching the deployment's `sampleOverCapGlobResults`.
 *
 * @param paths - the complete discovered path list, in modification-time order.
 * @param caps - the resolved glob caps (the inline cap and the sampling switch).
 * @param root - the search root in the same display-path space as `paths`.
 * @param ignored - discovered paths excluded by ignore rules.
 * @returns the inline page and whether the complete result was capped.
 */
function globCardPage(
  paths: string[], caps: GlobToolCaps, root: string, ignored: ReadonlySet<string>,
): { items: string[]; truncated: boolean } {
  if (paths.length <= caps.maxResults) return { items: paths, truncated: false }
  if (!caps.sampleOverCapGlobResults) return { items: paths.slice(0, caps.maxResults), truncated: true }
  const ordinary = sampleAcrossTopLevel(paths.filter(path => !ignored.has(path)), caps.maxResults, root).items
  const remaining = caps.maxResults - ordinary.length
  const extra = remaining === 0 ? [] : sampleAcrossTopLevel(paths.filter(path => ignored.has(path)), remaining, root).items
  return { items: [...ordinary, ...extra], truncated: true }
}

/**
 * Pending-call presentation: a search card titled by the pattern (and root).
 *
 * @param args - the raw tool arguments; `pattern` and `path` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGlobCall(args: { pattern: string; path?: string }): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  return { card: 'generic', title: `Glob ${args.pattern}${where}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (the discovered path list, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) falls back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGlobResult(_args: { pattern: string; path?: string }, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'paths') return undefined
  return view
}

/**
 * Register the `glob` tool and its system-prompt guidance with the same lifetime.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved glob caps (plugin config after defaulting).
 */
export function applyGlobTool(ctx: Context, caps: GlobToolCaps): void {
  const overCapDescription = caps.sampleOverCapGlobResults ? 'is sampled across top-level entries' : 'keeps the first paths'
  const tool = defineTool({
    name: 'glob',
    guidance: {
      order: 'TOOL_GLOB',
      text: 'Use the glob tool — not shell find — to discover files by path pattern.',
      retirement: 'The glob tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Find files, not directories, whose paths match a glob pattern, respecting ignore rules by default. '
      + `Returns up to ${caps.maxResults} paths in modification-time order; a larger result ${overCapDescription} `
      + 'and reports where the complete list was saved. Explicitly included ignored paths are labelled and follow non-ignored paths.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description: 'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). '
          + 'A pattern with no "/" matches the basename at any depth, so "*" and "*.ts" both search the whole tree; include a separator to anchor the depth.',
      },
      path: { type: 'string', description: 'Directory to search in. Defaults to the session workspace; a relative path resolves against it.' },
      include_ignored: { type: 'boolean', description: 'Include hidden and ignored files. Defaults to false; VCS metadata stays excluded.' },
      exclude: { type: 'array', items: { type: 'string' }, description: 'Positive globs to exclude, e.g. ["**/node_modules/**", "**/.next/**", "**/venv/**"]. At most 32 globs and 8192 UTF-8 bytes total.' },
    },
    timeoutMs: caps.timeoutMs,
    // Path listing records no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string', required: true },
          paths: { type: 'array', required: true, items: { type: 'string' } },
          ignoredPaths: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderGlobPaths(value.paths, caps, value.root, new Set(value.ignoredPaths)) }],
      presentationMeta: (_args, value) => {
        const page = globCardPage(value.paths, caps, value.root, new Set(value.ignoredPaths))
        return globSearchMeta({ items: page.items, truncated: page.truncated, seen: value.paths.length }, caps.maxMetaBytes)
      },
    },
    async execute(args, exec) {
      const input = parseGlobArgs(args)
      const run = await runRipgrep(ctx, exec, 'glob', buildGlobCommand(input), caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes)
      const root = input.path === undefined ? '.' : toWorkdirRelative(input.path, run.workdir)
      if (run.noMatches) return { root, paths: [], ignoredPaths: [] }

      // Positive --glob rules override ignore files and hidden-file filtering. The second
      // listing has only negative globs, so it supplies the ordinary discovery candidates.
      let allowed: Set<string> | undefined
      if (input.include_ignored !== true) {
        const remaining = caps.rawOutputMaxBytes - Buffer.byteLength(run.stdout, 'utf8')
        const overflow = `glob ignore-respecting candidate listing cannot fit the remaining ${remaining} bytes of the ${caps.rawOutputMaxBytes}-byte raw output budget; narrow path or add exclude globs, or increase rawOutputMaxBytes; narrowing pattern does not reduce this listing`
        if (remaining === 0) throw new SearchError(overflow, 'SEARCH_RAW_OUTPUT_OVERFLOW')
        try {
          const candidates = await runRipgrep(ctx, exec, 'glob', globCommand(input, 'candidates'), remaining, caps.graceMs, caps.stderrMaxBytes, { workdir: run.workdir })
          allowed = new Set(candidates.stdout.split('\n'))
        } catch (error: unknown) {
          if (!(error instanceof SearchError) || error.code !== 'SEARCH_RAW_OUTPUT_OVERFLOW') throw error
          throw new SearchError(overflow, 'SEARCH_RAW_OUTPUT_OVERFLOW', { cause: error })
        }
      }

      const all: string[] = []
      for (const line of run.stdout.split('\n')) {
        if (line.length === 0 || allowed !== undefined && !allowed.has(line)) continue
        const displayPath = toWorkdirRelative(line, run.workdir)
        all.push(displayPath)
      }
      if (input.include_ignored !== true) return { root, paths: all, ignoredPaths: [] }

      // Positive --glob patterns override ignore rules. Classify against a
      // second listing without that override, retaining only discovered candidates.
      const respected = await runRipgrep(ctx, exec, 'glob ignore classification', globCommand(input, 'classify'),
        caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes, {
          workdir: run.workdir,
          candidates: new Set(run.stdout.split('\n').filter(Boolean)),
        })
      const visible = new Set(respected.stdout.split('\n').filter(Boolean).map(path => toWorkdirRelative(path, run.workdir)))
      const ordinary = all.filter(path => visible.has(path))
      const ignoredPaths = all.filter(path => !visible.has(path))
      return { root, paths: [...ordinary, ...ignoredPaths], ignoredPaths }
    },
    presentCall: presentGlobCall,
    presentResult: presentGlobResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(tool, exec, result, decision) as
      { root: string; paths: string[]; ignoredPaths: string[] } | undefined
    if (value === undefined) return decision
    const paths = value.paths
    if (paths.length <= caps.maxResults) return decision
    const ignored = new Set(value.ignoredPaths)
    const spillRef = await trySaveFormattedResult(ctx, exec, 'glob-results.txt', labelledPaths(paths, ignored))
    return {
      kind: 'accept',
      content: [{ type: 'text', text: renderGlobPaths(paths, caps, value.root, ignored, spillRef) }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
