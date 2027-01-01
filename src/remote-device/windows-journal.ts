import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import path from 'node:path';

// The Windows profile protects one ephemeral data key per process. PowerShell
// never sees a command or result. No key is placed on a command line or in a file.
function dpapi(operation: 'Protect' | 'Unprotect', input: Buffer): Buffer {
    if (process.platform !== 'win32') throw new Error('Requires the original Windows user profile');
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.Security',
        '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
        '$out=[Security.Cryptography.ProtectedData]::' + operation +
            '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Convert]::ToBase64String($out))',
    ].join(';');
    const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        input: input.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536,
    });
    if (result.status !== 0 || !result.stdout?.trim()) throw new Error('Windows profile protection unavailable');
    return Buffer.from(result.stdout.trim(), 'base64');
}

let active: { key: Buffer; wrapped: string } | undefined;
const context = Buffer.from('DesktopCommander/remote/result-journal/v3');
export function protectJournal(plaintext: string): string {
    if (process.platform !== 'win32') return plaintext;
    if (!active) {
        const key = randomBytes(32);
        active = { key, wrapped: dpapi('Protect', key).toString('base64') };
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', active.key, iv);
    cipher.setAAD(context);
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return JSON.stringify({ version: 3, wrapped: active.wrapped, iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), ciphertext: data.toString('base64') });
}

export function readSnapshot(text: string) {
    const envelope = JSON.parse(text);
    if (envelope?.version !== 3) return envelope;
    if (typeof envelope.wrapped !== 'string' || envelope.wrapped.length > 65536) throw new Error('Invalid profile key');
    const key = active?.wrapped === envelope.wrapped && active ? active.key
        : dpapi('Unprotect', Buffer.from(envelope.wrapped, 'base64'));
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid protected journal');
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(context);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    const snapshot = JSON.parse(plaintext.toString('utf8'));
    if (snapshot?.version !== 2 || !Array.isArray(snapshot.entries)) throw new Error('Invalid snapshot');
    active = { key, wrapped: envelope.wrapped };
    return snapshot;
}
