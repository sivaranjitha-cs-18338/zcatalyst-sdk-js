import { Handler, IRequestConfig, RequestType } from '@zcatalyst/transport';
import { CatalystService, CONSTANTS, getServicePath } from '@zcatalyst/utils';

import { isLocalUrl, resolveOrgId, resolveTokenServer } from './utils/config.js';
import { CatalystPostgresError, instanceNotFound } from './utils/error.js';

const { REQ_METHOD, CREDENTIAL_USER, X_ZOHO_CATALYST_ORG_ID } = CONSTANTS;

// Refresh slightly before the server-side expiry; used when the API doesn't report a TTL.
const EXPIRY_BUFFER_MS = 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;

/** Who the token is for: the logged-in user (optionally a fixed token), or an admin-minted role. */
export type TokenScope =
	{ kind: 'user'; staticToken?: string } | { kind: 'admin'; userId?: string };

interface ICachedToken {
	token: string;
	expiresAt: number;
}

/** Internal: fetches and caches the Postgres JWT for the current user or a given user. */
export class TokenManager {
	#requester: Handler;
	#getClusterId: () => string;
	#getInstanceId: () => string | undefined;
	#scope: TokenScope;
	#cached?: ICachedToken;
	#inflight?: Promise<string>;

	constructor(
		requester: Handler,
		getClusterId: () => string,
		scope: TokenScope,
		getInstanceId: () => string | undefined = () => undefined
	) {
		this.#requester = requester;
		this.#getClusterId = getClusterId;
		this.#getInstanceId = getInstanceId;
		this.#scope = scope;
	}

	/** True when a fixed token is used, so refreshing it is pointless. */
	get isStatic(): boolean {
		return this.#scope.kind === 'user' && !!this.#scope.staticToken;
	}

	/** Returns a valid token, reusing the cached one until it is about to expire. */
	async getToken(forceRefresh = false): Promise<string> {
		if (this.#scope.kind === 'user' && this.#scope.staticToken) {
			return this.#scope.staticToken;
		}
		if (
			!forceRefresh &&
			this.#cached &&
			this.#cached.expiresAt - EXPIRY_BUFFER_MS > Date.now()
		) {
			return this.#cached.token;
		}
		if (!this.#inflight) {
			this.#inflight = this.#generateToken().finally(() => {
				this.#inflight = undefined;
			});
		}
		return this.#inflight;
	}

	/**
	 * Where the token request goes. A local token server takes no Catalyst credentials, project key
	 * or project secret key, so for it the request is built as an external one. Only a user-scope
	 * request still carries the user's own credential, which tells the server who the user is.
	 */
	#tokenTarget(tokenPath: string): Partial<IRequestConfig> {
		const server = resolveTokenServer();
		// no app in the browser, where only the user's own credential is ever attached
		const app = this.#requester.app;
		if (!server || !app || !isLocalUrl(server)) {
			return { service: CatalystService.BAAS, ...(server ? { origin: server } : {}) };
		}
		const orgId = resolveOrgId();
		const path = `${getServicePath(CatalystService.BAAS)}/project/${app.config?.projectId}${tokenPath}`;
		return {
			url: new URL(path, server).href,
			path: undefined,
			service: CatalystService.EXTERNAL,
			// an admin-type app would attach the admin credential, which is not the user's own
			auth:
				this.#scope.kind === 'user' &&
				app.credential?.getCurrentUser() === CREDENTIAL_USER.user,
			headers: orgId ? { [X_ZOHO_CATALYST_ORG_ID]: orgId } : {}
		};
	}

	async #generateToken(): Promise<string> {
		const clusterId = this.#getClusterId();
		const instanceId = this.#getInstanceId();
		// instance-level token when an instance id is configured, else the cluster-level token
		const tokenPath = instanceId
			? `/postgres/${clusterId}/instance/${instanceId}/token`
			: `/postgres/${clusterId}/token`;
		const scope = this.#scope;
		let request: IRequestConfig;
		if (scope.kind === 'user') {
			request = {
				path: tokenPath,
				user: CREDENTIAL_USER.user,
				data: { role: 'authenticated' },
				type: RequestType.JSON
			};
		} else {
			// always name the role: a token requested without one is for `anon`
			const ownRole =
				this.#requester.app?.credential?.getCurrentUser() === CREDENTIAL_USER.user
					? 'authenticated'
					: 'service_role';
			const body =
				scope.userId === 'anon'
					? { role: 'anon' }
					: scope.userId
						? { role: 'authenticated', user_id: scope.userId }
						: { role: ownRole };
			request = {
				path: tokenPath,
				user: CREDENTIAL_USER.admin,
				data: body,
				type: RequestType.JSON
			};
		}
		request = {
			...request,
			...this.#tokenTarget(tokenPath),
			method: REQ_METHOD.post,
			noRedirect: true
		};
		let res;
		try {
			res = await this.#requester.send(request);
		} catch (e) {
			throw instanceNotFound(e, instanceId);
		}
		const body = res.data as { data?: Record<string, unknown> } & Record<string, unknown>;
		const payload = (body?.data ?? body) as Record<string, unknown>;
		const token = (payload?.token ?? payload?.access_token) as string | undefined;
		if (typeof token !== 'string' || token.length === 0) {
			throw new CatalystPostgresError(
				'TOKEN_GENERATION_FAILED',
				'Unable to generate the Postgres token from the server response.'
			);
		}
		// `expires_at` is an absolute epoch time in ms (number or numeric string)
		const expiresAt = Number(payload?.expires_at);
		this.#cached = {
			token,
			expiresAt:
				Number.isFinite(expiresAt) && expiresAt > 0
					? expiresAt
					: Date.now() + DEFAULT_TTL_MS
		};
		return token;
	}
}
