/** agy keeps two independent logins. Only the active slot may cross the CLI/ACP boundary. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
const LEGACY = 'antigravity-oauth-token';
const UNIFIED = `${LEGACY}-unified`;
const MARKER = `${UNIFIED}-session`;
// An empty provenance flag distinguishes a pre-seeded sandbox from a copy whose
// CLI owner has since signed out. It contains no token, email or account id.
const CLI_OWNER = '.dsh-cli-login';
function regular(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
        throw new Error(`Antigravity login entry is not a regular file: ${path}`);
    return stat;
}
function token(dir, name) {
    const path = join(dir, name);
    const stat = regular(path);
    return stat && stat.size > 0 ? { path, mtimeMs: stat.mtimeMs } : undefined;
}
function unifiedEnabled(env) {
    return /^(?:1|true|on)?$/i.test((env.AGY_UNIFIED_LOGIN ?? process.env.AGY_UNIFIED_LOGIN ?? '').trim());
}
/** A service may not inherit the SSH variables present at terminal sign-in. */
export function hasFileSession(homeDir, env) {
    const base = join(homeDir, '.gemini');
    try {
        return unifiedEnabled(env) && !regular(join(base, 'antigravity-unified-session'))
            && !!regular(join(base, 'antigravity-cli', MARKER));
    }
    catch {
        return false;
    }
}
/** The CLI's marker selects the slot even when the inactive file has a newer timestamp. */
export function loginFiles(appDir, homeDir, env = {}) {
    const base = join(homeDir, '.gemini');
    const cliDir = join(base, 'antigravity-cli');
    const otherDir = join(base, 'antigravity');
    const enabled = unifiedEnabled(env);
    const forced = (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) === '1';
    const desktop = !forced && enabled && !!regular(join(base, 'antigravity-unified-session'));
    const cliMarked = !!regular(join(cliDir, MARKER));
    const appMarked = !!regular(join(appDir, MARKER));
    const hasCli = cliMarked || !!regular(join(cliDir, LEGACY)) || !!regular(join(cliDir, UNIFIED));
    const otherMarked = !hasCli && !!regular(join(otherDir, MARKER));
    const marked = hasCli ? cliMarked : otherMarked || appMarked;
    const unified = enabled && (desktop || marked);
    const name = unified ? UNIFIED : LEGACY;
    const cli = token(cliDir, name);
    const signedOut = !desktop && !cli && (cliMarked && enabled || !!regular(join(appDir, CLI_OWNER)));
    const other = !hasCli && (!enabled || desktop || otherMarked === unified) ? token(otherDir, name) : undefined;
    const source = cli ?? other;
    // Don't revive a previous account from an inactive ACP slot after a CLI login switch.
    const switching = enabled && !desktop && appMarked !== unified;
    const app = !switching && (!hasCli || cli !== undefined) ? token(appDir, name) : undefined;
    const newest = signedOut ? undefined : (app && (!source || app.mtimeMs > source.mtimeMs) ? app : source);
    return { enabled, forced, desktop, unified, name, cliDir, cli, hasCli, app, newest, signedOut };
}
/** Publish only a complete private copy. Never follow an existing destination symlink. */
function publish(source, destination, previous) {
    if (source.path === destination || (previous && source.mtimeMs < previous.mtimeMs))
        return;
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const temp = `${destination}.${randomUUID()}.tmp`;
    try {
        const data = readFileSync(source.path);
        if (!data.length || regular(source.path)?.mtimeMs !== source.mtimeMs) {
            throw new Error('Antigravity login changed during synchronization; retry the request.');
        }
        // utimes may round away fractions of a millisecond on the destination.
        if (previous && source.mtimeMs - previous.mtimeMs < 1 && data.equals(readFileSync(destination)))
            return;
        writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
        const seconds = source.mtimeMs / 1000;
        utimesSync(temp, seconds, seconds);
        renameSync(temp, destination);
    }
    catch (error) {
        rmSync(temp, { force: true });
        throw error;
    }
}
function setMarker(dir, unified) {
    const path = join(dir, MARKER);
    if (unified && !regular(path))
        writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    if (!unified && regular(path))
        rmSync(path);
}
function canonical(path) {
    const absolute = realpathSync(resolve(path));
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
/** Also reject a sandbox whose .gemini or antigravity-cli links to the real profile. */
function requireChild(root, dir) {
    const path = relative(canonical(root), canonical(dir));
    if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
        throw new Error('Antigravity login directory escapes the account sandbox.');
    }
}
/** Mirror refreshed credentials only to the same account's sandbox, never the machine login. */
export function syncOAuthToken(home, userHome = homedir(), mirrorToCli = false, env) {
    const appDir = join(home, 'agy');
    const files = loginFiles(appDir, userHome, env);
    const { newest, name, cliDir, unified } = files;
    if (!newest) {
        // A desktop login can move back to the OS store after file mode. Only
        // block startup on a missing file when the CLI actually uses file storage.
        return !files.signedOut || (!files.forced && !mirrorToCli && !files.hasCli);
    }
    if (lstatSync(appDir, { throwIfNoEntry: false }))
        requireChild(home, appDir);
    const base = join(userHome, '.gemini');
    if (mirrorToCli && lstatSync(base, { throwIfNoEntry: false })) {
        requireChild(userHome, base);
        const cli = join(base, 'antigravity-cli');
        if (lstatSync(cli, { throwIfNoEntry: false }))
            requireChild(base, cli);
    }
    publish(newest, join(appDir, name), files.app);
    if (files.enabled && !files.desktop)
        setMarker(appDir, unified);
    let mirrored = false;
    if (mirrorToCli) {
        mkdirSync(userHome, { recursive: true, mode: 0o700 });
        if (canonical(userHome) !== canonical(homedir())) {
            publish(newest, join(cliDir, name), files.cli);
            if (files.enabled && !files.desktop && !files.hasCli)
                setMarker(cliDir, unified);
            mirrored = true;
        }
    }
    const owner = join(appDir, CLI_OWNER);
    if ((mirrored || (files.cli && (files.forced || unified))) && !regular(owner)) {
        writeFileSync(owner, '', { flag: 'wx', mode: 0o600 });
    }
    return true;
}
