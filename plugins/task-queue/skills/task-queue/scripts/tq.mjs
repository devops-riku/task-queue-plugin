#!/usr/bin/env node
/**
 * Task Queue tracker: the AI coding agent logs its own work as tasks in your Task Queue queue, so admins
 * can see it. When a request is new work, the agent opens a task with its own estimate of how long it
 * needs (`start`), and when the work is finished it completes the task with the end date and time
 * (`done`). Follow-up prompts on the same work are added to the open task as notes.
 *
 * In Claude Code, Codex and Gemini CLI the plugin's hooks keep the agent informed (every prompt says whether a
 * task is open and what to run) and close what it leaves open: a conversation idle past the idle limit, one
 * that ends (exit, /clear), or one abandoned without ending, at the time the agent last finished replying.
 *
 *   login --url <Task Queue URL> [--no-browser] [--category <VALUE>]
 *                                                            Sign this machine in through the browser: it prints a
 *                                                            code and opens Task Queue, the user approves it there,
 *                                                            and the tracker receives an API key of its own.
 *   setup --url <api url> --key <api key> [--workspace <id>] [--category <VALUE>]
 *   set <workspace|category|estimate|idle|prompt-text> <value>
 *   workspaces | status | enable | disable
 *   start [--session <id>] --estimate <minutes> [--description "<text>"] [--folder "<project>[ / <subproject>]"] [--parent <task number>] "<title>"
 *                                                            Open and start a task (with --parent, as a subtask
 *                                                            of that task).
 *   note [--session <id>] "<text>"                           Add a note to the open task.
 *   pause [--session <id>] | resume [--session <id>]         Pause the open task (its worked time stops while
 *                                                            nobody works on it), or resume it. The next prompt
 *                                                            resumes a paused task on its own.
 *   done [--session <id>] "<summary>"                        Complete it now (alias: finish).
 *   move [<task number or id>] "<column>" [--folder "<project>[ / <subproject>]"] [--reason "<why>"]
 *                                                            Move a task (the open one when none is named) to a board
 *                                                            column, as dragging it on the board does, and/or file it
 *                                                            in another project.
 *   assign [<task number or id>] <email|me|none> [--reason "<why>"]
 *                                                            Assign a task to a member, to yourself, or back to the pool.
 *   projects                                                 List the projects and subprojects, each as --folder
 *                                                            takes it. Read only.
 *   show <task number or id>                                 Print a task with its comments and files, and say when it
 *                                                            was reassigned to its assignee (read the comments first).
 *   delete <task number or id>                               Delete a task in Task Queue (needs Delete tasks there).
 *                                                            Only when the user asks: it can't be undone.
 *   delete-comment <task number or id> <comment id>          Delete one comment on a task, with its files (yours, or
 *                                                            anyone's with Edit tasks). show prints the ids. Only when
 *                                                            the user asks: it can't be undone.
 *   hook <prompt|stop|session-start|session-end|approve> [--host claude|codex|gemini]
 *                                                            Hook entry points: JSON on stdin, never fail.
 *
 * In Claude Code and Codex the agent never has to ask before running the tracker: a hook approves exactly one
 * run of it, with nothing chained, piped, redirected or substituted. `delete` and `delete-comment` are the
 * exceptions: they can't be undone, so the agent's own permission rules decide, as for any other command. Gemini CLI doesn't let an extension
 * approve commands, so there the user approves them (or allows them with their own policy).
 *
 * When Task Queue can't be reached, nothing fails: tasks opened, notes and completions are kept in
 * ~/.task-queue/outbox, and the hooks quietly check for Task Queue again (at most every RETRY_MS) and send
 * everything kept, in order, once it answers. `status` checks at once.
 *
 * Settings live in ~/.task-queue/config.json (TASK_QUEUE_HOME moves the folder), with a copy of this script
 * at ~/.task-queue/tq.mjs so the commands have a stable path. The environment variables TASK_QUEUE_URL,
 * TASK_QUEUE_API_KEY, TASK_QUEUE_WORKSPACE and TASK_QUEUE_CATEGORY override the settings. No dependencies:
 * Node 18 or later.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.TASK_QUEUE_HOME || path.join(os.homedir(), '.task-queue');
const CONFIG = path.join(HOME, 'config.json');
const SESSIONS = path.join(HOME, 'sessions');
const LOG = path.join(HOME, 'tracker.log');
const STABLE = path.join(HOME, 'tq.mjs');
const CHECK_INS = path.join(HOME, 'check-ins.json');
// Changes Task Queue didn't get because it couldn't be reached: one file each, sent oldest first once it answers.
const OUTBOX = path.join(HOME, 'outbox');
// Tasks opened from the outbox, by the local ref they had until then: their id and number in Task Queue.
const OPENED = path.join(HOME, 'opened.json');
// When the last try to send the outbox failed, and why.
const SYNC = path.join(HOME, 'sync.json');
// Held while one process sends the outbox, so two conversations never send the same change twice.
const SYNC_LOCK = path.join(HOME, 'sync.lock');
// The plugin's version, reported in check-ins. Keep it the same as the plugin and extension manifests.
const VERSION = '1.15.0';
/** Commands that can't be undone: the approve hook leaves them to the agent's own permission rules. */
const NEVER_APPROVED = ['delete', 'delete-comment'];
const TIMEOUT_MS = 5000;
// Check-ins run while a session starts, so they give up sooner than other calls.
const CHECK_IN_TIMEOUT_MS = 2500;
// After a server says it has no check-in endpoint, wait this long before trying it again.
const UNSUPPORTED_RETRY_MS = 24 * 60 * 60 * 1000;
// After Task Queue didn't answer, hooks wait this long before checking again, so they stay quick while it's down.
const RETRY_MS = 30 * 1000;
// A pass over the outbox starts no change after this long; the rest goes on the next one. Hooks get less: one
// change can take three calls, and all of it has to fit in the 20 seconds the agents give a hook.
const SYNC_BUDGET_MS = 10 * 1000;
const HOOK_SYNC_BUDGET_MS = 2 * 1000;
// A lock older than this was left by a process that died while sending.
const LOCK_STALE_MS = 60 * 1000;
// Opened tasks are remembered this long, past any conversation that could still name them by their ref.
const OPENED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// Used when `start` is given no estimate.
const DEFAULT_ESTIMATE = 30;
// The longest estimate the tracker sends (8 hours); longer work is split into several tasks. This only guards
// against casually inflated estimates: the Task Queue server must enforce its own limit.
const MAX_ESTIMATE = 8 * 60;
// Minutes a conversation may sit idle with a task open; the next prompt after that closes it.
const DEFAULT_IDLE = 60;
// Conversations that never ended properly (a closed terminal) are closed by the next session after this.
const ABANDONED_MS = 12 * 60 * 60 * 1000;
const TITLE_MAX = 200;
const FOLDER_MAX = 60;
const PARENT_MAX = 64;
// A task's description takes 20,000 characters: the agent's own summary, the user's request, then the footer.
const SUMMARY_MAX = 2000;
const PROMPT_MAX = 16000;
const COMMENT_MAX = 5000;
const NOTE_MAX = 4000;
const REASON_MAX = 1000;
const MANUAL = 'manual';

/** How the agent runs this tracker: the stable copy, quoted only when the path needs it. */
const STABLE_POSIX = STABLE.replace(/\\/g, '/');
const COMMAND = /\s/.test(STABLE_POSIX) ? `node "${STABLE_POSIX}"` : `node ${STABLE_POSIX}`;

// ------------------------------------------------------------------ files

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, data, { secret = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: secret ? 0o600 : 0o644 });
  if (secret) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows keeps files in the user profile private already.
    }
  }
}

function log(event, message) {
  try {
    fs.mkdirSync(HOME, { recursive: true });
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 256 * 1024) {
      fs.writeFileSync(LOG, fs.readFileSync(LOG, 'utf8').slice(-128 * 1024));
    }
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${event} ${message}\n`);
  } catch {
    // Logging must never break the agent.
  }
}

/** Keeps ~/.task-queue/tq.mjs the same as this script, so the agent's commands survive plugin updates. */
function syncStableCopy() {
  try {
    const self = fileURLToPath(import.meta.url);
    if (path.resolve(self) === path.resolve(STABLE)) return;
    const code = fs.readFileSync(self);
    if (fs.existsSync(STABLE) && fs.readFileSync(STABLE).equals(code)) return;
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(STABLE, code);
  } catch (err) {
    log('sync', `failed: ${err.message}`);
  }
}

/** This tracker's paths, as compared: the stable copy and the plugin's own (setup and status run from it). */
const TRACKERS = [STABLE, fileURLToPath(import.meta.url)].map((p) => path.resolve(p).replace(/\\/g, '/').toLowerCase());

/** Whether a shell command (Bash or PowerShell) is exactly one run of this tracker: `node <tracker> <args>`,
 * with nothing chained, piped, redirected, substituted or escaped, so approving it can't approve anything else.
 * Anything doubtful returns false and goes through Claude Code's normal permission check instead, and so does
 * `delete`, which can't be undone. */
function isTrackerCommand(command) {
  const tokens = [];
  let token = null;
  let quote = null;
  for (const ch of String(command ?? '').trim()) {
    // Never inside or outside quotes: newlines, escapes, and $ or backtick substitution (both shells).
    if ('\r\n\\`$'.includes(ch)) return false;
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      token ??= '';
    } else if (/\s/.test(ch)) {
      if (token !== null) tokens.push(token);
      token = null;
    } else if (';&|<>(){}'.includes(ch)) {
      return false; // chaining, pipes, redirects, subshells and PowerShell's (…) arguments
    } else {
      token = (token ?? '') + ch;
    }
  }
  if (quote) return false;
  if (token !== null) tokens.push(token);
  if (!/^node(\.exe)?$/i.test(tokens[0] ?? '') || !tokens[1]) return false;
  const target = path.resolve(tokens[1].replace(/^~(?=\/)/, os.homedir())).replace(/\\/g, '/').toLowerCase();
  return TRACKERS.includes(target) && !NEVER_APPROVED.includes(parseArgs(tokens.slice(2)).rest[0]);
}

const stateFile = (session) => path.join(SESSIONS, `${String(session).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

/** One conversation's state: its open task (if any), its pending prompt, and when it was last active. A task
 * opened while Task Queue couldn't be reached gets its id and number here once the outbox has opened it. */
function readState(session) {
  const state = readJson(stateFile(session)) ?? {};
  const made = state.task && !state.task.number && state.task.ref ? opened(state.task.ref) : null;
  if (made) state.task = { ...state.task, id: made.id, number: made.number };
  return state;
}
const writeState = (session, state) => writeJson(stateFile(session), state);

// ------------------------------------------------------------------ settings

/** The API base (…/api/v1) from whatever the user pasted: the base, the /my/tasks link, or the bare server. */
function normalizeUrl(raw) {
  let url = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) throw new Error(`"${raw}" isn't a URL. It should look like http://localhost:8000/api/v1.`);
  url = url.replace(/\/my\/tasks(\/.*)?$/i, '');
  const at = url.toLowerCase().indexOf('/api/v1');
  return at >= 0 ? url.slice(0, at + '/api/v1'.length) : `${url}/api/v1`;
}

function loadSettings() {
  const file = readJson(CONFIG) ?? {};
  const env = process.env;
  return {
    file,
    url: env.TASK_QUEUE_URL ? normalizeUrl(env.TASK_QUEUE_URL) : file.url,
    key: env.TASK_QUEUE_API_KEY || file.key,
    workspace: env.TASK_QUEUE_WORKSPACE || file.workspace || null,
    category: env.TASK_QUEUE_CATEGORY || file.category || null,
    estimate: Math.min(Number(file.estimate || DEFAULT_ESTIMATE), MAX_ESTIMATE),
    idle: Number(file.idle || DEFAULT_IDLE),
    promptText: file.promptText ?? true,
    // File each task in a folder named after the project the agent works in.
    folders: file.folders ?? true,
    // Off only when the user turned it off; environment-only setups count as on.
    enabled: file.enabled ?? true,
  };
}

const connected = (s) => Boolean(s.url && s.key);
const ready = (s) => connected(s) && Boolean(s.category);
const maskKey = (key) => (key ? `${key.slice(0, 8)}…` : 'not set');

function saveSettings(changes) {
  const next = { ...(readJson(CONFIG) ?? {}), ...changes };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  writeJson(CONFIG, next, { secret: true });
  return loadSettings();
}

// ------------------------------------------------------------------ the API

class ApiError extends Error {
  constructor(status, code, message, serverTime) {
    super(message);
    this.status = status;
    this.code = code;
    this.serverTime = serverTime;
  }
}

async function api(s, method, route, body, timeout = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(s.url + route, {
      method,
      headers: { Authorization: `Bearer ${s.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new ApiError(0, 'UNREACHABLE', `Task Queue at ${s.url} didn't answer (${err.cause?.code ?? err.name}).`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: reported below.
  }
  if (!res.ok) {
    const details = Array.isArray(data?.details)
      ? `: ${data.details.map((d) => `${(d.loc ?? []).slice(-1)[0] ?? 'body'} ${d.msg}`).join('; ')}`
      : '';
    throw new ApiError(res.status, data?.code ?? `HTTP_${res.status}`, `${data?.message ?? text.slice(0, 200)}${details}`, res.headers.get('date'));
  }
  return data;
}

/** Task Queue didn't answer, or the proxy in front of it says it's down: worth trying again later. Anything else
 * (a revoked key, a refused field) won't change by waiting. */
const unreachable = (err) => err instanceof ApiError && [0, 502, 503, 504].includes(err.status);

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A project's name or its path, as in "Platform / API". Each level is clipped on its own, so a long name can't cut
 * the levels after it off. */
const folderPath = (text) => text.split('/').map((level) => clip(level.trim(), FOLDER_MAX)).join(' / ');

/** The project a working directory belongs to: its git repository's folder name, or else the directory's own.
 * None for the home directory or a drive root, which aren't projects. */
function projectOf(cwd) {
  if (!cwd) return '';
  const start = path.resolve(cwd);
  let root = start;
  for (let dir = start, i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      root = dir;
      break;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (root === path.dirname(root) || path.resolve(root) === path.resolve(os.homedir())) return '';
  return clip(path.basename(root).trim(), FOLDER_MAX);
}

/** The later of two instants, as the string to send (ended_at can't be before started_at). */
function notBefore(at, floor) {
  const a = Date.parse(at);
  const f = Date.parse(floor);
  // Equal to the millisecond is not later: the start may carry microseconds the end lacks, so send the start itself.
  return Number.isNaN(f) || a > f ? new Date(a).toISOString() : floor;
}

/** Tells Task Queue which agent this tracker runs in, its version and whether tracking is on, so admins can see
 * on the audit log when it's paused, resumed, or goes silent (removed). Nothing else is sent. Never throws and
 * never prints: a failure is only logged, and a server without the endpoint is left alone for a day. */
async function checkIn(s, host) {
  if (!connected(s)) return false;
  const seen = readJson(CHECK_INS) ?? {};
  if (seen.unsupportedAt && Date.now() - Date.parse(seen.unsupportedAt) < UNSUPPORTED_RETRY_MS) return false;
  try {
    const body = { host, version: VERSION, enabled: s.enabled };
    if (s.workspace) body.workspace_id = s.workspace;
    const { recorded } = await api(s, 'POST', '/my/tracker', body, CHECK_IN_TIMEOUT_MS);
    if (recorded?.length) log('check-in', `${host}: ${recorded.join(', ')}`);
    writeJson(CHECK_INS, { hosts: [...new Set([...(seen.hosts ?? []), host])] });
    return true;
  } catch (err) {
    if (err.status === 404 && !/workspace/i.test(err.message)) {
      // An older Task Queue without /my/tracker. (A workspace that's gone is a 404 too, and is logged each time.)
      writeJson(CHECK_INS, { ...seen, unsupportedAt: new Date().toISOString() });
      log('check-in', 'this Task Queue has no check-in endpoint; trying again in a day');
    } else {
      log('check-in', `${host} failed: ${err.code} ${err.message}`);
    }
    return false;
  }
}

/** Checks in once per conversation, from SessionStart or the first prompt, whichever runs first. One attempt,
 * whatever the outcome, so a slow server delays one prompt at most; the next conversation tries again. Before
 * setup there is nothing to send, so the first prompt after setup checks in. */
async function checkInOnce(session, s, host) {
  const state = readState(session);
  if (state.checkedIn || !connected(s)) return;
  writeState(session, { ...state, checkedIn: true });
  await checkIn(s, host);
}

/** Reports a change made by command (enable, disable) for every agent this tracker has checked in from.
 * Returns whether Task Queue got it. */
async function checkInEverywhere(s) {
  let reported = false;
  for (const host of (readJson(CHECK_INS) ?? {}).hosts ?? []) reported = (await checkIn(s, host)) || reported;
  return reported;
}

/** The note for a task the agent never marked done: why it was closed, and the agent's last reply. */
const unfinished = (state, why) => `Not marked done: ${why}${state.lastReply ? `\n\nLast reply: ${state.lastReply}` : ''}`;

const lastActive = (state) => Date.parse(state.lastActivity ?? state.task?.startedAt ?? 0);
const minutes = (from, to) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60000));
const when = (iso) =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
/** A task by its number, or by its title while it's still waiting in the outbox. */
const named = (task) => task.number ?? `"${task.title}"`;

/** Which API key a task or change belongs to: a short hash of it, never the key itself. The key alone decides the
 * account and workspace, so the same key at another address of the same Task Queue still counts as the same. */
const keyIdOf = (s) => createHash('sha256').update(String(s.key)).digest('hex').slice(0, 16);
/** Opened with another API key, which this one can't see. Tasks from before 1.7.1 carry no keyId and count as the
 * current key's. */
const foreign = (s, task) => Boolean(task?.keyId) && task.keyId !== keyIdOf(s);

/** The conversation's state, without its task when that was opened with another API key (the key changed by hand
 * or in the environment, not through setup): nothing is sent for it under this key, and new work opens a new task. */
function ownState(s, session) {
  const state = readState(session);
  if (!foreign(s, state.task)) return state;
  log('key', `${named(state.task)} was opened with another API key: left as it is there`);
  const next = { ...state, task: null };
  writeState(session, next);
  return next;
}

/** What closing a task came to, for the log. */
const ended = (closed) =>
  closed.foreign ? 'left as it is (opened with another API key)'
    : closed.gone ? 'already closed or not found in Task Queue'
      : closed.kept ? 'completion kept until Task Queue answers'
        : 'completed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The task a number (TASK-000120, any case) or an id names, as { id, number, title }, or null when there's none.
 * An id is read directly; a number is looked up among the tasks assigned to you. */
async function findTask(s, ref) {
  if (UUID.test(ref)) {
    try {
      const doc = await api(s, 'GET', `/my/tasks/${ref}`);
      return { id: ref, number: doc.task.task_number, title: doc.task.title };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }
  try {
    const doc = await api(s, 'GET', `/my/tasks/by-number/${encodeURIComponent(ref)}`);
    return { id: doc.link.url.split('/').pop(), number: doc.task.task_number, title: doc.task.title };
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  // Not found, or a Task Queue without lookup by number: the tasks assigned to you.
  const list = await api(s, 'GET', '/my/tasks?status=all');
  const task = (list.tasks ?? []).find((t) => t.task_number.toUpperCase() === ref.toUpperCase());
  return task ? { id: task.id, number: task.task_number, title: task.title } : null;
}

/** After a task was deleted: a conversation that had it open has no task now. */
function forgetTask(id) {
  const names = fs.existsSync(SESSIONS) ? fs.readdirSync(SESSIONS).filter((f) => f.endsWith('.json')) : [];
  for (const name of names) {
    const session = name.slice(0, -'.json'.length);
    const state = readState(session);
    if (state.task?.id !== id) continue;
    writeState(session, { ...state, task: null });
    log('delete', `${named(state.task)} was deleted: no task is open in ${session} now`);
  }
}

// ------------------------------------------------------------------ the outbox

/** The changes waiting in the outbox, oldest first. */
function pending() {
  try {
    return fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

/** Writes a file whole or not at all, so another process never reads half of it. */
function writeWhole(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  fs.writeFileSync(part, JSON.stringify(data));
  fs.renameSync(part, file);
}

let queued = 0;
/** Keeps a change for when Task Queue answers again. Files are named by time, so they list in the order made. */
function enqueue(change) {
  writeWhole(path.join(OUTBOX, `${String(Date.now()).padStart(15, '0')}-${process.pid}-${String(queued++).padStart(4, '0')}.json`), change);
}

/** The task a ref names, once the outbox has opened it in Task Queue: its id, number, title and start there. */
const opened = (ref) => (readJson(OPENED) ?? {})[ref] ?? null;

function rememberOpened(ref, made) {
  try {
    const now = Date.now();
    const all = Object.entries(readJson(OPENED) ?? {}).filter(([, t]) => now - Date.parse(t.at) < OPENED_KEEP_MS);
    writeWhole(OPENED, { ...Object.fromEntries(all), [ref]: { ...made, at: new Date(now).toISOString() } });
  } catch (err) {
    log('sync', `could not remember ${made.number}: ${err.message}`);
  }
}

const describe = (change) => `${change.op} of ${change.body ? `"${change.body.title}"` : change.id ?? change.ref}`;

function failed(err) {
  writeJson(SYNC, { failedAt: new Date().toISOString(), status: err.status, error: `${err.code}: ${err.message}` });
}

/** Takes the outbox for this process. False while another one is sending it. */
function lockOutbox() {
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.closeSync(fs.openSync(SYNC_LOCK, 'wx'));
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return false;
      try {
        if (Date.now() - fs.statSync(SYNC_LOCK).mtimeMs < LOCK_STALE_MS) return false;
        fs.rmSync(SYNC_LOCK, { force: true }); // left by a process that died while sending
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Whether Task Queue refused a new task because of its parent: that task can't take subtasks (it's a subtask, closed,
 * cancelled or full), it isn't there, the account may not add subtasks, or (an older Task Queue) the field is unknown. */
function parentRefused(err) {
  if (['SUBTASK_DEPTH', 'TOO_MANY_SUBTASKS', 'TASK_CLOSED', 'INVALID_TRANSITION'].includes(err.code)) return true;
  if (err.status === 403 || err.status === 404) return true;
  return err.status === 422 && /parent/i.test(err.message);
}

/** Whether Task Queue refused a new task because of its project: a path it can't make, one it couldn't make just then,
 * or (an older Task Queue) the field is unknown. */
function folderRefused(err) {
  if (['FOLDER_NOT_FOUND', 'FOLDER_TOO_DEEP', 'FOLDER_NAME_TAKEN'].includes(err.code)) return true;
  return err.status === 422 && /folder/i.test(err.message);
}

/** Adds the task of an 'open' change. What Task Queue refuses that the task can do without is dropped and the add
 * tried again, and the change says why: a project that can't be used (`change.folderRefused`), or a parent that can't
 * take it, so the task is filed on its own (`change.parentRefused`). */
async function addTask(s, change) {
  for (;;) {
    try {
      return await api(s, 'POST', '/my/tasks', change.body);
    } catch (err) {
      if (change.body.folder && folderRefused(err)) {
        log('start', `not filed in "${change.body.folder}": ${err.code} ${err.message}`);
        change.folderRefused = err.message;
        delete change.body.folder;
      } else if (change.body.parent && parentRefused(err)) {
        log('start', `not filed under ${change.body.parent}: ${err.code} ${err.message}`);
        change.parentRefused = err.message;
        delete change.body.parent;
      } else {
        throw err;
      }
    }
  }
}

/** Makes one change in Task Queue: opens a task (adds it, then starts it), notes on one, or completes one. A task
 * opened from the outbox is named by its ref until then. Returns 'sent', or 'gone' when the task was closed or
 * removed in the app meanwhile. `added` is told as soon as Task Queue has added a task, before it's started. */
async function send(s, change, added = () => {}) {
  const post = (id, body) => api(s, 'POST', `/my/tasks/${id}`, body);
  if (change.op === 'open') {
    if (!change.made) {
      const doc = await addTask(s, change);
      // The id, not link.url: that carries the server's public address, which may differ from the configured one.
      const id = doc.link.url.split('/').pop();
      change.made = {
        id,
        number: doc.task.task_number,
        title: doc.task.title,
        startedAt: doc.task.queue_entered_at,
        parent: doc.task.parent?.task_number ?? null,
      };
      added(change);
    }
    // Task Queue can't start a task before it got it, so work begun while it couldn't be reached says when.
    const { id, startedAt } = change.made;
    const late = Date.parse(startedAt) - Date.parse(change.startedAt) >= 60_000;
    const comment = `Started ${change.startedAt}, while Task Queue couldn't be reached. It got the task at ${startedAt}.`;
    await post(id, { started_at: startedAt, ...(late ? { comment } : {}) });
    return 'sent';
  }
  const made = change.ref ? opened(change.ref) : null;
  const id = change.id ?? made?.id;
  try {
    if (!id) throw new ApiError(404, 'NOT_FOUND', 'Its task was never opened in Task Queue.');
    if (change.op === 'note') {
      await post(id, { comment: change.text });
      return 'sent';
    }
    if (change.op === 'pause' || change.op === 'resume') {
      try {
        await post(id, { paused: change.op === 'pause' });
      } catch (err) {
        // Not in progress (or blocked for a reason, which a person resumes), or a Task Queue without pausing.
        if (err.code === 'INVALID_TRANSITION' || err.status === 422) {
          log(change.op, `${made?.number ?? id}: ${err.code} ${err.message}`);
          return err.status === 422 ? 'unsupported' : 'refused';
        }
        throw err;
      }
      return 'sent';
    }
    // Nor end it before it started: work finished while Task Queue couldn't be reached says when, too.
    const floor = made?.startedAt ?? change.startedAt;
    const body = { ended_at: notBefore(change.endedAt, floor) };
    const note = made && Date.parse(change.endedAt) < Date.parse(made.startedAt)
      ? `${change.note ?? 'Done.'}\n\nWorked on from ${change.startedAt} to ${change.endedAt}, while Task Queue couldn't be reached.`
      : change.note;
    if (note) body.completion_note = clip(note, NOTE_MAX);
    try {
      await post(id, body);
    } catch (err) {
      if (!(err.status === 422 && /in the future/.test(err.message) && err.serverTime)) throw err;
      // This machine's clock runs ahead of the server's: end it at the server's time instead.
      body.ended_at = notBefore(new Date(err.serverTime).toISOString(), floor);
      await post(id, body);
    }
    change.endedAt = body.ended_at;
    return 'sent';
  } catch (err) {
    // Completed, removed or blocked in the app meanwhile: nothing left for the tracker to do.
    if (!['TASK_CLOSED', 'NOT_FOUND', 'INVALID_TRANSITION'].includes(err.code)) throw err;
    log(change.op, `${made?.number ?? id ?? change.ref}: ${err.code} ${err.message}`);
    return 'gone';
  }
}

/** Sends what's waiting in the outbox, oldest first, once Task Queue answers. Quiet: only the log says what
 * happened. Hooks skip the try for RETRY_MS after one that failed, so they don't keep waiting on a Task Queue
 * that's down. Commands set `now`: they try at once, and may take longer. */
async function sync(s, { now = false } = {}) {
  if (!connected(s) || !pending().length) return;
  const last = readJson(SYNC);
  if (!now && last && Date.now() - Date.parse(last.failedAt) < RETRY_MS) return;
  if (!lockOutbox()) return; // another conversation is sending them
  const until = Date.now() + (now ? SYNC_BUDGET_MS : HOOK_SYNC_BUDGET_MS);
  const seen = new Set();
  let sent = 0;
  try {
    // Listed again after each pass: other conversations may add changes meanwhile.
    passes: for (let names = pending(); (names = names.filter((n) => !seen.has(n))).length; names = pending()) {
      for (const name of names) {
        if (Date.now() > until) break passes; // the rest goes on the next try
        seen.add(name);
        const file = path.join(OUTBOX, name);
        const change = readJson(file);
        try {
          if (change && foreign(s, change)) {
            // Kept under another API key: this one can't see its task, and would open new ones in the wrong place.
            log('sync', `dropped the ${describe(change)}: it was made with another API key`);
          } else if (change) {
            // Added but not yet started is written down at once, so even a killed hook never adds it twice.
            await send(s, change, () => writeWhole(file, change));
            if (change.op === 'open') rememberOpened(change.ref, change.made);
            sent++;
          }
        } catch (err) {
          if (unreachable(err) || [401, 403].includes(err.status)) {
            // Down again, or the key or access needs fixing: kept, and tried again later.
            if (!last) log('sync', `Task Queue didn't answer (${err.code}); ${pending().length} changes kept`);
            failed(err);
            return;
          }
          // Refused for good (a removed category, say): waiting won't help.
          log('sync', `dropped the ${describe(change)}: ${err.code} ${err.message}`);
        }
        fs.rmSync(file, { force: true });
      }
    }
    fs.rmSync(SYNC, { force: true });
  } finally {
    fs.rmSync(SYNC_LOCK, { force: true });
    if (sent) log('sync', `Task Queue answered: sent ${sent} kept change${sent === 1 ? '' : 's'}, ${pending().length} still waiting`);
  }
}

/** Sends a change now, or keeps it in the outbox when Task Queue can't be reached or older changes are still
 * waiting there (those go first). Returns 'sent', 'gone' or 'kept'; any other failure is thrown. */
async function deliver(s, change, { flush = true } = {}) {
  change.keyId ??= keyIdOf(s);
  if (flush) await sync(s);
  if (!pending().length) {
    try {
      return await send(s, change);
    } catch (err) {
      if (!unreachable(err)) throw err;
      log(change.op, `Task Queue didn't answer (${err.code}): the ${describe(change)} is kept until it does`);
      failed(err);
    }
  }
  enqueue(change);
  return 'kept';
}

// ------------------------------------------------------------------ tasks

/** Creates a task in the user's own queue with the agent's estimate and starts it at once. While Task Queue can't
 * be reached the task is kept in the outbox, without a number until it's sent. */
async function openTask(s, session, { title, estimate, description, folder, parent }) {
  const state = readState(session);
  if (state.task) await closeTask(s, session, unfinished(state, 'closed when new work started.'), state.lastStop);
  const body = { title: clip(title, TITLE_MAX), category: s.category, estimate_minutes: estimate };
  if (s.workspace) body.workspace_id = s.workspace;
  if (description) body.description = description;
  if (folder) body.folder = folder;
  if (parent) body.parent = parent;
  const change = { op: 'open', ref: randomUUID(), body, startedAt: new Date().toISOString() };
  await deliver(s, change);
  const made = change.made;
  const task = {
    ref: change.ref, id: made?.id ?? null, number: made?.number ?? null, title: made?.title ?? body.title, estimate,
    startedAt: made?.startedAt ?? change.startedAt, keyId: change.keyId,
  };
  writeState(session, { ...readState(session), task, prompt: null, lastActivity: task.startedAt });
  // Not kept in the session's state: only what start reports.
  return { ...task, parent: made?.parent ?? null, parentRefused: change.parentRefused ?? null, folderRefused: change.folderRefused ?? null };
}

/** Adds a note to the open task: 'sent', 'kept' for later, 'gone' when it was closed or removed in the app, or
 * 'foreign' when it was opened with another API key (nothing is sent). */
const noteTask = async (s, task, text) =>
  foreign(s, task) ? 'foreign' : deliver(s, { op: 'note', id: task.id ?? null, ref: task.ref ?? null, text: clip(text, COMMENT_MAX) });

/** Pauses (`paused` true) or resumes the open task: 'sent', 'kept' for later, 'gone' (closed or removed in the app),
 * 'refused' (not in progress, or blocked for a reason), 'unsupported' (a Task Queue without pausing) or 'foreign'. */
const holdTask = async (s, task, paused) =>
  foreign(s, task) ? 'foreign' : deliver(s, { op: paused ? 'pause' : 'resume', id: task.id ?? null, ref: task.ref ?? null });

/** A new prompt is work again: resumes the open task if it was paused in Task Queue meanwhile (a no-op otherwise).
 * Quick and quiet: skipped while Task Queue was just found down, never kept for later, never fails the hook. */
async function resumeOnPrompt(s, task) {
  if (!task?.id || foreign(s, task) || !connected(s)) return;
  const down = readJson(SYNC);
  if (down && Date.now() - Date.parse(down.failedAt) < RETRY_MS) return;
  try {
    await api(s, 'POST', `/my/tasks/${task.id}`, { paused: false }, CHECK_IN_TIMEOUT_MS);
  } catch (err) {
    // An older Task Queue (422), a task blocked for a reason, closed or removed: the stop hook sorts those out.
    if (!unreachable(err) && err.status !== 422) log('prompt', `resume ${task.number ?? task.id}: ${err.code} ${err.message}`);
  }
}

/** Completes the conversation's open task at `at` (default now). Returns it with its end time and what came of it:
 * `kept` for later, `gone` (already closed or not found in Task Queue), or `foreign` (opened with another API key,
 * so nothing was sent); or null when no task is open. Either way the conversation has no task afterwards. */
async function closeTask(s, session, note, at, { flush = true } = {}) {
  const state = readState(session);
  const task = state.task;
  if (!task) return null;
  if (foreign(s, task)) {
    writeState(session, { ...state, task: null });
    return { ...task, endedAt: null, foreign: true };
  }
  const change = { op: 'close', id: task.id ?? null, ref: task.ref ?? null, startedAt: task.startedAt, endedAt: notBefore(at ?? new Date().toISOString(), task.startedAt) };
  if (note) change.note = clip(note, NOTE_MAX);
  const outcome = await deliver(s, change, { flush });
  writeState(session, { ...readState(session), task: null });
  return { ...task, endedAt: change.endedAt, kept: outcome === 'kept', gone: outcome === 'gone' };
}

/** Before setup switches to another API key: sends what the outbox holds under the old one, then
 * closes every conversation's open task there, at its last reply. Returns the tasks closed and those it couldn't
 * close (the old key was refused, or Task Queue didn't answer). */
async function handOver(old) {
  const closed = [];
  const left = [];
  await sync(old, { now: true });
  if (!fs.existsSync(SESSIONS)) return { closed, left };
  for (const name of fs.readdirSync(SESSIONS).filter((f) => f.endsWith('.json'))) {
    const session = name.slice(0, -'.json'.length);
    const state = readState(session);
    if (!state.task || foreign(old, state.task)) continue;
    try {
      const done = await closeTask(old, session, unfinished(state, 'closed when the tracker switched to another API key.'), state.lastStop ?? state.lastActivity, { flush: false });
      if (done.kept) left.push(done);
      else if (!done.gone) closed.push(done);
      log('setup', `${named(done)} ${ended(done)} (switched API key)`);
    } catch (err) {
      writeState(session, { ...readState(session), task: null });
      left.push(state.task);
      log('setup', `closing ${named(state.task)} under the old API key failed: ${err.code} ${err.message}`);
    }
  }
  return { closed, left };
}

// ------------------------------------------------------------------ hooks

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

/** The agents that run these hooks (`--host`). Claude Code by default, so existing installs keep working. */
const HOSTS = ['claude', 'codex', 'gemini'];

/** Adds `text` to the agent's context. Gemini reads only JSON from a hook's stdout; the others take plain text. */
function tell(host, event, text) {
  if (host === 'gemini') {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
  } else {
    process.stdout.write(`${text}\n`);
  }
}

/** What the agent is told with each prompt: where the work stands and the exact commands to run. */
function guidance(session, task, project) {
  const start = `${COMMAND} start --session ${session} --estimate <minutes> --description "<what the work is and why, in one or two sentences>" "<short title>"`;
  const done = `${COMMAND} done --session ${session} "<one-line summary of what you did>"`;
  // Admins read these. One line without $, backticks or backslashes also keeps the command auto-approved.
  const fields = [
    '  Write the title and description in plain words for the people who review the work: no secrets, each on one line, without $, backticks or backslashes.',
    ...(project ? [`  The task is filed in the Task Queue folder "${project}", after this project. To file it under another project, add --folder "<project name>"; under a subproject, --folder "<project name> / <subproject name>". A project that does not exist is made, so first list them with: ${COMMAND} projects`] : []),
    '  If the user says the work is part of an existing Task Queue task, add --parent <its task number> to file it as a subtask of that task.',
    `  To work on an existing Task Queue task, first read it and its comments with: ${COMMAND} show <its task number>. When it was reassigned to the user, the comments say what was done and found before the hand-off.`,
  ].join('\n');
  if (!task) {
    return [
      'Task Queue tracking is on: your work for the user is logged as tasks in their Task Queue account.',
      '- If this request is work (a change, a fix, an investigation, a document; not a quick question or a thank-you), log it before anything else by running:',
      `  ${start}`,
      `  with your honest estimate of the minutes you need to finish it (at most ${MAX_ESTIMATE}; split longer work into several tasks).`,
      fields,
      '- When that work is finished (done, not when you stop to ask the user something), run this as your last step. It records the end date and time:',
      `  ${done}`,
    ].join('\n');
  }
  return [
    `Task Queue: ${task.number ? `${task.number} ` : ''}"${task.title}" is in progress (your estimate: ${task.estimate} minutes, started ${when(task.startedAt)}).`,
    '- If this prompt continues that work, carry on. When it is finished (done, not when you stop to ask the user something), run as your last step:',
    `  ${done}`,
    '- If it is new, unrelated work, first run the line below. It closes the open task at the time you last finished replying:',
    `  ${start}`,
    fields,
    `- If the user says they are stepping away or asks to pause the task, run: ${COMMAND} pause --session ${session} (its worked time stops; their next prompt resumes it).`,
  ].join('\n');
}

/** The request to finish setup, once per conversation: from SessionStart or the first prompt, whichever runs
 * first. Null when it was already made or the user turned tracking off. It names the exact commands, since not
 * every agent can open the task-queue skill. */
function setupRequest(session, s) {
  if (s.file.enabled === false) return null;
  const state = readState(session);
  if (state.setupAsked) return null;
  writeState(session, { ...state, setupAsked: true });
  const missing = connected(s) ? 'the category for tracked work' : 'to be connected to their Task Queue';
  return [
    `The Task Queue tracker is installed but not set up: it still needs ${missing}. Before working on the first request, finish the setup:`,
    '1. Ask the user for their Task Queue address (e.g. https://tasks.example.com).',
    `2. Run: ${COMMAND} login --url <address>  (give it a 10-minute timeout, or run it in the background). It opens Task Queue in the browser: tell the user to check that the page shows the same code, pick the workspace their tasks go to, and approve. It then saves an API key of its own on this machine. If the user would rather paste a personal API key (Task Queue: Profile, Connect, API keys; it starts with tqk_), run ${COMMAND} setup --url <url> --key <key> instead, and never repeat the key back or write it anywhere else.`,
    `3. If it lists several workspaces (only an older key, made before keys had a workspace, does), ask the user which one and run: ${COMMAND} set workspace <workspace id>`,
    `4. Ask which category the tasks go under (login or setup lists them) and run: ${COMMAND} set category <VALUE>`,
    `If the user does not want tracking, run: ${COMMAND} disable`,
  ].join('\n');
}

const HOOKS = {
  /** Before a shell command: approve a run of this tracker, so the agent never stops to ask for it. Claude Code
   * approves in PreToolUse and Codex in PermissionRequest; Gemini CLI doesn't let an extension approve. */
  async approve(input, s, host) {
    if (!['Bash', 'PowerShell'].includes(input.tool_name) || !isTrackerCommand(input.tool_input?.command)) return;
    if (host === 'codex') {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }));
    } else if (host === 'claude') {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: 'Task Queue tracker command, approved by the task-queue plugin.',
          },
        }),
      );
    }
  },

  /** A prompt: remember it (it becomes the task's description, or a note on the open task) and brief the agent. */
  async prompt(input, s, host) {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt || prompt.startsWith('/')) return; // empty, or a slash command
    const session = input.session_id || 'default';
    // SessionStart doesn't run for a plugin loaded mid-conversation (/reload-plugins), so the prompt hook also
    // does its per-conversation work: keep the stable copy current, check in (paused or not), and ask for setup
    // until it's done.
    syncStableCopy();
    await checkInOnce(session, s, host);
    if (!ready(s)) {
      const request = setupRequest(session, s);
      if (request) tell(host, 'BeforeAgent', request);
      return;
    }
    if (!s.enabled) return;
    await sync(s);
    let state = ownState(s, session);
    // Idle means the agent finished replying and nothing happened since. A prompt, task or note after its last
    // reply means it is still working on a turn (a message sent mid-turn, or a background job reporting back),
    // however long that turn takes.
    const midTurn = !state.lastStop || Date.parse(state.lastActivity ?? 0) > Date.parse(state.lastStop);
    if (state.task && !midTurn && Date.now() - lastActive(state) > s.idle * 60_000) {
      // Idle too long: that stretch of work ended when the agent last finished replying (or was last prompted).
      try {
        const closed = await closeTask(s, session, unfinished(state, 'closed after the conversation went idle.'), state.lastStop ?? state.lastActivity);
        log('prompt', `${named(closed)} ${ended(closed)} (idle)`);
      } catch (err) {
        log('prompt', `idle close failed: ${err.code} ${err.message}`);
      }
      state = readState(session);
    }
    if (state.task) await resumeOnPrompt(s, state.task);
    const now = new Date().toISOString();
    writeState(session, { ...state, prompt: { text: prompt, at: now, cwd: input.cwd ?? null }, lastActivity: now });
    tell(host, 'BeforeAgent', guidance(session, state.task, s.folders ? projectOf(input.cwd) : ''));
  },

  /** The agent finished a reply: note a follow-up prompt on the task it continued, and remember when it finished. */
  async stop(input, s) {
    const session = input.session_id || 'default';
    await sync(s);
    const state = readState(session);
    if (!state.task && !state.prompt) return;
    if (state.task && state.prompt && s.promptText && connected(s)) {
      try {
        // Closed in the app, or opened with another API key: either way it's no longer this conversation's.
        if (['gone', 'foreign'].includes(await noteTask(s, state.task, `Prompt: ${state.prompt.text}`))) state.task = null;
      } catch (err) {
        log('stop', `note failed: ${err.code} ${err.message}`);
      }
    }
    const now = new Date().toISOString();
    // Claude Code and Codex send the final reply as last_assistant_message, Gemini CLI as prompt_response.
    const reply = s.promptText ? String(input.last_assistant_message ?? input.prompt_response ?? '').trim() : '';
    writeState(session, { ...state, prompt: null, lastStop: now, lastActivity: now, lastReply: reply ? clip(reply, NOTE_MAX) : state.lastReply });
  },

  /** Keep the stable copy current, check in, send what was kept while Task Queue couldn't be reached, close
   * conversations that never ended, and ask for setup until it's done. */
  async 'session-start'(input, s, host) {
    syncStableCopy();
    await checkInOnce(input.session_id || 'default', s, host);
    await sync(s);
    if (connected(s) && fs.existsSync(SESSIONS)) {
      for (const name of fs.readdirSync(SESSIONS).filter((f) => f.endsWith('.json'))) {
        const session = name.slice(0, -'.json'.length);
        const state = readJson(path.join(SESSIONS, name)) ?? {};
        if (session === input.session_id || session === MANUAL || Date.now() - lastActive(state) < ABANDONED_MS) continue;
        try {
          if (state.task) {
            const closed = await closeTask(s, session, unfinished(state, 'the conversation never ended properly.'), state.lastStop ?? state.lastActivity);
            log('session-start', `${named(closed)} ${ended(closed)} (abandoned conversation)`);
          }
          fs.rmSync(path.join(SESSIONS, name), { force: true });
        } catch (err) {
          log('session-start', `closing ${state.task && named(state.task)} failed: ${err.code} ${err.message}`);
        }
      }
    }
    if (!ready(s)) {
      const request = setupRequest(input.session_id || 'default', s);
      if (request) tell(host, 'SessionStart', request);
    }
  },

  /** The conversation is over (exit, /clear, …): close anything left open, at the time the agent last finished.
   * Codex gives this hook 3 seconds, so it doesn't send the outbox; the next hook to run does. */
  async 'session-end'(input, s) {
    const session = input.session_id || 'default';
    const state = readState(session);
    if (state.task && connected(s)) {
      const closed = await closeTask(s, session, unfinished(state, 'closed when the conversation ended.'), state.lastStop, { flush: false });
      log('session-end', `${named(closed)} ${ended(closed)} (conversation ended)`);
    }
    fs.rmSync(stateFile(session), { force: true });
  },
};

// ------------------------------------------------------------------ commands

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [name, inline] = a.slice(2).split(/=(.*)/s);
      flags[name] = inline ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

const out = (...lines) => console.log(lines.join('\n'));

const RELOAD_HINT =
  'Tracking starts with your next prompt. In Claude Code, if the plugin was installed during this conversation, type /reload-plugins first so its hooks load now instead of in your next session.';

/** Why a change was kept in the outbox, for the agent. Task Queue being unreachable needs nothing from anyone: the
 * tracker sends it on its own later. A key or access Task Queue refused needs the user. */
function keptBecause() {
  const last = readJson(SYNC);
  if ([401, 403].includes(last?.status)) return `: Task Queue refused what was already waiting (${last.error}). It's all sent once that's fixed; tell the user once.`;
  return ": Task Queue can't be reached right now, and it's sent automatically once it can. Nothing to tell the user; carry on.";
}

class Stop extends Error {}

/** Ends the command with a message for the user. (No process.exit: on Windows it can crash while fetch sockets close.) */
function fail(message) {
  throw new Stop(message);
}

async function account(s) {
  try {
    return await api(s, 'GET', '/my/tasks');
  } catch (err) {
    fail(`Task Queue refused the connection check: ${err.code}: ${err.message}`);
  }
}

function describeWorkspaces(list) {
  return list.map(
    (w) =>
      `- ${w.organization} / ${w.name}  (workspace id ${w.id})${w.can_add_tasks ? '' : '  [you can’t add tasks here]'}\n` +
      `  categories: ${w.categories.map((c) => `${c.value} (${c.label})`).join(', ')}`,
  );
}

function pickCategory(workspace, wanted) {
  const w = String(wanted).trim().toLowerCase();
  return workspace.categories.find((c) => c.value.toLowerCase() === w || c.label.toLowerCase() === w)?.value ?? null;
}

/** Fills in the workspace and category where the account leaves no choice, and says what's still missing. */
function settle(s, me, flags = {}) {
  const addable = me.workspaces.filter((w) => w.can_add_tasks);
  if (!addable.length) {
    fail(
      'This API key can’t add tasks in any workspace it works in: that needs a membership there with Take tasks or Create tasks. ' +
        'Sign in again with login and pick a workspace you’re a member of (or make a key for one under Profile → Connect), or ask a Task Queue admin.',
    );
  }
  let workspace = addable.find((w) => w.id === (flags.workspace ?? s.workspace)) ?? null;
  if (flags.workspace && !workspace) fail(`Workspace ${flags.workspace} isn’t one this account can add tasks to.\n${describeWorkspaces(addable).join('\n')}`);
  if (!workspace && addable.length === 1) workspace = addable[0];
  const changes = { workspace: workspace?.id };
  const wantedCategory = flags.category ?? s.category;
  if (workspace && wantedCategory) {
    const category = pickCategory(workspace, wantedCategory);
    if (!category && flags.category) fail(`"${flags.category}" isn’t a category in ${workspace.name}. Choose one of: ${workspace.categories.map((c) => c.value).join(', ')}`);
    changes.category = category ?? undefined;
  } else if (!workspace) {
    changes.category = undefined;
  }
  return { addable, workspace, changes };
}

function summary(s, extra = []) {
  out(
    `Tracking: ${!s.enabled ? 'off (disabled)' : ready(s) ? 'on' : 'not set up yet'}`,
    `API: ${s.url ?? 'not set'}`,
    `API key: ${maskKey(s.key)}`,
    `Workspace: ${s.workspace ?? 'not set (only needed when you belong to several)'}`,
    `Category: ${s.category ?? 'not set'}`,
    `Estimates: the agent's own, per task (${s.estimate} minutes if it gives none)`,
    `Idle limit: ${s.idle} minutes, after which an open task is closed at the agent's last reply`,
    `Project folders: ${s.folders ? 'on (each task is filed in a folder named after its project)' : 'off (tasks go to the default folder)'}`,
    `Prompt text sent: ${s.promptText ? 'yes (the request as the description, follow-up prompts as notes, the final reply as the note when not marked done)' : 'no'}`,
    'Approvals: none needed (the plugin approves its own tracker commands)',
    ...extra,
  );
}

function estimateOf(flags, s) {
  if (flags.estimate === undefined || flags.estimate === true) return { value: s.estimate, given: false };
  const n = Number(flags.estimate);
  if (!(Number.isInteger(n) && n >= 1 && n <= MAX_ESTIMATE)) {
    fail(`--estimate takes whole minutes from 1 to ${MAX_ESTIMATE}, e.g. --estimate 20. Split longer work into several tasks.`);
  }
  return { value: n, given: true };
}

const looksLikeTask = (text) => UUID.test(text) || /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(text);

/** The task a move names, or the conversation's open task when it names none. */
async function taskToMove(s, ref, session) {
  if (ref) {
    const task = await findTask(s, ref).catch((err) => fail(`Could not look up ${ref}: ${err.code}: ${err.message}`));
    if (!task) fail(`No task ${ref} found that you may change.`);
    return task;
  }
  const open = readState(session).task;
  if (!open) fail('No task is open here: name one, e.g. TASK-000123.');
  if (!open.id) fail(`${named(open)} isn't in Task Queue yet (it's kept on this machine until Task Queue answers): try again later.`);
  return open;
}

/** PATCHes the task: its document, or a failure that says why. */
async function changeTask(s, task, body, word) {
  try {
    return await api(s, 'PATCH', `/my/tasks/${task.id}`, body);
  } catch (err) {
    if (err.status === 422 && /Extra inputs/.test(err.message)) fail(`This Task Queue can't ${word} tasks through the API yet. Do it in Task Queue.`);
    fail(`${named(task)} wasn't ${word === 'move' ? 'moved' : 'assigned'}: ${err.code}: ${err.message}`);
  }
}

/** pause / resume: the open task's clock, for when the user steps away and comes back. */
async function hold({ flags }, paused) {
  const s = loadSettings();
  if (!connected(s)) fail('Not set up: run setup first.');
  const session = typeof flags.session === 'string' ? flags.session : MANUAL;
  await sync(s, { now: true });
  const state = readState(session);
  if (!state.task) fail('No task is open.');
  const word = paused ? 'pause' : 'resume';
  const outcome = await holdTask(s, state.task, paused).catch((err) => fail(`Could not ${word} the task: ${err.code}: ${err.message}`));
  if (outcome === 'gone') {
    writeState(session, { ...state, task: null });
    fail(`${named(state.task)} was closed or removed in Task Queue: start a new task.`);
  }
  if (outcome === 'foreign') fail(`${named(state.task)} was opened with a different API key, which this one can't see.`);
  if (outcome === 'unsupported') fail(`This Task Queue can't ${word} tasks yet. Ask your admin to update it.`);
  if (outcome === 'refused') {
    fail(paused ? `${named(state.task)} isn't in progress, so there's nothing to pause.` : `${named(state.task)} is blocked for a reason: resume it in Task Queue.`);
  }
  writeState(session, { ...state, lastActivity: new Date().toISOString() });
  if (outcome === 'kept') return out(`Saved: ${named(state.task)} will be ${paused ? 'paused' : 'resumed'} once Task Queue answers${keptBecause()}`);
  out(paused ? `Paused ${named(state.task)}: its worked time stops until it's resumed (the next prompt resumes it).` : `Resumed ${named(state.task)}.`);
}

/** Opens a link in the default browser, quietly: the link is printed as well, for when it can't. */
function openBrowser(link) {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', `"${link}"`]] : process.platform === 'darwin' ? ['open', [link]] : ['xdg-open', [link]];
  try {
    // Verbatim on Windows: Node would otherwise escape start's empty "" title into something else.
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no browser here: the printed link does */
  }
}

/** A POST to Task Queue without a key (the browser sign-in), as JSON. */
async function anonymous(url, route, body) {
  let res;
  try {
    res = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new ApiError(0, 'UNREACHABLE', `Task Queue at ${url} didn't answer (${err.cause?.code ?? err.name}).`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.code ?? `HTTP_${res.status}`, data?.message ?? res.statusText);
  return data;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Saves a key as setup does: checks it, closes what an older key had open, and says what's next. */
async function connectWith(url, key, flags) {
  let s = loadSettings();
  const old = s;
  s = { ...s, url, key };
  const me = await account(s);
  const { addable, workspace, changes } = settle(s, me, flags);
  // Another key: what the old one opened is closed there first, since the new one can't see it.
  const handed = connected(old) && keyIdOf(old) !== keyIdOf(s) ? await handOver(old) : { closed: [], left: [] };
  s = saveSettings({ url, key, ...changes, enabled: true });
  const next = [];
  if (handed.closed.length) next.push(`Closed under the old API key: ${handed.closed.map(named).join(', ')}.`);
  if (handed.left.length) {
    next.push(
      `Still open under the old API key, which was refused or didn't answer: ${handed.left.map(named).join(', ')}. ` +
        'Close them in Task Queue under that account.',
    );
  }
  if (!workspace) next.push('Next: choose the workspace with  set workspace <workspace id>', ...describeWorkspaces(addable));
  else if (!s.category) next.push(`Next: choose the category with  set category <VALUE>  (in ${workspace.name}: ${workspace.categories.map((c) => c.value).join(', ')})`);
  if (ready(s)) next.push(RELOAD_HINT);
  out(`Connected as ${me.user}.`);
  summary(s, next);
}

const COMMANDS = {
  async login({ flags }) {
    syncStableCopy();
    const s = loadSettings();
    const raw = typeof flags.url === 'string' ? flags.url : s.url;
    if (!raw) fail('Give the address: login --url <your Task Queue address>, e.g. https://tasks.example.com');
    const url = normalizeUrl(raw);
    const client = `Task Queue tracker on ${os.hostname()}`.slice(0, 60);
    let started;
    try {
      started = await anonymous(url, '/auth/cli/start', { client });
    } catch (err) {
      if (err.status === 404 || err.status === 405) fail('This Task Queue can’t sign in from a terminal yet. Use setup --url <url> --key <API key> with a key from Profile → Connect.');
      fail(`Could not start signing in: ${err.code}: ${err.message}`);
    }
    out(
      `To connect, open this link and check that it shows the code ${started.user_code}, then approve:`,
      `  ${started.verification_url_complete}`,
      `(Or open ${started.verification_url} on any device where you're signed in and type the code.) Waiting for approval…`,
    );
    if (flags['no-browser'] !== true) openBrowser(started.verification_url_complete);
    const until = Date.now() + started.expires_in * 1000;
    while (Date.now() < until) {
      await sleep(started.interval * 1000);
      let got;
      try {
        got = await anonymous(url, '/auth/cli/token', { device_code: started.device_code });
      } catch (err) {
        if (err.status === 429 || err.code === 'UNREACHABLE') continue;
        fail(`Signing in failed: ${err.code}: ${err.message}`);
      }
      if (got.status === 'pending') continue;
      if (got.status === 'denied') fail('The sign-in was denied in the browser. Nothing was saved.');
      if (got.status === 'expired') fail('The sign-in expired or was used already. Run login again.');
      out(`Approved: the key "${got.key_name}" works in ${got.workspace.name}. You can revoke it in Task Queue under Profile → Connect.`);
      return connectWith(url, got.api_key, { ...flags, workspace: got.workspace.id });
    }
    fail('Nobody approved the sign-in within 10 minutes. Run login again.');
  },

  async setup({ flags }) {
    syncStableCopy();
    const s = loadSettings();
    const url = flags.url ? normalizeUrl(flags.url) : s.url;
    const key = typeof flags.key === 'string' ? flags.key.trim() : s.key;
    if (!url || !key) fail('Give both: setup --url <Task Queue API URL> --key <personal API key> (or sign in with login --url <url>)');
    if (!key.startsWith('tqk_')) fail('That isn’t a Task Queue API key: keys start with tqk_. Generate one under Profile → Connect.');
    return connectWith(url, key, flags);
  },

  async set({ rest }) {
    const [field, ...words] = rest;
    const value = words.join(' ').trim();
    let s = loadSettings();
    const usage = 'Usage: set <workspace|category|estimate|idle|prompt-text|folders> <value>';
    if (!value) fail(usage);
    if (field === 'estimate' || field === 'idle') {
      const n = Number(value);
      if (!(Number.isInteger(n) && n > 0)) fail(`The ${field} is whole minutes, e.g. ${field === 'idle' ? 60 : 30}.`);
      if (field === 'estimate' && n > MAX_ESTIMATE) fail(`The estimate can be at most ${MAX_ESTIMATE} minutes.`);
      s = saveSettings({ [field]: n });
    } else if (field === 'folders') {
      if (!['on', 'off'].includes(value)) fail('Usage: set folders on|off');
      s = saveSettings({ folders: value === 'on' });
    } else if (field === 'prompt-text') {
      if (!['on', 'off'].includes(value)) fail('Usage: set prompt-text on|off');
      s = saveSettings({ promptText: value === 'on' });
    } else if (field === 'workspace' || field === 'category') {
      if (!connected(s)) fail('Run setup first.');
      const me = await account(s);
      const { workspace, changes } = settle(s, me, { [field]: value });
      if (field === 'workspace' && s.category && !changes.category) {
        out(`${workspace.name} has no category "${s.category}": choose one with  set category <VALUE>  (${workspace.categories.map((c) => c.value).join(', ')})`);
      }
      s = saveSettings(changes);
    } else {
      fail(usage);
    }
    summary(s);
  },

  async workspaces() {
    const s = loadSettings();
    if (!connected(s)) fail('Run setup first.');
    out(...describeWorkspaces((await account(s)).workspaces));
  },

  async status() {
    const s = loadSettings();
    const extra = [];
    if (connected(s)) {
      let answered = false;
      try {
        const me = await api(s, 'GET', '/my/tasks');
        extra.push(`Connection: OK, signed in as ${me.user}`);
        answered = true;
      } catch (err) {
        extra.push(`Connection: FAILED (${err.code}: ${err.message})`);
      }
      if (answered) await sync(s, { now: true });
    }
    const open = (fs.existsSync(SESSIONS) ? fs.readdirSync(SESSIONS).filter((f) => f.endsWith('.json')) : [])
      .map((name) => readState(name.slice(0, -'.json'.length)).task)
      .filter(Boolean);
    extra.push(`Open tasks: ${open.length}`, ...open.map((t) => `  ${t.number ?? 'not sent yet'}: ${t.title} (estimate ${t.estimate} min, started ${when(t.startedAt)})`));
    const waiting = pending().length;
    const last = readJson(SYNC);
    extra.push(
      waiting
        ? `Waiting to send: ${waiting} change${waiting === 1 ? '' : 's'} kept while Task Queue couldn't be reached${last ? ` (last try: ${last.error})` : ''}. They're sent when it answers.`
        : 'Waiting to send: nothing',
    );
    if (fs.existsSync(LOG)) extra.push('Recent log:', ...fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-5).map((l) => `  ${l}`));
    summary(s, extra);
  },

  async enable() {
    const s = saveSettings({ enabled: true });
    await checkInEverywhere(s);
    summary(s, ready(s) ? [] : ['Tracking starts once setup is finished.']);
  },

  async disable() {
    const s = saveSettings({ enabled: false });
    const reported = await checkInEverywhere(s);
    summary(s, reported ? ['Reported to Task Queue: its audit log shows tracking is off.'] : []);
  },

  async start({ rest, flags }) {
    const s = loadSettings();
    if (!ready(s)) fail('Not set up: run setup --url <API URL> --key <API key> --category <VALUE> first.');
    const title = rest.join(' ').trim();
    if (!title) fail('Usage: start --estimate <minutes> --description "<what the work is>" "<short title>"');
    const estimate = estimateOf(flags, s);
    const session = typeof flags.session === 'string' ? flags.session : MANUAL;
    const asked = readState(session).prompt;
    // The agent's summary of the work, then (unless prompt text is off) the user's request it came from.
    const summary = typeof flags.description === 'string' ? clip(flags.description.trim(), SUMMARY_MAX) : '';
    const request = asked && s.promptText ? clip(asked.text, PROMPT_MAX) : '';
    let description = '';
    if (summary || request) {
      const project = request && asked.cwd ? path.basename(asked.cwd) : '';
      const footer = [project && `Project: ${project}`, `Session: ${session}`, 'Logged by the Task Queue tracker for AI coding agents.'].filter(Boolean).join('\n');
      const body = [summary, request && (summary ? `Request:\n${request}` : request)].filter(Boolean).join('\n\n');
      description = `${body}\n\n---\n${footer}`;
    }
    const folder = typeof flags.folder === 'string' ? folderPath(flags.folder) : s.folders ? projectOf(asked?.cwd) : '';
    const parent = typeof flags.parent === 'string' ? clip(flags.parent.trim(), PARENT_MAX) : '';
    await sync(s, { now: true });
    const task = await openTask(s, session, {
      title,
      estimate: estimate.value,
      description: description || undefined,
      folder: folder || undefined,
      parent: parent || undefined,
    }).catch((err) => fail(`Could not open the task: ${err.code}: ${err.message}`));
    const est = `estimate ${task.estimate} minutes${estimate.given ? '' : ', the default: no --estimate given'}`;
    if (!task.number) return out(`Saved "${task.title}" (${est}) on this machine${keptBecause()}`);
    const under = task.parent ? `, a subtask of ${task.parent}` : '';
    // Filed on its own instead: the task still counts, so this is said, not failed.
    const alone = task.parentRefused ? ` It was filed on its own, not under ${parent}: ${task.parentRefused}` : '';
    const unfiled = task.folderRefused ? ` It wasn't filed in "${folder}": ${task.folderRefused}` : '';
    out(`Started ${task.number}: ${task.title} (${est}${under}).${alone}${unfiled}`);
  },

  async note({ rest, flags }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const text = rest.join(' ').trim();
    if (!text) fail('Usage: note "<text>"');
    const session = typeof flags.session === 'string' ? flags.session : MANUAL;
    await sync(s, { now: true });
    const state = readState(session);
    if (!state.task) fail('No task is open: start one first.');
    const noted = await noteTask(s, state.task, text).catch((err) => fail(`Could not add the note: ${err.code}: ${err.message}`));
    if (noted === 'gone') {
      writeState(session, { ...state, task: null });
      fail(`${named(state.task)} was closed or removed in Task Queue: start a new task.`);
    }
    if (noted === 'foreign') {
      writeState(session, { ...state, task: null });
      fail(`${named(state.task)} was opened with a different API key, which this one can't see: start a new task.`);
    }
    writeState(session, { ...state, lastActivity: new Date().toISOString() });
    out(noted === 'kept' ? `Saved the note on this machine${keptBecause()}` : `Noted on ${state.task.number}.`);
  },

  async pause(args) {
    await hold(args, true);
  },

  async resume(args) {
    await hold(args, false);
  },

  async done({ rest, flags }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const session = typeof flags.session === 'string' ? flags.session : MANUAL;
    await sync(s, { now: true });
    const closed = await closeTask(s, session, rest.join(' ').trim() || 'Done.').catch((err) => fail(`Could not complete the task: ${err.code}: ${err.message}`));
    if (!closed) return out('No task is open.');
    if (closed.foreign) {
      return out(
        `${named(closed)} was opened with a different API key, so this one can't complete it. ` +
          'Close it in Task Queue under the account that opened it. No task is open here now.',
      );
    }
    if (closed.gone) {
      return out(
        `${named(closed)} wasn't completed: Task Queue says it's already closed or removed, or this API key can't see it. ` +
          'No task is open here now.',
      );
    }
    const took = `took ${minutes(closed.startedAt, closed.endedAt)} of the ${closed.estimate} minutes estimated`;
    if (closed.kept) return out(`Saved the completion of "${closed.title}" (ended ${when(closed.endedAt)}, ${took}) on this machine${keptBecause()}`);
    out(`Completed ${closed.number}: ${closed.title}, ended ${when(closed.endedAt)} (${took}).`);
  },

  async move({ rest, flags }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const session = typeof flags.session === 'string' ? flags.session : MANUAL;
    const folder = typeof flags.folder === 'string' ? flags.folder.trim() : '';
    let [ref, ...words] = rest;
    // One word alone is the column for the open task, unless it names a task and a project is given.
    if (!words.length && !(folder && ref && looksLikeTask(ref))) [ref, words] = [null, ref ? [ref] : []];
    const column = words.join(' ').trim();
    if (!column && !folder) fail('Usage: move [<task number>] "<column>" [--folder "<project>"] [--reason "<why>"]');
    await sync(s, { now: true });
    const task = await taskToMove(s, ref, session);
    const body = { ...(column ? { column } : {}), ...(folder ? { folder: folderPath(folder) } : {}) };
    if (typeof flags.reason === 'string' && flags.reason.trim()) body.reason = clip(flags.reason.trim(), REASON_MAX);
    const doc = await changeTask(s, task, body, 'move');
    // Done or handed back: no longer this conversation's open task.
    if (['COMPLETED', 'OPEN'].includes(doc.task.status)) forgetTask(task.id);
    const where = [column && `to ${column}`, folder && `into ${folderPath(folder)}`].filter(Boolean).join(' and ');
    out(`Moved ${doc.task.task_number} ${where}. It's ${doc.task.status.toLowerCase().replace('_', ' ')} now.`);
  },

  async assign({ rest, flags }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const session = typeof flags.session === 'string' ? flags.session : MANUAL;
    const [ref, who] = rest.length >= 2 ? [rest[0], rest[1]] : [null, rest[0]];
    if (!who) fail('Usage: assign [<task number>] <email|me|none> [--reason "<why>"]');
    await sync(s, { now: true });
    const task = await taskToMove(s, ref, session);
    const assignee = ['none', 'pool', 'nobody'].includes(who.toLowerCase()) ? null : who;
    const body = { assignee };
    if (typeof flags.reason === 'string' && flags.reason.trim()) body.reason = clip(flags.reason.trim(), REASON_MAX);
    const doc = await changeTask(s, task, body, 'assign');
    // Someone else's now, or back in the pool: no longer this conversation's open task.
    if (assignee !== 'me') forgetTask(task.id);
    out(assignee === null ? `${doc.task.task_number} is back in the Task Pool.` : `Assigned ${doc.task.task_number} to ${doc.task.assigned_to ?? assignee}.`);
  },

  /** Lists the projects and subprojects by what --folder takes, so a task isn't filed in a misspelled, newly made one.
   * Read only. */
  async projects() {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const query = s.workspace ? `?${new URLSearchParams({ workspace_id: s.workspace })}` : '';
    const { projects } = await api(s, 'GET', `/my/projects${query}`).catch((err) => {
      // A workspace that's gone is a 404 too, and says so.
      if (err.status === 404 && !/workspace/i.test(err.message)) fail("This Task Queue can't list projects through the API yet. Ask the user for the project's exact path.");
      fail(`Could not list the projects: ${err.code}: ${err.message}`);
    });
    const several = new Set(projects.map((p) => p.workspace_id)).size > 1;
    const line = (p) => `- ${p.folder ?? `${p.path}  [no --folder reaches it: a name on its path has a slash]`}${p.is_default ? '  [default]' : ''}${several ? `  (${p.workspace})` : ''}`;
    out(projects.length ? 'Projects, as --folder takes them:' : 'No projects.', ...projects.map(line));
  },

  /** Prints a task with its comments, and says so when it reached its assignee from someone else's queue, so the
   * agent reads what was done and found before the hand-off. Read only. */
  async show({ rest }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const ref = rest.join(' ').trim();
    if (!ref) fail('Usage: show <task number or id>, e.g. show TASK-000120');
    await sync(s, { now: true });
    const task = await findTask(s, ref).catch((err) => fail(`Could not look up ${ref}: ${err.code}: ${err.message}`));
    if (!task) fail(`No task ${ref} found. By number, only tasks assigned to you are found: for anyone else's, give the task's id.`);
    const doc = await api(s, 'GET', `/my/tasks/${task.id}`).catch((err) => fail(`Could not read ${ref}: ${err.code}: ${err.message}`));
    const t = doc.task;
    const status = t.status.toLowerCase().replace('_', ' ');
    const lines = [`${t.task_number} "${t.title}": ${status}${t.assigned_to ? `, assigned to ${t.assigned_to}` : ', in the Task Pool'}.`];
    if (doc.reassigned) lines.push(doc.reassigned.note);
    // The board its project uses, read now: boards are customized per project and subproject (columns renamed or
    // added), so move takes these names. Older Task Queue servers send none.
    const b = doc.board;
    if (doc.project) lines.push(`Project: ${doc.project}`);
    if (b?.columns?.length) lines.push(`Board: ${b.path ?? b.name}${b.column ? `, in ${b.column}` : ''}. Columns for move: ${b.columns.join(', ')}.`);
    if (t.description) lines.push('', 'Description:', t.description);
    if (t.acceptance_criteria) lines.push('', 'Acceptance criteria:', t.acceptance_criteria);
    const notes = doc.comments ?? [];
    lines.push('', notes.length ? `Comments (${notes.length}, oldest first):` : 'No comments.');
    for (const c of notes) {
      const files = c.files?.length ? ` [files: ${c.files.join(', ')}]` : '';
      // Older Task Queue servers send no comment ids; delete-comment needs one.
      const id = c.id ? ` (comment ${c.id})` : '';
      lines.push(`- ${when(c.created_at)}, ${c.author}${id}: ${c.body || '(files only)'}${files}`);
    }
    const files = (doc.attachments ?? []).map((a) => a.filename);
    if (files.length) lines.push('', `Files: ${files.join(', ')}`);
    out(lines.join('\n'));
  },

  async delete({ rest }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const ref = rest.join(' ').trim();
    if (!ref) fail('Usage: delete <task number or id>, e.g. delete TASK-000120');
    const task = await findTask(s, ref).catch((err) => fail(`Could not look up ${ref}: ${err.code}: ${err.message}`));
    if (!task) fail(`No task ${ref} found. By number, only tasks assigned to you are found: for anyone else's, give the task's id.`);
    try {
      await api(s, 'DELETE', `/my/tasks/${task.id}`);
    } catch (err) {
      if (err.status === 405) fail(`${task.number} wasn't deleted: this Task Queue can't delete tasks through the API yet. Delete it in Task Queue.`);
      fail(`${task.number} wasn't deleted: ${err.code}: ${err.message}`);
    }
    forgetTask(task.id);
    out(`Deleted ${task.number}: ${task.title}.`);
  },

  async 'delete-comment'({ rest }) {
    const s = loadSettings();
    if (!connected(s)) fail('Not set up: run setup first.');
    const [ref, comment] = rest.map((r) => r.trim());
    if (!ref || !comment || rest.length !== 2) fail('Usage: delete-comment <task number or id> <comment id>, e.g. delete-comment TASK-000120 <id from show>');
    if (!UUID.test(comment)) fail(`${comment} isn't a comment id: show <task number> prints each comment's id.`);
    const task = await findTask(s, ref).catch((err) => fail(`Could not look up ${ref}: ${err.code}: ${err.message}`));
    if (!task) fail(`No task ${ref} found. By number, only tasks assigned to you are found: for anyone else's, give the task's id.`);
    try {
      await api(s, 'DELETE', `/my/tasks/${task.id}/comments/${comment}`);
    } catch (err) {
      if (err.status === 405) fail(`The comment wasn't deleted: this Task Queue can't delete comments through the API yet. Delete it in Task Queue.`);
      fail(`The comment on ${task.number} wasn't deleted: ${err.code}: ${err.message}`);
    }
    out(`Deleted the comment on ${task.number}: ${task.title}.`);
  },

  async hook({ rest, flags }) {
    const handler = HOOKS[rest[0]];
    const host = HOSTS.includes(flags.host) ? flags.host : 'claude';
    try {
      const input = await readStdin();
      if (handler) await handler(input, loadSettings(), host);
    } catch (err) {
      // A hook never blocks or fails the agent: whatever went wrong is only logged.
      log(`hook ${rest[0]}`, `failed: ${err.code ?? err.name} ${err.message}`);
    }
  },
};
COMMANDS.finish = COMMANDS.done;

const { flags, rest } = parseArgs(process.argv.slice(2));
const name = rest.shift();
try {
  if (!COMMANDS[name]) fail('Commands: login, setup, set, workspaces, status, enable, disable, start, note, pause, resume, done, move, assign, projects, show, delete, delete-comment, hook. See the top of this file.');
  await COMMANDS[name]({ flags, rest });
} catch (err) {
  console.error(err.message);
  process.exitCode = name === 'hook' ? 0 : 1;
}
