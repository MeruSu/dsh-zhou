import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
/**
 * Caches external `.md` / `.txt` snippet files in memory and automatically
 * refreshes a cached entry whenever its mtime/size changes or it is explicitly invalidated.
 */
export class SnippetCache {
    cache = new Map();
    baseDir;
    constructor(baseDir) {
        this.baseDir = baseDir;
    }
    resolvePath(filePath) {
        return isAbsolute(filePath) ? filePath : resolve(this.baseDir, filePath);
    }
    get(filePath) {
        const absPath = this.resolvePath(filePath);
        const stat = statSync(absPath);
        const existing = this.cache.get(absPath);
        if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
            return existing.content;
        }
        const content = readFileSync(absPath, 'utf8').trim();
        this.cache.set(absPath, {
            content,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
        });
        return content;
    }
    invalidate(filePath) {
        if (!filePath) {
            this.cache.clear();
            return;
        }
        this.cache.delete(this.resolvePath(filePath));
    }
    size() {
        return this.cache.size;
    }
}
//# sourceMappingURL=snippet-cache.js.map