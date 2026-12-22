// Dubow failures keep their status and meaning; a refused login inside a 200
// reads as credentials, and a failed product load isn't kept.
import { expect, test } from 'bun:test';
import {
	createDubowCatalog,
	createDubowFulfillment,
	DubowRequestError
} from './index';

const fulfillment = (answer: () => Response | Promise<Response>) =>
	createDubowFulfillment(
		{ fetch: async () => answer(), password: 'secret', userId: 42 },
		{ customerId: 7 } as never
	);

const failureOf = async (run: () => Promise<unknown>) => {
	const error = await run().then(
		() => undefined,
		(thrown: unknown) => thrown
	);
	expect(error).toBeInstanceOf(DubowRequestError);
	return error as DubowRequestError;
};

test('a refused login inside a 200 is credentials', async () => {
	const failure = await failureOf(() =>
		fulfillment(() =>
			Response.json({
				ResponseSummary: {
					Authorization: { IsAuthenticated: false },
					Errors: [{ Message: 'Invalid credentials' }],
					IsSuccess: false
				}
			})
		).getOrder('5')
	);
	expect(failure.commerceFailure).toBe('credentials');
});

test('statuses keep their meaning', async () => {
	for (const [status, kind] of [
		[401, 'credentials'],
		[429, 'busy'],
		[503, 'down'],
		[400, 'rejected']
	] as const) {
		const failure = await failureOf(() =>
			fulfillment(() => Response.json({}, { status })).getOrder('5')
		);
		expect([status, failure.commerceFailure]).toEqual([status, kind]);
		expect(failure.status).toBe(status);
	}
});

test('a 200 that is not JSON, or confirms nothing, is invalid', async () => {
	expect(
		(await failureOf(() => fulfillment(() => new Response('<html/>')).getOrder('5')))
			.commerceFailure
	).toBe('invalid');
	expect(
		(await failureOf(() => fulfillment(() => Response.json({})).getOrder('5')))
			.commerceFailure
	).toBe('invalid');
});

test('Dubow unreachable or slow reads so', async () => {
	expect(
		(
			await failureOf(() =>
				fulfillment(() => {
					throw new TypeError('fetch failed');
				}).getOrder('5')
			)
		).commerceFailure
	).toBe('down');
	expect(
		(
			await failureOf(() =>
				fulfillment(() => {
					throw new DOMException('timed out', 'TimeoutError');
				}).getOrder('5')
			)
		).commerceFailure
	).toBe('timeout');
});

test('a failed product load is retried, not kept', async () => {
	let calls = 0;
	const catalog = createDubowCatalog({
		fetch: async () => {
			calls += 1;
			return calls === 1
				? new Response('', { status: 503 })
				: Response.json([]);
		},
		password: 'secret',
		userId: 42
	});
	await expect(catalog.listProducts()).rejects.toThrow();
	expect((await catalog.listProducts()).items).toEqual([]);
	expect(calls).toBe(2);
});
