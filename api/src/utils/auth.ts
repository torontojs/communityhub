import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import z from 'zod';
import { DBTables } from './db.ts';

/** One Day */
// eslint-disable-next-line @typescript-eslint/no-magic-numbers
const SESSION_LIFESPAN_IN_SECONDS = 60 * 60 * 24;

// TWO WEEKS:
const SESSION_MAXIMUM_LIFETIME_IN_MILLISECONDS = 1000 * 60 * 60 * 24 * 7 * 2;
const TEN_MINUTES_IN_SECONDS = 60 * 10;
const MILLISECONDS_IN_SECOND = 1000;
const SESSION_COOKIE_NAME = 'auth_token';
const DELETED_COOKIE_VALUE = 'DELETED';
const DEFAULT_COOKIE_OPTIONS = {
	httpOnly: true,
	path: '/',
	secure: true,
	sameSite: 'Strict'
} satisfies CookieOptions;

export const ACCESS_LEVEL = {
	ADMIN: 'admin',
	ORGANIZER: 'organizer',
	VOLUNTEER: 'volunteer'
} as const;

export const AccessLevelSchema = z.enum(['admin', 'organizer', 'volunteer']).describe('The access level for a profile');

export type AccessLevel = z.infer<typeof AccessLevelSchema>;

type ContextWithBindings = Context<EnvironmentBindings>;

export interface SessionData {
	id: string;
	email: string;
	access: AccessLevel;
	token: string;
	originalExpiry: string;
}

function getSessionExpiryAsDate() {
	const now = new Date();

	now.setTime(now.getTime() + SESSION_LIFESPAN_IN_SECONDS * MILLISECONDS_IN_SECOND);

	return now;
}

interface DeleteSessionParams {
	context: ContextWithBindings;
	sessionToken: string;
}

export async function deleteSession({ context, sessionToken }: DeleteSessionParams) {
	// Delete session on server
	await context.env.SessionTokens.delete(sessionToken);

	// Delete session on client
	setCookie(
		context,
		SESSION_COOKIE_NAME,
		DELETED_COOKIE_VALUE,
		{
			...DEFAULT_COOKIE_OPTIONS,
			expires: new Date(0)
		}
	);
}

export function getSession(context: ContextWithBindings) {
	return context.get('session');
}

interface ExtendSessionParams {
	sessionToken: string;
	session: SessionData;
	context: ContextWithBindings;
}

async function extendExistingSession({
	sessionToken,
	session,
	context
}: ExtendSessionParams) {
	// Update session on server
	await context.env.SessionTokens.put(
		sessionToken,
		JSON.stringify(session),
		{
			expirationTtl: SESSION_LIFESPAN_IN_SECONDS
		}
	);

	// Update session on client
	setCookie(
		context,
		SESSION_COOKIE_NAME,
		sessionToken,
		{
			...DEFAULT_COOKIE_OPTIONS,
			expires: getSessionExpiryAsDate()
		}
	);
	return session;
}

async function getActiveAccessLevel(database: D1Database, id: string) {
	const result = await database
		.prepare(`
			SELECT accessLevel AS access
			FROM ${DBTables.ACCESS}
			WHERE
				id = ?
				AND activatedAt IS NOT NULL
				AND deletedAt IS NULL
			LIMIT 1
		`)
		.bind(id)
		.first<{ access: AccessLevel }>();

	return result?.access;
}

export async function revalidateSession(context: ContextWithBindings) {
	const sessionToken = getCookie(context, SESSION_COOKIE_NAME);
	if (!sessionToken) {
		return undefined;
	}

	const session = await context.env.SessionTokens.get<SessionData>(sessionToken, 'json');

	// User has a session token but it's invalid so delete it
	if (!session) {
		await deleteSession({ context, sessionToken });
		return;
	}

	const now = new Date().getTime();
	const originalExpiryDate = new Date(session.originalExpiry).getTime();

	// The session has been refreshed for longer than the maximum time limit
	if (now - originalExpiryDate >= SESSION_MAXIMUM_LIFETIME_IN_MILLISECONDS) {
		await deleteSession({ context, sessionToken });
		return;
	}

	// The account may have been deactivated or had its access level changed since sign-in
	const currentAccess = await getActiveAccessLevel(context.env.Database, session.id);
	if (!currentAccess) {
		await deleteSession({ context, sessionToken });
		return;
	}

	const extendedSession = await extendExistingSession({
		sessionToken,
		session: { ...session, access: currentAccess },
		context
	});

	return extendedSession;
}

interface CreateSessionParams {
	id: string;
	email: string;
	access: AccessLevel;
	context: ContextWithBindings;
}

export async function createSession({
	email,
	id,
	access,
	context
}: CreateSessionParams) {
	const sessionToken = crypto.randomUUID();
	const sessionExpiryDate = getSessionExpiryAsDate();

	// Create session on server
	await context.env.SessionTokens.put(
		sessionToken,
		JSON.stringify(
			{
				id,
				email,
				access,
				token: sessionToken,
				originalExpiry: new Date().toISOString()
			} satisfies SessionData
		),
		{
			expirationTtl: SESSION_LIFESPAN_IN_SECONDS
		}
	);

	// Send session to client
	setCookie(
		context,
		SESSION_COOKIE_NAME,
		sessionToken,
		{
			...DEFAULT_COOKIE_OPTIONS,
			expires: sessionExpiryDate
		}
	);

	return sessionToken;
}

interface CreatePasswordResetParam {
	context: Context;
	email: string;
	resetToken: string;
}
export async function createPasswordReset({ context, email, resetToken }: CreatePasswordResetParam) {
	await context.env.PasswordResetToken.put(
		resetToken,
		email,
		{ expirationTtl: TEN_MINUTES_IN_SECONDS }
	);
}
