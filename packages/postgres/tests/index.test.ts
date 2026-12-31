/**
 * Tests for @zcatalyst/postgres. Sections mirror USAGE.md:
 *   1. Setup            2. Configuration     3. Reading rows     4. Filters
 *   5. Modifiers        6. Insert            7. Upsert           8. Update
 *   9. Delete          10. rpc              11. asUser          12. Anonymous visitors
 *  13. Instances       14. TypeScript types  15. Error handling
 */
import { CatalystService, CONSTANTS } from '@zcatalyst/utils';

import { CatalystPostgresError, IPostgresResponse, Postgres } from '../src';
import { Postgres as UserPostgres } from '../src/postgres';
import { PostgresQueryBuilder } from '../src/query-builder';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON_JWT = `${b64({ alg: 'HS256' })}.${b64({ role: 'anon' })}.sig_-1`;
const ANON_JWT_2 = `${b64({ alg: 'HS256' })}.${b64({ role: 'anon', n: 2 })}.sig_-2`;

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

const sendMock = jest.fn();
// Switches the credential the mocked transport reports ('admin' or 'user')
let adminUser = true;
// false stands for the browser transport, which has no app
let hasApp = true;

jest.mock('@zcatalyst/transport', () => ({
	Handler: jest.fn().mockImplementation(() => ({
		app: hasApp
			? {
					config: { projectId: '123' },
					credential: { getCurrentUser: () => (adminUser ? 'admin' : 'user') }
				}
			: undefined,
		send: (...args: Array<unknown>) => sendMock(...args)
	}))
}));

const ENV_KEYS = [
	'CLUSTER_ID',
	'ZC_CLUSTER_ID',
	'POSTGRES_DOMAIN',
	'ZC_POSTGRES_DOMAIN',
	'ZC_POSTGRES_TOKEN_SERVER',
	'X_ZOHO_CATALYST_ORG_ID',
	'POSTGRES_INSTANCE_ID'
];

/** Token endpoint response. */
const tokenResp = (token = 'jwt-1', expires_at = Date.now() + 3600 * 1000) => ({
	data: { data: { token, expires_at } }
});

/** Query endpoint response; objects are serialised because the SDK reads the body as a string. */
const httpResp = (data: unknown, extra: Record<string, unknown> = {}) => ({
	statusCode: 200,
	headers: {},
	data: typeof data === 'string' ? data : JSON.stringify(data),
	...extra
});

const rowsResp = httpResp([{ id: 1 }]);

const singularBody = (details: string | null, code = 'PGRST116') => ({
	code,
	details,
	hint: null,
	message: 'Cannot coerce the result to a single JSON object'
});

/** How the Node transport rejects the 406 PostgREST answers to a single object request. */
const singularError = (details: string | null, code?: string) => {
	const data = JSON.stringify(singularBody(details, code));
	return { statusCode: 406, message: `'${data}'`, data };
};
const bearer = (token: string) => `Bearer ${token}`;

const lastReq = () => sendMock.mock.calls[sendMock.mock.calls.length - 1][0];
const allReqs = () => sendMock.mock.calls.map((c) => c[0]);
const queryOf = (req: { url: string }) => new URL(req.url).searchParams;

/** Admin client (the Node `Postgres` export). */
const admin = (options = {}) => new Postgres(undefined, options);
/** User client (the browser `Postgres` class). */
const user = (options = {}) => new UserPostgres(undefined, options);

/** Error codes are prefixed by the SDK (e.g. `app/INVALID_ARGUMENT`). */
const errCode = (code: string) => `app/${code}`;

/**
 * Default transport behaviour: token requests get a token, everything else gets `query`.
 * Responses queued with `mockResolvedValueOnce` still take precedence.
 */
const routeRequests = (query: unknown = rowsResp, token?: string) =>
	sendMock.mockImplementation(async (req: { path?: string }) =>
		req.path?.endsWith('/token') ? tokenResp(token) : query
	);

/** Resets the mock, then queues a token response and serves `query` for later requests. */
const queueToken = (token?: string, query: unknown = rowsResp) => {
	sendMock.mockReset();
	routeRequests(query, token);
	sendMock.mockResolvedValueOnce(tokenResp(token));
};

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
	savedEnv = { ...process.env };
	ENV_KEYS.forEach((k) => delete process.env[k]);
	process.env.CLUSTER_ID = 'c1';
	process.env.POSTGRES_DOMAIN = 'pg.example.com';
	adminUser = true;
	sendMock.mockReset();
	routeRequests();
});

afterEach(() => {
	process.env = savedEnv;
});

// ---------------------------------------------------------------------------
// 1. Setup
// ---------------------------------------------------------------------------

describe('1. Setup', () => {
	it('reports the postgres component name', () => {
		expect(admin().getComponentName()).toEqual(CONSTANTS.COMPONENT.postgres);
	});

	it('Node entry is the admin client and exposes asUser()', () => {
		expect(typeof admin().asUser).toBe('function');
	});

	it('browser entry is the user client and does not expose asUser()', () => {
		const { Postgres: BrowserPostgres } = require('../src/index.browser');
		const pg = new BrowserPostgres();
		expect(pg.asUser).toBeUndefined();
		expect(pg.asAnon).toBeUndefined();
		expect(typeof pg.from).toBe('function');
	});
});

// ---------------------------------------------------------------------------
// 2. Configuration
// ---------------------------------------------------------------------------

describe('2. Configuration', () => {
	it('generates a token once, caches it, and queries the configured domain', async () => {
		adminUser = false;
		queueToken();
		const pg = user();

		await expect(pg.from('t').select()).resolves.toEqual({
			data: [{ id: 1 }],
			error: null,
			count: null,
			status: 200,
			statusText: 'OK'
		});
		await pg.from('t').select();

		const calls = allReqs();
		expect(calls.filter((c) => c.path === '/postgres/c1/token')).toHaveLength(1);
		expect(calls[0]).toMatchObject({ user: 'user' });
		expect(calls[1]).toMatchObject({
			method: 'GET',
			url: 'https://pg.example.com/t?select=*',
			headers: { Authorization: bearer('jwt-1') }
		});
	});

	it('reads cluster id and domain from CLUSTER_ID / POSTGRES_DOMAIN', async () => {
		process.env.CLUSTER_ID = 'envc';
		process.env.POSTGRES_DOMAIN = 'env.example.com';
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/envc/token');
		expect(sendMock.mock.calls[1][0].url).toBe('https://env.example.com/t?select=*');
	});

	it('sends only the token request to ZC_POSTGRES_TOKEN_SERVER', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'localhost:3000/';
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].url).toBe(
			'https://localhost:3000/baas/v1/project/123/postgres/c1/token'
		);
		expect(sendMock.mock.calls[1][0].url).not.toContain('localhost');
	});

	it('does not set an origin on the token request when ZC_POSTGRES_TOKEN_SERVER is unset', async () => {
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].origin).toBeUndefined();
	});

	it('falls back to ZC_CLUSTER_ID / ZC_POSTGRES_DOMAIN when the plain names are unset', async () => {
		delete process.env.CLUSTER_ID;
		delete process.env.POSTGRES_DOMAIN;
		process.env.ZC_CLUSTER_ID = 'zc-c';
		process.env.ZC_POSTGRES_DOMAIN = 'zc.example.com';
		queueToken();
		await user().from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/zc-c/token');
		expect(sendMock.mock.calls[1][0].url).toMatch(/^https:\/\/zc\.example\.com\/t/);
	});

	it('prefers CLUSTER_ID / POSTGRES_DOMAIN over the ZC_ variants', async () => {
		process.env.ZC_CLUSTER_ID = 'zc-c';
		process.env.ZC_POSTGRES_DOMAIN = 'https://zc.example.com';
		adminUser = false;
		queueToken();
		await user().from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/token');
		expect(sendMock.mock.calls[1][0].url).toMatch(/^https:\/\/pg\.example\.com\/t/);
	});

	it('keeps an explicit https:// domain and strips trailing slashes', async () => {
		process.env.POSTGRES_DOMAIN = 'https://custom.example.com//';
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[1][0].url).toBe('https://custom.example.com/t?select=*');
	});

	it('browser: reads cluster id and domain saved from /sdk/init', async () => {
		delete process.env.CLUSTER_ID;
		delete process.env.POSTGRES_DOMAIN;
		const store = new Map<string, string>([
			['CLUSTER_ID', 'init-c'],
			['POSTGRES_DOMAIN', 'https://init.example.com']
		]);
		const g = globalThis as Record<string, unknown>;
		g.window = {};
		g.sessionStorage = {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, v),
			clear: () => store.clear()
		};
		adminUser = false;
		queueToken();
		try {
			await user().from('t').select();
		} finally {
			delete g.window;
			delete g.sessionStorage;
		}
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/init-c/token');
		expect(sendMock.mock.calls[1][0].url).toMatch(/^https:\/\/init\.example\.com\/t/);
	});

	it('fails with INVALID_ARGUMENT when cluster id / domain are missing', async () => {
		delete process.env.CLUSTER_ID;
		delete process.env.POSTGRES_DOMAIN;
		await expect(admin().from('t').select()).rejects.toMatchObject({
			code: errCode('INVALID_ARGUMENT')
		});
	});

	describe('browser-like runtime (no process object)', () => {
		const realProcess = globalThis.process;
		beforeEach(() => {
			// @ts-expect-error simulate a browser global scope
			delete globalThis.process;
		});
		afterEach(() => {
			globalThis.process = realProcess;
		});

		it('fails clearly when config is missing', async () => {
			await expect(new Postgres().from('t').select()).rejects.toThrow();
		});

		it('rejects asUser() without an admin credential', () => {
			adminUser = false;
			expect(() => admin().asUser('123')).toThrow(CatalystPostgresError);
		});
	});
});

describe('Full-text operators with a configuration', () => {
	const operators = ['fts', 'plfts', 'phfts', 'wfts'] as const;

	it.each(operators)('filter() and not() send %s(english)', async (op) => {
		await admin()
			.from('t')
			.select()
			.filter('body', `${op}(english)`, 'cat')
			.not('title', `${op}(simple)`, 'dog');
		expect(queryOf(lastReq()).get('body')).toBe(`${op}(english).cat`);
		expect(queryOf(lastReq()).get('title')).toBe(`not.${op}(simple).dog`);
	});

	it.each(['eq(english)', 'fts()', 'fts(a).b', 'fts(a)x', 'fts(a b)', 'fts(any)(all)'])(
		'filter() still rejects %s',
		(operator) => {
			expect(() =>
				admin()
					.from('t')
					.select()
					.filter('body', operator as never, 'x')
			).toThrow(expect.objectContaining({ code: errCode('INVALID_ARGUMENT') }));
		}
	);
});

// ---------------------------------------------------------------------------
// 3. Reading rows
// ---------------------------------------------------------------------------

describe('Writes filtered on an embedded table', () => {
	type Write = ReturnType<ReturnType<Postgres['from']>['delete']>;
	const writes: Array<[string, (pg: Postgres) => Write]> = [
		['update', (pg) => pg.from('t').update({ a: 1 })],
		['delete', (pg) => pg.from('t').delete()]
	];
	const refused: Array<[string, (q: Write) => Write]> = [
		['eq', (q) => q.eq('child.id', 1)],
		['in', (q) => q.in('child.id', [1])],
		['not', (q) => q.not('child.id', 'eq', 1)],
		['match', (q) => q.match({ 'child.id': 1 })],
		['textSearch', (q) => q.textSearch('child.body', 'x')],
		['or', (q) => q.or('id.eq.1', { referencedTable: 'child' })],
		['quoted column', (q) => q.eq('child."a.b"', 1)],
		['JSON path', (q) => q.eq('child.data->>key', 1)]
	];
	const sent: Array<[string, (q: Write) => Write]> = [
		['embedded and top-level', (q) => q.eq('child.id', 1).eq('id', 1)],
		['top-level then embedded', (q) => q.eq('id', 1).eq('child.id', 1)],
		['quoted dotted name', (q) => q.eq('"a.b"', 1)],
		['JSON path with a dotted key', (q) => q.eq('data->>"a.b"', 1)],
		['or', (q) => q.or('id.eq.1,id.eq.2')]
	];

	describe.each(writes)('%s', (_name, write) => {
		it.each(refused)('is refused with an embedded %s filter only', async (_filter, apply) => {
			queueToken();
			await expect(apply(write(admin())).execute()).rejects.toMatchObject({
				errorInfo: {
					code: errCode('INVALID_OPERATION'),
					message: expect.stringContaining('embedded tables do not limit a write')
				}
			});
			expect(sendMock).not.toHaveBeenCalled();
		});

		it.each(['referencedTable', 'foreignTable'])(
			'refuses or() with a %s beside a top-level filter',
			async (option) => {
				queueToken();
				const query = write(admin())
					.eq('id', 1)
					.or('id.eq.2', { [option]: 'child' });
				await expect(query.execute()).rejects.toMatchObject({
					errorInfo: {
						code: errCode('INVALID_OPERATION'),
						message: expect.stringContaining(
							'does not accept or() with a referencedTable'
						)
					}
				});
				expect(sendMock).not.toHaveBeenCalled();
			}
		);

		it.each(sent)('is sent with %s filters', async (_filter, apply) => {
			queueToken();
			await apply(write(admin()));
			expect(sendMock).toHaveBeenCalledTimes(2);
		});
	});
});

it('still sends or() with a referencedTable on a read', async () => {
	queueToken();
	await admin().from('t').select('*,child(*)').or('id.eq.1', { referencedTable: 'child' });
	expect(queryOf(lastReq()).get('child.or')).toBe('(id.eq.1)');
});

describe('Filters on columns named like query keywords', () => {
	const keys = async (call: (pg: Postgres) => PromiseLike<unknown>) => {
		queueToken();
		await call(admin());
		return [...queryOf(lastReq()).keys()].filter((k) => k !== 'select');
	};

	it.each(['limit', 'offset', 'select', 'order', 'columns', 'on_conflict', 'and', 'or'])(
		'quotes %s in every column filter',
		async (name) => {
			const sent = await keys((pg) =>
				pg
					.from('t')
					.select()
					.eq(name, 1)
					.in(name, [1])
					.notIn(name, [1])
					.is(name, null)
					.not(name, 'eq', 1)
					.match({ [name]: 1 })
					.textSearch(name, 'x')
					.filter(name, 'gt', 1)
			);
			expect(sent).toEqual(Array(8).fill(`"${name}"`));
		}
	);

	it.each([
		['child.limit', 'child."limit"'],
		['a.child.order', 'a.child."order"'],
		['limit->>a', '"limit"->>a'],
		['limit->a->>b', '"limit"->a->>b'],
		['child.limit->>a', 'child."limit"->>a'],
		['data->>a.limit', 'data->>"a.limit"'],
		['data->x->>a.or', 'data->x->>"a.or"'],
		['data->>"a.limit"', 'data->>"a.limit"'],
		['data->>limit', 'data->>limit'],
		['"a.or->b"', '"a.or->b"'],
		['"a->b".limit', '"a->b"."limit"'],
		['"limit"', '"limit"'],
		['limited', 'limited'],
		['user-limit', 'user-limit']
	])('sends %s as %s', async (column, key) => {
		expect(await keys((pg) => pg.from('t').select().eq(column, 1))).toEqual([key]);
	});

	it('keeps a filter on limit beside limit()', async () => {
		queueToken();
		await admin().from('t').select().eq('limit', 5).limit(10);
		expect(queryOf(lastReq()).get('"limit"')).toBe('eq.5');
		expect(queryOf(lastReq()).get('limit')).toBe('10');
	});

	it.each([
		['update', (pg: Postgres) => pg.from('t').update({ a: 1 }).eq('limit', 2)],
		['delete', (pg: Postgres) => pg.from('t').delete().eq('limit', 2)]
	])('%s carries the quoted filter', async (_name, call) => {
		queueToken();
		await call(admin());
		expect(queryOf(lastReq()).get('"limit"')).toBe('eq.2');
	});
});

describe('NULL in array literals', () => {
	const sent = async (call: (pg: Postgres) => PromiseLike<unknown>, key = 'tags') => {
		queueToken();
		await call(admin());
		return queryOf(lastReq()).get(key);
	};

	it('quotes the string "NULL" in any case and leaves a null element unquoted', async () => {
		const tags = ['NULL', 'null', 'Null', null, 'nullable'];
		const literal = '{"NULL","null","Null",NULL,nullable}';
		expect(await sent((pg) => pg.from('t').select().eq('tags', tags))).toBe(`eq.${literal}`);
		expect(await sent((pg) => pg.from('t').select().contains('tags', tags))).toBe(
			`cs.${literal}`
		);
		expect(await sent((pg) => pg.from('t').select().containedBy('tags', tags))).toBe(
			`cd.${literal}`
		);
		expect(await sent((pg) => pg.from('t').select().overlaps('tags', tags))).toBe(
			`ov.${literal}`
		);
		expect(await sent((pg) => pg.from('t').select().likeAnyOf('tags', ['null']))).toBe(
			'like(any).{"null"}'
		);
		expect(await sent((pg) => pg.rpc('f', { tags: ['NULL'] }, { get: true }))).toBe('{"NULL"}');
	});

	it('leaves in() lists as they were', async () => {
		expect(await sent((pg) => pg.from('t').select().in('tags', ['NULL', 'a']))).toBe(
			'in.(NULL,a)'
		);
	});
});

describe('Resending writes', () => {
	it.each([
		['select', (pg: Postgres) => pg.from('t').select(), false],
		['head', (pg: Postgres) => pg.from('t').select('*', { head: true, count: 'exact' }), false],
		['get rpc', (pg: Postgres) => pg.rpc('f', {}, { get: true }), false],
		['insert', (pg: Postgres) => pg.from('t').insert({ a: 1 }), true],
		['upsert', (pg: Postgres) => pg.from('t').upsert({ a: 1 }), true],
		['update', (pg: Postgres) => pg.from('t').update({ a: 1 }).eq('id', 1), true],
		['delete', (pg: Postgres) => pg.from('t').delete().eq('id', 1), true],
		['post rpc', (pg: Postgres) => pg.rpc('f'), true]
	])('%s', async (_name, call, noResend) => {
		queueToken();
		await call(admin());
		expect(lastReq().noResend).toBe(noResend);
	});
});

describe('3. Reading rows', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
	});

	it('select() with no columns requests every column', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin().from('people').select();
		const req = lastReq();
		expect(req.method).toBe('GET');
		expect(req.expecting).toBe('string');
		expect(req.url).toBe('https://pg.example.com/people?select=*');
		expect(req.headers.Authorization).toBe(bearer('jwt-1'));
	});

	it('select() strips whitespace and keeps aliases and JSON paths', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin().from('people').select('name, years:age, profile->>city');
		expect(queryOf(lastReq()).get('select')).toBe('name,years:age,profile->>city');
	});

	it.each(['exact', 'planned', 'estimated'] as const)(
		'count "%s" sends Prefer and parses Content-Range',
		async (count) => {
			sendMock.mockResolvedValueOnce(
				httpResp([{ name: 'a' }], { headers: { 'content-range': '0-0/42' } })
			);
			const res = await admin().from('people').select('*', { count });
			expect(res).toEqual({
				data: [{ name: 'a' }],
				error: null,
				count: 42,
				status: 200,
				statusText: 'OK'
			});
			expect(lastReq().headers.Prefer).toBe(`count=${count}`);
		}
	);

	it('count is null when Content-Range has an unknown total ("*")', async () => {
		sendMock.mockResolvedValueOnce(httpResp([], { headers: { 'content-range': '*/*' } }));
		const res = await admin().from('people').select('*', { count: 'exact' });
		expect(res.count).toBeNull();
	});

	it('reads Content-Range from a Headers-like object', async () => {
		sendMock.mockResolvedValueOnce(
			httpResp([], {
				headers: { get: (n: string) => (n === 'content-range' ? '*/7' : null) }
			})
		);
		expect((await admin().from('people').select('*', { count: 'exact' })).count).toBe(7);
	});

	it('head sticks: a later select() replaces the columns and still sends HEAD', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '0-2/3' } }));
		const res = await admin()
			.from('people')
			.select('*', { count: 'exact', head: true })
			.select('id,name');
		expect(lastReq().method).toBe('HEAD');
		expect(queryOf(lastReq()).get('select')).toBe('id,name');
		expect(res).toMatchObject({ data: null, count: 3 });
	});

	it('head: true sends HEAD and returns the count without rows', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '*/42' } }));
		const res = await admin().from('people').select('*', { count: 'exact', head: true });
		expect(lastReq().method).toBe('HEAD');
		expect(res).toEqual({ data: null, error: null, count: 42, status: 200, statusText: 'OK' });
	});

	it('single() asks PostgREST for one object', async () => {
		sendMock.mockResolvedValueOnce(httpResp({ id: 1 }));
		const res = await admin().from('people').select().eq('id', 1).single();
		expect(res.data).toEqual({ id: 1 });
		expect(lastReq().headers.Accept).toBe('application/vnd.pgrst.object+json');
	});

	describe('maybeSingle()', () => {
		const OBJECT = 'application/vnd.pgrst.object+json';

		it('returns the row when exactly one matches', async () => {
			sendMock.mockResolvedValueOnce(httpResp({ id: 1 }));
			expect((await admin().from('people').select().maybeSingle()).data).toEqual({ id: 1 });
			expect(lastReq().headers.Accept).toBe(OBJECT);
		});

		it.each(['The result contains 0 rows', 'Results contain 0 rows'])(
			'returns null data when nothing matches (%s)',
			async (details) => {
				sendMock.mockRejectedValueOnce(singularError(details));
				await expect(admin().from('people').select().maybeSingle()).resolves.toEqual({
					data: null,
					error: null,
					count: null,
					status: 200,
					statusText: 'OK'
				});
			}
		);

		it.each([
			'The result contains 2 rows',
			'Results contain 10 rows, application/vnd.pgrst.object+json requires 1 row'
		])('throws MULTIPLE_ROWS when more than one row matches (%s)', async (details) => {
			sendMock.mockRejectedValueOnce(singularError(details));
			await expect(admin().from('people').select().maybeSingle()).rejects.toMatchObject({
				code: errCode('MULTIPLE_ROWS')
			});
		});

		// the server enforces the single row, so a failed write is rolled back
		it.each([
			['insert', (q: any) => q.insert([{ a: 1 }, { a: 2 }])],
			['upsert', (q: any) => q.upsert([{ a: 1 }, { a: 2 }])],
			['update', (q: any) => q.update({ a: 1 }).eq('label', 'dup')],
			['delete', (q: any) => q.delete().eq('label', 'dup')],
			['delete + select', (q: any) => q.delete().eq('label', 'dup').select('id')]
		])('%s asks the server to enforce one row', async (_name, build) => {
			sendMock.mockRejectedValueOnce(singularError('The result contains 2 rows'));
			await expect(build(admin().from('qa_dup')).maybeSingle()).rejects.toMatchObject({
				code: errCode('MULTIPLE_ROWS')
			});
			expect(lastReq().headers.Accept).toBe(OBJECT);
		});

		it('resolves a write that matched no rows', async () => {
			sendMock.mockRejectedValueOnce(singularError('The result contains 0 rows'));
			const res = await admin().from('t').delete().eq('id', 1).maybeSingle();
			expect(res.data).toBeNull();
		});

		it('reads the error body attached by the browser transport', async () => {
			const body = singularBody('The result contains 0 rows');
			sendMock.mockRejectedValueOnce({
				statusCode: 406,
				code: 'app/HTTP_ERROR_406',
				message: body.message,
				value: body
			});
			expect((await admin().from('t').select().maybeSingle()).data).toBeNull();
		});

		it.each([
			['unrecognised details', singularError('something else')],
			['missing details', singularError(null)],
			['another error code', singularError('The result contains 0 rows', 'PGRST107')]
		])('rethrows the server error for %s', async (_name, error) => {
			sendMock.mockRejectedValueOnce(error);
			await expect(admin().from('t').select().maybeSingle()).rejects.toMatchObject({
				code: errCode('HTTP_ERROR_406'),
				statusCode: 406
			});
		});

		it('keeps the server error when single() is also used', async () => {
			sendMock.mockRejectedValueOnce(singularError('The result contains 0 rows'));
			await expect(admin().from('t').select().single().maybeSingle()).rejects.toMatchObject({
				code: errCode('HTTP_ERROR_406')
			});
		});

		it.each([
			['csv() before', (q: any) => q.csv().maybeSingle(), 'text/csv'],
			['csv() after', (q: any) => q.maybeSingle().csv(), 'text/csv'],
			['geojson() before', (q: any) => q.geojson().maybeSingle(), 'application/geo+json'],
			['geojson() after', (q: any) => q.maybeSingle().geojson(), 'application/geo+json']
		])('%s maybeSingle() keeps its Accept header', async (_name, build, accept) => {
			sendMock.mockResolvedValueOnce(httpResp('{}'));
			await build(admin().from('t').select());
			expect(lastReq().headers.Accept).toBe(accept);
		});

		it('does not change a head request', async () => {
			sendMock.mockResolvedValueOnce(httpResp(''));
			const res = await admin().from('t').select('*', { head: true }).maybeSingle();
			expect(lastReq().headers.Accept).toBeUndefined();
			expect(res.data).toBeNull();
		});
	});

	it('execute() behaves the same as awaiting the builder', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		const res = await admin().from('people').select().execute();
		expect(res).toEqual({
			data: [{ id: 1 }],
			error: null,
			count: null,
			status: 200,
			statusText: 'OK'
		});
	});
});

// ---------------------------------------------------------------------------
// 4. Filters
// ---------------------------------------------------------------------------

describe('4. Filters', () => {
	beforeEach(() => {
		queueToken();
	});

	/** Runs a select with the filter applied and returns the resulting query string params. */
	const run = async (apply: (q: ReturnType<ReturnType<typeof admin>['from']>) => unknown) => {
		await apply(admin().from('t').select());
		return queryOf(lastReq());
	};

	describe('input handling', () => {
		it('formats dates as ISO strings, even inside lists', async () => {
			const d = new Date('2024-01-02T03:04:05.000Z');
			const p = await run((q) => q.eq('at', d).in('at2', [d]));
			expect(p.get('at')).toBe('eq.2024-01-02T03:04:05.000Z');
			expect(p.get('at2')).toBe('in.("2024-01-02T03:04:05.000Z")');
		});

		it('quotes braces in array literals', async () => {
			const p = await run((q) => q.contains('tags', ['a{b']));
			expect(p.get('tags')).toBe('cs.{"a{b"}');
		});

		it('quotes spaces, commas, quotes and braces in array elements', async () => {
			const p = await run((q) =>
				q.contains('tags', ['has space', 'x,y', 'q"uote', 'br}ace'])
			);
			expect(p.get('tags')).toBe('cs.{"has space","x,y","q\\"uote","br}ace"}');
		});

		it('accepts PostgREST operator modifiers', async () => {
			const p = await run((q) => q.filter('name', 'like(any)', '{a*,b*}'));
			expect(p.get('name')).toBe('like(any).{a*,b*}');
		});

		it.each([
			['undefined value', (q: any) => q.eq('a', undefined)],
			['NaN value', (q: any) => q.eq('a', NaN)],
			['undefined in list', (q: any) => q.in('a', [undefined])],
			['empty column', (q: any) => q.eq('', 1)],
			['non-string column', (q: any) => q.eq(5, 1)],
			['bad operator', (q: any) => q.filter('a', 'eq=1&x', 1)],
			['non-array in()', (q: any) => q.in('a', 'x')],
			['insert columns as a string', (q: any) => q.insert({ a: 1 }, { columns: 'a,b' })],
			[
				'insert columns with a non-string',
				(q: any) => q.insert({ a: 1 }, { columns: ['a', 5] })
			],
			['upsert columns as a string', (q: any) => q.upsert({ a: 1 }, { columns: 'a,b' })],
			['empty or()', (q: any) => q.or('')],
			['empty order column', (q: any) => q.order('')]
		])('rejects %s', (_n, apply) => {
			expect(() => apply(admin().from('t').select())).toThrow(
				expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
			);
		});

		it.each([
			['insert(null)', (q: any) => q.insert(null)],
			['insert([1])', (q: any) => q.insert([1])],
			['update(array)', (q: any) => q.update([{}])],
			['upsert(string)', (q: any) => q.upsert('x')]
		])('rejects %s', (_n, apply) => {
			expect(() => apply(admin().from('t'))).toThrow(
				expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
			);
		});
	});

	describe('comparison, pattern, null and list operators', () => {
		type Case = [string, (q: any) => unknown, string, string];
		const cases: Array<Case> = [
			['eq', (q) => q.eq('status', 'active'), 'status', 'eq.active'],
			['neq', (q) => q.neq('status', 'banned'), 'status', 'neq.banned'],
			['gt', (q) => q.gt('age', 18), 'age', 'gt.18'],
			['gte', (q) => q.gte('age', 18), 'age', 'gte.18'],
			['lt', (q) => q.lt('age', 65), 'age', 'lt.65'],
			['lte', (q) => q.lte('age', 65), 'age', 'lte.65'],
			['like', (q) => q.like('name', 'Jo%'), 'name', 'like.Jo%'],
			['ilike', (q) => q.ilike('name', '*john*'), 'name', 'ilike.*john*'],
			['is null', (q) => q.is('deleted_at', null), 'deleted_at', 'is.null'],
			['is true', (q) => q.is('verified', true), 'verified', 'is.true'],
			['isDistinct', (q) => q.isDistinct('score', 10), 'score', 'isdistinct.10'],
			['in', (q) => q.in('id', [1, 2, 3]), 'id', 'in.(1,2,3)'],
			['in (empty string is quoted)', (q) => q.in('note', ['', 'a']), 'note', 'in.("",a)'],
			['filter in with a list', (q) => q.filter('id', 'in', [18, 25]), 'id', 'in.(18,25)'],
			['not in with a list', (q) => q.not('id', 'in', [18, 25]), 'id', 'not.in.(18,25)'],
			[
				'in (quotes values that need it)',
				(q) => q.in('city', ['New York', 'a,b', 'say "hi"']),
				'city',
				'in.("New York","a,b","say \\"hi\\"")'
			],
			['regexMatch', (q) => q.regexMatch('name', '^Jo'), 'name', 'match.^Jo'],
			['regexIMatch', (q) => q.regexIMatch('name', '^jo'), 'name', 'imatch.^jo']
		];

		it.each(cases)('%s', async (_name, apply, column, expected) => {
			expect((await run(apply)).get(column)).toBe(expected);
		});
	});

	describe('arrays, jsonb and ranges', () => {
		it('contains() with an array uses a Postgres array literal', async () => {
			expect((await run((q) => q.contains('tags', ['js', 'sql']))).get('tags')).toBe(
				'cs.{js,sql}'
			);
		});

		it('contains() with an object is sent as JSON (jsonb)', async () => {
			expect((await run((q) => q.contains('prefs', { theme: 'dark' }))).get('prefs')).toBe(
				'cs.{"theme":"dark"}'
			);
		});

		it('containedBy() and overlaps()', async () => {
			expect((await run((q) => q.containedBy('tags', ['js', 'ts']))).get('tags')).toBe(
				'cd.{js,ts}'
			);
			expect((await run((q) => q.overlaps('tags', ['js', 'go']))).get('tags')).toBe(
				'ov.{js,go}'
			);
		});
	});

	describe('full-text search', () => {
		it.each([
			[undefined, undefined, 'fts.q'],
			['plain', undefined, 'plfts.q'],
			['phrase', undefined, 'phfts.q'],
			['websearch', 'english', 'wfts(english).q']
		] as const)('type=%s config=%s -> %s', async (type, config, expected) => {
			const params = await run((q) => q.textSearch('body', 'q', { type, config }));
			expect(params.get('body')).toBe(expected);
		});
	});

	describe('composite filters', () => {
		it('match() adds one equality filter per key', async () => {
			const params = await run((q) => q.match({ status: 'active', city: 'Chennai' }));
			expect(params.get('status')).toBe('eq.active');
			expect(params.get('city')).toBe('eq.Chennai');
		});

		it('not() negates an operator', async () => {
			expect((await run((q) => q.not('age', 'lt', 18))).get('age')).toBe('not.lt.18');
		});

		it('or() wraps the raw expression in parentheses', async () => {
			expect((await run((q) => q.or('age.lt.18,age.gt.65'))).get('or')).toBe(
				'(age.lt.18,age.gt.65)'
			);
		});

		it('filter() accepts any operator by name, including "not."', async () => {
			expect((await run((q) => q.filter('age', 'gte', 18))).get('age')).toBe('gte.18');
			expect((await run((q) => q.filter('name', 'not.ilike', '*test*'))).get('name')).toBe(
				'not.ilike.*test*'
			);
		});

		it('chained filters are ANDed as repeated params', async () => {
			const params = await run((q) => q.gte('age', 18).lt('age', 65).eq('status', 'active'));
			expect(params.getAll('age')).toEqual(['gte.18', 'lt.65']);
			expect(params.get('status')).toBe('eq.active');
		});
	});
});

// ---------------------------------------------------------------------------
// 5. Modifiers
// ---------------------------------------------------------------------------

describe('5. Modifiers', () => {
	beforeEach(() => {
		queueToken();
	});

	const run = async (apply: (q: any) => unknown) => {
		await apply(admin().from('t').select());
		return queryOf(lastReq());
	};

	it('order() is ascending by default', async () => {
		expect((await run((q) => q.order('age'))).get('order')).toBe('age.asc');
	});

	it('order() supports descending and nulls placement', async () => {
		expect((await run((q) => q.order('age', { ascending: false }))).get('order')).toBe(
			'age.desc'
		);
		expect(
			(await run((q) => q.order('age', { ascending: false, nullsFirst: true }))).get('order')
		).toBe('age.desc.nullsfirst');
		expect((await run((q) => q.order('age', { nullsFirst: false }))).get('order')).toBe(
			'age.asc.nullslast'
		);
	});

	it('multiple order() calls are combined', async () => {
		const params = await run((q) => q.order('city').order('age', { ascending: false }));
		expect(params.get('order')).toBe('city.asc,age.desc');
	});

	it('limit() sets the row limit', async () => {
		expect((await run((q) => q.limit(10))).get('limit')).toBe('10');
	});

	it('range() converts an inclusive zero-based range to offset and limit', async () => {
		const params = await run((q) => q.range(20, 29));
		expect(params.get('offset')).toBe('20');
		expect(params.get('limit')).toBe('10');
	});

	it('range() combines with count and order for pagination', async () => {
		sendMock.mockReset();
		queueToken(undefined, httpResp([], { headers: { 'content-range': '20-29/100' } }));
		const res = await admin()
			.from('t')
			.select('*', { count: 'exact' })
			.order('id')
			.range(20, 29);
		expect(res.count).toBe(100);
		expect(lastReq().headers.Prefer).toBe('count=exact');
	});
});

// ---------------------------------------------------------------------------
// 6. Insert
// ---------------------------------------------------------------------------

describe('6. Insert', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
	});

	it('inserts one row and resolves to null data by default', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { statusCode: 201 }));
		await expect(admin().from('people').insert({ name: 'John', age: 30 })).resolves.toEqual({
			data: null,
			error: null,
			count: null,
			status: 201,
			statusText: 'Created'
		});
		expect(lastReq()).toMatchObject({
			method: 'POST',
			data: { name: 'John', age: 30 },
			type: 'json'
		});
		expect(lastReq().headers.Prefer).toBe('return=minimal');
	});

	it('inserts many rows and returns them with select()', async () => {
		sendMock.mockResolvedValueOnce(httpResp([{ id: 1 }], { statusCode: 201 }));
		const res = await admin()
			.from('people')
			.insert([{ n: 1 }, { n: 2 }])
			.select('id');
		expect(res).toMatchObject({ status: 201, data: [{ id: 1 }] });
		expect(lastReq().data).toEqual([{ n: 1 }, { n: 2 }]);
		expect(lastReq().headers.Prefer).toBe('return=representation');
		expect(queryOf(lastReq()).get('select')).toBe('id');
	});

	it('insert().select().single() returns the inserted row as an object', async () => {
		sendMock.mockResolvedValueOnce(httpResp({ id: 9 }, { statusCode: 201 }));
		const res = await admin().from('people').insert({ name: 'John' }).select().single();
		expect(res.data).toEqual({ id: 9 });
		expect(lastReq().headers.Accept).toBe('application/vnd.pgrst.object+json');
	});

	it('columns option limits the columns that are sent', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin()
			.from('people')
			.insert([{ name: 'a' }], { columns: ['name', 'age'] });
		expect(queryOf(lastReq()).get('columns')).toBe('"name","age"');
	});

	it('count option is sent in Prefer and parsed from Content-Range', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '*/2' } }));
		const res = await admin()
			.from('people')
			.insert([{ n: 1 }, { n: 2 }], { count: 'exact' });
		expect(res.count).toBe(2);
		expect(lastReq().headers.Prefer).toBe('return=minimal, count=exact');
	});
});

// ---------------------------------------------------------------------------
// 7. Upsert
// ---------------------------------------------------------------------------

describe('7. Upsert', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
		sendMock.mockResolvedValueOnce(httpResp(''));
	});

	it('merges duplicates on the primary key by default', async () => {
		await admin().from('products').upsert({ id: 1, price: 30 });
		expect(lastReq()).toMatchObject({ method: 'POST', data: { id: 1, price: 30 } });
		expect(lastReq().headers.Prefer).toBe('return=minimal, resolution=merge-duplicates');
		expect(queryOf(lastReq()).has('on_conflict')).toBe(false);
	});

	it('onConflict targets a UNIQUE column set', async () => {
		await admin()
			.from('stock')
			.upsert([{ warehouse: 'w', sku: 's' }], {
				onConflict: 'warehouse,sku'
			});
		expect(queryOf(lastReq()).get('on_conflict')).toBe('warehouse,sku');
	});

	it('ignoreDuplicates skips existing rows', async () => {
		await admin()
			.from('products')
			.upsert([{ sku: 'A1' }], {
				onConflict: 'sku',
				ignoreDuplicates: true
			});
		expect(lastReq().headers.Prefer).toBe('return=minimal, resolution=ignore-duplicates');
	});

	it('defaultToNull: false uses column defaults for missing keys', async () => {
		await admin().from('emp').upsert({ id: 1 }, { onConflict: 'name', defaultToNull: false });
		expect(lastReq().headers.Prefer).toBe(
			'return=minimal, resolution=merge-duplicates, missing=default'
		);
	});

	it('select() returns the upserted rows', async () => {
		sendMock.mockReset();
		queueToken(undefined, httpResp([{ sku: 'A1' }]));
		const res = await admin().from('products').upsert({ sku: 'A1', price: 30 }).select();
		expect(res.data).toEqual([{ sku: 'A1' }]);
		expect(lastReq().headers.Prefer).toContain('return=representation');
	});
});

// ---------------------------------------------------------------------------
// 8. Update
// ---------------------------------------------------------------------------

describe('8. Update', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
	});

	it('sends PATCH with the values and the filters', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().from('people').update({ category: 'child' }).lt('age', 13);
		expect(lastReq()).toMatchObject({ method: 'PATCH', data: { category: 'child' } });
		expect(queryOf(lastReq()).get('age')).toBe('lt.13');
	});

	it('supports several filters', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin()
			.from('people')
			.update({ status: 'inactive' })
			.eq('city', 'Chennai')
			.lt('last_login', '2024-01-01');
		const params = queryOf(lastReq());
		expect(params.get('city')).toBe('eq.Chennai');
		expect(params.get('last_login')).toBe('lt.2024-01-01');
	});

	it('select().single() returns the updated row', async () => {
		sendMock.mockResolvedValueOnce(httpResp({ id: 1, age: 31 }));
		const res = await admin().from('people').update({ age: 31 }).eq('id', 1).select().single();
		expect(res.data).toEqual({ id: 1, age: 31 });
		expect(lastReq().headers.Prefer).toBe('return=representation');
	});

	it('count option returns the number of affected rows', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '*/3' } }));
		const res = await admin()
			.from('people')
			.update({ active: false }, { count: 'exact' })
			.eq('team', 'x');
		expect(res.count).toBe(3);
	});

	it('requires at least one filter (INVALID_OPERATION) and sends nothing', async () => {
		await expect(admin().from('people').update({ a: 1 })).rejects.toMatchObject({
			code: errCode('INVALID_OPERATION')
		});
		expect(sendMock).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// 9. Delete
// ---------------------------------------------------------------------------

describe('9. Delete', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
	});

	it('sends DELETE with the filters', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().from('people').delete().in('id', [1, 2, 3]);
		expect(lastReq().method).toBe('DELETE');
		expect(queryOf(lastReq()).get('id')).toBe('in.(1,2,3)');
	});

	it('select() returns the deleted rows', async () => {
		sendMock.mockResolvedValueOnce(httpResp([{ id: 1 }]));
		const res = await admin().from('people').delete().eq('id', 1).select();
		expect(res.data).toEqual([{ id: 1 }]);
		expect(lastReq().headers.Prefer).toBe('return=representation');
	});

	it('count option returns the number of deleted rows', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '*/5' } }));
		const res = await admin().from('logs').delete({ count: 'exact' }).lt('level', 2);
		expect(res.count).toBe(5);
		expect(lastReq().headers.Prefer).toBe('return=minimal, count=exact');
	});

	it('requires at least one filter (INVALID_OPERATION) and sends nothing', async () => {
		await expect(admin().from('people').delete()).rejects.toMatchObject({
			code: errCode('INVALID_OPERATION')
		});
		expect(sendMock).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// 10. Stored functions (rpc)
// ---------------------------------------------------------------------------

describe('10. Stored functions (rpc)', () => {
	beforeEach(() => {
		sendMock.mockResolvedValueOnce(tokenResp());
	});

	it('POSTs the arguments as the JSON body by default', async () => {
		sendMock.mockResolvedValueOnce(httpResp(3));
		const res = await admin().rpc('add_them', { a: 1, b: 2 });
		expect(res.data).toBe(3);
		expect(lastReq()).toMatchObject({
			method: 'POST',
			url: 'https://pg.example.com/rpc/add_them',
			data: { a: 1, b: 2 },
			type: 'json'
		});
	});

	it('works with no arguments', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().rpc('refresh_stats');
		expect(lastReq()).toMatchObject({ method: 'POST', data: {} });
	});

	it('get: true sends the arguments in the query string', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin()
			.rpc('active', { min: 5, tags: ['x', 'y z'] }, { get: true })
			.limit(2);
		expect(lastReq().method).toBe('GET');
		expect(lastReq().url).toContain('/rpc/active?min=5&tags=%7Bx%2C%22y%20z%22%7D&limit=2');
	});

	it('get: true rejects a null argument (a query string cannot carry NULL)', () => {
		expect(() => admin().rpc('echo_text', { a: null }, { get: true })).toThrow(
			expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
		);
	});

	it.each([['a/b'], ['a b'], ['../x'], ['1.2'], ['a?b'], ['abc'], ['inst_1'], ['1-2']])(
		'rejects instance id %p before any request',
		async (id) => {
			await expect(admin({ instanceId: id }).from('t').select()).rejects.toMatchObject({
				code: errCode('INVALID_ARGUMENT')
			});
			expect(sendMock).not.toHaveBeenCalled();
		}
	);

	it('maps INVALID_URL_PATTERN on the instance token call to an instance id error', async () => {
		sendMock.mockRejectedValueOnce(
			Object.assign(new Error('Please check if the URL trying to access is a correct one'), {
				code: 'INVALID_URL_PATTERN',
				statusCode: 404
			})
		);
		await expect(admin({ instanceId: '999' }).from('t').select()).rejects.toMatchObject({
			code: errCode('INVALID_ARGUMENT'),
			message: expect.stringContaining('instance id')
		});
	});

	it('head: true with count sends HEAD and returns the count', async () => {
		sendMock.mockResolvedValueOnce(httpResp('', { headers: { 'content-range': '*/12' } }));
		const res = await admin().rpc('active_people', {}, { head: true, count: 'exact' });
		expect(lastReq().method).toBe('HEAD');
		expect(lastReq().headers.Prefer).toBe('count=exact');
		expect(res.count).toBe(12);
	});

	it('select({ head: true }) turns a GET call into HEAD but keeps POST calls as POST', async () => {
		routeRequests(httpResp(''));
		const pg = admin();
		await pg.rpc('f', {}, { get: true }).select('*', { head: true });
		expect(lastReq().method).toBe('HEAD');
		await pg.rpc('f').select('*', { head: true });
		expect(lastReq().method).toBe('POST');
	});

	it('set-returning functions accept filters, select, order and limit', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin()
			.rpc('active_people')
			.select('name,age')
			.eq('city', 'Chennai')
			.order('age')
			.limit(10);
		const params = queryOf(lastReq());
		expect(params.get('select')).toBe('name,age');
		expect(params.get('city')).toBe('eq.Chennai');
		expect(params.get('order')).toBe('age.asc');
		expect(params.get('limit')).toBe('10');
	});

	it('single() and maybeSingle() work on rpc results', async () => {
		const pg = admin();
		sendMock.mockResolvedValueOnce(httpResp({ id: 1 }));
		const single = await pg.rpc('find_person', { pid: 1 }).single();
		expect(single.data).toEqual({ id: 1 });
		expect(lastReq().headers.Accept).toBe('application/vnd.pgrst.object+json');

		sendMock.mockResolvedValueOnce(httpResp([]));
		expect((await pg.rpc('find_person', { pid: 2 }).maybeSingle()).data).toBeNull();
	});

	it('sends array and object arguments in the body', async () => {
		sendMock.mockResolvedValue(httpResp(''));
		await admin().rpc('save_profile', { profile: { theme: 'dark' }, tags: ['js'] });
		expect(lastReq().data).toEqual({ profile: { theme: 'dark' }, tags: ['js'] });
	});

	it('get: true encodes boolean and object arguments', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin().rpc('f', { b: true, c: { k: 'v' } }, { get: true });
		const params = queryOf(lastReq());
		expect(params.get('b')).toBe('true');
		expect(params.get('c')).toBe('{"k":"v"}');
	});

	it('count on a POST call is sent in Prefer and parsed from Content-Range', async () => {
		sendMock.mockResolvedValueOnce(httpResp([], { headers: { 'content-range': '*/4' } }));
		const res = await admin().rpc('f', {}, { count: 'exact' });
		expect(lastReq().method).toBe('POST');
		expect(lastReq().headers.Prefer).toBe('count=exact');
		expect(res.count).toBe(4);
	});

	it('supports filters on a POST call', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin().rpc('active_people').gte('age', 18).in('id', [1, 2]);
		const params = queryOf(lastReq());
		expect(lastReq().method).toBe('POST');
		expect(params.get('age')).toBe('gte.18');
		expect(params.get('id')).toBe('in.(1,2)');
	});

	it('range() paginates a GET call', async () => {
		sendMock.mockResolvedValueOnce(rowsResp);
		await admin().rpc('active_people', {}, { get: true }).range(10, 19);
		const params = queryOf(lastReq());
		expect(params.get('offset')).toBe('10');
		expect(params.get('limit')).toBe('10');
	});

	it('single() on a GET call asks for one object', async () => {
		sendMock.mockResolvedValueOnce(httpResp({ id: 1 }));
		await admin().rpc('find_person', { pid: 1 }, { get: true }).single();
		expect(lastReq().method).toBe('GET');
		expect(lastReq().headers.Accept).toBe('application/vnd.pgrst.object+json');
	});

	describe('maybeSingle() is checked after the call, so writes are not rolled back', () => {
		it.each([
			['POST', {}],
			['GET', { get: true }],
			['HEAD', { head: true }]
		])('%s sends no single object Accept header', async (method, options) => {
			sendMock.mockResolvedValueOnce(httpResp(method === 'HEAD' ? '' : []));
			await admin().rpc('f', {}, options).maybeSingle();
			expect(lastReq().method).toBe(method);
			expect(lastReq().headers.Accept).toBeUndefined();
		});

		it('a writing function that returns no rows resolves with null data', async () => {
			sendMock.mockResolvedValueOnce(httpResp([]));
			const res = await admin().rpc('archive_all').maybeSingle();
			expect(res).toMatchObject({ data: null, error: null, status: 200 });
			expect(lastReq().headers.Accept).toBeUndefined();
		});

		it('returns the element of a one row result', async () => {
			sendMock.mockResolvedValueOnce(rowsResp);
			expect((await admin().rpc('f').maybeSingle()).data).toEqual({ id: 1 });
		});

		it('throws MULTIPLE_ROWS when the function returns many rows', async () => {
			sendMock.mockResolvedValueOnce(httpResp([{ id: 1 }, { id: 2 }]));
			await expect(admin().rpc('f').maybeSingle()).rejects.toMatchObject({
				code: errCode('MULTIPLE_ROWS')
			});
		});

		it('passes a non-array result through', async () => {
			sendMock.mockResolvedValueOnce(httpResp('"text"'));
			expect((await admin().rpc('f').maybeSingle()).data).toBe('text');
		});
	});

	it('returns scalar results as is', async () => {
		sendMock.mockResolvedValueOnce(httpResp('"text"'));
		expect((await admin().rpc('f')).data).toBe('text');
	});

	it('runs as the scoped user after asUser()', async () => {
		sendMock.mockReset();
		queueToken('u-jwt');
		await admin().asUser('42').rpc('my_orders');
		expect(sendMock.mock.calls[0][0].data).toEqual({ role: 'authenticated', user_id: '42' });
		expect(lastReq()).toMatchObject({
			url: 'https://pg.example.com/rpc/my_orders',
			headers: { Authorization: bearer('u-jwt') }
		});
	});

	it('refreshes the token once on 401 and retries', async () => {
		sendMock.mockReset();
		sendMock
			.mockResolvedValueOnce(tokenResp('old'))
			.mockRejectedValueOnce({ statusCode: 401 })
			.mockResolvedValueOnce(tokenResp('new'))
			.mockResolvedValueOnce(httpResp(3));
		const res = await admin().rpc('add_them', { a: 1, b: 2 });
		expect(res.data).toBe(3);
		expect(lastReq().headers.Authorization).toBe(bearer('new'));
	});

	it('propagates HTTP errors such as a missing EXECUTE permission', async () => {
		sendMock.mockRejectedValueOnce({ statusCode: 403 });
		await expect(admin().rpc('secret_fn')).rejects.toMatchObject({
			code: errCode('HTTP_ERROR_403'),
			statusCode: 403
		});
	});

	it('parses the PostgREST error body (quoted JSON) into a CatalystPostgresError', async () => {
		const body = '{"code":"42703","message":"column nope does not exist","hint":null}';
		sendMock.mockRejectedValueOnce({ statusCode: 400, message: `'${body}'` });
		const err = await admin()
			.from('t')
			.select('nope')
			.then(
				() => undefined,
				(e: unknown) => e as CatalystPostgresError
			);
		expect(err).toBeInstanceOf(CatalystPostgresError);
		expect(err?.statusCode).toBe(400);
		expect(err?.message).toBe('column nope does not exist');
		expect(err?.value).toMatchObject({ code: '42703' });
	});

	it('keeps whitespace inside quoted select columns', async () => {
		await admin().from('t').select('id, "first name" , age');
		expect(queryOf(lastReq()).get('select')).toBe('id,"first name",age');
	});

	it('validates limit and range', () => {
		const q = () => admin().from('t');
		expect(() => q().limit(-1)).toThrow(/non-negative integer/);
		expect(() => q().range(5, 1)).toThrow(/greater than or equal/);
		expect(() => q().range('a' as unknown as number, 2)).toThrow(/non-negative integer/);
		expect(() => q().range(0, 4)).not.toThrow();
	});

	it('keeps bigint and numeric values exact', async () => {
		sendMock.mockResolvedValueOnce(
			httpResp(
				'[{"id":9007199254740993,"ref":73053000000305001,"small":42,"amount":12345678901234567890.1234567891,"price":10.50,"f":0.30000000000000004,"s":"9007199254740993","neg":-9007199254740993}]'
			)
		);
		const { data } = await admin().from('r2_big').select('*');
		expect(data).toEqual([
			{
				id: BigInt('9007199254740993'),
				ref: BigInt('73053000000305001'),
				small: 42,
				amount: '12345678901234567890.1234567891',
				price: 10.5,
				f: 0.30000000000000004,
				s: '9007199254740993',
				neg: BigInt('-9007199254740993')
			}
		]);
	});

	it('writes bigint values exactly and filters with them', async () => {
		await admin()
			.from('r2_big')
			.insert({ id: BigInt('9007199254740999'), tags: [BigInt(1)] });
		expect(lastReq().data).toEqual({ id: '9007199254740999', tags: ['1'] });
		await admin()
			.from('r2_big')
			.select()
			.eq('id', BigInt('9007199254740999'))
			.in('ref', [BigInt('73053000000305001')]);
		const q = queryOf(lastReq());
		expect(q.get('id')).toBe('eq.9007199254740999');
		expect(q.get('ref')).toBe('in.(73053000000305001)');
	});

	it('throws UNPARSABLE_RESPONSE when the function returns a non-JSON body', async () => {
		sendMock.mockResolvedValueOnce(httpResp('not json'));
		await expect(admin().rpc('f')).rejects.toMatchObject({
			code: errCode('UNPARSABLE_RESPONSE')
		});
	});

	it.each([
		['qa_añadir', 'qa_a%C3%B1adir'],
		['合計', '%E5%90%88%E8%A8%88']
	])('accepts the function name "%s" and percent-encodes it', async (name, encoded) => {
		await admin().rpc(name);
		expect(lastReq().url).toBe(`https://pg.example.com/rpc/${encoded}`);
	});

	it.each(['a/b', '1fn', 'bad name', '', '..'])('rejects function name "%s"', (name) => {
		expect(() => admin().rpc(name)).toThrow(
			expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
		);
	});

	it('rejects array args', () => {
		expect(() => admin().rpc('f', [] as unknown as Record<string, unknown>)).toThrow(
			CatalystPostgresError
		);
	});
});

// ---------------------------------------------------------------------------
// 11. Admin: acting as a user
// ---------------------------------------------------------------------------

describe('11. Admin: acting as a user', () => {
	it('default admin client requests a "service_role" token', async () => {
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			user: 'admin',
			path: '/postgres/c1/token',
			data: { role: 'service_role' }
		});
	});

	it('requests an "authenticated" token when the app holds a user credential', async () => {
		adminUser = false;
		queueToken();
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].data).toEqual({ role: 'authenticated' });
	});

	it('asUser(id) requests an "authenticated" token for that user', async () => {
		queueToken();
		await admin().asUser('123').from('t').select();
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			user: 'admin',
			path: '/postgres/c1/token',
			data: { role: 'authenticated', user_id: '123' },
			type: 'json'
		});
	});

	it('asUser() returns a new client and leaves the original untouched', async () => {
		const pg = admin();
		const scoped = pg.asUser('123');
		expect(scoped).not.toBe(pg);

		queueToken();
		await pg.from('t').select();
		expect(sendMock.mock.calls[0][0].data).toEqual({ role: 'service_role' });
	});

	it('asAnon() acts as the anonymous role', async () => {
		sendMock.mockResolvedValueOnce(tokenResp('anon-1')).mockResolvedValue(rowsResp);
		const pg = admin();
		await pg.asAnon().from('t').select();
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			user: 'admin',
			path: '/postgres/c1/token',
			data: { role: 'anon' },
			type: 'json'
		});
		expect(sendMock.mock.calls[1][0].headers.Authorization).toBe(bearer('anon-1'));
	});

	it('asAnon() leaves the original client as admin', async () => {
		const pg = admin();
		expect(pg.asAnon()).not.toBe(pg);

		queueToken();
		await pg.from('t').select();
		expect(sendMock.mock.calls[0][0].data).toEqual({ role: 'service_role' });
	});

	it.each([[undefined], [null]])('asUser(%s) is rejected instead of acting as anon', (id) => {
		expect(() => admin().asUser(id as never)).toThrow(
			expect.objectContaining({
				code: errCode('INVALID_ARGUMENT'),
				message: expect.stringContaining('asAnon()')
			})
		);
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('rejects an empty user id instead of acting as anon', () => {
		expect(() => admin().asUser('')).toThrow(
			expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
		);
	});

	it('throws INVALID_OPERATION without admin credentials', () => {
		adminUser = false;
		expect(() => admin().asAnon()).toThrow(
			expect.objectContaining({ code: errCode('INVALID_OPERATION') })
		);
		expect(() => admin().asUser('123')).toThrow(
			expect.objectContaining({ code: errCode('INVALID_OPERATION') })
		);
	});

	it('rejects invalid user ids', () => {
		expect(() => admin().asUser('bad id!')).toThrow(CatalystPostgresError);
	});
});

// ---------------------------------------------------------------------------
// 12. Anonymous visitors
// ---------------------------------------------------------------------------

describe('12. Anonymous visitors', () => {
	// anonToken is browser-only
	beforeAll(() => {
		(globalThis as any).window = {};
	});
	afterAll(() => {
		delete (globalThis as any).window;
	});

	it('uses a pre-issued anonToken as is, without generating a token', async () => {
		adminUser = false;
		sendMock.mockResolvedValue(rowsResp);
		await user({ anonToken: ANON_JWT }).from('t').select();
		expect(sendMock).toHaveBeenCalledTimes(1);
		expect(lastReq().headers.Authorization).toBe(bearer(ANON_JWT));
	});

	it('accepts options as the only argument (no app), in both clients', async () => {
		adminUser = false;
		sendMock.mockResolvedValue(rowsResp);
		await new UserPostgres({ anonToken: ANON_JWT }).from('t').select();
		expect(lastReq().headers.Authorization).toBe(bearer(ANON_JWT));
		await new UserPostgres(undefined, { anonToken: ANON_JWT_2 }).from('t').select();
		expect(lastReq().headers.Authorization).toBe(bearer(ANON_JWT_2));
		expect(new Postgres({ instanceId: '101' })).toBeInstanceOf(Postgres);
	});

	it('treats a first argument with non-option keys as the app', () => {
		const app = { credential: {} };
		expect(() => new Postgres(app, { instanceId: '101' })).not.toThrow();
	});

	it('never refreshes or retries a static anonToken on 401', async () => {
		adminUser = false;
		sendMock.mockRejectedValueOnce({ statusCode: 401 });
		await expect(user({ anonToken: ANON_JWT }).from('t').select()).rejects.toMatchObject({
			statusCode: 401
		});
		expect(sendMock).toHaveBeenCalledTimes(1);
	});

	it('asUser() ignores anonToken and generates its own token', async () => {
		queueToken('user-jwt');
		await admin({ anonToken: ANON_JWT }).asUser('1').from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/token');
		expect(sendMock.mock.calls[1][0].headers.Authorization).toBe(bearer('user-jwt'));
	});
});

// ---------------------------------------------------------------------------
// 13. Instances (backup cluster)
// ---------------------------------------------------------------------------

describe('13. Instances (backup cluster)', () => {
	it.each(['CLUSTER_ID', 'ZC_CLUSTER_ID'])('ignores spaces around env %s', async (name) => {
		delete process.env.CLUSTER_ID;
		process.env[name] = ' c1 \n';
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/token');
	});

	it('ignores spaces around the instance id from options and env', async () => {
		await admin({ instanceId: ' 1001 ' }).from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/instance/1001/token');

		sendMock.mockClear();
		process.env.POSTGRES_INSTANCE_ID = '2002 ';
		await admin().from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/instance/2002/token');
	});

	it('still rejects a blank cluster id or instance id', async () => {
		await expect(admin({ instanceId: '  ' }).from('t').select()).rejects.toMatchObject({
			code: errCode('INVALID_ARGUMENT')
		});
		process.env.CLUSTER_ID = '  ';
		await expect(admin().from('t').select()).rejects.toMatchObject({
			code: errCode('INVALID_ARGUMENT')
		});
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('requests an instance token when instanceId is an option', async () => {
		adminUser = false;
		queueToken();
		await user({ instanceId: '1001' }).from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/instance/1001/token');
	});

	it('requests an instance token when POSTGRES_INSTANCE_ID is set', async () => {
		process.env.POSTGRES_INSTANCE_ID = '2002';
		queueToken();
		await admin().asUser('9').from('t').select();
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			user: 'admin',
			path: '/postgres/c1/instance/2002/token',
			data: { role: 'authenticated', user_id: '9' }
		});
	});

	it('the instanceId option takes priority over the env variable', async () => {
		process.env.POSTGRES_INSTANCE_ID = '2002';
		queueToken();
		await admin({ instanceId: '3003' }).from('t').select();
		expect(sendMock.mock.calls[0][0].path).toBe('/postgres/c1/instance/3003/token');
	});

	it('with no env domain, reads data_api_url from the instance once and caches it', async () => {
		adminUser = false;
		delete process.env.POSTGRES_DOMAIN;
		sendMock
			.mockResolvedValueOnce({
				data: { data: { id: 'c1', data_api_url: 'https://backup.example.com/' } }
			})
			.mockResolvedValueOnce(tokenResp())
			.mockResolvedValue(rowsResp);
		const pg = user({ instanceId: '1001' });
		await pg.from('t').select();
		await pg.from('t').select();

		const calls = allReqs();
		expect(calls[0]).toMatchObject({
			method: 'GET',
			path: '/postgres/c1/instance/1001',
			user: 'user'
		});
		expect(calls[1].path).toBe('/postgres/c1/instance/1001/token');
		expect(calls[2].url).toBe('https://backup.example.com/t?select=*');
		expect(calls.filter((c) => c.path === '/postgres/c1/instance/1001')).toHaveLength(1);
	});

	it('retries the instance lookup after a failure instead of caching the error', async () => {
		delete process.env.POSTGRES_DOMAIN;
		sendMock
			.mockRejectedValueOnce(new Error('boom'))
			.mockResolvedValueOnce({ data: { data: { data_api_url: 'https://b.example.com' } } })
			.mockResolvedValueOnce(tokenResp())
			.mockResolvedValue(rowsResp);
		const pg = admin({ instanceId: '1001' });
		await expect(pg.from('t').select()).rejects.toThrow('boom');
		await pg.from('t').select();
		expect(lastReq().url).toBe('https://b.example.com/t?select=*');
	});

	it('with a domain in env, does not look up the instance', async () => {
		adminUser = false;
		queueToken();
		await user({ instanceId: '1001' }).from('t').select();
		expect(allReqs().some((c) => c.path === '/postgres/c1/instance/1001')).toBe(false);
	});

	it('accepts an unwrapped instance response body', async () => {
		delete process.env.POSTGRES_DOMAIN;
		sendMock
			.mockResolvedValueOnce({ data: { id: 'i1', data_api_url: 'https://b.example.com' } })
			.mockResolvedValueOnce(tokenResp())
			.mockResolvedValue(rowsResp);
		await admin({ instanceId: '1001' }).from('t').select();
		expect(lastReq().url).toBe('https://b.example.com/t?select=*');
	});
});

// ---------------------------------------------------------------------------
// 14. TypeScript row types
// ---------------------------------------------------------------------------

describe('14. TypeScript row types', () => {
	interface Person {
		id: number;
		name: string;
		age: number;
	}

	it('from<T>() and rpc<T>() are typed and return IPostgresResponse<T>', async () => {
		sendMock
			.mockResolvedValueOnce(tokenResp())
			.mockResolvedValue(httpResp([{ id: 1, name: 'a', age: 20 }]));
		const pg = admin();

		const { data } = await pg.from<Person>('people').select().gte('age', 18);
		const rows = data as Array<Person>;
		expect(rows[0].name).toBe('a');

		const res: IPostgresResponse<Person> = await pg.rpc<Person>(
			'active_people',
			{},
			{ get: true }
		);
		expect(res.status).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// 15. Error handling
// ---------------------------------------------------------------------------

describe('15. Error handling', () => {
	describe('INVALID_ARGUMENT', () => {
		it.each([
			['café_t', 'caf%C3%A9_t'],
			// the same letter written as `e` and a combining accent
			['cafe\u0301', 'cafe%CC%81'],
			['Straße$1', 'Stra%C3%9Fe$1']
		])('accepts the table name "%s" and percent-encodes it', async (name, encoded) => {
			await admin().from(name).select();
			expect(lastReq().url).toBe(`https://pg.example.com/${encoded}?select=*`);
		});

		it.each(['a/b', '1table', 'bad name', '', '.', '..', 'a.b', 'a%2Fb', 'é?x'])(
			'rejects table name "%s"',
			(name) => {
				expect(() => admin().from(name)).toThrow(
					expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
				);
			}
		);

		it('rejects an invalid instance id', async () => {
			await expect(admin({ instanceId: 'bad id!' }).from('t').select()).rejects.toMatchObject(
				{ code: errCode('INVALID_ARGUMENT') }
			);
		});
	});

	describe('INVALID_OPERATION', () => {
		it('rejects two mutations on one query', () => {
			expect(() => admin().from('t').insert({ a: 1 }).update({ a: 2 })).toThrow(
				expect.objectContaining({ code: errCode('INVALID_OPERATION') })
			);
			expect(() => admin().from('t').delete().upsert({ a: 1 })).toThrow(
				CatalystPostgresError
			);
		});
	});

	describe('TOKEN_GENERATION_FAILED', () => {
		it('is thrown when the token response has no token', async () => {
			sendMock.mockResolvedValueOnce({ data: { data: {} } });
			await expect(admin().from('t').select()).rejects.toMatchObject({
				code: errCode('TOKEN_GENERATION_FAILED')
			});
		});

		it('accepts the access_token field as an alternative', async () => {
			sendMock
				.mockResolvedValueOnce({ data: { access_token: 'alt' } })
				.mockResolvedValue(rowsResp);
			await admin().from('t').select();
			expect(lastReq().headers.Authorization).toBe(bearer('alt'));
		});
	});

	describe('UNPARSABLE_RESPONSE', () => {
		it('is thrown when the body is not JSON', async () => {
			queueToken(undefined, httpResp('<html>oops</html>'));
			await expect(admin().from('t').select()).rejects.toMatchObject({
				code: errCode('UNPARSABLE_RESPONSE')
			});
		});
	});

	describe('HTTP errors and token refresh', () => {
		it('propagates cluster HTTP errors with their statusCode', async () => {
			sendMock.mockResolvedValueOnce(tokenResp()).mockRejectedValueOnce({ statusCode: 409 });
			await expect(admin().from('t').insert({ a: 1 })).rejects.toMatchObject({
				statusCode: 409
			});
			expect(sendMock).toHaveBeenCalledTimes(2);
		});

		it('refreshes the token once on 401 and retries', async () => {
			sendMock
				.mockResolvedValueOnce(tokenResp('old'))
				.mockRejectedValueOnce({ statusCode: 401 })
				.mockResolvedValueOnce(tokenResp('new'))
				.mockResolvedValueOnce(rowsResp);
			const res = await admin().from('t').select();
			expect(res.data).toEqual([{ id: 1 }]);
			expect(sendMock.mock.calls[1][0].headers.Authorization).toBe(bearer('old'));
			expect(sendMock.mock.calls[3][0].headers.Authorization).toBe(bearer('new'));
		});

		it('retries only once when the refreshed token is rejected again', async () => {
			sendMock
				.mockResolvedValueOnce(tokenResp('old'))
				.mockRejectedValueOnce({ statusCode: 401 })
				.mockResolvedValueOnce(tokenResp('new'))
				.mockRejectedValueOnce({ statusCode: 401 });
			await expect(admin().from('t').select()).rejects.toMatchObject({ statusCode: 401 });
			expect(sendMock).toHaveBeenCalledTimes(4);
		});

		it('does not retry non-401 errors', async () => {
			sendMock.mockResolvedValueOnce(tokenResp()).mockRejectedValueOnce({ statusCode: 403 });
			await expect(admin().from('t').select()).rejects.toMatchObject({ statusCode: 403 });
			expect(sendMock).toHaveBeenCalledTimes(2);
		});
	});
});

// ---------------------------------------------------------------------------
// 16. Schemas
// ---------------------------------------------------------------------------

describe('16. Schemas', () => {
	it('sends Accept-Profile on reads and Content-Profile on writes', async () => {
		queueToken();
		await admin().schema('sales').from('t').select();
		expect(lastReq().headers['Accept-Profile']).toBe('sales');
		expect(lastReq().headers['Content-Profile']).toBeUndefined();

		routeRequests(httpResp(''));
		await admin().schema('sales').from('t').insert({ a: 1 });
		await admin().schema('sales').from('t').update({ a: 2 }).eq('id', 1);
		await admin().schema('sales').from('t').delete().eq('id', 1);
		for (const req of allReqs()
			.filter((r) => r.url)
			.slice(-3)) {
			expect(req.headers['Content-Profile']).toBe('sales');
			expect(req.headers['Accept-Profile']).toBeUndefined();
		}
	});

	it('applies to rpc (POST uses Content-Profile, GET uses Accept-Profile)', async () => {
		queueToken();
		await admin().schema('sales').rpc('fn', { a: 1 });
		expect(lastReq().headers['Content-Profile']).toBe('sales');
		routeRequests();
		await admin().schema('sales').rpc('fn', {}, { get: true });
		expect(lastReq().headers['Accept-Profile']).toBe('sales');
	});

	it('uses the schema option as the default and schema() overrides it', async () => {
		queueToken();
		const pg = admin({ schema: 'sales' });
		await pg.from('t').select();
		expect(lastReq().headers['Accept-Profile']).toBe('sales');
		routeRequests();
		await pg.schema('hr').from('t').select();
		expect(lastReq().headers['Accept-Profile']).toBe('hr');
		await pg.asUser('42').from('t').select();
		expect(lastReq().headers['Accept-Profile']).toBe('sales');
	});

	it('sends no profile header by default', async () => {
		queueToken();
		await admin().from('t').select();
		expect(lastReq().headers['Accept-Profile']).toBeUndefined();
	});

	it('rejects an invalid schema name', () => {
		expect(() => admin().schema('bad name;')).toThrow(CatalystPostgresError);
		expect(() => admin().schema('')).toThrow(CatalystPostgresError);
	});
});

describe('17. Response shape and extra builders', () => {
	beforeEach(() => {
		queueToken();
	});

	it('bulk insert sends the unique payload columns', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin()
			.from('t')
			.insert([{ a: 1 }, { a: 2, b: 3 }]);
		expect(queryOf(lastReq()).get('columns')).toBe('"a","b"');
	});

	it('insert defaultToNull:false sends missing=default', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().from('t').insert({ a: 1 }, { defaultToNull: false });
		expect(lastReq().headers.Prefer).toContain('missing=default');
	});

	it('referencedTable prefixes order, limit, range and or', async () => {
		sendMock.mockResolvedValueOnce(httpResp([]));
		await admin()
			.from('t')
			.select('*, c(*)')
			.order('n', { referencedTable: 'c' })
			.limit(2, { referencedTable: 'c' })
			.range(1, 3, { referencedTable: 'd' })
			.or('a.eq.1,b.eq.2', { referencedTable: 'c' });
		const q = queryOf(lastReq());
		expect(q.get('c.order')).toBe('n.asc');
		expect(q.get('c.limit')).toBe('2');
		expect(q.get('d.offset')).toBe('1');
		expect(q.get('d.limit')).toBe('3');
		expect(q.get('c.or')).toBe('(a.eq.1,b.eq.2)');
	});

	it('notIn, likeAnyOf and range operators build the PostgREST filters', async () => {
		sendMock.mockResolvedValueOnce(httpResp([]));
		await admin()
			.from('t')
			.select()
			.notIn('id', [1, 2, 2])
			.likeAnyOf('n', ['a*', 'b*'])
			.ilikeAllOf('m', ['%x%'])
			.rangeGt('r', '[1,2)')
			.rangeAdjacent('r2', '[3,4)');
		const q = queryOf(lastReq());
		expect(q.get('id')).toBe('not.in.(1,2)');
		expect(q.get('n')).toBe('like(any).{a*,b*}');
		expect(q.get('m')).toBe('ilike(all).{%x%}');
		expect(q.get('r')).toBe('sr.[1,2)');
		expect(q.get('r2')).toBe('adj.[3,4)');
	});

	it('csv() returns text and geojson() sets the Accept header', async () => {
		sendMock.mockResolvedValueOnce(httpResp('a,b\n1,2'));
		const res = await admin().from('t').select().csv();
		expect(lastReq().headers.Accept).toBe('text/csv');
		expect(res.data).toBe('a,b\n1,2');
		queueToken();
		sendMock.mockResolvedValueOnce(httpResp({ type: 'FeatureCollection' }));
		await admin().from('t').select().geojson();
		expect(lastReq().headers.Accept).toBe('application/geo+json');
	});

	it.each([
		['select', (q: any) => q.select()],
		['insert', (q: any) => q.insert({ a: 1 })],
		['upsert', (q: any) => q.upsert({ a: 1 })],
		['update', (q: any) => q.update({ a: 1 }).eq('id', 1)],
		['delete', (q: any) => q.delete().eq('id', 1)]
	])('rollback() throws on %s and sends nothing', (_name, build) => {
		expect(() => build(admin().from('t')).rollback()).toThrow(
			expect.objectContaining({ code: errCode('INVALID_OPERATION') })
		);
		expect(() => build(admin().from('t')).rollback()).toThrow('nothing was run');
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('rollback() throws on rpc() and sends nothing', () => {
		expect(() => admin().rpc('f').rollback()).toThrow('nothing was run');
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('maxAffected() sets Prefer', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().from('t').delete().eq('id', 1).maxAffected(1);
		expect(lastReq().headers.Prefer).toContain('handling=strict');
		expect(lastReq().headers.Prefer).toContain('max-affected=1');
		expect(() => admin().from('t').select().maxAffected(1)).toThrow(CatalystPostgresError);
	});

	it('count is only read when requested', async () => {
		sendMock.mockResolvedValueOnce(
			httpResp([{ a: 1 }], { headers: { 'content-range': '0-0/9' } })
		);
		expect((await admin().from('t').select()).count).toBeNull();
	});

	it('rpc head with an object argument uses POST and return=minimal', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin().rpc('f', { a: { b: 1 } }, { head: true });
		expect(lastReq()).toMatchObject({ method: 'POST', data: { a: { b: 1 } } });
		expect(lastReq().headers.Prefer).toBe('return=minimal');
	});

	it('rpc GET skips undefined arguments', async () => {
		sendMock.mockResolvedValueOnce(httpResp([]));
		await admin().rpc('f', { a: 1, b: undefined }, { get: true });
		expect(queryOf(lastReq()).has('b')).toBe(false);
	});
});

describe('18. Empty values and special characters', () => {
	beforeEach(() => {
		queueToken();
	});

	const getQuery = async (build: (c: ReturnType<typeof admin>) => PromiseLike<unknown>) => {
		sendMock.mockResolvedValueOnce(httpResp([]));
		await build(admin());
		return queryOf(lastReq());
	};

	it('a blank column list selects every column', async () => {
		const pg = admin();
		sendMock.mockResolvedValueOnce(httpResp([]));
		await pg.from('t').select('');
		expect(queryOf(lastReq()).get('select')).toBe('*');
		sendMock.mockResolvedValueOnce(httpResp([]));
		await pg.from('t').select('   ');
		expect(queryOf(lastReq()).get('select')).toBe('*');
	});

	it('empty strings and lists reach the server as empty values', async () => {
		const q = await getQuery((c) =>
			c.from('t').eq('a', '').in('b', ['']).in('c', []).in('d', ['', 'x'])
		);
		expect(q.get('a')).toBe('eq.');
		expect(q.get('b')).toBe('in.("")');
		expect(q.get('c')).toBe('in.()');
		expect(q.get('d')).toBe('in.("",x)');
	});

	it('values with reserved characters stay in one parameter', async () => {
		const value = 'a&b=c #1 50% + ö 🎉\nx';
		const q = await getQuery((c) => c.from('t').select('x').eq('a', value));
		expect(q.get('a')).toBe(`eq.${value}`);
		expect([...q.keys()].sort()).toEqual(['a', 'select']);
	});

	it('in() quotes commas, parentheses, quotes and backslashes', async () => {
		const q = await getQuery((c) =>
			c.from('t').in('a', ['a,b', 'c d', 'e"f', 'g(h)', 'i\\j', 'plain'])
		);
		expect(q.get('a')).toBe('in.("a,b","c d","e\\"f","g(h)","i\\\\j",plain)');
	});

	it('bulk insert escapes quotes in payload column names', async () => {
		sendMock.mockResolvedValueOnce(httpResp(''));
		await admin()
			.from('t')
			.insert([{ 'a b': 1 }, { 'd"e': 2 }]);
		expect(queryOf(lastReq()).get('columns')).toBe('"a b","d\\"e"');
	});

	it('rejects a column name that starts with punctuation', async () => {
		for (const bad of ['[]', '[a]', '(a)', ',a', '.a', '-a']) {
			expect(() => admin().from('t').select().lt(bad, 100)).toThrow(
				'not a valid column name'
			);
		}
	});

	it('a column name cannot inject another parameter', async () => {
		const q = await getQuery((c) => c.from('t').select().eq('a=1&select', 1));
		expect(q.get('a=1&select')).toBe('eq.1');
		expect(q.get('select')).toBe('*');
	});

	it('rpc GET encodes special characters in argument values', async () => {
		const value = 'a,b "c" ö 🎉 &=#%+';
		const q = await getQuery((c) => c.rpc('f', { t: value }, { get: true }));
		expect(q.get('t')).toBe(value);
	});

	it('rpc POST keeps special characters in the JSON body', async () => {
		sendMock.mockResolvedValueOnce(httpResp([]));
		await admin().rpc('f', { t: 'a,b "c" ö 🎉\n&=#%' });
		expect(lastReq().data).toEqual({ t: 'a,b "c" ö 🎉\n&=#%' });
	});

	it.each([
		['table', (c: ReturnType<typeof admin>) => c.from('bad table!')],
		['table', (c: ReturnType<typeof admin>) => c.from('a/b')],
		['table', (c: ReturnType<typeof admin>) => c.from('')],
		['function name', (c: ReturnType<typeof admin>) => c.rpc('f?x=1')],
		['function name', (c: ReturnType<typeof admin>) => c.rpc('')],
		['schema', (c: ReturnType<typeof admin>) => c.schema('a"b').from('t')]
	])('rejects an unsafe %s', (_name, build) => {
		expect(() => build(admin())).toThrow(
			expect.objectContaining({ code: errCode('INVALID_ARGUMENT') })
		);
	});

	it('asUser and instance ids reject special characters', () => {
		expect(() => admin().asUser('bad id!')).toThrow();
		expect(() => admin().asUser('')).toThrow();
		expect(() => admin().asUser('a/b')).toThrow();
	});

	it.each(['abc', 'user1', '12a', 'a/b', 'bad id!', '1 2', '-1', '1.5', '١٢٣', '123\n'])(
		'asUser(%j) names the digits-only rule',
		(id) => {
			expect(() => admin().asUser(id)).toThrow(
				expect.objectContaining({
					code: errCode('INVALID_ARGUMENT'),
					message: expect.stringContaining('digits only')
				})
			);
		}
	);
});

describe('19. select() argument validation', () => {
	it.each([null, 123, {}, true, ['a'], () => 'a'])(
		'select(%p) throws INVALID_ARGUMENT',
		(cols) => {
			expect(() =>
				admin()
					.from('t')
					.select(cols as never)
			).toThrow(expect.objectContaining({ code: errCode('INVALID_ARGUMENT') }));
		}
	);

	it.each([null, 'x', 5, [] as Array<unknown>])(
		'select("*", %p) throws INVALID_ARGUMENT',
		(opts) => {
			expect(() =>
				admin()
					.from('t')
					.select('*', opts as never)
			).toThrow(expect.objectContaining({ code: errCode('INVALID_ARGUMENT') }));
		}
	);
});

describe('20. Bulk upsert with defaultToNull false', () => {
	beforeEach(() => {
		queueToken();
	});

	const run = async (apply: (q: any) => unknown) => {
		await apply(admin().from('t'));
		return queryOf(lastReq());
	};

	it('sends columns for rows with different keys', async () => {
		const p = await run((q) =>
			q.upsert(
				[
					{ id: 1, a: 'x' },
					{ id: 2, b: 'y' }
				],
				{ defaultToNull: false }
			)
		);
		expect(p.get('columns')).toBe('"id","a","b"');
	});

	it('lets upsert override columns', async () => {
		const p = await run((q) => q.upsert([{ id: 1, a: 'x' }], { columns: ['id', 'a'] }));
		expect(p.get('columns')).toBe('"id","a"');
	});
});

describe('toPostgresError with quoted server messages', () => {
	const { toPostgresError } =
		require('../src/utils/error') as typeof import('../src/utils/error');

	const { inspect } = require('util') as typeof import('util');
	const body = JSON.stringify({
		code: '23505',
		message: 'duplicate key value violates unique constraint "t_pkey"',
		details: 'Key (id)=(1) already exists.'
	});

	it('parses a body whose text was escaped by util.inspect', () => {
		const err = toPostgresError({ statusCode: 409, message: inspect(body) }) as any;
		expect(err.code).toBe('app/HTTP_ERROR_409');
		expect(err.message).toBe('duplicate key value violates unique constraint "t_pkey"');
		expect(err.value.code).toBe('23505');
	});

	it('parses a body with both quote kinds in the text', () => {
		const both = JSON.stringify({
			code: '42501',
			message: `new row for "t" violates it's policy`
		});
		const err = toPostgresError({ statusCode: 403, message: inspect(both) }) as any;
		expect(err.value.code).toBe('42501');
		expect(err.message).toBe(`new row for "t" violates it's policy`);
	});

	it('prefers the raw body when the transport provides it', () => {
		const err = toPostgresError({ statusCode: 409, message: 'garbled', data: body }) as any;
		expect(err.value.code).toBe('23505');
	});
});

describe('anonToken on the server', () => {
	it('throws INVALID_OPERATION outside the browser', async () => {
		sendMock.mockResolvedValue(rowsResp);
		await expect(
			new UserPostgres({ anonToken: ANON_JWT }).from('t').select()
		).rejects.toMatchObject({ code: 'app/INVALID_OPERATION' });
		expect(sendMock).not.toHaveBeenCalled();
	});
});

describe('anonToken validation', () => {
	// anonToken is browser-only
	beforeAll(() => {
		(globalThis as any).window = {};
	});
	afterAll(() => {
		delete (globalThis as any).window;
	});

	it.each([['a.b.c'], [' '], [''], ['a b.c.d'], ['x'.repeat(10001)], [123], [`${ANON_JWT}\n`]])(
		'rejects %p with INVALID_ARGUMENT instead of falling back to admin',
		async (bad) => {
			sendMock.mockResolvedValue(rowsResp);
			await expect(
				new UserPostgres({ anonToken: bad as any }).from('t').select()
			).rejects.toMatchObject({ code: 'app/INVALID_ARGUMENT' });
			expect(sendMock).not.toHaveBeenCalled();
		}
	);
});

describe('null in filters', () => {
	const request = jest.fn();
	const from = () => new PostgresQueryBuilder(request, 't');
	const sent = async (call: (pg: Postgres) => PromiseLike<unknown>) => {
		queueToken();
		await call(admin());
		return queryOf(lastReq()).get('c');
	};

	it.each([
		['eq', (q: any) => q.eq('c', null)],
		['neq', (q: any) => q.neq('c', null)],
		['gt', (q: any) => q.gt('c', null)],
		['gte', (q: any) => q.gte('c', null)],
		['lt', (q: any) => q.lt('c', null)],
		['lte', (q: any) => q.lte('c', null)],
		['like', (q: any) => q.like('c', null)],
		['ilike', (q: any) => q.ilike('c', null)],
		['isDistinct', (q: any) => q.isDistinct('c', null)],
		['contains', (q: any) => q.contains('c', null)],
		['match', (q: any) => q.match({ a: 1, c: null })],
		['not', (q: any) => q.not('c', 'eq', null)],
		['filter', (q: any) => q.filter('c', 'like(any)', null)],
		['in', (q: any) => q.in('c', ['a', null])],
		['notIn', (q: any) => q.notIn('c', [null])],
		['filter in', (q: any) => q.filter('c', 'not.in', ['a', null])]
	])('%s refuses null and points to is()', (_name, apply) => {
		expect(() => apply(from())).toThrow(
			expect.objectContaining({
				code: 'app/INVALID_ARGUMENT',
				message: expect.stringContaining('is(column, null)')
			})
		);
		expect(request).not.toHaveBeenCalled();
	});

	it('does not count a refused filter as the filter a delete needs', async () => {
		const q = from().delete();
		expect(() => q.eq('c', null)).toThrow();
		await expect(Promise.resolve(q)).rejects.toMatchObject({ code: 'app/INVALID_OPERATION' });
	});

	it('adds no filter at all when match() refuses one key', async () => {
		const q = from().delete();
		expect(() => q.match({ tenant: 1, c: null })).toThrow();
		await expect(Promise.resolve(q)).rejects.toMatchObject({ code: 'app/INVALID_OPERATION' });
		expect(request).not.toHaveBeenCalled();
	});

	it('still sends is null, not is null and the string "null"', async () => {
		expect(await sent((pg) => pg.from('t').select().is('c', null))).toBe('is.null');
		expect(await sent((pg) => pg.from('t').select().not('c', 'is', null))).toBe('not.is.null');
		expect(await sent((pg) => pg.from('t').select().eq('c', 'null'))).toBe('eq.null');
	});
});

describe('writes filtered only by an empty list', () => {
	const request = jest.fn();
	const from = () => new PostgresQueryBuilder(request, 't');

	const everything: Array<[string, (q: any) => any]> = [
		['notIn', (q) => q.notIn('c', [])],
		['not in', (q) => q.not('c', 'in', [])],
		['not.in raw', (q) => q.filter('c', 'not.in', '()')],
		['likeAllOf', (q) => q.likeAllOf('c', [])],
		['ilikeAllOf', (q) => q.ilikeAllOf('c', [])],
		['not.like(any)', (q) => q.filter('c', 'not.like(any)', [])],
		['eq(all)', (q) => q.filter('c', 'eq(all)', [])],
		['contains []', (q) => q.contains('c', [])],
		['contains {}', (q) => q.contains('c', {})],
		['not overlaps', (q) => q.not('c', 'ov', [])],
		['notIn [""]', (q) => q.notIn('c', [''])],
		['not.in spaced', (q) => q.filter('c', 'not.in', '( )')],
		['contains spaced', (q) => q.filter('c', 'cs', '{ }')],
		['not contains', (q) => q.not('c', 'cs', [])],
		['neq []', (q) => q.neq('c', [])],
		['neq {}', (q) => q.neq('c', {})],
		['not containedBy', (q) => q.not('c', 'cd', [])],
		['not.like(all)', (q) => q.filter('c', 'not.like(all)', [])],
		['or not.in ()', (q) => q.or('c.not.in.()')],
		['or not.in ("")', (q) => q.or('a.eq.1,c.not.in.("")')],
		['or cs {}', (q) => q.or('c.cs.{}')],
		['or nested', (q) => q.or('and(a.eq.1,c.not.in.( ))')],
		['eq []', (q) => q.eq('c', [])],
		['containedBy []', (q) => q.containedBy('c', [])],
		['isDistinct []', (q) => q.isDistinct('c', [])],
		['not eq []', (q) => q.not('c', 'eq', [])],
		['gt []', (q) => q.gt('c', [])],
		['gte {}', (q) => q.gte('c', {})],
		['not lt []', (q) => q.not('c', 'lt', [])],
		['match []', (q) => q.match({ c: [] })],
		['not in []', (q) => q.not('c', 'ov', '{}')],
		['textSearch ()', (q) => q.textSearch('c', '()')]
	];

	describe.each(['update', 'delete'])('%s()', (method) => {
		const write = () => (method === 'update' ? from().update({ a: 1 }) : from().delete());

		it.each(everything)('refuses %s as the only filter', async (_name, apply) => {
			await expect(Promise.resolve(apply(write()))).rejects.toMatchObject({
				code: 'app/INVALID_OPERATION'
			});
			expect(request).not.toHaveBeenCalled();
		});
	});

	it.each([
		['with another filter', (pg: Postgres) => pg.from('t').delete().eq('id', 1).notIn('c', [])],
		['in []', (pg: Postgres) => pg.from('t').delete().in('c', [])],
		['likeAnyOf []', (pg: Postgres) => pg.from('t').delete().likeAnyOf('c', [])],
		['notIn with values', (pg: Postgres) => pg.from('t').delete().notIn('c', [1])],
		['notIn blank and value', (pg: Postgres) => pg.from('t').delete().notIn('c', ['', 'a'])],
		['notIn a space', (pg: Postgres) => pg.from('t').delete().notIn('c', [' '])],
		['overlaps []', (pg: Postgres) => pg.from('t').delete().overlaps('c', [])],
		['eq [] beside a filter', (pg: Postgres) => pg.from('t').delete().eq('id', 1).eq('c', [])],
		['neq with values', (pg: Postgres) => pg.from('t').delete().neq('c', ['a'])],
		[
			'or with values',
			(pg: Postgres) => pg.from('t').delete().eq('c', 1).or('a.in.(1),b.eq.2')
		],
		[
			'an empty or() beside a filter',
			(pg: Postgres) => pg.from('t').delete().eq('c', 1).or('a.cs.{}')
		],
		['a read', (pg: Postgres) => pg.from('t').select().notIn('c', [])]
	])('still sends %s', async (_name, call) => {
		queueToken();
		await call(admin());
		expect(queryOf(lastReq()).get('c')).toBeTruthy();
	});

	it('still sends an or() without an empty list as the only filter', async () => {
		queueToken();
		await admin().from('t').delete().or('a.in.(1,2),b.eq.2');
		expect(queryOf(lastReq()).get('or')).toBe('(a.in.(1,2),b.eq.2)');
	});
});

describe('rpc() get/head arguments named like query settings', () => {
	const names = ['limit', 'offset', 'select', 'order', 'columns', 'on_conflict', 'and', 'or'];
	const args = Object.fromEntries(names.map((n) => [n, 1]));

	it.each(['get', 'head'])('%s quotes them and keeps the settings', async (mode) => {
		queueToken();
		await admin()
			.rpc('f', { ...args, limited: 2 }, { [mode]: true })
			.select('id')
			.order('id')
			.range(0, 1);
		const query = queryOf(lastReq());
		for (const n of names) {
			expect(query.get(`"${n}"`)).toBe('1');
		}
		expect(query.get('limited')).toBe('2');
		expect(query.get('select')).toBe('id');
		expect(query.get('order')).toBe('id.asc');
		expect(query.get('limit')).toBe('2');
		expect(query.get('offset')).toBe('0');
	});

	it('POST sends the names unchanged in the body', async () => {
		queueToken();
		await admin().rpc('f', args);
		expect(lastReq().data).toEqual(args);
	});
});

describe('plain http is allowed only for local hosts', () => {
	const refused = expect.objectContaining({
		code: 'app/INVALID_ARGUMENT',
		message: expect.stringContaining('must use https')
	});

	it.each([
		'http://pg.example.com',
		'HTTP://pg.example.com',
		'http://localhost@pg.example.com',
		'http://localhost.example.com',
		'http://127.0.0.1.example.com',
		'http://0.0.0.0:80'
	])('refuses the domain %s before anything is sent', async (domain) => {
		process.env.POSTGRES_DOMAIN = domain;
		await expect(Promise.resolve(admin().from('t').select())).rejects.toEqual(refused);
		expect(sendMock).not.toHaveBeenCalled();
	});

	it.each([
		'http://localhost:9000',
		'http://127.0.0.1:9000',
		'http://[::1]:9000',
		'http://host.docker.internal:9000',
		'https://pg.example.com',
		'pg.example.com'
	])('sends to %s', async (domain) => {
		process.env.POSTGRES_DOMAIN = domain;
		await expect(Promise.resolve(admin().from('t').select())).resolves.toMatchObject({
			status: 200
		});
	});

	it('refuses a remote http ZC_POSTGRES_DOMAIN', async () => {
		delete process.env.POSTGRES_DOMAIN;
		process.env.ZC_POSTGRES_DOMAIN = 'http://pg.example.com';
		await expect(Promise.resolve(admin().from('t').select())).rejects.toEqual(refused);
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('refuses a remote http token server before the token request', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://tokens.example.com';
		await expect(Promise.resolve(admin().from('t').select())).rejects.toEqual(refused);
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('refuses a remote http data_api_url from the instance, sending no query', async () => {
		delete process.env.POSTGRES_DOMAIN;
		process.env.POSTGRES_INSTANCE_ID = '1';
		sendMock.mockReset();
		sendMock.mockResolvedValue({ data: { data: { data_api_url: 'http://b.example.com' } } });
		await expect(Promise.resolve(admin().from('t').select())).rejects.toEqual(refused);
		expect(sendMock).toHaveBeenCalledTimes(1);
	});

	it('refuses a remote http domain stored by the browser', async () => {
		delete process.env.POSTGRES_DOMAIN;
		const g = globalThis as Record<string, unknown>;
		g.window = {};
		g.sessionStorage = {
			getItem: (k: string) => (k === 'POSTGRES_DOMAIN' ? 'http://pg.example.com' : null),
			setItem: () => undefined,
			clear: () => undefined
		};
		adminUser = false;
		try {
			await expect(Promise.resolve(user().from('t').select())).rejects.toEqual(refused);
		} finally {
			delete g.window;
			delete g.sessionStorage;
		}
		expect(sendMock).not.toHaveBeenCalled();
	});
});

describe('writes filtered only by a match-everything pattern', () => {
	const request = jest.fn();
	const from = () => new PostgresQueryBuilder(request, 't');

	it.each([
		['like %', (q: any) => q.like('c', '%')],
		['like %%', (q: any) => q.like('c', '%%')],
		['ilike *%', (q: any) => q.ilike('c', '*%')],
		['regexMatch empty', (q: any) => q.regexMatch('c', '')],
		['regexIMatch .*', (q: any) => q.regexIMatch('c', '.*')],
		['likeAnyOf', (q: any) => q.likeAnyOf('c', ['a', '%'])],
		['likeAllOf', (q: any) => q.likeAllOf('c', ['%', '**'])],
		['ilikeAnyOf', (q: any) => q.ilikeAnyOf('c', ['%%'])],
		['filter like', (q: any) => q.filter('c', 'like', '%')],
		['filter like(any) raw', (q: any) => q.filter('c', 'like(any)', '{a,"%"}')],
		['filter match(all)', (q: any) => q.filter('c', 'match(all)', ['', '.*'])],
		['or like', (q: any) => q.or('c.like.%,id.eq.1')],
		['or quoted', (q: any) => q.or('c.ilike."%%"')],
		['or match empty', (q: any) => q.or('c.match.')],
		['or imatch nested', (q: any) => q.or('and(c.imatch..*,id.gt.0)')],
		['or like(any)', (q: any) => q.or('c.like(any).{a,%}')]
	])('refuses %s as the only filter', async (_name, apply) => {
		for (const write of [from().delete(), from().update({ a: 1 })]) {
			await expect(Promise.resolve(apply(write))).rejects.toMatchObject({
				code: 'app/INVALID_OPERATION'
			});
		}
		expect(request).not.toHaveBeenCalled();
	});

	it.each([
		['beside a filter', (q: any) => q.eq('id', 1).like('c', '%')],
		['like empty', (q: any) => q.like('c', '')],
		['like text', (q: any) => q.like('c', 'a%')],
		['like underscore', (q: any) => q.like('c', '_%')],
		['not like', (q: any) => q.not('c', 'like', '%')],
		['not match', (q: any) => q.not('c', 'match', '.*')],
		['likeAllOf mixed', (q: any) => q.likeAllOf('c', ['%', 'a%'])],
		['likeAnyOf text', (q: any) => q.likeAnyOf('c', ['a%', 'b'])],
		['eq %', (q: any) => q.eq('c', '%')],
		['or negated', (q: any) => q.or('c.not.like.%,id.eq.1')],
		['or text', (q: any) => q.or('c.like.a%,c.match.^a')],
		['or like empty', (q: any) => q.or('c.like."",id.eq.1')]
	])('still sends %s', async (_name, apply) => {
		queueToken();
		await apply(admin().from('t').delete());
		expect(lastReq().method).toBe('DELETE');
	});

	it('leaves reads unchanged', async () => {
		queueToken();
		await admin().from('t').select().like('c', '%');
		expect(queryOf(lastReq()).get('c')).toBe('like.%');
	});
});

describe('local token server and redirects (SD24)', () => {
	const PATH = '/baas/v1/project/123/postgres/c1/token';

	beforeEach(() => {
		sendMock.mockReset();
		adminUser = true;
		hasApp = true;
		for (const key of ENV_KEYS) delete process.env[key];
		process.env.CLUSTER_ID = 'c1';
		process.env.POSTGRES_DOMAIN = 'data.example.com';
	});

	afterAll(() => {
		hasApp = true;
		for (const key of ENV_KEYS) delete process.env[key];
	});

	const tokenRequest = async (client: Postgres | UserPostgres) => {
		sendMock.mockResolvedValueOnce(tokenResp()).mockResolvedValue(rowsResp);
		await client.from('t').select();
		return sendMock.mock.calls[0][0];
	};

	it.each([
		'http://localhost:3000',
		'http://127.0.0.1:3000',
		'http://[::1]:3000',
		'http://host.docker.internal:3000',
		'https://localhost:3000'
	])('sends no Catalyst credentials or headers to %s', async (server) => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = server;
		const req = await tokenRequest(new Postgres());
		expect(req.url).toBe(`${server}${PATH}`);
		// EXTERNAL and auth false: the transport attaches no credential and no app header
		expect(req.service).toBe(CatalystService.EXTERNAL);
		expect(req.auth).toBe(false);
		expect(req.headers).toEqual({});
		expect(req.origin).toBeUndefined();
		expect(req.path).toBeUndefined();
		expect(req.data).toEqual({ role: 'service_role' });
	});

	it('sends only role, user_id and the org header for asUser()', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://localhost:3000';
		process.env.X_ZOHO_CATALYST_ORG_ID = '9001';
		const req = await tokenRequest(new Postgres().asUser('42'));
		expect(req.auth).toBe(false);
		expect(req.data).toEqual({ role: 'authenticated', user_id: '42' });
		expect(req.headers).toEqual({ 'CATALYST-ORG': '9001' });
	});

	it('keeps the user credential, and nothing else, on a user-scope token request', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://localhost:3000';
		adminUser = false;
		const req = await tokenRequest(new UserPostgres());
		expect(req.auth).toBe(true);
		expect(req.user).toBe('user');
		expect(req.service).toBe(CatalystService.EXTERNAL);
		expect(req.data).toEqual({ role: 'authenticated' });
		expect(req.headers).toEqual({});
	});

	it('never sends an admin credential with a user-scope token request', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://localhost:3000';
		const req = await tokenRequest(new UserPostgres());
		expect(req.auth).toBe(false);
		expect(req.headers).toEqual({});
	});

	it('uses the instance token path on a local token server', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://localhost:3000';
		process.env.POSTGRES_INSTANCE_ID = '101';
		const req = await tokenRequest(new Postgres());
		expect(req.url).toBe(
			'http://localhost:3000/baas/v1/project/123/postgres/c1/instance/101/token'
		);
	});

	it('sends the credentials as before to a token server that is not local', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'https://tokens.example.com';
		const req = await tokenRequest(new Postgres());
		expect(req.origin).toBe('https://tokens.example.com');
		expect(req.service).toBe(CatalystService.BAAS);
		expect(req.auth).toBeUndefined();
		expect(req.url).toBeUndefined();
	});

	it('leaves the browser token request to carry the user credential', async () => {
		process.env.ZC_POSTGRES_TOKEN_SERVER = 'http://localhost:3000';
		hasApp = false;
		const req = await tokenRequest(new UserPostgres());
		expect(req.origin).toBe('http://localhost:3000');
		expect(req.service).toBe(CatalystService.BAAS);
		expect(req.auth).toBeUndefined();
	});

	it('asks for no redirects on the token and data requests', async () => {
		sendMock.mockResolvedValueOnce(tokenResp()).mockResolvedValue(rowsResp);
		await new Postgres().from('t').delete().eq('id', 1);
		expect(sendMock.mock.calls.map(([req]) => req.noRedirect)).toEqual([true, true]);
	});

	it('asks for no redirects on the instance lookup', async () => {
		delete process.env.POSTGRES_DOMAIN;
		sendMock
			.mockResolvedValueOnce({ data: { data: { data_api_url: 'i.example.com' } } })
			.mockResolvedValueOnce(tokenResp())
			.mockResolvedValue(rowsResp);
		await new Postgres({ instanceId: '101' }).from('t').select();
		expect(sendMock.mock.calls.map(([req]) => req.noRedirect)).toEqual([true, true, true]);
	});
});

describe('maybeSingle() on a write with another response format (112860315)', () => {
	const request = jest.fn();
	const from = () => new PostgresQueryBuilder(request, 't');
	const writes: Array<[string, () => any]> = [
		['insert', () => from().insert([{ a: 1 }, { a: 2 }])],
		['upsert', () => from().upsert([{ a: 1 }, { a: 2 }])],
		['update', () => from().update({ a: 1 }).gt('id', 0)],
		['delete', () => from().delete().gt('id', 0)]
	];

	beforeEach(() => request.mockReset());

	it.each(writes)('refuses csv() and geojson() on %s and sends nothing', async (_name, write) => {
		for (const query of [
			write().select().csv().maybeSingle(),
			write().select().maybeSingle().csv(),
			write().select().geojson().maybeSingle()
		]) {
			await expect(Promise.resolve(query)).rejects.toMatchObject({
				code: 'app/INVALID_OPERATION'
			});
		}
		expect(request).not.toHaveBeenCalled();
	});

	it.each(writes)('asks for a single object on %s with head', async (_name, write) => {
		request.mockResolvedValue({ statusCode: 200, headers: {}, data: '{"id":1}' });
		const res = await write().select('id', { head: true }).maybeSingle();
		expect(request.mock.calls[0][0].headers.Accept).toBe('application/vnd.pgrst.object+json');
		expect(request.mock.calls[0][0].method).not.toBe('HEAD');
		expect(res.data).toBeNull();
	});

	it('still returns csv from a read and from a write without maybeSingle()', async () => {
		request.mockResolvedValue({ statusCode: 200, headers: {}, data: 'id\n1' });
		for (const query of [
			from().select().csv().maybeSingle(),
			from().delete().eq('id', 1).select().csv()
		]) {
			expect((await query).data).toBe('id\n1');
		}
	});
});

describe('caller supplied columns are quoted (113007114)', () => {
	const sent = async (write: (q: any) => any) => {
		const request = jest.fn().mockResolvedValue({ statusCode: 201, headers: {}, data: '' });
		await write(new PostgresQueryBuilder(request, 't'));
		return new URLSearchParams(request.mock.calls[0][0].query).get('columns');
	};

	it.each([
		['insert', (columns: Array<string>) => (q: any) => q.insert({ id: 1 }, { columns })],
		['upsert', (columns: Array<string>) => (q: any) => q.upsert({ id: 1 }, { columns })]
	])('keeps each name one column on %s', async (_name, write) => {
		expect(await sent(write(['id', 'note,tags']))).toBe('"id","note,tags"');
		expect(await sent(write(['a"b', 'c\\d', 'e f']))).toBe('"a\\"b","c\\\\d","e f"');
	});
});

// ---------------------------------------------------------------------------
// Browser: the cached token belongs to one sign-in
// ---------------------------------------------------------------------------

describe('browser sign-in changes', () => {
	let cookie = '';
	let protocol: string | undefined;
	let issued = 0;
	const globals = global as unknown as Record<string, unknown>;

	const tokenRequests = () => allReqs().filter((r) => r.path?.endsWith('/token')).length;
	const bearerSent = () => lastReq().headers.Authorization;

	beforeEach(() => {
		hasApp = false;
		cookie = 'ZD_CSRF_TOKEN=a';
		protocol = undefined;
		issued = 0;
		globals.document = {
			get cookie() {
				return cookie;
			}
		};
		globals.sessionStorage = {
			getItem: (key: string) => (key === 'AUTH_PROTOCOL' ? (protocol ?? null) : null)
		};
		sendMock.mockImplementation(async (req: { path?: string }) =>
			req.path?.endsWith('/token') ? tokenResp(`jwt-${++issued}`) : rowsResp
		);
	});

	afterEach(() => {
		hasApp = true;
		delete globals.document;
		delete globals.sessionStorage;
	});

	it('reuses the token while the sign-in is unchanged', async () => {
		const pg = user();
		await pg.from('t').select();
		await pg.from('t').select();
		expect(tokenRequests()).toBe(1);
	});

	it.each([
		['ZcrfTokenProtocol', 'ZD_CSRF_TOKEN'],
		['JwtTokenProtocol', 'JWT_AUTH']
	])('%s: requests a new token when the cookie changes or goes away', async (name, key) => {
		protocol = name;
		cookie = `${key}=a`;
		const pg = user();
		await pg.from('t').select();
		cookie = `${key}=b`;
		await pg.from('t').select();
		expect(bearerSent()).toBe(bearer('jwt-2'));
		cookie = '';
		await pg.from('t').select();
		expect(tokenRequests()).toBe(3);
	});

	it.each([
		['iamcsr gets a new value', 'iamcsr=2; _z_identity=x'],
		['_z_identity goes away', 'iamcsr=1']
	])('requests a new token after a sign-out that keeps the CSRF cookie: %s', async (_, left) => {
		cookie = 'ZD_CSRF_TOKEN=a; iamcsr=1; _z_identity=x';
		const pg = user();
		await pg.from('t').select();
		cookie = `ZD_CSRF_TOKEN=a; ${left}`;
		await pg.from('t').select();
		expect(tokenRequests()).toBe(2);
	});

	it('OAuth: requests a new token when the stored access token changes or is cleared', async () => {
		protocol = 'OAuthTokenProtocol';
		let stored: string | undefined = 'a';
		const read = jest
			.spyOn(require('@zcatalyst/auth-client'), 'getOAuthTokenFromIDB')
			.mockImplementation(async () => (stored ? { token: stored, exp: 0 } : null));
		const pg = user();
		await pg.from('t').select();
		await pg.from('t').select();
		expect(tokenRequests()).toBe(1);
		stored = 'b';
		await pg.from('t').select();
		stored = undefined;
		await pg.from('t').select();
		expect(tokenRequests()).toBe(3);
		read.mockRestore();
	});

	it('does not give a request still in flight to the next user', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		sendMock.mockImplementation(async (req: { path?: string }) => {
			if (!req.path?.endsWith('/token')) {
				return rowsResp;
			}
			const token = `jwt-${++issued}`;
			await gate;
			return tokenResp(token);
		});
		const pg = user();
		const first = Promise.resolve(pg.from('t').select());
		await new Promise((resolve) => setImmediate(resolve));
		cookie = 'ZD_CSRF_TOKEN=b';
		const second = Promise.resolve(pg.from('t').select());
		await new Promise((resolve) => setImmediate(resolve));
		release();
		await Promise.all([first, second]);
		expect(tokenRequests()).toBe(2);
		await pg.from('t').select();
		expect(bearerSent()).toBe(bearer('jwt-2'));
		expect(tokenRequests()).toBe(2);
	});
});
