import { existsSync, readFileSync, watch } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { parseRulesConfig } from './schema.js';
/**
 * Watches the rules file and all directories containing referenced `.md` / `.txt`
 * snippet files. On invalid YAML/JSON or illegal regexes, retains the previous
 * known-good RuleEngine config and logs a clear error without throwing.
 */
export class RulesHotReloader {
    rulesPath;
    engine;
    logger;
    debounceMs;
    onReload;
    onError;
    rulesWatcher = null;
    snippetWatchers = new Map();
    reloadTimer = null;
    disposed = false;
    constructor(options) {
        this.rulesPath = resolve(options.rulesPath);
        this.engine = options.engine;
        this.logger = options.logger;
        this.debounceMs = options.debounceMs ?? 120;
        this.onReload = options.onReload;
        this.onError = options.onError;
    }
    /**
     * Synchronously reads, validates, and hot-swaps the rules config.
     * On failure, previous rules remain active untouched.
     */
    reloadNow() {
        let raw;
        try {
            raw = readFileSync(this.rulesPath, 'utf8');
        }
        catch (err) {
            const msg = `Failed to read rules file "${this.rulesPath}": ${err instanceof Error ? err.message : String(err)}`;
            this.reportError(msg);
            return { ok: false, error: msg };
        }
        const ext = extname(this.rulesPath).toLowerCase();
        const format = ext === '.json' ? 'json' : ext === '.yaml' || ext === '.yml' ? 'yaml' : 'auto';
        const parsed = parseRulesConfig(raw, format);
        if (!parsed.ok) {
            const msg = `Keeping previous valid rules. Reload rejected for "${this.rulesPath}": ${parsed.error}`;
            this.reportError(msg);
            return { ok: false, error: parsed.error };
        }
        this.engine.updateConfig(parsed.config);
        this.engine.getSnippetCache().invalidate();
        this.syncSnippetWatchers(parsed.config);
        this.logger?.info?.(`[dsh-cot-injector] Hot-reloaded ${parsed.config.rules.length} rule(s) from ${this.rulesPath}`);
        this.onReload?.(parsed.config);
        return { ok: true, ruleCount: parsed.config.rules.length };
    }
    start() {
        if (this.disposed || this.rulesWatcher)
            return;
        const rulesDir = dirname(this.rulesPath);
        if (existsSync(rulesDir)) {
            try {
                this.rulesWatcher = watch(rulesDir, (_eventType, filename) => {
                    if (this.disposed)
                        return;
                    if (filename && resolve(rulesDir, filename.toString()) !== this.rulesPath)
                        return;
                    this.scheduleReload();
                });
            }
            catch (err) {
                this.reportError(`Failed to watch rules directory "${rulesDir}": ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        this.syncSnippetWatchers(this.engine.getConfig());
    }
    stop() {
        this.disposed = true;
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = null;
        }
        this.rulesWatcher?.close();
        this.rulesWatcher = null;
        for (const watcher of this.snippetWatchers.values()) {
            watcher.close();
        }
        this.snippetWatchers.clear();
    }
    scheduleReload() {
        if (this.reloadTimer)
            clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            if (!this.disposed)
                this.reloadNow();
        }, this.debounceMs);
        this.reloadTimer.unref?.();
    }
    syncSnippetWatchers(config) {
        const neededDirs = new Set();
        const cache = this.engine.getSnippetCache();
        for (const rule of config.rules) {
            if (rule.source.type === 'file') {
                const absFile = cache.resolvePath(rule.source.path);
                const dir = dirname(absFile);
                if (existsSync(dir))
                    neededDirs.add(dir);
            }
        }
        for (const [dir, watcher] of this.snippetWatchers.entries()) {
            if (!neededDirs.has(dir)) {
                watcher.close();
                this.snippetWatchers.delete(dir);
            }
        }
        for (const dir of neededDirs) {
            if (this.snippetWatchers.has(dir))
                continue;
            try {
                const watcher = watch(dir, (_eventType, filename) => {
                    if (this.disposed)
                        return;
                    if (filename) {
                        cache.invalidate(resolve(dir, filename.toString()));
                    }
                    else {
                        cache.invalidate();
                    }
                });
                this.snippetWatchers.set(dir, watcher);
            }
            catch (err) {
                this.reportError(`Failed to watch snippet directory "${dir}": ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
    reportError(message) {
        this.logger?.error?.(`[dsh-cot-injector] ${message}`);
        this.onError?.(message);
    }
}
//# sourceMappingURL=hot-reload.js.map