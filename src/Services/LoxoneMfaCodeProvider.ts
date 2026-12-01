import { on } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { styleText } from 'node:util';

import type { LoxoneAuthError } from '../Errors/LoxoneAuthError.js';

/**
 * Details of a Multi-Factor Authentication login code request, passed to a {@link LoxoneMfaCodeProvider}
 */
interface LoxoneMfaCodeRequest {
  /** Miniserver address the client connects to */
  address: string;
  /** User the login code was sent to */
  username: string;
  /** Masked email address the login code was sent to, e.g. "a***@example.com" */
  to: string | undefined;
  /** Number of digits of the login code, e.g. 6 */
  length: number | undefined;
  /** Time the login code expires, the request is aborted then */
  expiresAt: Date;
  /** Remaining attempts after a wrong code was entered */
  attemptsLeft: number | undefined;
  /** The Miniserver response asking for the code: 460 (sent), 463 (wrong code), 464 (expired, new code sent) or 465 (replaced by a newer code) */
  error: LoxoneAuthError;
  /** Aborted when the login code expires or the client is disconnected */
  signal: AbortSignal;
  /** Logs a message to the client log */
  log: (message: string) => void;
}

/**
 * Supplies the Multi-Factor Authentication login code that the Miniserver sent by email.
 * Resolves with the code (digits only) or rejects to stop authenticating. Should stop waiting when `request.signal`
 * is aborted, the client stops waiting regardless.
 */
type LoxoneMfaCodeProvider = (request: LoxoneMfaCodeRequest) => Promise<string>;

interface FileMfaCodeProviderOptions {
  /** How often the file is checked, defaults to 1000 ms */
  pollIntervalMs?: number;
}

interface ConsoleMfaCodeProviderOptions {
  /** Stream to read the login code from, defaults to process.stdin */
  input?: NodeJS.ReadableStream;
  /** Stream to write the prompt to, defaults to process.stdout */
  output?: NodeJS.WritableStream;
}

function isValidCode(code: string, length: number | undefined): boolean {
  return /^\d+$/.test(code) && (length === undefined || code.length === length);
}

async function readIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Creates a provider that waits for the login code to be written to a file, e.g. for headless or Docker setups:
 * `echo 123456 > /data/mfa-code`. Any existing file is removed before waiting, so a stale code is never used, and the
 * file is removed once read.
 * @param {string} filePath File to read the login code from
 * @param {FileMfaCodeProviderOptions} options (optional) provider options
 * @returns {LoxoneMfaCodeProvider} the provider to set as `mfaCodeProvider` client option
 */
function fileMfaCodeProvider(filePath: string, options: FileMfaCodeProviderOptions = {}): LoxoneMfaCodeProvider {
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  return async (request) => {
    await rm(filePath, { force: true });
    request.log(`Write the login code sent to ${request.to ?? "the user's email address"} to ${filePath} until ${request.expiresAt.toLocaleString()}`);
    for (;;) {
      const code = (await readIfExists(filePath))?.trim();
      // an empty file may still be being written
      if (code) {
        await rm(filePath, { force: true });
        if (isValidCode(code, request.length)) return code;
        request.log(`Ignoring invalid login code in ${filePath}, expected ${request.length ?? 'only'} digits`);
      }
      await sleep(pollIntervalMs, undefined, { signal: request.signal });
    }
  };
}

/**
 * Creates a provider that prompts for the login code on the command line, e.g. for interactive scripts. Prompts again
 * until a valid code is entered, and stops waiting when the code expires, the client is disconnected or the input ends.
 * @param {ConsoleMfaCodeProviderOptions} options (optional) provider options
 * @returns {LoxoneMfaCodeProvider} the provider to set as `mfaCodeProvider` client option
 */
function consoleMfaCodeProvider(options: ConsoleMfaCodeProviderOptions = {}): LoxoneMfaCodeProvider {
  return async (request) => {
    const output = options.output ?? process.stdout;
    const rl = createInterface({ input: options.input ?? process.stdin, output });
    // buffers lines read before they are awaited, e.g. piped input
    const lines = on(rl, 'line', { signal: request.signal, close: ['close'] });
    const digits = request.length === undefined ? '' : `${request.length}-digit `;
    const attempts = request.attemptsLeft === undefined ? '' : `, ${request.attemptsLeft} attempts left`;
    const prompt = `>> Enter the ${digits}login code sent to ${request.to ?? "the user's email address"} (valid until ${request.expiresAt.toLocaleTimeString()}${attempts}): `;
    // colors are only used when the output is a terminal
    rl.setPrompt(styleText(['bold', 'yellow'], prompt, { stream: output }));
    try {
      output.write('\n');
      rl.prompt();
      for await (const [line] of lines) {
        const code = String(line).trim();
        if (isValidCode(code, request.length)) return code;
        output.write(styleText('red', `>> Invalid login code, expected ${request.length ?? 'only'} digits\n`, { stream: output }));
        rl.prompt();
      }
      throw new Error('Input closed before a login code was entered');
    } finally {
      rl.close();
    }
  };
}

export { consoleMfaCodeProvider, fileMfaCodeProvider, isValidCode };
export type { ConsoleMfaCodeProviderOptions, FileMfaCodeProviderOptions, LoxoneMfaCodeProvider, LoxoneMfaCodeRequest };
