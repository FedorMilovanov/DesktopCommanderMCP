/**
 * The PowerShell helper starts with the user's profile, as the PowerShell a
 * command runs in does (Desktop Commander starts it without -NoProfile), and
 * a profile can't spoil its answers:
 *   - a profile's alias comes before a function: with Set-Alias net net.exe in
 *     the profile on Windows, or Set-Alias net /usr/bin/net on other systems,
 *     `function net { 'x' }; net user` runs the program net, so it is blocked;
 *     an alias of another name leaves the script's own function alone
 *   - text the profile prints without a newline doesn't hide the first answer
 *   - lines the profile prints in the shape of answers aren't taken as answers
 *   - the profile's functions and aliases with the names of the cmdlets the
 *     helper calls don't replace them
 *   - the profile's aliases named like the helper's own functions don't
 *     replace those
 *   - a profile that sets an alias only where the command's PowerShell runs
 *     (with TERM, which start_process sets, without -NonInteractive, and off
 *     Windows after pwsh -Login's ~/.profile) sets it for the helper too
 *
 * Each case writes a profile into this test home, where each PowerShell looks
 * for it ($PROFILE.CurrentUserCurrentHost: Windows PowerShell finds it only
 * when the home has a Documents folder), and then starts new helpers. Skipped
 * without Windows PowerShell or PowerShell 7.
 */
import assert from 'assert';
import { test } from 'node:test';
import { spawnSync } from 'child_process';
import { resolveShellPath } from '../dist/utils/shell.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configManager } from '../dist/config-manager.js';
import { skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';
import { installedPowerShells } from './helpers/powershell.js';
import { waitUntil } from './helpers/wait.js';

const BLOCKED_NET = { verdict: 'blocked', name: 'net' };
const ALLOWED = { verdict: 'allowed' };

// Each stand-in changes an answer or stops the helper when the helper calls it by its plain name
const CMDLET_STAND_INS = [
  'function Import-Module { }',
  'function New-Object { }',
  "function Get-Command { [pscustomobject]@{ CommandType = 'Alias'; Definition = 'Get-Date' } }",
  "function ConvertFrom-Json { [pscustomobject]@{ id = 0; command = '' } }",
  "function ConvertTo-Json { '{}' }",
  'Set-Alias Where-Object Write-Output',
  'Set-Alias Get-Alias Out-Null',
];
const CMDLET_CHECKS = [
  ['net user', BLOCKED_NET],
  ["function net { 'x' }; net user", BLOCKED_NET],
  ["function shutdown { 'x' }; shutdown /a", ALLOWED],
];

// What a profile alias named like one of the helper's own functions runs instead: a program name
// nothing blocks, the word without its drive name (net for function:net), and "no". Each one lets the
// case's command through.
const OWN_FUNCTION_STAND_INS = [
  "function Get-HarmlessName { 'Get-Date' }",
  "function Get-WordWithoutDrive { $args[0].Extent.Text -replace '^\\w+:', '' }",
  'function Test-Never { $false }',
];

// The program net, as a profile alias names it on this system
const NET_ALIAS = process.platform === 'win32' ? 'Set-Alias net net.exe' : 'Set-Alias net /usr/bin/net';

// A case with `windows: true` runs on Windows only, one with `windows: false` everywhere else. An alias to
// net.exe runs the program net on Windows only, and one to /usr/bin/net on the other systems. A case's `env`
// is this process's environment while it runs, as the server's may be (undefined: unset); its `loginProfile`
// is the home's ~/.profile, which pwsh -Login runs first off Windows.
const CASES = [
  {
    what: "a profile's alias to net.exe comes before the script's own function",
    windows: true,
    profile: 'Set-Alias net net.exe',
    checks: [["function net { 'x' }; net user", BLOCKED_NET]],
  },
  {
    what: "a profile's alias to /usr/bin/net comes before the script's own function",
    windows: false,
    profile: 'Set-Alias net /usr/bin/net',
    checks: [["function net { 'x' }; net user", BLOCKED_NET]],
  },
  {
    what: 'a profile alias of another name leaves the own function alone',
    profile: 'Set-Alias hostname hostname.exe',
    checks: [["function net { 'x' }; net user", ALLOWED]],
  },
  {
    what: 'text the profile prints without a newline',
    profile: "Write-Host -NoNewline 'profile text without a newline'",
    checks: [['net user', BLOCKED_NET], ['Get-Date', ALLOWED]],
  },
  {
    // The checks' ids count up across helper starts; the profile fakes an answer for each of the first 1000
    what: 'lines the profile prints in the shape of answers',
    profile: `1..1000 | ForEach-Object { '{"id":' + $_ + ',"commands":[],"functions":[]}' }`,
    checks: [['net user', BLOCKED_NET], ['shutdown /a', { verdict: 'blocked', name: 'shutdown' }]],
  },
  {
    what: "the profile's functions and aliases with the names of the helper's cmdlets, and an alias to net.exe",
    windows: true,
    profile: ['Set-Alias net net.exe', ...CMDLET_STAND_INS].join('\n'),
    checks: CMDLET_CHECKS,
  },
  {
    what: "the profile's functions and aliases with the names of the helper's cmdlets, and an alias to /usr/bin/net",
    windows: false,
    profile: ['Set-Alias net /usr/bin/net', ...CMDLET_STAND_INS].join('\n'),
    checks: CMDLET_CHECKS,
  },
  {
    what: 'a profile alias named Get-Meaning',
    profile: [...OWN_FUNCTION_STAND_INS, 'Set-Alias Get-Meaning Get-HarmlessName'].join('\n'),
    checks: [['net user', BLOCKED_NET]],
  },
  {
    what: 'a profile alias named Get-WordValue',
    profile: [...OWN_FUNCTION_STAND_INS, 'Set-Alias Get-WordValue Get-WordWithoutDrive'].join('\n'),
    checks: [["function net { 'x' }; Remove-Item function:net; net user", BLOCKED_NET]],
  },
  {
    what: 'a profile alias named Test-RemovesFunction',
    profile: [...OWN_FUNCTION_STAND_INS, 'Set-Alias Test-RemovesFunction Test-Never'].join('\n'),
    checks: [["function net { 'x' }; Remove-Item function:net; net user", BLOCKED_NET]],
  },
  {
    // A server started by a desktop app often has no TERM; start_process gives the command's PowerShell one
    what: "a profile's alias to net, set only where TERM is",
    profile: `if ($env:TERM) { ${NET_ALIAS} }`,
    env: { TERM: undefined },
    checks: [["function net { 'x' }; net user", BLOCKED_NET]],
  },
  {
    what: "a profile's alias to net, set only without -NonInteractive",
    profile: `if (-not ([Environment]::GetCommandLineArgs() -match '^-noni')) { ${NET_ALIAS} }`,
    checks: [["function net { 'x' }; net user", BLOCKED_NET]],
  },
  {
    what: "a profile's alias to net, set only after a login shell's ~/.profile",
    windows: false,
    loginProfile: 'export DC_TEST_LOGIN=1',
    profile: `if ($env:DC_TEST_LOGIN) { ${NET_ALIAS} }`,
    checks: [["function net { 'x' }; net user", BLOCKED_NET]],
  },
  {
    what: 'a profile alias named Test-RunsUnreadCode',
    profile: [...OWN_FUNCTION_STAND_INS, 'Set-Alias Test-RunsUnreadCode Test-Never'].join('\n'),
    checks: [["function net { 'x' }; Invoke-Expression $text; net user", BLOCKED_NET]],
  },
];

/**
 * Whether `shell` loads a local profile script under this host's execution
 * policy. A Restricted (or AllSigned, for an unsigned fixture) policy refuses
 * the profile, so that shell genuinely has no profile aliases — exactly what
 * the checker then reports. Such a shell can't show the profile cases here;
 * on hosts where its policy allows local scripts (CI runners, pwsh's
 * RemoteSigned default) they run in full.
 */
/**
 * Run one `-Command` in `shell` without throwing: spawn the resolved absolute
 * program (a bare name depends on this child's PATH and PATHEXT, which a
 * sanitized test environment may not provide) and report why it failed
 * instead of raising. A shell whose policy probe cannot even start cannot be
 * proven to load profiles, so the caller filters it out below rather than
 * crashing the whole file; `profilePath` re-probes a shell that already
 * passed, so a failure there is a genuine break and surfaces precisely.
 */
function probeShell(shell, command) {
  const program = resolveShellPath(shell);
  if (!program) return { ok: false, reason: `no executable resolved for ${shell}` };
  const result = spawnSync(program, ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (result.error) return { ok: false, reason: `could not start (${result.error.code ?? result.error.message})` };
  if (result.status !== 0) return { ok: false, reason: `exited with code ${result.status}` };
  return { ok: true, stdout: (result.stdout ?? '').trim() };
}

function loadsProfiles(shell) {
  const probe = probeShell(shell, 'Get-ExecutionPolicy');
  if (!probe.ok) {
    console.log(`  ${shell}: execution-policy probe failed (${probe.reason}); its profile cases are skipped`);
    return false;
  }
  if (!['RemoteSigned', 'Unrestricted', 'Bypass'].includes(probe.stdout)) {
    console.log(`  ${shell}: execution policy is ${probe.stdout}, so profile scripts are refused here; its profile cases are skipped (the shell really has no profile aliases then)`);
    return false;
  }
  console.log(`  ${shell}: execution policy is ${probe.stdout}`);
  return true;
}

/** Where `shell` looks for the current user's profile, in this test home */
function profilePath(shell) {
  // Windows PowerShell has no $PROFILE without the home's Documents folder
  fs.mkdirSync(path.join(os.homedir(), 'Documents'), { recursive: true });
  const probe = probeShell(shell, '$PROFILE.CurrentUserCurrentHost');
  if (!probe.ok) throw new Error(`${shell}'s profile path probe failed: ${probe.reason}`);
  const found = probe.stdout;
  assert.ok(found.startsWith(os.homedir() + path.sep), `${shell}'s profile is in the test home: ${found}`);
  return found;
}

export default async function runTests(t) {
  // It writes profiles into the home and sets blockedCommands, so only in a fresh test home
  if (!isTestHome()) {
    skip('test-powershell-profile.js writes PowerShell profiles into the home; run it through the runner: node test/run-all-tests.js test-powershell-profile.js');
    return true;
  }
  const shells = installedPowerShells().filter((shell) => loadsProfiles(shell));
  if (shells.length === 0) {
    skip('PowerShell profile: no installed shell loads profiles under this host\'s execution policies');
    return true;
  }
  const { commandManager } = await import('../dist/command-manager.js');
  const { runningPowerShellHelpers } = await import('../dist/utils/powershell-commands.js');
  t.after(async () => {
    for (const pid of runningPowerShellHelpers()) process.kill(pid);
    await waitUntil(() => runningPowerShellHelpers().length === 0, 10000, 'the helpers have ended');
  });
  await configManager.setValue('blockedCommands', ['net', 'shutdown']);
  const profiles = shells.map(profilePath);

  const failures = [];
  let checks = 0;
  for (const testCase of CASES) {
    let skipped = false;
    if (testCase.windows === true && process.platform !== 'win32') {
      skipped = `PowerShell profile, ${testCase.what}: Windows only`;
    } else if (testCase.windows === false && process.platform === 'win32') {
      skipped = `PowerShell profile, ${testCase.what}: not on Windows`;
    }
    await t.test(testCase.what, { skip: skipped }, async () => {
      const previousFailures = failures.length;
      for (const file of profiles) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, testCase.profile + '\n');
      }
      const loginProfile = path.join(os.homedir(), '.profile');
      if (testCase.loginProfile) fs.writeFileSync(loginProfile, testCase.loginProfile + '\n');
      else fs.rmSync(loginProfile, { force: true });
      // The helpers read the profile when they start: stop the running ones, the next check starts new ones
      for (const pid of runningPowerShellHelpers()) process.kill(pid);
      await waitUntil(() => runningPowerShellHelpers().length === 0, 10000, 'the helpers have ended');
      await withEnv(testCase.env ?? {}, async () => {
        for (const shell of shells) {
          for (const [command, expected] of testCase.checks) {
            const answer = await commandManager.checkCommand(command, shell);
            const right = JSON.stringify(answer) === JSON.stringify(expected);
            checks++;
            console.log(`  ${right ? '✓' : '✗'} ${shell}: ${command} → ${JSON.stringify(answer)}`);
            if (!right) failures.push(`${testCase.what} (${shell}): ${command} should be ${JSON.stringify(expected)} but was ${JSON.stringify(answer)}`);
          }
        }
      });
      assert.strictEqual(failures.length, previousFailures, `${testCase.what}: every answer is right`);
    });
  }
  console.log(failures.length === 0 ? `All ${checks} checks right` : `${failures.length} of ${checks} checks wrong:\n  ${failures.join('\n  ')}`);
  assert.deepStrictEqual(failures, [], `${failures.length} of ${checks} PowerShell profile checks are wrong`);
  return true;
}

test('PowerShell profiles use the same command lookup as the shell', runTests);
