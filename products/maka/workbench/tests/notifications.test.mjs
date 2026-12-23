/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

const appRoot = new URL('../app/', import.meta.url);
const session = (id, activity, title = id) => ({
  id,
  activity,
  title,
  parentSessionId: null,
});
const incognito = (id, activity, title = id) => ({
  ...session(id, activity, title),
  incognito: true,
});

const bot = (through, readThrough, preview = 'Bot reply') => ({
  sessionId: 'bot',
  through,
  readThrough,
  preview,
  enabled: true,
  isBot: true,
});

// Matches real SessionReadOutput (view:'status_only') wire shape.
const agentDetail = ({ run = null, pendingInteractions } = {}) => ({
  run,
  ...(pendingInteractions?.length ? { pendingInteractions } : {}),
});
const completed = (replyPreview) =>
  agentDetail({ run: { runId: 'r', state: 'completed', stopped: false, replyPreview } });
const pending = (request) => agentDetail({ pendingInteractions: [{ outcome: null, request }] });
const summary = (shown) => shown.map(({ title, body }) => [title, body]);

async function setup(t, { readSession = async () => null } = {}) {
  const state = { sessions: null, viewed: [], bot: null };
  const effects = Object.fromEntries(Object.keys(state).map((key) => [key, new Set()]));
  let observer;
  function track(effect, run) {
    const previous = observer;
    observer = effect;
    try {
      return run();
    } finally {
      observer = previous;
    }
  }
  function read(key) {
    if (observer) effects[key].add(observer);
    return state[key];
  }
  function update(key, value) {
    state[key] = value;
    for (const effect of [...effects[key]]) effect();
  }
  const cleanups = [];
  const shown = [];
  const permission = t.mock.fn(async () => 'granted');
  globalThis.__notificationFixture = {
    cleanup: (fn) => cleanups.push(fn),
    effect(fn) {
      const run = () => {
        for (const deps of Object.values(effects)) deps.delete(run);
        track(run, fn);
      };
      run();
    },
    untracked: (read) => track(undefined, read),
    Notifications: {
      setBadge: async () => {},
      permission,
      requestPermission: t.mock.fn(),
      show: async (notice) => {
        shown.push(notice);
        return true;
      },
      on: () => () => {},
    },
  };
  const native = {
    nsh: 'export const { cleanup, effect, Notifications, untracked } = globalThis.__notificationFixture;',
    'nsh/desktop': 'export const { Window } = globalThis.__notificationFixture;',
    './chrome': 'export const ownTitleBar = true;',
    './locale': 'export const tr = key => key;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(appRoot.href)) {
        if (specifier in native)
          return {
            url: `data:text/javascript,${encodeURIComponent(native[specifier])}#${encodeURIComponent(t.name)}`,
            shortCircuit: true,
          };
        if (specifier.startsWith('.'))
          return next(specifier.endsWith('.ts') ? specifier : `${specifier}.ts`, context);
      }
      return next(specifier, context);
    },
  });
  const { watchNotifications } = await import(
    new URL(`notifications.ts?test=${encodeURIComponent(t.name)}`, appRoot)
  ).finally(() => {
    hooks.deregister();
    delete globalThis.__notificationFixture;
  });
  const owner = {
    mount: () =>
      watchNotifications({
        sessions: () => read('sessions'),
        viewing: (id) => read('viewed').includes(id),
        bot: () => read('bot'),
        rootId: 'main',
        readSession,
      }),
    update: (...rows) => update('sessions', rows),
    view: (...ids) => update('viewed', ids),
    bot: (head) => update('bot', head),
    dispose() {
      for (const deps of Object.values(effects)) deps.clear();
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
  t.after(owner.dispose);
  owner.mount();
  return { owner, shown };
}

test('incognito waiting notices stay content-free without titles or question text', async (t) => {
  const { owner, shown } = await setup(t, {
    readSession: async () =>
      pending({ kind: 'question', questions: [{ question: 'Keep /v1/login?', options: [] }] }),
  });
  owner.bot(bot(0, 0));
  owner.update(incognito('secret', 'working', 'Quiet chat'));
  owner.update(incognito('secret', 'waiting', 'Quiet chat'));
  await setImmediate();
  assert.deepEqual(summary(shown), [['Waiting for you', '']]);
});

test('incognito completion and failure notices stay content-free', async (t) => {
  const details = {
    done: completed('Moved token refresh into AuthService.'),
    boom: agentDetail({
      run: { runId: 'r', state: 'failed', stopped: false, error: 'Rate limit exceeded (429)' },
    }),
  };
  const { owner, shown } = await setup(t, {
    readSession: async (id) => details[id] ?? null,
  });
  owner.bot(bot(0, 0));
  owner.update(incognito('done', 'working', 'Quiet chat'), incognito('boom', 'working'));
  owner.update(incognito('done', 'idle', 'Quiet chat'), {
    ...incognito('boom', 'idle'),
    lastRunTerminal: 'failed',
  });
  await setImmediate();
  assert.deepEqual(summary(shown), [
    ['Turn finished', ''],
    ['Delivery failed', ''],
  ]);
});

test('regular session notices keep titles and content, with the catalog default for a missing incognito flag', async (t) => {
  const { owner, shown } = await setup(t, {
    readSession: async () => completed('Hello there'),
  });
  owner.bot(bot(0, 0));
  owner.update(session('open', 'working'));
  owner.update(session('open', 'idle'));
  await setImmediate();
  assert.deepEqual(summary(shown), [['open', 'Hello there']]);
});

test('regular Bot ready notices keep the outbox preview', async (t) => {
  const { owner, shown } = await setup(t);
  owner.update(session('bot', 'idle'));
  owner.bot(bot(0, 0));
  owner.bot(bot(1, 0));
  await setImmediate();
  assert.deepEqual(summary(shown), [['Baka', 'Bot reply']]);
});

test('incognito Bot ready notices stay content-free', async (t) => {
  const { owner, shown } = await setup(t);
  owner.update(incognito('bot', 'idle', 'Bot chat'));
  owner.bot(bot(0, 0));
  owner.bot(bot(1, 0));
  await setImmediate();
  assert.deepEqual(summary(shown), [['Baka', '']]);
});
