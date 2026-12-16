import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
/**
 * Structured JSONL audit logger with automatic size-based rotation.
 * Never throws into the DSH main loop on I/O errors.
 */
export class AuditLogger {
    logPath;
    maxBytes;
    maxBackups;
    logger;
    dirEnsured = false;
    constructor(options) {
        this.logPath = options.logPath;
        this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
        this.maxBackups = options.maxBackups ?? 3;
        this.logger = options.logger;
    }
    recordEvaluation(result) {
        const entry = {
            timestamp: new Date().toISOString(),
            sessionId: result.sessionId,
            turn: result.turn,
            ...(result.step !== undefined ? { step: result.step } : {}),
            durationMs: result.durationMs,
            scannedCotChars: result.scannedCotChars,
            scannedOutputChars: result.scannedOutputChars,
            matchedRuleIds: result.matched.map((m) => m.ruleId),
            skippedRules: result.skipped.map((s) => ({
                ruleId: s.ruleId,
                reason: s.reason,
                ...(s.detail ? { detail: s.detail } : {}),
            })),
            injectedChars: result.totalInjectedChars,
            truncatedByBudget: result.truncatedByBudget,
        };
        this.write(entry);
        return entry;
    }
    write(entry) {
        try {
            if (!this.dirEnsured) {
                mkdirSync(dirname(this.logPath), { recursive: true });
                this.dirEnsured = true;
            }
            this.rotateIfNeeded();
            appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
        }
        catch (err) {
            this.logger?.warn?.(`[dsh-cot-injector] Failed to write audit log: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    rotateIfNeeded() {
        if (!existsSync(this.logPath))
            return;
        const stat = statSync(this.logPath);
        if (stat.size < this.maxBytes)
            return;
        for (let i = this.maxBackups; i >= 1; i -= 1) {
            const target = `${this.logPath}.${i}`;
            if (i === this.maxBackups && existsSync(target)) {
                unlinkSync(target);
            }
            const prev = i === 1 ? this.logPath : `${this.logPath}.${i - 1}`;
            if (existsSync(prev)) {
                renameSync(prev, target);
            }
        }
    }
}
//# sourceMappingURL=logger.js.map