import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker, { calorieProduct } from '../private-icloud/calorie.js';
import { ICloudSessions } from '../private-icloud/session.js';
import {
  createJournalRecord, deleteJournalRecord, getJournalRecord, journalPage, journalZoneExists,
  logSavedFood, updateJournalRecord, describeJournalSchema, recordKind,
} from '../private-icloud/calorie-records.js';
import { dailyNutrition, nutritionHistory } from '../private-icloud/calorie-nutrition.js';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const entryId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const origin = calorieProduct.origin;
const subject = 'google-oauth2|google-a';
const otherSubject = 'google-oauth2|google-b';
const timestamp = '2026-12-19T10:00:00Z';

function database() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../private-icloud/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  function prepare(query: string) {
    const statement = sql.prepare(query);
    return {
      bind(...args: SQLInputValue[]) {
        return {
          async first() {
            return statement.get(...args) ?? null;
          },
          async all() {
            return { results: statement.all(...args) };
          },
          async run() {
            return { meta: { changes: Number(statement.run(...args).changes) } };
          },
        };
      },
    };
  }
  const db = {
    prepare,
    async batch(statements: Array<ReturnType<ReturnType<typeof prepare>['bind']>>) {
      sql.exec('BEGIN');
      try {
        const result = await Promise.all(statements.map((statement) => statement.run()));
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { sql, db };
}

type CloudRecord = {
  recordName: string;
  recordType: string;
  recordChangeTag: string;
  fields: Record<string, { value: unknown }>;
};
function cloudFixture() {
  const records = new Map<string, Map<string, CloudRecord>>([
    ['apple-a', new Map()],
    ['apple-b', new Map()],
  ]);
  const tokens = new Map([
    ['token-a-0', 'apple-a'],
    ['token-b-0', 'apple-b'],
    ['token-a-new', 'apple-a'],
  ]);
  const zoneOwners = new Set(['apple-a', 'apple-b']);
  const concurrentZoneCreate = new Map<string, boolean>();
  const failedChanges = new Set<string>();
  const failedZoneLists = new Set<string>();
  const requests: Array<{ path: string; owner: string }> = [];
  let counter = 0;
  async function request(input: URL | Request | string, init?: RequestInit) {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.hostname !== 'api.apple-cloudkit.com' ||
      !url.pathname.includes('/iCloud.com.significanthobbies.calorie/production/private/')
    )
      throw new Error('Unexpected CloudKit endpoint.');
    const path = url.pathname.split('/private/')[1]!;
    const token = url.searchParams.get('ckWebAuthToken') ?? '';
    if (!token)
      return Response.json(
        {
          serverErrorCode: 'AUTHENTICATION_REQUIRED',
          redirectURL: 'https://idmsa.apple.com/IDMSWebAuth/auth?example=true',
        },
        { status: 421 }
      );
    const owner = tokens.get(token);
    if (!owner)
      return Response.json({ serverErrorCode: 'AUTHENTICATION_REQUIRED' }, { status: 421 });
    tokens.delete(token);
    const next = `rotated-${counter++}`;
    tokens.set(next, owner);
    requests.push({ path, owner });
    const reply = (body: object) =>
      Response.json(body, { headers: { 'X-Apple-CloudKit-Web-Auth-Token': next } });
    if (path === 'users/current') return reply({ userRecordName: owner });
    const zoneID = { zoneName: 'Sync', ownerRecordName: owner };
    if (path === 'zones/list') {
      if (failedZoneLists.has(owner)) return reply({ serverErrorCode: 'SERVICE_UNAVAILABLE' });
      return reply({
        zones: [
          {
            zoneID: { zoneName: '_defaultZone', ownerRecordName: owner },
            serverErrorCode: 'ACCESS_DENIED',
          },
          ...(zoneOwners.has(owner) ? [{ zoneID }] : []),
        ],
      });
    }
    const body = JSON.parse(String(init?.body));
    if (path === 'zones/modify') {
      const expected = {
        operations: [{ operationType: 'create', zone: { zoneID: { zoneName: 'Sync' } } }],
      };
      if (JSON.stringify(body) !== JSON.stringify(expected))
        throw new Error('Unexpected zone creation.');
      if (concurrentZoneCreate.has(owner)) {
        if (concurrentZoneCreate.get(owner)) zoneOwners.add(owner);
        return reply({ zones: [{ zoneID, serverErrorCode: 'EXISTS' }] });
      }
      if (zoneOwners.has(owner)) return reply({ zones: [{ zoneID, serverErrorCode: 'EXISTS' }] });
      zoneOwners.add(owner);
      return reply({ zones: [{ zoneID }] });
    }
    if (path === 'changes/zone') {
      if (
        body.zones[0]?.zoneID?.ownerRecordName !== undefined ||
        body.zones[0]?.zoneID?.zoneName !== 'Sync'
      ) {
        throw new Error('Unexpected zone owner.');
      }
      if (!zoneOwners.has(owner) || failedChanges.has(owner))
        return reply({ zones: [{ zoneID, serverErrorCode: 'ZONE_NOT_FOUND' }] });
      return reply({
        zones: [
          {
            zoneID,
            records: [...records.get(owner)!.values()],
            moreComing: false,
          },
        ],
      });
    }
    if (body.zoneID?.zoneName !== 'Sync' || body.zoneID?.ownerRecordName !== undefined)
      throw new Error('Unexpected zone owner.');
    if (!zoneOwners.has(owner)) return reply({ serverErrorCode: 'ZONE_NOT_FOUND' });
    const zone = records.get(owner)!;
    if (path === 'records/lookup')
      return reply({
        records: body.records.map(
          ({ recordName }: { recordName: string }) =>
            zone.get(recordName) ?? { recordName, serverErrorCode: 'NOT_FOUND' }
        ),
      });
    if (path === 'records/modify') {
      if (body.atomic !== true) throw new Error('Expected atomic write.');
      for (const operation of body.operations) {
        const current = zone.get(operation.record.recordName);
        if (
          operation.operationType === 'create'
            ? current
            : current?.recordChangeTag !== operation.record.recordChangeTag
        ) {
          return reply({
            records: [{ recordName: operation.record.recordName, serverErrorCode: 'CONFLICT' }],
          });
        }
      }
      return reply({
        records: body.operations.map(({ record }: { record: CloudRecord }) => {
          const saved = { ...record, recordChangeTag: String(counter++) };
          zone.set(record.recordName, saved);
          return saved;
        }),
      });
    }
    throw new Error('Unrecognized CloudKit request.');
  }
  return { request, records, requests, zoneOwners, concurrentZoneCreate, failedChanges, failedZoneLists };
}


let fixtureId = 0;

async function setup(t: TestContext) {
  const { sql, db } = database();
  const cloud = cloudFixture();
  const key = await generateKeyPair('RS256');
  const env = {
    ICLOUD_DB: db,
    CLOUDKIT_API_TOKEN: 'synthetic-api-token',
    ICLOUD_SESSION_SECRET: 'synthetic-test-key-for-icloud-bridge',
    AUTH0_ISSUER: `https://calorie-fixture-${++fixtureId}.auth0.com/`,
    AUTH0_BROWSER_CLIENT_ID: 'calorie-test-browser',
    ICLOUD_WRITES_ENABLED: '1',
  };
  const jwk = { ...await exportJWK(key.publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };
  const grant = (scope: string, who = subject) => new SignJWT({ scope, permissions: ['calorie.read', 'calorie.write'] })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(env.AUTH0_ISSUER)
    .setAudience(calorieProduct.audience).setSubject(who).setIssuedAt().setExpirationTime('5m').sign(key.privateKey);
  let oidc: { authorization: URL; who: string; exchanged: boolean } | undefined;
  const authorizeBrowser = (authorization: URL, who: string) => { oidc = { authorization, who, exchanged: false }; };
  t.mock.method(globalThis, 'fetch', async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === `${env.AUTH0_ISSUER}.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (url.href === `${env.AUTH0_ISSUER}oauth/token`) {
      assert.ok(oidc);
      if (oidc.exchanged) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      oidc.exchanged = true;
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get('code'), 'test-auth-code');
      assert.equal(body.get('redirect_uri'), oidc.authorization.searchParams.get('redirect_uri'));
      const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')!));
      assert.equal(Buffer.from(challenge).toString('base64url'), oidc.authorization.searchParams.get('code_challenge'));
      const token = await new SignJWT({ nonce: oidc.authorization.searchParams.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(env.AUTH0_ISSUER)
        .setAudience(env.AUTH0_BROWSER_CLIENT_ID).setSubject(oidc.who).setIssuedAt().setExpirationTime('5m').sign(key.privateKey);
      return Response.json({ id_token: token });
    }
    return cloud.request(input, init);
  });
  const sessions = new ICloudSessions(calorieProduct, env);
  async function pair(who: string, token: string) {
    const started = await sessions.begin(who);
    const opening = await sessions.open(new URL(started.url).searchParams.get('ticket')!);
    await sessions.claimOAuthCallback(opening.browser, opening.state);
    await sessions.verifyBrowser(opening.browser, who);
    const staged = await sessions.stageApple(opening.browser, token);
    await sessions.finish(opening.browser, staged.confirmation);
  }
  type ToolResult = {
    isError: boolean;
    structuredContent: {
      app: string; tool: string; schemaVersion: string; retrievalMode: string;
      hasMore?: boolean; truncated?: boolean; nextOffset?: number;
      items?: Array<{ waterMl: number }>;
      item?: {
        connected?: boolean; disconnectUrl?: string; journalReady?: boolean | null;
        busy?: boolean; journalError?: { code: string }; data?: unknown;
        totals?: { waterMl: number }; create?: { type: string }; update?: { type: string };
      };
      error?: { code: string };
    };
    content: Array<{ type: string; text: string }>;
  };
  async function rpc<T = unknown>(method: string, bearer?: string, params?: object) {
    const response = await worker.fetch(new Request(origin + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), env);
    if (response.status !== 200) return { status: response.status, body: null };
    return { status: response.status, body: await response.json() as { result: T } };
  }
  async function call(name: string, args: object, bearer: string): Promise<ToolResult> {
    const response = await rpc<ToolResult>('tools/call', bearer, { name, arguments: args });
    assert.equal(response.status, 200);
    const result: ToolResult = response.body!.result;
    assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent);
    assert.equal(result.structuredContent.app, 'calorie');
    assert.equal(result.structuredContent.tool, name);
    assert.equal(result.structuredContent.schemaVersion, '1');
    assert.equal(result.structuredContent.retrievalMode, 'private-icloud');
    return result;
  }
  t.after(() => sql.close());
  return { sql, env, cloud, sessions, grant, pair, call, rpc, authorizeBrowser };
}

test('Calorie keeps all native record kinds and the delegated MCP contract', async t => {
  const { sessions, cloud, pair, grant, call, rpc, sql } = await setup(t);
  await pair(subject, 'token-a-0');
  const read = await grant('calorie.read'), write = await grant('calorie.read calorie.write');
  assert.equal((await rpc('tools/list')).status, 401);
  const initial = await rpc<{ serverInfo: { name: string; version: string } }>('initialize', read, { protocolVersion: '2025-11-25' });
  assert.equal(initial.body!.result.serverInfo.name, 'calorie-by-significant-hobbies');
  assert.equal(initial.body!.result.serverInfo.version, '2.0.0');
  const tools = (await rpc<{ tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> }>('tools/list', write)).body!.result.tools;
  assert.deepEqual(new Set(tools.map((tool: { name: string }) => tool.name)), new Set([
    'connect_icloud', 'get_icloud_connection', 'request_icloud_disconnect', 'disconnect_icloud',
    'get_daily_nutrition', 'get_nutrition_history', 'search_saved_foods', 'list_goal_cycles',
    'get_journal_record_schema', 'list_journal_records', 'get_journal_record', 'create_journal_record',
    'update_journal_record', 'delete_journal_record', 'log_saved_food',
  ]));
  assert.equal(tools.find(tool => tool.name === 'connect_icloud')?.annotations.readOnlyHint, false);
  assert.equal(recordKind.options.length, 11);
  for (const kind of recordKind.options) {
    const schema = (await call('get_journal_record_schema', { kind }, read)).structuredContent.item;
    assert.deepEqual(schema, describeJournalSchema(kind));
    assert.equal(schema?.create?.type, 'object');
    assert.equal(schema?.update?.type, 'object');
  }
  assert.equal(describeJournalSchema('profile').deletable, false);
  cloud.zoneOwners.delete('apple-a');
  const initialRequests = cloud.requests.length;
  const status = await call('get_icloud_connection', {}, read);
  assert.equal(status.structuredContent.item?.connected, true);
  assert.equal(status.structuredContent.item?.disconnectUrl, origin + '/icloud/disconnect');
  assert.equal(cloud.requests.length, initialRequests);
  assert.equal((await call('get_icloud_connection', { checkJournal: true }, read)).structuredContent.item?.journalReady, false);
  cloud.failedZoneLists.add('apple-a');
  const failed = (await call('get_icloud_connection', { checkJournal: true }, read)).structuredContent.item;
  assert.equal(failed?.connected, true);
  assert.equal(failed?.journalReady, null);
  assert.equal(failed?.journalError?.code, 'upstream_error');
  cloud.failedZoneLists.delete('apple-a');
  sql.prepare('UPDATE icloud_sessions SET lease_id = ?, lease_until = ? WHERE subject = ?')
    .run('test-busy', Date.now() + 60000, subject);
  const before = cloud.requests.length;
  assert.equal((await call('get_icloud_connection', { checkJournal: true }, read)).structuredContent.item?.busy, true);
  assert.equal(cloud.requests.length, before);
  sql.prepare('UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?').run(subject);
  const input = { kind: 'waterEntry', id, data: { timestamp, millilitres: 350 }, confirm: true };
  assert.equal((await call('create_journal_record', input, read)).structuredContent.error?.code, 'insufficient_scope');
  assert.equal((await call('disconnect_icloud', { confirm: true }, read)).structuredContent.error?.code, 'insufficient_scope');
  assert.equal((await sessions.status(subject)).connected, true);
  assert.equal((await call('create_journal_record', { ...input, confirm: false }, write)).structuredContent.error?.code, 'invalid_input');
  assert.equal(cloud.records.get('apple-a')!.size, 0);
  assert.equal(cloud.zoneOwners.has('apple-a'), false);
  assert.deepEqual((await call('create_journal_record', input, write)).structuredContent.item?.data, input.data);
  const summary = (await call('get_daily_nutrition', { date: '2026-12-19', timezone: 'Asia/Kolkata' }, read)).structuredContent.item;
  assert.equal(summary?.totals?.waterMl, 350);
  const history = await call('get_nutrition_history', { start: '2026-12-18', end: '2026-12-20', timezone: 'Asia/Kolkata', limit: 1, offset: 1 }, read);
  assert.equal(history.structuredContent.hasMore, true);
  assert.equal(history.structuredContent.truncated, true);
  assert.equal(history.structuredContent.nextOffset, 2);
  assert.equal(history.structuredContent.items?.[0]?.waterMl, 350);
});

test('Calorie native record creation/retry, optimistic changes and tombstones isolate users', async t => {
  const { sessions, pair, cloud } = await setup(t);
  await pair(subject, 'token-a-0');
  await pair(otherSubject, 'token-b-0');
  const input = { kind: 'waterEntry' as const, id, data: { timestamp, millilitres: 250 }, confirm: true as const };
  const create = () => sessions.withSession(subject, (client, owner) => createJournalRecord(client, owner, input));
  const saved = await create();
  assert.deepEqual(saved.data, input.data);
  assert.deepEqual(await create(), saved);
  const edited = await sessions.withSession(subject, (client, owner) => updateJournalRecord(client, owner, {
    ...input, expectedVersion: saved.version, data: { millilitres: 400 },
  }));
  assert.deepEqual(edited.data, { timestamp, millilitres: 400 });
  const remove = (version: string) => sessions.withSession(subject, (client, owner) => deleteJournalRecord(client, owner, {
    kind: 'waterEntry', id, expectedVersion: version, confirm: true,
  }));
  await assert.rejects(remove(saved.version), { code: 'conflict' });
  await assert.rejects(sessions.withSession(otherSubject, (client, owner) =>
    getJournalRecord(client, owner, { kind: 'waterEntry', id })), { code: 'not_found' });
  assert.equal((await remove(edited.version)).data, null);
  const stored = cloud.records.get('apple-a')!.get(`water-${id}`)!;
  assert.equal(stored.fields.payload, undefined);
  assert.equal(stored.fields.appendOnly!.value, 0);
  assert.equal(cloud.records.get('apple-b')!.size, 0);
  await sessions.disconnect(subject);
  await assert.rejects(create(), { code: 'reconnect_required' });
});

test('Calorie bootstraps only the explicit private Sync zone and accepts verified native creation races', async t => {
  const { sessions, pair, cloud } = await setup(t);
  cloud.zoneOwners.clear();
  cloud.concurrentZoneCreate.set('apple-a', true);
  cloud.concurrentZoneCreate.set('apple-b', false);
  await pair(subject, 'token-a-0');
  await pair(otherSubject, 'token-b-0');
  assert.equal(await sessions.withSession(subject, journalZoneExists), false);
  await assert.rejects(sessions.withSession(subject, journalPage), { code: 'zone_not_found', message: /No Calorie Sync zone exists/u });
  assert.equal(cloud.requests.some(({ path }) => path === 'zones/modify'), false);
  const input = { kind: 'waterEntry' as const, id, data: { timestamp, millilitres: 250 }, confirm: true as const };
  const saved = await sessions.withSession(subject, (client, owner) => createJournalRecord(client, owner, input));
  assert.deepEqual(saved.data, input.data);
  await assert.rejects(sessions.withSession(otherSubject, (client, owner) => createJournalRecord(client, owner, input)), { code: 'conflict' });
  assert.equal(await sessions.withSession(subject, journalZoneExists), true);
  assert.equal(cloud.zoneOwners.has('apple-b'), false);
  assert.deepEqual((await sessions.withSession(subject, journalPage)).records, [saved]);
  cloud.failedChanges.add('apple-a');
  await assert.rejects(sessions.withSession(subject, journalPage), { code: 'upstream_error' });
});

test('Calorie saved-food logging remains atomic, idempotent and scales nutrition on edits', async t => {
  const { sessions, pair, cloud } = await setup(t);
  await pair(subject, 'token-a-0');
  const food = { name: 'Dal', servingName: 'bowl', nutrients: { calories: 120, protein: 8, carbohydrates: 20, fat: 2, fibre: 4 },
    isFavorite: false, isArchived: false, isCustom: true };
  await sessions.withSession(subject, (client, owner) => createJournalRecord(client, owner, { kind: 'food', id, data: food, confirm: true }));
  const log = { id: entryId, foodId: id, servings: 2, meal: 'Lunch' as const, timestamp, confirm: true as const };
  const entry = await sessions.withSession(subject, async (client, owner) => {
    await assert.rejects(sessions.withSession(subject, journalZoneExists), { code: 'busy' });
    return logSavedFood(client, owner, log);
  });
  assert.deepEqual(entry.data?.nutrients, { calories: 240, protein: 16, carbohydrates: 40, fat: 4, fibre: 8 });
  assert.equal((await sessions.withSession(subject, (client, owner) => getJournalRecord(client, owner, { kind: 'food', id }))).data?.lastUsedAt, timestamp);
  assert.deepEqual(await sessions.withSession(subject, (client, owner) => logSavedFood(client, owner, log)), entry);
  const edited = await sessions.withSession(subject, (client, owner) => updateJournalRecord(client, owner, {
    kind: 'foodEntry', id: entryId, expectedVersion: entry.version, data: { servings: 1.5 }, confirm: true,
  }));
  assert.equal(edited.data?.servings, 1.5);
  assert.deepEqual(edited.data?.nutrients, { calories: 180, protein: 12, carbohydrates: 30, fat: 3, fibre: 6 });
  assert.equal(cloud.records.get('apple-a')!.size, 2);
  const daily = await sessions.withSession(subject, (client, owner) => dailyNutrition(client, owner, { date: '2026-12-19', timezone: 'Asia/Kolkata' }));
  assert.deepEqual(daily.totals, { calories: 180, carbsG: 30, proteinG: 12, fibreG: 6, waterMl: 0 });
  const history = await sessions.withSession(subject, (client, owner) => nutritionHistory(client, owner, {
    start: '2026-12-19', end: '2026-12-19', timezone: 'Asia/Kolkata', limit: 1, offset: 0,
  }));
  assert.deepEqual(history.items[0], { date: '2026-12-19', recorded: true, ...daily.totals });
});

test('migrated Calorie owner pins require reauthorization of the same Apple Account', async t => {
  const { sql, sessions, pair } = await setup(t);
  sql.prepare("INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token) VALUES (?, ?, ?, NULL)")
    .run(calorieProduct.id, subject, 'apple-a');
  assert.equal((await sessions.status(subject)).connected, false);
  await assert.rejects(sessions.withSession(subject, journalZoneExists), { code: 'reconnect_required' });
  await assert.rejects(pair(subject, 'token-b-0'), { code: 'account_mismatch' });
  assert.deepEqual(
    { ...sql.prepare("SELECT apple_owner, encrypted_token FROM icloud_sessions WHERE product = ? AND subject = ?").get(calorieProduct.id, subject) },
    { apple_owner: 'apple-a', encrypted_token: null },
  );
  await pair(subject, 'token-a-0');
  assert.equal((await sessions.status(subject)).connected, true);
  assert.equal(await sessions.withSession(subject, journalZoneExists), true);
});

test('Calorie remaining journal kinds retain native payload fields and UTF-8 notes', async t => {
  const { sessions, pair } = await setup(t);
  await pair(subject, 'token-a-0');
  const cases = [
    { kind: 'weightEntry', id, data: { date: timestamp, kilograms: 73.5 } },
    { kind: 'routine', id, data: { name: 'Morning reminder', period: 'Morning', isArchived: false } },
    { kind: 'checkIn', id, data: { routineID: id.toUpperCase(), date: timestamp } },
    { kind: 'goalCycle', id, data: { kind: 'cut', goal: 'Gradual loss', startOn: '2026-12-19', createdAt: timestamp, updatedAt: timestamp } },
    { kind: 'profile', data: { name: 'Test', goal: 'Maintain', activity: 'Moderate', waterTargetMillilitres: 2500 } },
    { kind: 'cycleContext', data: { enabled: false } },
    { kind: 'theme', data: { theme: 'System' } },
    { kind: 'dailyNote', id: '2026-12-19', data: { text: 'दाल 🍋' } },
  ] as const;
  for (const item of cases) {
    const saved = await sessions.withSession(subject, (client, owner) => createJournalRecord(client, owner, { ...item, confirm: true }));
    assert.deepEqual(saved.data, item.data);
  }
});

test('independent browser revoke uses verified Google identity, CSRF confirmation and one-time state without cancelling an in-progress connect', async t => {
  const { env, sql, sessions, pair, authorizeBrowser } = await setup(t);
  await pair(subject, 'token-a-0');
  await pair(otherSubject, 'token-b-0');
  const pending = await sessions.begin(subject);
  await sessions.begin(otherSubject);
  const pendingOther = () => Number(sql.prepare('SELECT COUNT(*) AS count FROM icloud_pairings WHERE subject = ?').get(otherSubject)?.count);
  const rowCount = () => Number(sql.prepare('SELECT COUNT(*) AS count FROM icloud_browser_revocations').get()?.count);
  assert.equal(rowCount(), 0);
  const expired = await sessions.beginBrowserRevocation();
  const later = Date.now() + 601000;
  const clock = t.mock.method(Date, 'now', () => later);
  await assert.rejects(sessions.verifyBrowserRevocationState(expired.browser, expired.state), { code: 'invalid_pairing' });
  clock.mock.restore();
  assert.equal(rowCount(), 0);
  const page = await worker.fetch(new Request(origin + '/icloud/disconnect'), env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Verify Google account/u);
  assert.match(page.headers.get('Content-Security-Policy') ?? '', /form-action 'self' https:\/\/calorie-fixture-/u);
  const post = (path: string, body: URLSearchParams, cookie?: string, submittedOrigin = origin) => worker.fetch(new Request(origin + path, {
    method: 'POST', headers: { Origin: submittedOrigin, ...(cookie ? { Cookie: cookie } : {}) }, body,
  }), env);
  assert.equal((await post('/icloud/disconnect/start', new URLSearchParams(), undefined, 'https://evil.example')).status, 403);
  const start = await post('/icloud/disconnect/start', new URLSearchParams());
  assert.equal(start.status, 303);
  assert.equal(rowCount(), 0);
  const cookie = start.headers.get('Set-Cookie')!.split(';')[0]!;
  assert.match(cookie, /^__Host-calorie-icloud-revoke=/u);
  const authorization = new URL(start.headers.get('Location')!);
  authorizeBrowser(authorization, otherSubject);
  const callbackURL = new URL(authorization.searchParams.get('redirect_uri')!);
  callbackURL.search = new URLSearchParams({ code: 'test-auth-code', state: authorization.searchParams.get('state')! }).toString();
  assert.equal((await worker.fetch(new Request(callbackURL), env)).status, 400);
  const tampered = new URL(callbackURL);
  tampered.searchParams.set('state', authorization.searchParams.get('state')!.replace(/.$/u, char => char === '0' ? '1' : '0'));
  assert.equal((await worker.fetch(new Request(tampered, { headers: { Cookie: cookie } }), env)).status, 400);
  assert.equal(rowCount(), 0);
  const callback = await worker.fetch(new Request(callbackURL, { headers: { Cookie: cookie } }), env);
  assert.equal(callback.status, 200);
  assert.equal(rowCount(), 1);
  const confirmation = (await callback.text()).match(/name="confirmation" value="([a-f0-9]{64})"/u)?.[1];
  assert.ok(confirmation);
  assert.equal((await worker.fetch(new Request(callbackURL, { headers: { Cookie: cookie } }), env)).status, 400);
  const payload = new URLSearchParams({ confirmation });
  assert.equal((await post('/icloud/disconnect/standalone-confirm', payload, cookie, 'https://evil.example')).status, 403);
  assert.equal((await post('/icloud/disconnect/standalone-confirm', payload)).status, 400);
  assert.equal((await sessions.status(otherSubject)).connected, true);
  // A lease blocks revocation without consuming its one-time confirmation or
  // removing pending pairing state, so the user can retry on this same page.
  sql.prepare('UPDATE icloud_sessions SET lease_id = ?, lease_until = ? WHERE subject = ?')
    .run('active-operation', Date.now() + 60000, otherSubject);
  const busy = await post('/icloud/disconnect/standalone-confirm', payload, cookie);
  assert.equal(busy.status, 409);
  assert.match(await busy.text(), /retry revocation/u);
  assert.equal(busy.headers.has('Set-Cookie'), false);
  assert.equal(rowCount(), 1);
  assert.equal(pendingOther(), 1);
  assert.equal((await sessions.status(otherSubject)).connected, true);
  sql.prepare('UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?').run(otherSubject);
  assert.equal((await post('/icloud/disconnect/standalone-confirm', payload, cookie)).status, 200);
  assert.equal(rowCount(), 0);
  assert.equal(pendingOther(), 0);
  assert.equal((await sessions.status(otherSubject)).connected, false);
  assert.equal((await sessions.status(subject)).connected, true);
  assert.equal((await post('/icloud/disconnect/standalone-confirm', payload, cookie)).status, 400);
  assert.ok(await sessions.open(new URL(pending.url).searchParams.get('ticket')!));
});
