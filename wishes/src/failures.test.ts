// Wishes failures say what they mean: a decline is the gateway working, a
// refused key is credentials, and report reads time out and say why.
import { expect, test } from 'bun:test';
import {
	createWishesPayment,
	WishesReportError,
	WishesTransactionError
} from './index';

const wishes = (answer: () => Response | Promise<Response>) =>
	createWishesPayment({
		fetch: async () => answer(),
		privateKey: 'private',
		publicKey: 'public'
	} as never);

const sale = {
	amountCents: 1000,
	idempotencyKey: 'order-1',
	lineItems: [],
	paymentToken: 'tok',
	totals: { shippingCents: 0, taxCents: 0 }
} as never;

const transactionFailure = async (answer: () => Response | Promise<Response>) => {
	const error = await wishes(answer)
		.createTokenizedCheckout(sale)
		.catch((thrown: unknown) => thrown);
	expect(error).toBeInstanceOf(WishesTransactionError);
	return error as WishesTransactionError;
};

test('a decline is marked declined', async () => {
	const failure = await transactionFailure(
		() => new Response('response=2&responsetext=DECLINE&response_code=200')
	);
	expect(failure.outcome).toBe('declined');
	expect(failure.commerceFailure).toBe('declined');
});

test('a refused key is credentials, not unknown', async () => {
	const failure = await transactionFailure(
		() =>
			new Response(
				'response=3&responsetext=Authentication Failed&response_code=300'
			)
	);
	expect(failure.outcome).toBe('unknown');
	expect(failure.commerceFailure).toBe('credentials');
});

test('the gateway unreachable, slow or failing reads so', async () => {
	expect(
		(
			await transactionFailure(() => {
				throw new TypeError('fetch failed');
			})
		).commerceFailure
	).toBe('down');
	expect(
		(
			await transactionFailure(() => {
				throw new DOMException('timed out', 'TimeoutError');
			})
		).commerceFailure
	).toBe('timeout');
	expect(
		(await transactionFailure(() => new Response('', { status: 503 })))
			.commerceFailure
	).toBe('down');
});

test('report reads say why they failed', async () => {
	const refused = await wishes(
		() =>
			new Response(
				'<nm_response><error_response>Authentication Failed</error_response></nm_response>'
			)
	)
		.verifySale({ amountCents: 1000, orderId: 'order-1' })
		.catch((thrown: unknown) => thrown);
	expect(refused).toBeInstanceOf(WishesReportError);
	expect((refused as WishesReportError).commerceFailure).toBe('credentials');
	const unreachable = await wishes(() => {
		throw new DOMException('timed out', 'TimeoutError');
	})
		.verifyDecline({ amountCents: 1000, orderId: 'order-1' })
		.catch((thrown: unknown) => thrown);
	expect((unreachable as WishesReportError).commerceFailure).toBe('timeout');
});
