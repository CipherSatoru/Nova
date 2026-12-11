// Persistent shell session runner for Nova's run_command tool.
// Preserves working directory across sequential commands (like Hermes's terminal_tool)
// and kills entire process groups cleanly on timeout or abort so background children never hang.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

/** Kills a child process and (on POSIX) its entire detached process group cleanly. */
export function killProcessTree(child, platform = process.platform) {
  if (!child?.pid) return;
  try {
    if (platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  const hard = setTimeout(() => {
    try {
      if (platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 1500);
  hard.unref?.();
}

/**
 * Creates a lightweight persistent shell state tracker for a workspace/agent session.
 * - On POSIX bash/zsh/sh: tracks cwd automatically across commands without keeping an idle PTY open.
 * - On explicit `cwd` argument: runs in that directory without mutating session cwd unless `persistCwd` is set.
 * - On Windows / fish / unknown shells: runs directly with process-group cleanup.
 */
export function createShellSession({ initialCwd, shellFor, platform = process.platform }) {
  let sessionCwd = initialCwd || process.cwd();

  const canTrackPosixPwd = (sh) => {
    if (platform === 'win32') return false;
    const base = String(sh || '').split('/').pop();
    return base === 'bash' || base === 'zsh' || base === 'sh' || base === 'dash';
  };

  const runCommand = (command, { cwd, timeoutMs = 120_000, env = process.env, signal = null, reset = false } = {}) => new Promise((resolve) => {
    if (reset) sessionCwd = initialCwd || process.cwd();
    const effectiveCwd = cwd || (fs.existsSync(sessionCwd) ? sessionCwd : (initialCwd || process.cwd()));
    const [sh, baseArgs, baseOpts] = shellFor(command, platform, env);
    const trackPwd = !cwd && canTrackPosixPwd(sh);
    const sentinel = trackPwd ? `__NOVA_PWD_${crypto.randomBytes(6).toString('hex')}__` : null;

    let shArgs = baseArgs;
    if (trackPwd && Array.isArray(baseArgs) && baseArgs.length >= 2) {
      // Preserve exact exit status of the command while printing final pwd after a unique sentinel line.
      const wrapped = `${command}\n__nova_rc=$?\nprintf '\\n%s%s\\n' '${sentinel}' "$PWD"\nexit $__nova_rc`;
      shArgs = [...baseArgs.slice(0, -1), wrapped];
    }

    const detached = platform !== 'win32';
    const child = spawn(sh, shArgs, {
      ...baseOpts,
      cwd: effectiveCwd,
      env,
      detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const MAX_BUF = 256_000;

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_BUF) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_BUF) stderr += chunk.toString('utf8');
    });

    const onAbort = () => {
      aborted = true;
      killProcessTree(child, platform);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
    }, timeoutMs);
    timer.unref?.();

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);

      if (sentinel) {
        const idx = stdout.lastIndexOf(sentinel);
        if (idx !== -1) {
          const rest = stdout.slice(idx + sentinel.length);
          const nl = rest.indexOf('\n');
          const nextPwd = (nl === -1 ? rest : rest.slice(0, nl)).trim();
          if (nextPwd && fs.existsSync(nextPwd)) sessionCwd = nextPwd;
          stdout = (stdout.slice(0, idx) + (nl === -1 ? '' : rest.slice(nl + 1))).replace(/\n$/, '');
        }
      }

      resolve({ stdout, stderr, err, cwd: sessionCwd, timedOut, aborted });
    };

    child.on('error', (err) => finish(err));
    child.on('close', (code, sig) => {
      if (timedOut) {
        const e = new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`);
        e.code = 'ETIMEDOUT';
        e.signal = sig || 'SIGTERM';
        return finish(e);
      }
      if (aborted) {
        const e = new Error('Command aborted');
        e.code = 'ABORT_ERR';
        e.signal = sig || 'SIGTERM';
        return finish(e);
      }
      if (code !== 0) {
        const e = new Error(`Exit ${code ?? sig ?? 1}`);
        e.code = code;
        e.signal = sig;
        return finish(e);
      }
      finish(null);
    });
  });

  return {
    run: runCommand,
    getCwd: () => sessionCwd,
    reset: (dir) => { sessionCwd = dir || initialCwd || process.cwd(); },
  };
}
