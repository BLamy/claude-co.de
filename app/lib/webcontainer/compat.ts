/**
 * Compatibility layer that wraps almostnode's API to match the WebContainer API
 * surface used throughout this codebase.
 *
 * This module exports types and a factory function that produces an object
 * with the same shape as WebContainer, backed by almostnode's createContainer().
 */
import { WORK_DIR } from '~/utils/constants';

// ---------------------------------------------------------------------------
// Type definitions matching the WebContainer API surface used in this codebase
// ---------------------------------------------------------------------------

export interface PathWatcherEvent {
  type: 'add_file' | 'add_dir' | 'change' | 'remove_file' | 'remove_dir' | 'update_directory';
  path: string;
  buffer?: Uint8Array;
}

export interface WebContainerProcess {
  output: ReadableStream<string>;
  input: WritableStream<string>;
  exit: Promise<number>;
  kill(): void;
  resize(dimensions: { cols: number; rows: number }): void;
}

export interface DirEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface CompatFS {
  readFile(path: string, encoding?: string): Promise<string>;
  readdir(path: string, options?: { withFileTypes?: boolean }): Promise<string[] | DirEntry[]>;
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string): Promise<void>;
}

export interface CompatInternal {
  watchPaths(
    options: { include: string[]; exclude: string[]; includeContent: boolean },
    callback: (...args: any[]) => void,
  ): void;
  textSearch(
    pattern: string,
    options: Record<string, any>,
    progressCallback?: (...args: any[]) => void,
  ): Promise<Map<string, any[]>>;
  fileSearch(pattern: string, workDir: string, options?: Record<string, any>): Promise<string[]>;
  setCORSAuthToken(token: string): void;
  setCORSProxy(proxy: { address: string; domains: string[] }): void;
}

export interface WebContainer {
  readonly workdir: string;
  readonly fs: CompatFS;
  readonly internal: CompatInternal;
  spawn(cmd: string, args?: string[], options?: Record<string, any>): Promise<WebContainerProcess>;
  mount(files: Record<string, any>): Promise<void>;
  on(event: string, callback: (...args: any[]) => void): void;
}

// ---------------------------------------------------------------------------
// almostnode container wrapper
// ---------------------------------------------------------------------------

// We import almostnode dynamically since it's a browser-only module.
// The types below are minimal stubs for what we need.
interface AlmostContainer {
  vfs: any;
  runtime: any;
  npm: { install(pkg: string | string[]): Promise<void> };
  run(
    command: string,
    options?: {
      onStdout?: (data: string) => void;
      onStderr?: (data: string) => void;
      signal?: AbortSignal;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  sendInput(data: string): void;
  execute(code: string): any;
  runFile(filename: string): any;
}

/**
 * Resolve a potentially-relative path against the container's working directory.
 */
function resolvePath(workdir: string, p: string): string {
  if (p.startsWith('/')) return p;
  if (p.startsWith('./')) return `${workdir}/${p.slice(2)}`;
  return `${workdir}/${p}`;
}

/**
 * Simple glob-style matcher supporting `*`, `**`, and `?`.
 */
function globMatch(filePath: string, pattern: string): boolean {
  // Convert glob to regex
  let regexStr = pattern
    .replace(/\./g, '\\.')
    .replace(/\*\*/g, '{{GLOBSTAR}}')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{\{GLOBSTAR\}\}/g, '.*');
  regexStr = `^${regexStr}$`;

  try {
    return new RegExp(regexStr).test(filePath);
  } catch {
    return false;
  }
}

function shouldExclude(filePath: string, excludes: string[]): boolean {
  if (!excludes) return false;
  return excludes.some((pattern) => globMatch(filePath, pattern));
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

export async function bootAlmostNode(workdirName: string): Promise<WebContainer> {
  // Dynamic import so the module is only loaded in the browser
  const { createContainer } = await import('almostnode');

  const workdir = `/home/${workdirName}`;
  const container: AlmostContainer = createContainer({ cwd: workdir });

  // Ensure the working directory exists
  try {
    container.vfs.mkdirSync('/home', { recursive: true });
  } catch {
    /* already exists */
  }
  try {
    container.vfs.mkdirSync(workdir, { recursive: true });
  } catch {
    /* already exists */
  }

  // ----- FS adapter --------------------------------------------------------
  const fs: CompatFS = {
    async readFile(path: string, encoding?: string): Promise<string> {
      const resolved = resolvePath(workdir, path);
      const result = container.vfs.readFileSync(resolved, encoding || 'utf-8');
      return typeof result === 'string' ? result : new TextDecoder().decode(result);
    },

    async readdir(path: string, options?: { withFileTypes?: boolean }): Promise<any[]> {
      const resolved = resolvePath(workdir, path);
      const entries: string[] = container.vfs.readdirSync(resolved);

      if (options?.withFileTypes) {
        return entries.map((name) => {
          const entryPath = resolved.endsWith('/') ? `${resolved}${name}` : `${resolved}/${name}`;
          try {
            const stat = container.vfs.statSync(entryPath);
            return {
              name,
              isFile: () => stat.isFile(),
              isDirectory: () => stat.isDirectory(),
            };
          } catch {
            return { name, isFile: () => true, isDirectory: () => false };
          }
        });
      }
      return entries;
    },

    async writeFile(path: string, content: string): Promise<void> {
      const resolved = resolvePath(workdir, path);
      container.vfs.writeFileSync(resolved, content);
    },

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
      const resolved = resolvePath(workdir, path);
      container.vfs.mkdirSync(resolved, options);
    },

    async rm(path: string): Promise<void> {
      const resolved = resolvePath(workdir, path);
      try {
        const stat = container.vfs.statSync(resolved);
        if (stat.isDirectory()) {
          container.vfs.rmdirSync(resolved);
        } else {
          container.vfs.unlinkSync(resolved);
        }
      } catch {
        // Ignore errors on rm (matches WebContainer behavior)
      }
    },
  };

  // ----- Spawn adapter -----------------------------------------------------
  async function spawn(
    cmd: string,
    args: string[] = [],
    options: Record<string, any> = {},
  ): Promise<WebContainerProcess> {
    // Build the command string
    let command: string;
    if (args.length > 0) {
      const escaped = args.map((a) => (a.includes(' ') ? `"${a}"` : a));
      command = `${cmd} ${escaped.join(' ')}`;
    } else {
      command = cmd;
    }

    // If a cwd is specified, prepend a cd
    if (options.cwd) {
      const resolvedCwd = resolvePath(workdir, options.cwd);
      command = `cd ${resolvedCwd} && ${command}`;
    }

    const abortController = new AbortController();
    if (options.signal) {
      options.signal.addEventListener('abort', () => abortController.abort());
    }

    // ReadableStream for process output
    let outputController!: ReadableStreamDefaultController<string>;
    const output = new ReadableStream<string>({
      start(c) {
        outputController = c;
      },
    });

    // WritableStream for process input
    const input = new WritableStream<string>({
      write(chunk) {
        container.sendInput(chunk);
      },
    });

    // Run the command with streaming callbacks
    const exitPromise = container
      .run(command, {
        onStdout: (data: string) => {
          try {
            outputController.enqueue(data);
          } catch {
            /* stream may be closed */
          }
        },
        onStderr: (data: string) => {
          try {
            outputController.enqueue(data);
          } catch {
            /* stream may be closed */
          }
        },
        signal: abortController.signal,
      })
      .then((result) => {
        try {
          outputController.close();
        } catch {
          /* already closed */
        }
        return result.exitCode;
      })
      .catch(() => {
        try {
          outputController.close();
        } catch {
          /* already closed */
        }
        return 1;
      });

    return {
      output,
      input,
      exit: exitPromise,
      kill: () => abortController.abort(),
      resize: () => {
        /* no-op: almostnode does not support terminal resize */
      },
    };
  }

  // ----- Mount adapter -----------------------------------------------------
  async function mount(files: Record<string, any>, basePath: string = workdir): Promise<void> {
    for (const [name, entry] of Object.entries(files)) {
      const fullPath = basePath.endsWith('/') ? `${basePath}${name}` : `${basePath}/${name}`;

      if (entry.file) {
        // Ensure parent directory exists
        const dir = fullPath.substring(0, fullPath.lastIndexOf('/'));
        if (dir) {
          try {
            container.vfs.mkdirSync(dir, { recursive: true });
          } catch {
            /* exists */
          }
        }
        container.vfs.writeFileSync(fullPath, entry.file.contents);
      } else if (entry.directory) {
        try {
          container.vfs.mkdirSync(fullPath, { recursive: true });
        } catch {
          /* exists */
        }
        await mount(entry.directory, fullPath);
      }
    }
  }

  // ----- Event system (minimal) --------------------------------------------
  const eventListeners = new Map<string, Array<(...args: any[]) => void>>();

  function on(event: string, callback: (...args: any[]) => void): void {
    const listeners = eventListeners.get(event) || [];
    listeners.push(callback);
    eventListeners.set(event, listeners);
  }

  // ----- Internal APIs -----------------------------------------------------
  function walkVFS(dir: string, excludes: string[], cb: (path: string, isDir: boolean) => void) {
    let entries: string[];
    try {
      entries = container.vfs.readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = dir.endsWith('/') ? `${dir}${entry}` : `${dir}/${entry}`;
      if (shouldExclude(fullPath, excludes)) continue;

      try {
        const stat = container.vfs.statSync(fullPath);
        if (stat.isDirectory()) {
          cb(fullPath, true);
          walkVFS(fullPath, excludes, cb);
        } else {
          cb(fullPath, false);
        }
      } catch {
        // skip
      }
    }
  }

  const internal: CompatInternal = {
    watchPaths(options, callback) {
      const basePaths = options.include.map((p: string) => p.replace(/\/\*\*$/, ''));
      const excludePatterns = options.exclude || [];

      // Use VFS watch if available, otherwise fall back to polling
      for (const basePath of basePaths) {
        try {
          container.vfs.watch(basePath, { recursive: true }, (event: string, filename: string) => {
            if (!filename) return;

            const fullPath = basePath.endsWith('/')
              ? `${basePath}${filename}`
              : `${basePath}/${filename}`;

            // Check exclusions
            if (shouldExclude(fullPath, excludePatterns)) return;

            if (event === 'rename') {
              if (container.vfs.existsSync(fullPath)) {
                try {
                  const stat = container.vfs.statSync(fullPath);
                  if (stat.isDirectory()) {
                    callback([{ type: 'add_dir', path: fullPath }]);
                  } else {
                    let buffer: Uint8Array | undefined;
                    if (options.includeContent) {
                      try {
                        const content = container.vfs.readFileSync(fullPath);
                        buffer =
                          typeof content === 'string' ? new TextEncoder().encode(content) : content;
                      } catch {
                        /* skip */
                      }
                    }
                    callback([{ type: 'add_file', path: fullPath, buffer }]);
                  }
                } catch {
                  /* skip */
                }
              } else {
                callback([{ type: 'remove_file', path: fullPath }]);
              }
            } else if (event === 'change') {
              let buffer: Uint8Array | undefined;
              if (options.includeContent) {
                try {
                  const content = container.vfs.readFileSync(fullPath);
                  buffer =
                    typeof content === 'string' ? new TextEncoder().encode(content) : content;
                } catch {
                  /* skip */
                }
              }
              callback([{ type: 'change', path: fullPath, buffer }]);
            }
          });
        } catch (e) {
          console.warn('[compat] Failed to set up file watcher for', basePath, e);
        }
      }
    },

    async textSearch(pattern, options, _progressCallback) {
      const results = new Map<string, any[]>();
      const folders: string[] = options.folders || [WORK_DIR];
      const excludes: string[] = options.excludes || [];
      const caseSensitive: boolean = options.caseSensitive ?? true;
      const isRegex: boolean = options.isRegex ?? false;
      const isWordMatch: boolean = options.isWordMatch ?? false;
      const resultLimit: number = options.resultLimit ?? 1000;
      let resultCount = 0;

      let regex: RegExp;
      try {
        let flags = 'g';
        if (!caseSensitive) flags += 'i';

        let src = isRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (isWordMatch) src = `\\b${src}\\b`;

        regex = new RegExp(src, flags);
      } catch {
        return results;
      }

      for (const folder of folders) {
        walkVFS(folder, excludes, (filePath, isDir) => {
          if (isDir || resultCount >= resultLimit) return;

          // Check includes
          if (options.includes && options.includes.length > 0) {
            const matchesInclude = options.includes.some((inc: string) => globMatch(filePath, `${folder}/${inc}`));
            if (!matchesInclude) {
              // Also try with just the filename
              const fileName = filePath.split('/').pop() || '';
              const matchesFileName = options.includes.some((inc: string) => globMatch(fileName, inc));
              if (!matchesFileName) return;
            }
          }

          try {
            const content = container.vfs.readFileSync(filePath, 'utf-8');
            if (typeof content !== 'string') return;

            const lines = content.split('\n');
            const matches: any[] = [];

            for (let i = 0; i < lines.length && resultCount < resultLimit; i++) {
              const line = lines[i];
              regex.lastIndex = 0;
              let match;

              while ((match = regex.exec(line)) !== null && resultCount < resultLimit) {
                matches.push({
                  ranges: [
                    {
                      startLineNumber: i,
                      startColumn: match.index,
                      endLineNumber: i,
                      endColumn: match.index + match[0].length,
                    },
                  ],
                  preview: { text: line },
                });
                resultCount++;

                // Prevent infinite loop on zero-length matches
                if (match[0].length === 0) break;
              }
            }

            if (matches.length > 0) {
              results.set(filePath, matches);
            }
          } catch {
            // skip unreadable files
          }
        });
      }

      return results;
    },

    async fileSearch(pattern, searchWorkDir, options) {
      const results: string[] = [];
      const excludes: string[] = options?.excludes || [];

      walkVFS(searchWorkDir, excludes, (filePath, isDir) => {
        if (isDir) return;
        if (globMatch(filePath, pattern) || globMatch(filePath, `${searchWorkDir}/${pattern}`)) {
          results.push(filePath);
        }
      });

      return results;
    },

    setCORSAuthToken(_token: string) {
      // no-op: almostnode does not support CORS proxy configuration
    },

    setCORSProxy(_proxy: { address: string; domains: string[] }) {
      // no-op: almostnode does not support CORS proxy configuration
    },
  };

  // ----- Return the WebContainer-compatible object -------------------------
  return {
    get workdir() {
      return workdir;
    },
    fs,
    internal,
    spawn,
    mount,
    on,
  };
}
