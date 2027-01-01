import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

/** Only the terminal response is recoverable. Never store commands or their arguments here. */
export interface ResultRetry {
    callId: string;
    status: 'completed' | 'failed';
    result: unknown;
    errorMessage: string | null;
    step: number;
    /** Old snapshots had no account binding. Verify the row before transmitting a payload. */
    verifyRow?: boolean;
}

export interface RetryScope {
    server: string;
    project: string;
    deviceId: string;
    userId: string;
}

function sameScope(a: RetryScope | undefined, b: RetryScope): boolean {
    return a?.server === b.server && a.project === b.project && a.userId === b.userId && a.deviceId === b.deviceId;
}

/** One atomic snapshot per device profile. The caller checks the profile lease before saving. */
export class ResultRetryJournal {
    private preserveAs?: 'corrupt' | 'foreign';

    constructor(private readonly file: string, private readonly scope: RetryScope) {}

    matches(scope: RetryScope): boolean {
        return sameScope(this.scope, scope);
    }

    /** null means the existing file could not be read. Never replace it with a partial snapshot. */
    load(steps: number): ResultRetry[] | null {
        let contents: string;
        try {
            contents = fs.readFileSync(this.file, 'utf8');
        } catch (error: any) {
            if (error?.code === 'ENOENT') return [];
            console.error('[Remote] Could not read result journal. Keeping it intact.', error?.code);
            return null;
        }
        let data;
        try {
            data = JSON.parse(contents);
        } catch {
            // Do not log parsing errors. Their messages can contain fragments of a private result.
        }
        if (!Array.isArray(data?.entries) || (data.version !== 1 && data.version !== 2)) {
            this.preserveAs = 'corrupt';
            console.error('[Remote] Ignoring invalid result journal.');
            return [];
        }
        if (data.version === 2 && !sameScope(data.scope, this.scope)) {
            this.preserveAs = 'foreign';
            return [];
        }

        const entries: ResultRetry[] = [];
        for (const raw of data.entries) {
            if (!raw || typeof raw.callId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(raw.callId)
                || (raw.status !== 'completed' && raw.status !== 'failed')
                || (raw.expectedStatus !== undefined && raw.expectedStatus !== 'executing')
                || !Number.isSafeInteger(raw.step) || raw.step < 0 || raw.step >= steps
                || (raw.errorMessage != null && typeof raw.errorMessage !== 'string')) continue;
            entries.push({
                callId: raw.callId, status: raw.status, result: raw.result ?? null,
                errorMessage: raw.errorMessage ?? null, step: raw.step,
                verifyRow: data.version === 1 || raw.verifyRow === true,
            });
        }
        return entries;
    }

    save(entries: Iterable<ResultRetry>): void {
        const temp = this.file + '.' + randomUUID() + '.tmp';
        try {
            fs.writeFileSync(temp, JSON.stringify({ version: 2, scope: this.scope, entries: [...entries] }),
                { flag: 'wx', mode: 0o600, flush: true });
            // Delay quarantine until the first guarded write, so reading from a different
            // account or an instance that has lost its lease does not mutate the profile.
            if (this.preserveAs) {
                fs.renameSync(this.file, this.file + '.' + this.preserveAs + '-' + randomUUID());
                this.preserveAs = undefined;
            }
            fs.renameSync(temp, this.file);
        } catch (error: any) {
            console.error('[Remote] Could not persist result retries. Retrying in memory.', error?.code);
            try { fs.unlinkSync(temp); } catch { /* No partial file left, or cleanup failed. */ }
        }
    }
}
