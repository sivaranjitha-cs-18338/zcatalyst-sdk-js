# @zcatalyst/postgres

Run SQL against a Catalyst Postgres cluster. JWT tokens are generated and cached internally.

```ts
import { Postgres } from '@zcatalyst/postgres';

const pg = new Postgres();
const { data } = await pg.from('orders').select();

// admin credentials only. The plain admin client runs as service_role (bypasses RLS)
await pg.asUser('74367458236584').from('orders').select();

// admin as the anonymous (anon role) user; asUser() without an id is rejected
await pg.asAnon().from('products').select();
```

## Table API (PostgREST)

`from(table)` returns a builder that you `await`. Results are `{ data, count, status }`; errors throw.

```ts
// READ
const { data } = await pg.from('people').select('name,age').gte('age', 18).order('age', { ascending: false }).limit(10);
const { count } = await pg.from('people').select('*', { count: 'exact', head: true });
const { data: one } = await pg.from('people').select().eq('id', 1).single();

// INSERT (single or bulk); chain select() to get the rows back
await pg.from('people').insert([{ name: 'John' }, { name: 'Jane' }]).select();

// UPSERT (primary key by default, or a UNIQUE column set)
await pg.from('products').upsert({ sku: 'A1', price: 30 }, { onConflict: 'sku' });

// UPDATE / DELETE require a filter that limits the rows (see "Writes that are refused")
await pg.from('people').update({ category: 'child' }).lt('age', 13);
await pg.from('people').delete().eq('id', 1);
```

`head: true` cannot be undone: a later `select()` on the same query only replaces the columns, so no rows come back.

Filters: `eq neq gt gte lt lte like ilike is isDistinct in regexMatch regexIMatch contains containedBy overlaps textSearch match not or filter`. A `null` value is refused (`INVALID_ARGUMENT`) by every filter except `is`, and inside `in` lists: use `is(column, null)` or `not(column, 'is', null)`.
The full-text operators of `filter` and `not` may name a text search configuration: `filter('body', 'wfts(english)', 'cat or dog')`.
Modifiers: `order limit range single maybeSingle` (`maybeSingle` returns `null` data for no row and fails with `MULTIPLE_ROWS` for more than one).

Stored functions: `await pg.rpc('add_them', { a: 1, b: 2 })`; pass `{ get: true }` (or `head`, `count`) as the third argument for read-only calls. The result supports the same filters and modifiers. Table routes are `https://<domain>/<table>`, as in PostgREST.

Table and function names may use letters of any language, digits, `_` and `$` (not starting with a digit), for example `from('café_t')`. Schema names are limited to ASCII letters.

`rollback()` is not supported by the server yet: it throws `INVALID_OPERATION` and nothing is sent.

## Writes that are refused

`update()` and `delete()` need a filter that limits the rows. Without one they fail with `INVALID_OPERATION` and nothing is sent. These don't count:

- a filter on an embedded table only (`child.id`)
- an empty list or object (`[]`, `{}`, `()`, `("")`), except `in`, `overlaps` and the `(any)` operators without `not`, which match nothing
- an `or()` containing `()`, `("")` or `{}`
- a pattern that matches everything: without `not`, `like`/`ilike` made only of `%` or `*`, and `regexMatch`/`regexIMatch` (`match`/`imatch`) with `''` or `.*`, also inside `or()`

`or()` with a `referencedTable` is refused on writes even beside another filter.

To change every row that has a value, say so: `not('id', 'is', null)`.

This catches common empty-input mistakes, not every filter that matches all rows. For example, a regex built from an empty list, `^()`, matches every value and is sent. Check user input before building a write filter.

## Schemas

Queries use the cluster default schema (`public`). Use `schema()`, or set the `schema` option as the default:

```ts
await pg.schema('sales').from('orders').select();
await pg.schema('sales').rpc('monthly_total');
const salesPg = new Postgres(app, { schema: 'sales' }); // default for from() / rpc()
```

Reads send `Accept-Profile`, writes and POST RPC send `Content-Profile`. The schema must be exposed by the data API and the role needs `USAGE` on it.

## Configuration

| Value | Source |
|---|---|
| Cluster id | env `CLUSTER_ID` (browser: the `/sdk/init` value) |
| Instance id (optional) | `options.instanceId`, else env `POSTGRES_INSTANCE_ID`; when set, the token is requested from `/postgres/{clusterId}/instance/{instanceId}/token` |
| Instance domain | with an instance id and no env domain (backup cluster), the SDK reads `data_api_url` from the instance details (`GET /postgres/{clusterId}/instance/{instanceId}`); with no instance id the domain comes from env |
| Query domain | env `POSTGRES_DOMAIN`, else `ZC_POSTGRES_DOMAIN` (browser: the `/sdk/init` value) |

Spaces around the cluster id and the instance id are ignored.

The domain and the token server must use `https`; `http` is accepted only for `localhost`, `127.0.0.1`, `::1` and `host.docker.internal`.

## Notes

The token response (`data.token`, absolute `expires_at` in ms) and the PostgREST-style table routes
(`https://<domain>/<table>`) are assumptions and should be confirmed against the service contract.

## Anonymous visitors

Catalyst has no anonymous session, and an `anon` token needs admin credentials. Have a backend
(function/AppSail, Security Rule `authentication: optional`) fetch it and pass it to the browser:

```ts
const pg = new Postgres({ anonToken }); // browser only: queries run as the `anon` database role
```

The token is used as is (never refreshed). Restrict what the `anon` role can access in the database.

## Browser vs Node

- **Classes:** `Postgres` (user, from `postgres.ts`) is exported by the browser entry. The Node entry exports `PostgresAdmin` as `Postgres`; both live in `postgres.ts`. `asUser()` and `asAnon()` return a scoped admin client.
- **Node:** with admin credentials, queries run as `service_role` (full access, RLS bypassed); with an app holding a user's credential (`new Postgres(app)`), they run as `authenticated`. With admin credentials, use `asUser(id)` for a specific user and `asAnon()` for the `anon` role; cluster id and domain can come from env.
- **Browser:** user-only. `asUser` and `asAnon` are not part of the browser build (separate `index.browser` entry), there is no `process.env`, so the cluster id and domain come from the `/sdk/init` response. The query domain must allow CORS for your origin.
